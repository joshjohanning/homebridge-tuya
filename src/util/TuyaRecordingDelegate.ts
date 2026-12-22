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
import type Logger from './Logger';

interface Prebuffer {
  process: FfmpegRecordingProcess;
  header?: Buffer;
  fragments: { data: Buffer; time: number }[];
  bytes: number;
}

export class TuyaRecordingDelegate implements CameraRecordingDelegate {
  private active = false;
  private configuration?: CameraRecordingConfiguration;
  private audioActive?: Characteristic;
  private cameraActive?: Characteristic;
  private session?: { id: number; process: FfmpegRecordingProcess };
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
    const buffer = this.buffer;
    const args = recordingArgs(buffer ? undefined : this.source, this.audio, this.config, this.configuration);
    const process = new FfmpegRecordingProcess(this.config.ffmpegPath, args);
    this.session = { id: streamId, process };
    const abort = () => process.stop();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (buffer?.header) {
        process.feed(buffer.header);
        const cutoff = Date.now() - Math.min(4000, this.configuration.prebufferLength);
        for (const fragment of buffer.fragments) {
          if (fragment.time > cutoff) {
            process.feed(fragment.data);
          }
        }
      }
      // HomeKit decides when to close the recording, including the tail after motion resets.
      for await (const data of process.segments()) {
        if (signal?.aborted || this.session?.process !== process) {
          return;
        }
        yield { data, isLast: false };
      }
    } catch (error) {
      if (this.session?.process === process && !signal?.aborted) {
        if (error instanceof this.hap.HDSProtocolError) {
          throw error;
        }
        this.log.warn('HKSV recording failed:', (error as Error).message);
        throw new this.hap.HDSProtocolError(error instanceof RecordingTimeout
          ? HDSProtocolSpecificErrorReason.TIMEOUT : HDSProtocolSpecificErrorReason.UNEXPECTED_FAILURE);
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      process.stop();
      if (this.session?.process === process) {
        this.session = undefined;
        this.syncPrebuffer();
      }
    }
  }

  acknowledgeStream(streamId: number): void {
    this.closeRecordingStream(streamId);
  }

  closeRecordingStream(streamId: number, reason?: HDSProtocolSpecificErrorReason): void {
    if (this.session?.id === streamId) {
      this.log.debug('Closing HKSV stream %d (reason: %s)', streamId, reason);
      this.session.process.stop();
      this.session = undefined;
      this.syncPrebuffer();
    }
  }

  private syncPrebuffer() {
    if (!this.enabled) {
      this.stopAll();
      return;
    }
    if (this.config.prebuffer !== true || this.buffer || this.retry || this.session) {
      return;
    }
    const args = recordingArgs(this.source, this.audio, this.config);
    this.buffer = { process: new FfmpegRecordingProcess(this.config.ffmpegPath, args), fragments: [], bytes: 0 };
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
          const time = Date.now();
          this.retryDelay = 5000;
          buffer.fragments.push({ data, time });
          buffer.bytes += data.length;
          const cutoff = time - 4000;
          while (buffer.fragments.length && (buffer.fragments[0].time <= cutoff || buffer.bytes > 16 * 1024 * 1024)) {
            buffer.bytes -= buffer.fragments.shift()!.data.length;
          }
        }
        this.session?.process.feed(data);
      }
    } catch (error) {
      if (this.buffer !== buffer) {
        return;
      }
      this.buffer = undefined;
      this.log.warn('HKSV prebuffer unavailable; retrying:', (error as Error).message);
      this.session?.process.stop(new Error('HKSV prebuffer disconnected'));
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
    this.session?.process.stop(new this.hap.HDSProtocolError(HDSProtocolSpecificErrorReason.CANCELLED));
  }

  shutdown() {
    this.audioActive?.removeListener('change', this.settingsChanged);
    this.cameraActive?.removeListener('change', this.settingsChanged);
    this.cameraActive = undefined;
    this.stopAll();
  }
}
