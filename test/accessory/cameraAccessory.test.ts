import * as hap from '@homebridge/hap-nodejs';
import type { PlatformAccessory } from 'homebridge';
import CameraAccessory from '../../src/accessory/CameraAccessory';
import type { RTSPCameraConfig } from '../../src/config';
import TuyaOpenAPI from '../../src/core/TuyaOpenAPI';
import TuyaDevice, { TuyaDeviceSchemaMode, TuyaDeviceSchemaType } from '../../src/device/TuyaDevice';
import TuyaDeviceManager from '../../src/device/TuyaDeviceManager';
import type { TuyaPlatform } from '../../src/platform';
import { initLogger } from '../../src/util/Logger';
import { TuyaStreamingDelegate } from '../../src/util/TuyaStreamDelegate';

jest.mock('../../src/util/FfmpegStreamingProcess', () => ({ isEncoderAvailable: async () => false }));

const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const id = 'test-feeder';
const rtspUrl = 'rtsp://127.0.0.1:18554/pet_feeder';
const enabled = { deviceId: id, rtspUrl, hksv: { enabled: true } };
const { Accessory, Service, Characteristic } = hap;

async function camera(config?: RTSPCameraConfig, cached?: hap.Accessory) {
  const codes = ['movement_detect_pic', 'doorbell_ring_exist', 'doorbell_pic', 'floodlight_switch'];
  const device = new TuyaDevice({
    id, name: 'Feeder', uuid: id, product_id: 'camera', online: true, category: 'sp',
    schema: codes.map(code => ({
      code, type: TuyaDeviceSchemaType.String, mode: TuyaDeviceSchemaMode.READ_ONLY, property: {},
    })),
    status: codes.map(code => ({ code, value: '' })),
  });
  const accessory = cached ? Accessory.deserialize(Accessory.serialize(cached)) : new Accessory('Feeder', hap.uuid.generate(id));
  const wrapper = {
    context: { deviceID: id }, displayName: accessory.displayName, services: accessory.services,
    getService: accessory.getService.bind(accessory), addService: accessory.addService.bind(accessory),
    configureController: accessory.configureController.bind(accessory),
  } as Partial<PlatformAccessory>;
  const deviceManager = new TuyaDeviceManager(new TuyaOpenAPI('https://example.invalid', '', ''));
  deviceManager.devices.push(device);
  const retrieveDeviceRTSP = jest.spyOn(deviceManager, 'retrieveDeviceRTSP');
  const api: Partial<TuyaPlatform['api']> = { hap };
  const platform: Partial<TuyaPlatform> = {
    api: api as TuyaPlatform['api'], options: {} as TuyaPlatform['options'],
    config: { platform: 'TuyaPlatform', cameras: config && [config] },
    deviceManager,
    getDeviceSchemaConfig: jest.fn(), getDeviceConfig: jest.fn(),
  };
  const handler = new CameraAccessory(platform as TuyaPlatform, wrapper as PlatformAccessory);
  const create = jest.spyOn(TuyaStreamingDelegate, 'create');
  handler.configureServices();
  handler.configureStatusActive();
  handler.intialized = true;
  deviceManager.on(TuyaDeviceManager.Events.DEVICE_STATUS_UPDATE, (_, status) => handler.onDeviceStatusUpdate(status));
  const stream: TuyaStreamingDelegate = await create.mock.results[0].value;
  create.mockRestore();
  return { handler, accessory, stream, retrieveDeviceRTSP };
}

beforeEach(() => {
  initLogger(log);
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test.each([undefined, { deviceId: id, rtspUrl }, { ...enabled, hksv: { enabled: false } },
  { ...enabled, deviceId: 'other' }, { ...enabled, rtspUrl: '' }, { ...enabled, rtspUrl: 'not a URL' }])(
  'keeps live streaming and motion without an enabled matching RTSP source: %j', async config => {
    const { accessory, stream, retrieveDeviceRTSP } = await camera(config);
    expect(stream.controller.recordingManagement).toBeUndefined();
    expect(retrieveDeviceRTSP).not.toHaveBeenCalled();
    expect(accessory.getService(Service.CameraRTPStreamManagement)).toBeDefined();
    expect(accessory.getService(Service.MotionSensor)).toBeDefined();
  });

test('the existing Tuya motion service is the only recording trigger and resets after the last event', async () => {
  const { accessory, handler, stream, retrieveDeviceRTSP } = await camera(enabled);
  const motion = handler.getMotionService();
  const detected = motion.getCharacteristic(Characteristic.MotionDetected);
  expect(stream.controller.motionService).toBe(motion);
  expect(stream.controller.recordingManagement?.recordingManagementService.linkedServices).toContain(motion);
  expect(retrieveDeviceRTSP).toHaveBeenCalledWith(handler.device);
  expect(accessory.services.filter(service => service.UUID === Service.MotionSensor.UUID)).toEqual([motion]);
  expect(accessory.getService(Service.Switch)).toBeUndefined();
  expect(detected.value).toBe(false);
  const event = [{ code: 'movement_detect_pic', value: Buffer.from('picture').toString('base64') }];
  await handler.deviceManager.onMQTTMessage('test', 4, { devId: id, status: event });
  expect(detected.value).toBe(true);
  jest.advanceTimersByTime(20000);
  await handler.onDeviceStatusUpdate(event);
  jest.advanceTimersByTime(29999);
  expect(detected.value).toBe(true);
  jest.advanceTimersByTime(1);
  expect(detected.value).toBe(false);
  stream.controller.recordingManagement!.operatingModeService.updateCharacteristic(Characteristic.HomeKitCameraActive, false);
  await handler.updateAllValues();
  expect(motion.getCharacteristic(Characteristic.StatusActive).value).toBe(false);
  handler.dispose();
});

test('HAP restores a cached camera across opt-in, restart and opt-out without duplicating services', async () => {
  let { accessory } = await camera();
  const uuid = accessory.UUID;
  for (const config of [enabled, enabled, undefined]) {
    const restored = await camera(config, accessory);
    accessory = restored.accessory;
    expect(accessory.UUID).toBe(uuid);
    for (const service of [Service.MotionSensor, Service.Doorbell, Service.Lightbulb, Service.CameraRTPStreamManagement]) {
      expect(accessory.services.filter(item => item.UUID === service.UUID)).toHaveLength(1);
    }
    for (const service of [Service.CameraRecordingManagement, Service.CameraOperatingMode, Service.DataStreamTransportManagement]) {
      expect(accessory.services.filter(item => item.UUID === service.UUID)).toHaveLength(config ? 1 : 0);
    }
    if (config) {
      expect(restored.stream.controller.motionService).toBe(accessory.getService(Service.MotionSensor));
    }
    restored.handler.dispose();
  }
});
