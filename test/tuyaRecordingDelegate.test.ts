import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { PassThrough, Readable } from 'stream';
import { setImmediate } from 'timers/promises';
import * as hap from '@homebridge/hap-nodejs';
import { Characteristic, Service, HDSProtocolSpecificErrorReason as Reason } from '@homebridge/hap-nodejs';
import type { CameraController, CameraRecordingConfiguration } from 'homebridge';
import type { HKSVConfig } from '../src/config';
import { mp4Segments } from '../src/util/FfmpegRecordingProcess';
import { TuyaRecordingDelegate } from '../src/util/TuyaRecordingDelegate';
import { compatibleVideo, probeVideo, videoTime } from '../src/util/RecordingVideo';

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), spawn: jest.fn() }));
jest.mock('../src/util/RecordingVideo', () => ({ ...jest.requireActual('../src/util/RecordingVideo'), probeVideo: jest.fn() }));

const source = 'rtsp://127.0.0.1:18554/pet_feeder';
const format: CameraRecordingConfiguration = {
  prebufferLength: 4000, eventTriggerTypes: [1], mediaContainerConfiguration: { type: 0, fragmentLength: 4000 },
  videoCodec: { type: 0, resolution: [640, 360, 15], parameters: { profile: 1, level: 0, bitRate: 420, iFrameInterval: 2000 } },
  audioCodec: { type: 0, audioChannels: 1, samplerate: 3, bitrate: 32 },
};

function box(type: string, payload: string | Buffer = 'test') {
  const bytes = Buffer.concat([Buffer.from(`    ${type}`), Buffer.from(payload)]);
  bytes.writeUInt32BE(bytes.length);
  return bytes;
}

function fragment(ms: number, version = 1) {
  const clock = Buffer.alloc(version ? 12 : 8);
  clock[0] = version;
  if (version) {
    clock.writeBigUInt64BE(BigInt(ms * 90), 4);
  } else {
    clock.writeUInt32BE(ms * 90, 4);
  }
  const track = Buffer.alloc(8);
  track.writeUInt32BE(1, 4);
  const traf = box('traf', Buffer.concat([box('tfhd', track), box('tfdt', clock)]));
  return Buffer.concat([box('moof', Buffer.concat([box('mfhd'), traf])), box('mdat')]);
}

const init = Buffer.concat([box('ftyp'), box('moov')]);
const media = Buffer.concat([box('moof'), box('mdat')]);
const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

class FakeProcess extends EventEmitter {
  pid = 123;
  exitCode = null;
  signalCode = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = jest.fn();

  constructor(readonly path: string, readonly args: string[]) {
    super();
  }
}

let children: FakeProcess[];
let delegate: TuyaRecordingDelegate;

function prepare(config: HKSVConfig = {}, recordAudio = true) {
  delegate = new TuyaRecordingDelegate({ enabled: true, ffmpegPath: '/test/ffmpeg', ...config }, source, log, hap);
  const recordingManagementService = new Service.CameraRecordingManagement();
  const operatingModeService = new Service.CameraOperatingMode();
  operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, true);
  recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, recordAudio);
  const controller = { recordingManagement: { recordingManagementService, operatingModeService } } as CameraController;
  delegate.attach(controller);
  delegate.updateRecordingActive(true);
  expect(children).toHaveLength(0);
  delegate.updateRecordingConfiguration(format);
  return { recordingManagementService, operatingModeService };
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  children = [];
  jest.mocked(probeVideo).mockReset();
  (spawn as jest.Mock).mockImplementation((path, args) => {
    const child = new FakeProcess(path, args);
    children.push(child);
    return child;
  });
});

afterEach(() => {
  delegate?.shutdown();
  jest.useRealTimers();
});

test('handles split headers, coalesced boxes, malformed sizes and truncated payloads', async () => {
  const all = Buffer.concat([init, media, media]);
  const packets: Buffer[] = [];
  for await (const data of mp4Segments(Readable.from([all.subarray(0, 3), all.subarray(3, 10), all.subarray(10)]))) {
    packets.push(data);
  }
  expect(packets).toEqual([init, media, media]);
  for (const invalid of [Buffer.alloc(8, 255), Buffer.alloc(8), init.subarray(0, -1), media]) {
    await expect(mp4Segments(Readable.from(invalid)).next()).rejects.toThrow(/MP4/);
  }
});

test('passthrough requires matching H.264 metadata and a complete, bounded keyframe interval', () => {
  const video = { codec_name: 'h264', pix_fmt: 'yuv420p', width: 640, height: 360, profile: 'Main', level: 30, r_frame_rate: '15/1' };
  const packets = Array.from({ length: 31 }, (_, i) => ({ dts_time: String(i / 15), size: '3000', flags: i % 30 ? '___' : 'K__' }));
  expect(compatibleVideo({ streams: [video], packets }, format)).toBe(true);
  const untimed = { size: '3000', flags: 'K__' };
  expect(compatibleVideo({ streams: [video], packets: [untimed, ...packets] }, format)).toBe(true);
  expect(compatibleVideo({ streams: [video], packets: [untimed, ...packets.slice(1)] }, format)).toBe(false);
  for (const mismatch of [{ codec_name: 'hevc' }, { profile: 'High' }, { level: 40 }, { width: 1280 },
    { height: 720 }, { r_frame_rate: '30/1' }, { pix_fmt: 'yuv420p10le' }]) {
    expect(compatibleVideo({ streams: [{ ...video, ...mismatch }], packets }, format)).toBe(false);
  }
  for (const invalid of [packets.slice(0, 30), packets.map(p => ({ ...p, size: '5000' })),
    packets.map(p => ({ ...p, dts_time: String(Number(p.dts_time) * 2) })), [...packets, packets[0]]]) {
    expect(compatibleVideo({ streams: [video], packets: invalid }, format)).toBe(false);
  }
});

test('only verified video is copied; a mismatch or missing probe transcodes at the negotiated resolution', async () => {
  prepare({ copyVideo: true });
  jest.mocked(probeVideo).mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('ENOENT'));
  for (const [id, codec] of ['copy', 'libx264', 'libx264'].entries()) {
    const pending = delegate.handleRecordingStreamRequest(id).next();
    await setImmediate();
    const { args } = children[id];
    expect(args[args.indexOf('-c:v') + 1]).toBe(codec);
    if (codec === 'libx264') {
      expect(args[args.indexOf('-vf') + 1]).toMatch(/scale=640:360:.*pad=640:360:/);
    }
    delegate.closeRecordingStream(id);
    await pending;
  }
});

test('closing a probing session releases its slot without starting a late FFmpeg process', async () => {
  prepare({ copyVideo: true });
  let resolve!: (ok: boolean) => void;
  jest.mocked(probeVideo).mockImplementationOnce(() => new Promise(done => resolve = done));
  const pending = delegate.handleRecordingStreamRequest(1).next();
  await expect(delegate.handleRecordingStreamRequest(2).next()).rejects.toMatchObject({ reason: Reason.BUSY });
  delegate.closeRecordingStream(1);
  expect(jest.mocked(probeVideo).mock.calls[0][3].aborted).toBe(true);
  resolve(true);
  expect((await pending).done).toBe(true);
  expect(children).toHaveLength(0);
});

test('retry failed copy startup once, but never swap formats after delivering the MP4 header', async () => {
  prepare({ copyVideo: true });
  jest.mocked(probeVideo).mockResolvedValue(true);
  const pending = delegate.handleRecordingStreamRequest(1).next();
  await setImmediate();
  children[0].stdout.end();
  await setImmediate();
  expect(children[1].args).toContain('libx264');
  children[1].stdout.end();
  await expect(pending).rejects.toMatchObject({ reason: Reason.UNEXPECTED_FAILURE });
  const stream = delegate.handleRecordingStreamRequest(2);
  const header = stream.next();
  await setImmediate();
  children[2].stdout.write(init);
  await header;
  children[2].stdout.end();
  await expect(stream.next()).rejects.toMatchObject({ reason: Reason.UNEXPECTED_FAILURE });
  expect(children).toHaveLength(3);
});

test.each([[true, true], [true, false], [false, true], [false, false]])(
  'on-demand audio requires plugin (%s) AND Home (%s) permission', async (audio, permission) => {
    prepare({ audio }, permission);
    expect(children).toHaveLength(0);
    const stream = delegate.handleRecordingStreamRequest(7);
    const first = stream.next();
    const child = children[0];
    expect(child.path).toBe('/test/ffmpeg');
    expect(child.args).toEqual(expect.arrayContaining([source, 'tcp', 'libx264', '420k']));
    expect(child.args[child.args.indexOf('-g') + 1]).toBe('30');
    expect(child.args.includes('0:a:0?')).toBe(audio && permission);
    if (audio && permission) {
      expect(child.args).toEqual(expect.arrayContaining(['aac', '32000', '32k']));
    } else {
      expect(child.args).toContain('-an');
      expect(child.args).not.toContain('-c:a');
      expect(child.args).not.toContain('lavfi');
    }
    child.stdout.write(Buffer.concat([init, media]));
    await expect(first).resolves.toEqual({ done: false, value: { data: init, isLast: false } });
    await expect(stream.next()).resolves.toEqual({ done: false, value: { data: media, isLast: false } });
    delegate.acknowledgeStream(7);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect((await stream.next()).done).toBe(true);
  });

test('keeps the selected format during a recording, rejects overlap and applies changes on the next request', async () => {
  prepare({ audio: true });
  const pending = delegate.handleRecordingStreamRequest(1).next();
  delegate.updateRecordingConfiguration({ ...format, audioCodec: { ...format.audioCodec, bitrate: 48 } });
  await expect(delegate.handleRecordingStreamRequest(2).next()).rejects.toMatchObject({ reason: Reason.BUSY });
  delegate.closeRecordingStream(2);
  expect(children[0].kill).not.toHaveBeenCalled();
  delegate.closeRecordingStream(1);
  const next = delegate.handleRecordingStreamRequest(1).next();
  expect((await pending).done).toBe(true);
  expect(children[1].args).toContain('48k');
  delegate.updateRecordingConfiguration(undefined);
  await expect(next).rejects.toMatchObject({ reason: Reason.CANCELLED });
  await expect(delegate.handleRecordingStreamRequest(3).next()).rejects.toMatchObject({ reason: Reason.NOT_ALLOWED });
  expect(children).toHaveLength(2);
});

test('spawn failure, unavailable RTSP and stalled output release the session for the next request', async () => {
  prepare();
  const missing = delegate.handleRecordingStreamRequest(1).next();
  children[0].emit('error', Object.assign(new Error(), { code: 'ENOENT' }));
  await expect(missing).rejects.toMatchObject({ reason: Reason.UNEXPECTED_FAILURE });
  expect(log.warn).toHaveBeenCalledWith('HKSV recording failed:', expect.stringContaining('ENOENT'));
  const offline = delegate.handleRecordingStreamRequest(2).next();
  children[1].stdout.end();
  await expect(offline).rejects.toMatchObject({ reason: Reason.UNEXPECTED_FAILURE });
  const timeout = delegate.handleRecordingStreamRequest(3).next();
  jest.advanceTimersByTime(20000);
  await expect(timeout).rejects.toMatchObject({ reason: Reason.TIMEOUT });
  expect(log.warn).toHaveBeenCalledWith('HKSV recording failed:', expect.stringContaining('timed out'));
  jest.advanceTimersByTime(2000);
  expect(children[2].kill).toHaveBeenCalledWith('SIGKILL');
  const abort = new AbortController();
  const recovered = delegate.handleRecordingStreamRequest(4, abort.signal);
  const ready = recovered.next();
  children[3].stdout.write(init);
  expect((await ready).value.data).toEqual(init);
  const waiting = recovered.next();
  abort.abort();
  expect((await waiting).done).toBe(true);
  expect(children[3].kill).toHaveBeenCalledWith('SIGTERM');
});

test('revoking audio cancels a pending recording and the next stream cannot use the microphone', async () => {
  const { recordingManagementService } = prepare({ audio: true });
  const pending = delegate.handleRecordingStreamRequest(1).next();
  recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, false);
  await expect(pending).rejects.toMatchObject({ reason: Reason.CANCELLED });
  expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
  children[0].emit('close', 0);
  jest.advanceTimersByTime(2000);
  expect(children[0].kill).toHaveBeenCalledTimes(1);
  const muted = delegate.handleRecordingStreamRequest(2).next();
  expect(children[1].args).not.toContain('0:a:0?');
  delegate.shutdown();
  await expect(muted).rejects.toMatchObject({ reason: Reason.CANCELLED });
});

test('prebuffer replays recent fragments and forwards new media over stdin without opening a second RTSP connection', async () => {
  jest.mocked(probeVideo).mockResolvedValueOnce(true);
  const { recordingManagementService, operatingModeService } = prepare({ prebuffer: true, audio: true, copyVideo: true });
  const buffer = children[0];
  expect(buffer.args).toEqual(expect.arrayContaining(['0:a:0?', 'aac', '32k']));
  const recent = fragment(5000);
  const previous = fragment(3000);
  buffer.stdout.write(Buffer.concat([init, fragment(1000), previous, recent]));
  await setImmediate();
  const pending = delegate.handleRecordingStreamRequest(1).next();
  await setImmediate();
  expect(probeVideo).toHaveBeenCalledWith([init, previous, recent], '/test/ffmpeg', format, expect.anything());
  const recording = children[1];
  recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, true);
  operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, true);
  expect(recording.kill).not.toHaveBeenCalled();
  expect(children).toHaveLength(2);
  expect(recording.args).not.toContain(source);
  expect(recording.args).toContain('pipe:0');
  expect(recording.args[recording.args.indexOf('-c:v') + 1]).toBe('copy');
  expect(recording.args[recording.args.indexOf('-c:a') + 1]).toBe('copy');
  expect(recording.stdin.read()).toEqual(Buffer.concat([init, previous, recent]));
  buffer.stdout.write(fragment(7000));
  await setImmediate();
  expect(recording.stdin.read()).toEqual(fragment(7000));
  delegate.closeRecordingStream(1);
  expect((await pending).done).toBe(true);
  expect(buffer.kill).not.toHaveBeenCalled();
  recordingManagementService.updateCharacteristic(Characteristic.RecordingAudioActive, false);
  expect(buffer.kill).toHaveBeenCalledWith('SIGTERM');
  expect(children[2].args).toContain('-an');
  operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false);
  expect(children[2].kill).toHaveBeenCalledWith('SIGTERM');
  operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, true);
  delegate.updateRecordingActive(false);
  expect(children[3].kill).toHaveBeenCalledWith('SIGTERM');
  expect(children).toHaveLength(4);
});

test('reconnects a lost prebuffer, with on-demand fallback during backoff and no restart after shutdown', async () => {
  prepare({ prebuffer: true });
  children[0].stdout.end();
  await setImmediate();
  const stream = delegate.handleRecordingStreamRequest(1).next();
  expect(children[1].args).toContain(source);
  delegate.closeRecordingStream(1);
  await stream;
  jest.advanceTimersByTime(5000);
  expect(children).toHaveLength(3);
  children[2].stdout.end();
  await setImmediate();
  delegate.shutdown();
  jest.advanceTimersByTime(60000);
  expect(children).toHaveLength(3);
});

test.each(['empty', 'header only', 'stale'])('%s prebuffer falls back to direct input and restarts after recording', async state => {
  prepare({ prebuffer: true });
  if (state !== 'empty') {
    children[0].stdout.write(init);
  }
  if (state === 'stale') {
    children[0].stdout.write(fragment(0));
    await setImmediate();
    jest.advanceTimersByTime(4001);
  }
  await setImmediate();
  const pending = delegate.handleRecordingStreamRequest(1).next();
  expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
  expect(children[1].args).toContain(source);
  delegate.closeRecordingStream(1);
  await pending;
  expect(children[2].args).toContain(source);
});

test('prebuffer handles both tfdt versions, drops discontinuous video and retries from a clean header', async () => {
  expect(videoTime(fragment(1000, 0))).toBe(1000);
  expect(videoTime(fragment(60000000))).toBe(60000000);
  expect(() => videoTime(media)).toThrow(/MP4/);
  prepare({ prebuffer: true });
  children[0].stdout.write(Buffer.concat([init, fragment(1000), fragment(0)]));
  await setImmediate();
  expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
  jest.advanceTimersByTime(5000);
  children[1].stdout.write(Buffer.concat([init, fragment(0)]));
  await setImmediate();
  const pending = delegate.handleRecordingStreamRequest(1).next();
  expect(children[2].stdin.read()).toEqual(Buffer.concat([init, fragment(0)]));
  children[1].stdout.end();
  await expect(pending).rejects.toMatchObject({ reason: Reason.UNEXPECTED_FAILURE });
});

test('a new AAC bitrate replaces the prebuffer only after the active clip ends', async () => {
  prepare({ audio: true, prebuffer: true });
  children[0].stdout.write(Buffer.concat([init, fragment(0)]));
  await setImmediate();
  const pending = delegate.handleRecordingStreamRequest(1).next();
  delegate.updateRecordingConfiguration({ ...format, audioCodec: { ...format.audioCodec, bitrate: 48 } });
  expect(children[0].kill).not.toHaveBeenCalled();
  delegate.closeRecordingStream(1);
  await pending;
  expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
  expect(children[2].args).toContain('48k');
});
