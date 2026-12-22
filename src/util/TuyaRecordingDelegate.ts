import type {
  CameraController,
  CameraRecordingConfiguration,
  CameraRecordingDelegate,
  Characteristic,
  CharacteristicChange,
  HAP,
  RecordingPacket,
} from 'homebridge';
import { HDSProtocolSpecificErrorReason } from 'homebridge';
import type { HKSVConfig } from '../config';
import { FfmpegRecordingProcess, recordingArgs, RecordingTimeout } from './FfmpegRecordingProcess';
import { probeVideo, videoTime } from './RecordingVideo';
import type Logger from './Logger';

interface Prebuffer {
  process: FfmpegRecordingProcess;
  header?: Buffer;
  fragments: { data: Buffer; time: number }[];
  bytes: number;
  received: number;
  bitrate: number;
}

interface Session {
  id: number;
  abort: AbortController;
  process?: FfmpegRecordingProcess;
}

type BufferedVideo = { header: Buffer; fragments: Prebuffer['fragments'] };

export class TuyaRecordingDelegate implements CameraRecordingDelegate {
  private active = false;
  private configuration?: CameraRecordingConfiguration;
  private audioActive?: Characteristic;
  private cameraActive?: Characteristic;
  private session?: Session;
  private buffer?: Prebuffer;
  private retry?: NodeJS.Timeout;
  private retryDelay = 5000;

  constructor(private readonly config: HKSVConfig, private readonly source: string, private readonly log: Logger,
    private readonly hap: HAP) {}

  // RecordingManagement is created during configureController, including on cache restoration.
  attach(controller: CameraController) {
    const management = controller.recordingManagement!;
    this.audioActive = management.recordingManagementService.getCharacteristic(this.hap.Characteristic.RecordingAudioActive);
    this.cameraActive = management.operatingModeService.getCharacteristic(this.hap.Characteristic.HomeKitCameraActive);
    if (this.config.audio === true) {
      this.audioActive.on('change', this.settingsChanged);
    }
    this.cameraActive.on('change', this.settingsChanged);
    this.syncPrebuffer();
  }

  private readonly settingsChanged = ({ oldValue, newValue }: CharacteristicChange) => {
    // Tuya refreshes all characteristics on MQTT updates, even unchanged values.
    if (!!oldValue === !!newValue) {
      return;
    }
    // Drop buffered microphone data as soon as permission changes.
    this.stopAll();
    this.syncPrebuffer();
  };

  private get enabled() {
    return this.active && !!this.configuration && !!this.cameraActive?.value;
  }

  private get audio() {
    return this.config.audio === true && !!this.audioActive?.value;
  }

  updateRecordingActive(active: boolean): void {
    this.active = active;
    this.syncPrebuffer();
  }

  updateRecordingConfiguration(configuration: CameraRecordingConfiguration | undefined): void {
    // HAP requires an in-flight recording to finish with the previous format.
    this.configuration = configuration;
    this.syncPrebuffer();
  }

  async *handleRecordingStreamRequest(streamId: number, signal?: AbortSignal): AsyncGenerator<RecordingPacket> {
    if (signal?.aborted) {
      return;
    }
    if (!this.enabled || !this.configuration) {
      throw new this.hap.HDSProtocolError(HDSProtocolSpecificErrorReason.NOT_ALLOWED);
    }
    if (this.session) {
      throw new this.hap.HDSProtocolError(HDSProtocolSpecificErrorReason.BUSY);
    }
    const format = this.configuration;
    const session: Session = { id: streamId, abort: new AbortController() };
    this.session = session;
    const abort = () => {
      session.abort.abort();
      session.process?.stop();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const buffer = this.readyBuffer();
      let copy = false;
      if (this.config.copyVideo === true) {
        const input = buffer ? [buffer.header, ...buffer.fragments.map(fragment => fragment.data)] : this.source;
        try {
          copy = await probeVideo(input, this.config.ffmpegPath, format, session.abort.signal);
          this.log.debug(copy ? 'HKSV copying compatible H.264 video' : 'HKSV transcoding: source does not match recording settings');
        } catch (error) {
          if (!session.abort.signal.aborted) {
            this.log.warn('HKSV transcoding: video probe unavailable:', (error as Error).message);
          }
        }
        if (signal?.aborted || this.session !== session) {
          return;
        }
        if (session.abort.signal.aborted) {
          throw new this.hap.HDSProtocolError(HDSProtocolSpecificErrorReason.CANCELLED);
        }
      }
      let sentHeader = false;
      while (true) {
        const replay = buffer && this.readyBuffer();
        if (buffer && !replay) {
          copy = false;
        }
        session.process = this.startRecording(format, copy, replay);
        try {
          // HomeKit decides when to close the recording, including the tail after motion resets.
          for await (const data of session.process.segments()) {
            if (signal?.aborted || this.session !== session) {
              return;
            }
            sentHeader = true;
            yield { data, isLast: false };
          }
          return;
        } catch (error) {
          // A new codec configuration is only safe before handing HomeKit the initialization segment.
          if (!copy || sentHeader || session.abort.signal.aborted || this.session !== session || error instanceof RecordingTimeout) {
            throw error;
          }
          this.log.warn('HKSV video copy failed to start; retrying with libx264:', (error as Error).message);
          copy = false;
        }
      }
    } catch (error) {
      if (this.session === session && !signal?.aborted) {
        if (error instanceof this.hap.HDSProtocolError) {
          throw error;
        }
        this.log.warn('HKSV recording failed:', (error as Error).message);
        throw new this.hap.HDSProtocolError(error instanceof RecordingTimeout
          ? HDSProtocolSpecificErrorReason.TIMEOUT : HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE);
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      session.process?.stop();
      if (this.session === session) {
        this.session = undefined;
        this.syncPrebuffer();
      }
    }
  }

  private startRecording(format: CameraRecordingConfiguration, copy: boolean, buffer?: BufferedVideo) {
    const args = recordingArgs(buffer ? undefined : this.source, this.audio, format, copy);
    const process = new FfmpegRecordingProcess(this.config.ffmpegPath, args);
    if (buffer) {
      process.feed(buffer.header);
      const cutoff = buffer.fragments[buffer.fragments.length - 1].time - Math.min(4000, format.prebufferLength);
      for (const fragment of buffer.fragments) {
        if (fragment.time > cutoff) {
          process.feed(fragment.data);
        }
      }
    }
    return process;
  }

  acknowledgeStream(streamId: number): void {
    this.closeRecordingStream(streamId);
  }

  closeRecordingStream(streamId: number, reason?: HDSProtocolSpecificErrorReason): void {
    if (this.session?.id === streamId) {
      this.log.debug('Closing HKSV stream %d (reason: %s)', streamId, reason);
      this.session.abort.abort();
      this.session.process?.stop();
      this.session = undefined;
      this.syncPrebuffer();
    }
  }

  private readyBuffer(): BufferedVideo | undefined {
    const buffer = this.buffer;
    if (!buffer) {
      return;
    }
    if (buffer.header && buffer.fragments.length && performance.now() - buffer.received < 4000) {
      return { header: buffer.header, fragments: buffer.fragments };
    }
    this.log.debug('HKSV prebuffer cold or stale; recording directly');
    buffer.process.stop();
    this.buffer = undefined;
  }

  private syncPrebuffer() {
    if (!this.enabled || !this.configuration) {
      this.stopAll();
      return;
    }
    if (this.config.prebuffer !== true || this.retry || this.session) {
      return;
    }
    const bitrate = this.configuration.audioCodec.bitrate;
    if (this.buffer && (!this.audio || this.buffer.bitrate === bitrate)) {
      return;
    }
    this.buffer?.process.stop();
    const args = recordingArgs(this.source, this.audio, this.configuration, true);
    this.buffer = { process: new FfmpegRecordingProcess(this.config.ffmpegPath, args), fragments: [], bytes: 0, received: 0, bitrate };
    this.readBuffer(this.buffer);
  }

  private async readBuffer(buffer: Prebuffer) {
    try {
      for await (const data of buffer.process.segments()) {
        if (this.buffer !== buffer) {
          return;
        }
        if (!buffer.header) {
          buffer.header = data;
        } else {
          const time = videoTime(data);
          const last = buffer.fragments.at(-1);
          if (last && (time <= last.time || time - last.time > 20000)) {
            throw new Error('Discontinuous HKSV prebuffer timestamps');
          }
          buffer.received = performance.now();
          this.retryDelay = 5000;
          buffer.fragments.push({ data, time });
          buffer.bytes += data.length;
          const cutoff = time - 4000;
          while (buffer.fragments.length && (buffer.fragments[0].time <= cutoff || buffer.bytes > 16 * 1024 * 1024)) {
            buffer.bytes -= buffer.fragments.shift()!.data.length;
          }
        }
        this.session?.process?.feed(data);
      }
    } catch (error) {
      if (this.buffer !== buffer) {
        return;
      }
      this.buffer = undefined;
      this.log.warn('HKSV prebuffer unavailable; retrying:', (error as Error).message);
      this.session?.process?.stop(new Error('HKSV prebuffer disconnected'));
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.syncPrebuffer();
      }, this.retryDelay);
      this.retry.unref();
      this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    }
  }

  private stopAll() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.buffer?.process.stop();
    this.buffer = undefined;
    // A local settings change, unlike a controller close, must also end the HDS transfer.
    this.session?.abort.abort();
    this.session?.process?.stop(new this.hap.HDSProtocolError(HDSProtocolSpecificErrorReason.CANCELLED));
  }

  shutdown() {
    this.audioActive?.removeListener('change', this.settingsChanged);
    this.cameraActive?.removeListener('change', this.settingsChanged);
    this.cameraActive = undefined;
    this.stopAll();
  }
}
