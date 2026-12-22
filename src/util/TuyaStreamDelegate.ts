/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable max-len */

import {
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  CameraController,
  CameraControllerOptions,
  CameraStreamingDelegate,
  CameraStreamingOptions,
  HAP,
  H264Level,
  H264Profile,
  MediaContainerType,
  PrepareStreamCallback,
  PrepareStreamRequest,
  Resolution,
  SnapshotRequest,
  SnapshotRequestCallback,
  SRTPCryptoSuites,
  StreamingRequest,
  StreamRequestCallback,
  PrepareStreamResponse,
  StartStreamRequest,
} from 'homebridge';

import {
  defaultFfmpegPath,
  reservePorts,
} from '@homebridge/camera-utils';

import CameraAccessory from '../accessory/CameraAccessory';

import {
  TuyaRecordingDelegate,
} from './TuyaRecordingDelegate';
import { spawn } from 'child_process';
import { createSocket, Socket } from 'dgram';
import { videoFilter } from './FfmpegRecordingProcess';
import { FfmpegStreamingProcess, StreamingDelegate as FfmpegStreamingDelegate, isFfmpegOptionSupported, isEncoderAvailable } from './FfmpegStreamingProcess';
import { logger, PrefixLogger } from './Logger';

interface SessionInfo {
    address: string; // address of the HAP controller
    addressVersion: 'ipv4' | 'ipv6';

    videoPort: number;
    videoIncomingPort: number;
    videoCryptoSuite: SRTPCryptoSuites; // should be saved if multiple suites are supported
    videoSRTP: Buffer; // key and salt concatenated
    videoSSRC: number; // rtp synchronisation source

    audioPort: number;
    audioIncomingPort: number;
    audioCryptoSuite: SRTPCryptoSuites;
    audioSRTP: Buffer;
    audioSSRC: number;
}

type LiveSession = {
    info?: SessionInfo;
    pending?: StreamRequestCallback;
    mainProcess?: FfmpegStreamingProcess;
    returnProcess?: FfmpegStreamingProcess;
    timeout?: NodeJS.Timeout;
    socket?: Socket;
};

enum _H264Profile {
    BASELINE = 0,
    MAIN = 1,
    HIGH = 2
}
enum _H264Level {
    LEVEL3_1 = 0,
    LEVEL3_2 = 1,
    LEVEL4_0 = 2
}

const resolutions: Resolution[] = [
  [320, 180, 30],
  [320, 240, 15],
  [320, 240, 30],
  [480, 270, 30],
  [480, 360, 30],
  [640, 360, 30],
  [640, 480, 30],
  [1280, 720, 30],
  [1280, 960, 30],
  [1920, 1080, 30],
  [1600, 1200, 30],
];

// Offer SD at both frame rates, retaining the 720p/1080p modes required by legacy HAP.
const recordingResolutions: Resolution[] = [
  [640, 360, 15], [640, 360, 30], [640, 480, 15], [640, 480, 30],
  [320, 180, 30], [320, 240, 15], [320, 240, 30], [480, 270, 30], [480, 360, 30],
  [1280, 720, 15], [1280, 720, 30], [1920, 1080, 15], [1920, 1080, 30],
];

export class TuyaStreamingDelegate implements CameraStreamingDelegate, FfmpegStreamingDelegate {
  public controller!: CameraController;
  public recording?: TuyaRecordingDelegate;

  private readonly sessions = new Map<string, LiveSession>();
  private disposed = false;

  private readonly camera: CameraAccessory;
  private readonly hap: HAP;
  private log: PrefixLogger;

  private constructor(camera: CameraAccessory) {
    this.camera = camera;
    this.hap = camera.platform.api.hap;
    this.log = new PrefixLogger(logger(), `TuyaStreamingDelegate(${camera.accessory.displayName})`);
  }

  public static async create(camera: CameraAccessory): Promise<TuyaStreamingDelegate> {
    const delegate = new TuyaStreamingDelegate(camera);
    const streamingOptions = await TuyaStreamingDelegate.createStreamingOptions(delegate);
    const options: CameraControllerOptions = { delegate, streamingOptions };
    const config = camera.device.camera?.hksv;
    if (config?.enabled === true) {
      const source = await camera.deviceManager.retrieveDeviceRTSP(camera.device);
      delegate.recording = new TuyaRecordingDelegate(config, source, camera.log, delegate.hap);
      options.sensors = { motion: camera.getMotionService() };
      options.recording = {
        delegate: delegate.recording,
        options: {
          // HAP requires at least four seconds even for on-demand recording.
          prebufferLength: 4000,
          mediaContainerConfiguration: { type: MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 },
          video: {
            type: delegate.hap.VideoCodecType.H264,
            parameters: {
              profiles: [H264Profile.BASELINE, H264Profile.MAIN, H264Profile.HIGH],
              levels: [H264Level.LEVEL3_1, H264Level.LEVEL3_2, H264Level.LEVEL4_0],
            },
            resolutions: recordingResolutions,
          },
          audio: {
            codecs: {
              samplerate: delegate.hap.AudioRecordingSamplerate.KHZ_32,
              type: delegate.hap.AudioRecordingCodecType.AAC_LC,
              audioChannels: 1,
            },
          },
        },
      };
    }

    delegate.controller = new camera.platform.api.hap.CameraController(options);

    return delegate;
  }

  private static async createStreamingOptions(delegate: TuyaStreamingDelegate): Promise<CameraStreamingOptions> {
    const hksv = delegate.camera.device.camera?.hksv?.enabled === true;

    const opusCodec = {
      type: AudioStreamingCodecType.OPUS,
      samplerate: [AudioStreamingSamplerate.KHZ_16, AudioStreamingSamplerate.KHZ_24],
    };
    const aacELDCodec = {
      type: AudioStreamingCodecType.AAC_ELD,
      samplerate: [AudioStreamingSamplerate.KHZ_16, AudioStreamingSamplerate.KHZ_24],
    };

    const streamingOptions: CameraStreamingOptions = {
      supportedCryptoSuites: [SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      video: {
        codec: {
          profiles: [H264Profile.BASELINE],
          levels: hksv ? [H264Level.LEVEL3_1, H264Level.LEVEL4_0] : [H264Level.LEVEL3_1],
        },
        resolutions: hksv ? [...recordingResolutions, [1280, 960, 30], [1024, 768, 30]] : resolutions,
      },
      audio: {
        twoWayAudio: false,
        codecs: [],
      },
    };

    streamingOptions.audio!.codecs.push(opusCodec);

    if (await isEncoderAvailable(defaultFfmpegPath, 'libfdk_aac')) {
      streamingOptions.audio!.codecs.push(aacELDCodec);
    } else {
      delegate.log.warn('ffmpeg libfdk_aac encoder not available. AAC-ELD audio streaming will not be supported.');
    }
    return streamingOptions;
  }

  shutdown() {
    this.disposed = true;
    for (const id of this.sessions.keys()) {
      this.stopStream(id);
    }
    this.recording?.shutdown();
  }

  stopStream(sessionId: string, error = new Error('Live stream cancelled')): void {
    const session = this.sessions.get(sessionId);

    if (session) {
      this.sessions.delete(sessionId);
      if (session.timeout) {
        clearTimeout(session.timeout);
      }

      try {
        session.socket?.close();
      } catch (error) {
        this.log.error(`Error occurred closing socket: ${error}`);
      }

      try {
        session.mainProcess?.stop();
      } catch (error) {
        this.log.error(`Error occurred terminating main FFmpeg process: ${error}`);
      }

      try {
        session.returnProcess?.stop();
      } catch (error) {
        this.log.error(`Error occurred terminating two-way FFmpeg process: ${error}`);
      }

      session.pending?.(error);
      this.log.info('Stopped video stream.');
    }
  }

  forceStopStream(sessionId: string) {
    this.controller.forceStopStreamingSession(sessionId);
  }

  async handleSnapshotRequest(
    request: SnapshotRequest,
    callback: SnapshotRequestCallback,
  ) {
    try {
      this.log.debug(`Snapshot requested: ${request.width} x ${request.height}`);

      const snapshot = await this.fetchSnapshot(request.width, request.height);

      this.log.debug('Sending snapshot');

      callback(undefined, snapshot);
    } catch (error) {
      callback(error as Error);
    }
  }

  async prepareStream(
    request: PrepareStreamRequest,
    callback: PrepareStreamCallback,
  ) {
    const id = request.sessionID;
    if (this.disposed || this.sessions.has(id)) {
      callback(new Error('Camera unavailable or session already exists'));
      return;
    }
    const session: LiveSession = { pending: callback };
    this.sessions.set(id, session);
    let videoIncomingPort: number[];
    let audioIncomingPort: number[];
    try {
      videoIncomingPort = await reservePorts({ count: 1 });
      if (this.sessions.get(id) !== session) {
        return;
      }
      audioIncomingPort = await reservePorts({ count: 1 });
    } catch (error) {
      if (this.sessions.get(id) === session) {
        this.stopStream(id, error as Error);
      }
      return;
    }
    if (this.sessions.get(id) !== session) {
      return;
    }
    const videoSSRC = this.hap.CameraController.generateSynchronisationSource();
    const audioSSRC = this.hap.CameraController.generateSynchronisationSource();

    const sessionInfo: SessionInfo = {
      address: request.targetAddress,
      addressVersion: request.addressVersion,

      audioCryptoSuite: request.audio.srtpCryptoSuite,
      audioPort: request.audio.port,
      audioSRTP: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]),
      audioSSRC: audioSSRC,
      audioIncomingPort: audioIncomingPort[0],

      videoCryptoSuite: request.video.srtpCryptoSuite,
      videoPort: request.video.port,
      videoSRTP: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
      videoSSRC: videoSSRC,
      videoIncomingPort: videoIncomingPort[0],
    };

    const response: PrepareStreamResponse = {
      video: {
        port: sessionInfo.videoIncomingPort,
        ssrc: videoSSRC,
        srtp_key: request.video.srtp_key,
        srtp_salt: request.video.srtp_salt,
      },
      audio: {
        port: sessionInfo.audioIncomingPort,
        ssrc: audioSSRC,
        srtp_key: request.audio.srtp_key,
        srtp_salt: request.audio.srtp_salt,
      },
    };

    session.info = sessionInfo;
    session.pending = undefined;
    callback(undefined, response);
  }

  async handleStreamRequest(
    request: StreamingRequest,
    callback: StreamRequestCallback,
  ) {
    switch (request.type) {
      case this.hap.StreamRequestTypes.START: {
        this.log.debug(`Start stream requested: ${request.video.width}x${request.video.height}, ${request.video.fps} fps, ${request.video.max_bit_rate} kbps`);

        const session = this.sessions.get(request.sessionID);
        if (!session?.info) {
          callback(new Error('No prepared stream for this session'));
          return;
        }
        const info = session.info;
        session.info = undefined;
        session.pending = callback;
        try {
          await this.startStream(request, session, info);
        } catch (error) {
          if (this.sessions.get(request.sessionID) === session) {
            this.stopStream(request.sessionID, error as Error);
          }
        }
        break;
      }

      case this.hap.StreamRequestTypes.RECONFIGURE: {
        this.log.debug(`Reconfigure stream requested: ${request.video.width}x${request.video.height}, ${request.video.fps} fps, ${request.video.max_bit_rate} kbps (Ignored)`);

        callback();
        break;
      }

      case this.hap.StreamRequestTypes.STOP: {
        this.log.debug('Stop stream requested');

        this.stopStream(request.sessionID);
        callback();
        break;
      }
    }
  }

  private getAudioEncodingArgs(requestedCodec: AudioStreamingCodecType): { codec: string; args: string[] } {
    if (requestedCodec === AudioStreamingCodecType.OPUS) {
      return {
        codec: 'libopus',
        args: ['-c:a', 'libopus', '-application', 'lowdelay', '-frame_duration', '20'],
      };
    }

    if (requestedCodec === AudioStreamingCodecType.AAC_ELD) {
      return {
        codec: 'libfdk_aac',
        args: ['-c:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags:a', '+global_header'],
      };
    }

    throw new Error(`Unsupported audio codec requested: ${requestedCodec}`);
  }

  private async getVideoSyncArgs(): Promise<string[]> {
    const supportsFpsMode = await isFfmpegOptionSupported(defaultFfmpegPath, 'fps_mode');

    if (supportsFpsMode) {
      this.log.debug('Using ffmpeg fps_mode for stream synchronization.');
      return ['-fps_mode', 'cfr'];
    }

    this.log.debug('ffmpeg fps_mode is not available. Falling back to vsync.');
    return ['-vsync', this.recording ? '1' : '0'];
  }

  private async startStream(request: StartStreamRequest, activeSession: LiveSession, sessionInfo: SessionInfo) {
    const current = () => this.sessions.get(request.sessionID) === activeSession;

    const vcodec = 'libx264';
    const mtu = request.video.mtu || 1316;

    const fps = request.video.fps;
    const videoBitrate = request.video.max_bit_rate;

    const rtspUrl = await this.camera.deviceManager.retrieveDeviceRTSP(this.camera.device);
    if (!current()) {
      return;
    }

    const ffmpegArgs: string[] = [
      '-hide_banner',
      // '-re',
      // '-fflags', '+genpts',
      // '-fflags', '+genpts+discardcorrupt+igndts',
      // '-fflags', 'nobuffer',
      // '-fflags', 'flush_packets',
      // '-rtbufsize', '1M',
      // '-avoid_negative_ts', 'make_zero',
      // '-async', '1',
      // '-vsync', '0',
      // '-max_delay', '0',
      // '-thread_queue_size', '1024',
      '-rtsp_transport', 'tcp',
      '-i', rtspUrl,
    ];

    if (this.log.debugMode) {
      ffmpegArgs.push('-loglevel', 'verbose');
      ffmpegArgs.push('-progress', 'pipe:1');
    }

    // Video Stream

    const videoSyncArgs = await this.getVideoSyncArgs();
    if (!current()) {
      return;
    }

    ffmpegArgs.push(
      '-map', '0:v:0',
      '-an',
      // '-fflags', '+genpts',
      // '-avoid_negative_ts', 'make_zero',
      '-profile:v', `${_H264Profile[request.video.profile].toLowerCase()}`,
      '-level:v', `${_H264Level[request.video.level].replace(/LEVEL(\d)_(\d)/, '$1.$2')}`,
      ...(this.recording ? ['-vf', videoFilter(request.video.width, request.video.height), '-r', String(fps)] : []),
      ...videoSyncArgs,
      '-c:v', vcodec,
      '-pix_fmt', 'yuv420p',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-payload_type', `${request.video.pt}`,
      '-ssrc', `${sessionInfo.videoSSRC}`,
      '-f', 'rtp',
      '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
      '-srtp_out_params', sessionInfo.videoSRTP.toString('base64'),
    );

    if (videoBitrate > 0) {
      ffmpegArgs.push('-b:v', `${videoBitrate*1000}`);
    }

    ffmpegArgs.push(`srtp://${sessionInfo.address}:${sessionInfo.videoPort}?rtcpport=${sessionInfo.videoPort}&pkt_size=${mtu}`);

    // Setting up audio

    this.log.info(`Audio codec requested: ${request.audio.codec}`);
    if (
      request.audio.codec === AudioStreamingCodecType.OPUS ||
            request.audio.codec === AudioStreamingCodecType.AAC_ELD
    ) {
      ffmpegArgs.push(
        '-map', '0:a:0',
        '-vn',
      );

      const audioEncodingArgs = this.getAudioEncodingArgs(request.audio.codec);
      ffmpegArgs.push(...audioEncodingArgs.args);

      ffmpegArgs.push(
        // '-thread_queue_size', '512',
        // '-max_delay', '0',
        // '-fflags', 'nobuffer',
        '-ar', `${request.audio.sample_rate*1000}`,
        '-b:a', `${request.audio.max_bit_rate*1000}`,
        '-ac', `${request.audio.channel}`,
        // '-af', 'aresample=async=1',
        '-af', 'aresample=async=1:min_hard_comp=0.100000:first_pts=0',
        // '-af', 'aresample=resampler=soxr',
        '-payload_type', `${request.audio.pt}`,
        '-ssrc', `${sessionInfo.audioSSRC}`,
        '-f', 'rtp',
        // '-cutoff', '12000',
        '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
        '-srtp_out_params', sessionInfo.audioSRTP.toString('base64'),
        `srtp://${sessionInfo.address}:${sessionInfo.audioPort}?rtcpport=${sessionInfo.audioPort}&pkt_size=188`,
      );
    } else {
      this.log.error(`Unsupported audio codec requested: ${request.audio.codec}`);
    }

    activeSession.socket = createSocket(sessionInfo.addressVersion === 'ipv6' ? 'udp6' : 'udp4');

    activeSession.socket.on('error', (err: Error) => {
      if (current()) {
        this.log.error('Socket error: ' + err.message);
        this.stopStream(request.sessionID, err);
      }
    });

    activeSession.socket.on('message', () => {
      if (!current()) {
        return;
      }
      if (activeSession.timeout) {
        clearTimeout(activeSession.timeout);
      }
      activeSession.timeout = setTimeout(() => {
        this.log.info('Device appears to be inactive. Stopping stream.');
        this.controller.forceStopStreamingSession(request.sessionID);
        this.stopStream(request.sessionID);
      }, request.video.rtcp_interval * 5 * 1000);
    });

    activeSession.socket.bind(sessionInfo.videoIncomingPort);

    activeSession.mainProcess = new FfmpegStreamingProcess(
      request.sessionID,
      defaultFfmpegPath,
      ffmpegArgs,
      this.log,
      {
        stopStream: id => current() && this.stopStream(id),
        forceStopStream: id => current() && this.forceStopStream(id),
      },
      error => {
        if (current()) {
          const callback = activeSession.pending;
          activeSession.pending = undefined;
          callback?.(error);
        }
      },
    );
  }

  private async fetchSnapshot(width: number, height: number): Promise<Buffer> {
    if (!this.camera.device.online) {
      this.log.debug('Device is currently offline.');
      throw new Error('Device is currently offline.');
    }

    // TODO: Check if there is a stream already running to fetch snapshot.

    const rtspUrl = await this.camera.deviceManager.retrieveDeviceRTSP(this.camera.device);
    const ffmpegArgs: string[] = [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', rtspUrl,
      // '-analyzeduration', '0',
      // '-probesize', '32',
      '-vframes:v', '1',
      '-vf', `scale=${width}:${height}`,
      // '-pix_fmt', 'yuvj422p',
      '-f', 'mjpeg',
      '-',
    ];
    // old version
    // const ffmpegArgs = [
    //   '-i', rtspUrl,
    //   '-frames:v', '1',
    //   '-hide_banner',
    //   '-loglevel',
    //   'error',
    //   '-f',
    //   'image2',
    //   '-',
    // ];

    return new Promise((resolve, reject) => {

      this.log.debug(`Running Snapshot command: ${defaultFfmpegPath} ${ffmpegArgs.map(value => JSON.stringify(value)).join(' ')}`);

      const ffmpeg = spawn(
        defaultFfmpegPath,
        ffmpegArgs.map(x => x.toString()),
        { env: process.env },
      );

      let errors: string[] = [];

      let snapshotBuffer = Buffer.alloc(0);

      ffmpeg.stdout.on('data', (data) => {
        snapshotBuffer = Buffer.concat([snapshotBuffer, data]);
      });

      ffmpeg.on('error', (error) => {
        this.log.error(`FFmpeg process creation failed: ${error.message} - Showing "offline" image instead.`);
        reject('Failed to fetch snapshot.');
      });

      ffmpeg.stderr.on('data', (data) => {
        errors = errors.slice(-5);
        errors.push(data.toString().replace(/(\r\n|\n|\r)/gm, ' '));
      });

      ffmpeg.on('close', () => {
        if (snapshotBuffer.length > 0) {
          resolve(snapshotBuffer);
        } else {
          this.log.error('Failed to fetch snapshot. Showing "offline" image instead.');

          if (errors.length > 0) {
            this.log.error(errors.join(' - '));
          }

          reject('Unable to fetch snapshot.');
        }
      });
    });
  }
}
