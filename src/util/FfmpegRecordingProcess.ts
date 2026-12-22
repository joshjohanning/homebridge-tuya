import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { Readable } from 'stream';
import type { CameraRecordingConfiguration } from 'homebridge';
import { defaultFfmpegPath } from '@homebridge/camera-utils';
import type { HKSVConfig } from '../config';

const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;

export class RecordingTimeout extends Error {}

// FFmpeg writes ordinary 32-bit boxes. A pipe read may split any header or payload.
export async function* mp4Segments(output: Readable): AsyncGenerator<Buffer> {
  const header = Buffer.alloc(8);
  let box = header;
  let offset = 0;
  let initialized = false;
  let parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of output) {
    let cursor = 0;
    while (cursor < chunk.length) {
      const copied = chunk.copy(box, offset, cursor);
      cursor += copied;
      offset += copied;
      if (offset < box.length) {
        continue;
      }
      if (box === header) {
        const size = header.readUInt32BE();
        bytes += size;
        if (size < 8 || bytes > MAX_SEGMENT_BYTES) {
          throw new Error('Invalid or oversized FFmpeg MP4 segment');
        }
        box = Buffer.allocUnsafe(size);
        header.copy(box);
        if (size > 8) {
          continue;
        }
      }
      const type = box.toString('ascii', 4, 8);
      if (type === 'mfra') {
        return;
      }
      const expected = initialized ? ['moof', 'mdat'] : ['ftyp', 'moov'];
      if (type !== expected[parts.length]) {
        throw new Error(`Expected MP4 ${expected[parts.length]} from FFmpeg`);
      }
      parts.push(box);
      box = header;
      offset = 0;
      if (parts.length === 2) {
        yield Buffer.concat(parts, bytes);
        initialized = true;
        bytes = 0;
        parts = [];
      }
    }
  }
  if (offset || parts.length) {
    throw new Error('Truncated FFmpeg MP4 segment');
  }
}

function videoArgs(configuration: CameraRecordingConfiguration): string[] {
  const { parameters, resolution: [width, height, fps] } = configuration.videoCodec;
  const fragment = configuration.mediaContainerConfiguration.fragmentLength;
  const interval = Math.min(fragment, parameters.iFrameInterval || fragment);
  const frames = Math.max(1, Math.floor(fps * interval / 1000));
  return [
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
    '-profile:v', ['baseline', 'main', 'high'][parameters.profile],
    '-level:v', ['3.1', '3.2', '4.0'][parameters.level],
    '-vf', `scale='min(iw,${width})':'min(ih,${height})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-b:v', `${parameters.bitRate}k`, '-maxrate', `${parameters.bitRate}k`, '-bufsize', `${parameters.bitRate * 2}k`,
    '-r', String(fps), '-g', String(frames), '-sc_threshold', '0',
  ];
}

// Without a selected output format this is the low-cost, video-copy prebuffer.
export function recordingArgs(source: string | undefined, audio: boolean, config: HKSVConfig,
  format?: CameraRecordingConfiguration): string[] {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
  if (source) {
    args.push('-rtsp_transport', 'tcp', '-i', source);
  } else {
    args.push('-f', 'mp4', '-i', 'pipe:0');
  }
  if (format && !audio) {
    // Keep the negotiated AAC track, but never map the camera microphone while muted.
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=32000:cl=mono', '-shortest');
  }
  args.push('-map', '0:v:0', ...(!format || config.copyVideo === true ? ['-c:v', 'copy'] : videoArgs(format)));
  if (audio || format) {
    args.push('-map', audio ? '0:a:0?' : '1:a:0', '-c:a', 'aac', '-profile:a', 'aac_low',
      '-ar', '32000', '-ac', '1', '-b:a', `${format?.audioCodec.bitrate ?? 64}k`);
  } else {
    args.push('-an');
  }
  args.push('-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1');
  return args;
}

export class FfmpegRecordingProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly watchdog: NodeJS.Timeout;
  private forceKill?: NodeJS.Timeout;
  private stopped = false;
  private failure?: Error;

  constructor(path: string | undefined, args: string[]) {
    this.child = spawn(path || defaultFfmpegPath, args);
    this.watchdog = setTimeout(() => this.stop(new RecordingTimeout('FFmpeg recording timed out')), 20000);
    this.watchdog.unref();
    this.child.stderr.resume(); // Diagnostics can contain the complete authenticated RTSP URL.
    this.child.stdin.on('error', () => this.stop(new Error('FFmpeg recording input closed')));
    this.child.once('error', (error: NodeJS.ErrnoException) => {
      this.stop(new Error(`Cannot run recording FFmpeg (${error.code})`));
    });
    this.child.once('close', (code, signal) => {
      if (!this.stopped) {
        this.stop(new Error(`Recording FFmpeg exited (${code ?? signal})`));
      }
      clearTimeout(this.forceKill);
    });
  }

  async *segments(): AsyncGenerator<Buffer> {
    try {
      for await (const data of mp4Segments(this.child.stdout)) {
        if (this.stopped) {
          break;
        }
        this.watchdog.refresh();
        yield data;
      }
      if (!this.stopped) {
        throw new Error('FFmpeg recording source ended unexpectedly');
      }
    } catch (error) {
      if (!this.stopped) {
        throw error;
      }
    } finally {
      this.stop();
    }
    if (this.failure) {
      throw this.failure;
    }
  }

  feed(data: Buffer) {
    if (!this.stopped) {
      if (this.child.stdin.writableLength + data.length > 32 * 1024 * 1024) {
        this.stop(new Error('FFmpeg recording input stalled'));
      } else {
        this.child.stdin.write(data);
      }
    }
  }

  stop(error?: Error) {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.failure = error;
    clearTimeout(this.watchdog);
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      this.forceKill = setTimeout(() => this.child.kill('SIGKILL'), 2000);
      this.forceKill.unref();
    }
  }
}
