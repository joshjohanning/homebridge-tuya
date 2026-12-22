import { execFile } from 'child_process';
import { dirname, join } from 'path';
import type { CameraRecordingConfiguration } from 'homebridge';

type VideoPacket = { dts_time?: string; size: string; flags: string };
interface ProbeResult {
  streams: {
    codec_name: string;
    profile: string;
    level: number;
    width: number;
    height: number;
    pix_fmt: string;
    r_frame_rate: string;
  }[];
  packets: VideoPacket[];
}

function keyframeLimit(format: CameraRecordingConfiguration) {
  const fragment = format.mediaContainerConfiguration.fragmentLength;
  return Math.min(fragment, format.videoCodec.parameters.iFrameInterval || fragment);
}

// RTSP often omits bit_rate. Measure the video packets, including at least one complete GOP.
export function compatibleVideo({ streams, packets }: ProbeResult, format: CameraRecordingConfiguration): boolean {
  const [video] = streams;
  const { parameters, resolution: [width, height, fps] } = format.videoCodec;
  const [numerator, denominator] = video?.r_frame_rate?.split('/').map(Number) ?? [];
  const profiles = [['Constrained Baseline', 'Baseline'], ['Main'], ['High']];
  if (video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || !profiles[parameters.profile]?.includes(video.profile)
    || !(video.level > 0 && video.level <= [31, 32, 40][parameters.level])
    || video.width !== width || video.height !== height || numerator / denominator !== fps || !packets?.length) {
    return false;
  }
  let previous: number | undefined;
  let keyframe: number | undefined;
  let bytes = 0;
  let complete = false;
  for (const packet of packets) {
    // RTSP can start mid-GOP or omit the first packet's DTS. Only measure from a timed keyframe.
    if (keyframe === undefined && (packet.dts_time === undefined || !packet.flags?.includes('K'))) {
      continue;
    }
    const time = Number(packet.dts_time) * 1000;
    if (!Number.isFinite(time) || !(Number(packet.size) > 0) || typeof packet.flags !== 'string') {
      return false;
    }
    // Reject gaps and variable cadence even if the reported nominal frame rate matches.
    if (previous !== undefined && Math.abs(time - previous - 1000 / fps) > 2) {
      return false;
    }
    previous = time;
    if (keyframe !== undefined && time - keyframe > keyframeLimit(format) + 0.01) {
      return false;
    }
    if (packet.flags.includes('K')) {
      if (keyframe !== undefined) {
        if (bytes * 8 > parameters.bitRate * (time - keyframe)) {
          return false;
        }
        complete = true;
      }
      keyframe = time;
      bytes = 0;
    }
    bytes += Number(packet.size);
  }
  return complete;
}

export function probeVideo(source: string | Buffer[], path: string | undefined, format: CameraRecordingConfiguration,
  signal: AbortSignal): Promise<boolean> {
  const input = typeof source === 'string'
    ? ['-rtsp_transport', 'tcp', '-allowed_media_types', 'video', '-analyzeduration', '2000000',
      '-read_intervals', `%+${keyframeLimit(format) / 1000 + 0.25}`, source]
    : ['-f', 'mp4', 'pipe:0'];
  const args = ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,profile,level,width,height,pix_fmt,r_frame_rate:packet=dts_time,size,flags', '-of', 'json', ...input];
  const executable = path ? join(dirname(path), 'ffprobe') : 'ffprobe';
  return new Promise((resolve, reject) => {
    const probe = execFile(executable, args, { signal, timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) {
        // Do not surface stderr or the command: either may contain the full RTSP URL.
        reject(new Error(`ffprobe failed (${error.code ?? error.signal})`));
        return;
      }
      try {
        resolve(compatibleVideo(JSON.parse(stdout), format));
      } catch {
        reject(new Error('Invalid ffprobe output'));
      }
    });
    if (typeof source !== 'string') {
      probe.stdin?.on('error', () => reject(new Error('Could not feed ffprobe')));
      for (const part of source) {
        probe.stdin?.write(part);
      }
      probe.stdin?.end();
    }
  });
}

// FFmpeg maps video first, with a fixed 90 kHz track clock. Only traverse box boundaries,
// never search compressed media for a byte pattern that happens to look like a timestamp.
function boxPayload(data: Buffer, type: string) {
  for (let offset = 0; offset + 8 <= data.length;) {
    const size = data.readUInt32BE(offset);
    if (size < 8 || offset + size > data.length) {
      break;
    }
    if (data.toString('ascii', offset + 4, offset + 8) === type) {
      return data.subarray(offset + 8, offset + size);
    }
    offset += size;
  }
  throw new Error(`Missing or invalid MP4 ${type}`);
}

export function videoTime(data: Buffer): number {
  const track = boxPayload(boxPayload(data, 'moof'), 'traf');
  const time = boxPayload(track, 'tfdt');
  if (boxPayload(track, 'tfhd').readUInt32BE(4) !== 1 || (time[0] !== 0 && time[0] !== 1)) {
    throw new Error('Invalid MP4 video clock');
  }
  return (time[0] === 1 ? Number(time.readBigUInt64BE(4)) : time.readUInt32BE(4)) / 90;
}
