import { TuyaDeviceStatus } from '../device/TuyaDevice';
import type { TuyaPlatformConfig } from '../config';
import { TuyaStreamingDelegate } from '../util/TuyaStreamDelegate';
import { uuidFromSeed } from '../util/util';
import BaseAccessory from './BaseAccessory';
import { configureLight } from './characteristic/Light';
import { configureOn } from './characteristic/On';
import { configureProgrammableSwitchEvent, onProgrammableSwitchEvent } from './characteristic/ProgrammableSwitchEvent';

const SCHEMA_CODE = {
  MOTION_ON: ['motion_switch'],
  MOTION_DETECT: ['movement_detect_pic'],
  // Indicates that this is possibly a doorbell
  DOORBELL: ['doorbell_ring_exist'],
  // Notifies when a doorbell ring occurs.
  DOORBELL_RING: ['doorbell_pic'],
  // Notifies when a doorbell ring occurs.
  ALARM_MESSAGE: ['alarm_message'],
  LIGHT_ON: ['floodlight_switch'],
  LIGHT_BRIGHT: ['floodlight_lightness'],
};

export default class CameraAccessory extends BaseAccessory {

  private stream: TuyaStreamingDelegate | undefined;
  private disposed = false;
  private configuring = false;

  requiredSchema() {
    return [];
  }

  configureServices() {
    this.configureDoorbell();
    this.configureMotion();
    this.configureCamera().catch(error => this.log.error('Camera configuration failed:', error.message));
    this.configureFloodLight();
  }

  configureMotion() {
    const onSchema = this.getSchema(...SCHEMA_CODE.MOTION_ON);
    if (onSchema) {
      const onService = this.accessory.getService(onSchema.code)
        || this.accessory.addService(this.Service.Switch, onSchema.code, onSchema.code);

      configureOn(this, onService, onSchema);
    }

    this.getMotionService().setCharacteristic(this.Characteristic.MotionDetected, false);
  }

  configureDoorbell() {
    // Check to see if it is indeed a doorbell.
    if (!this.getSchema(...SCHEMA_CODE.DOORBELL)) {
      return;
    }

    const schema = this.getSchema(...SCHEMA_CODE.DOORBELL_RING, ...SCHEMA_CODE.ALARM_MESSAGE);
    if (!schema) {
      return;
    }

    configureProgrammableSwitchEvent(this, this.getDoorbellService(), schema);
  }

  async configureCamera() {
    if (this.stream || this.configuring || this.disposed || this.device.isVirtualDevice()) {
      return;
    }

    const { cameras } = this.platform.config as TuyaPlatformConfig;
    for (const camera of cameras ?? []) {
      if ((camera.deviceId ?? (camera.rtspUrl && uuidFromSeed(camera.rtspUrl))) !== this.device.id) {
        continue;
      }
      if (camera.hksv?.enabled === true && (!/^rtsp:\/\//i.test(camera.rtspUrl) || !URL.canParse(camera.rtspUrl)
        || !new URL(camera.rtspUrl).hostname)) {
        this.log.warn('HKSV disabled: configure a valid rtsp:// camera URL.');
        continue;
      }
      this.log.info('Using configured RTSP source.');
      this.device.camera = camera;
    }

    this.configuring = true;
    try {
      const stream = await TuyaStreamingDelegate.create(this);
      if (!this.disposed) {
        this.accessory.configureController(stream.controller);
        this.stream = stream;
        if (stream.recording) {
          stream.recording.attach(stream.controller);
          const mode = stream.controller.recordingManagement!.operatingModeService;
          this.getMotionService().getCharacteristic(this.Characteristic.StatusActive)
            .onGet(() => this.device.online && !!mode.getCharacteristic(this.Characteristic.HomeKitCameraActive).value);
        }
      }
    } finally {
      this.configuring = false;
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.stream?.recording?.shutdown();
  }

  configureFloodLight() {
    if (!this.getSchema(...SCHEMA_CODE.LIGHT_ON)) {
      return;
    }

    configureLight(
      this,
      this.getLightService(),
      this.getSchema(...SCHEMA_CODE.LIGHT_ON),
      this.getSchema(...SCHEMA_CODE.LIGHT_BRIGHT),
      undefined,
      undefined,
      undefined,
    );
  }

  getLightService() {
    return this.accessory.getService(this.Service.Lightbulb)
      || this.accessory.addService(this.Service.Lightbulb, this.accessory.displayName + ' Floodlight');
  }

  getDoorbellService() {
    return this.accessory.getService(this.Service.Doorbell)
      || this.accessory.addService(this.Service.Doorbell);
  }

  getMotionService() {
    return this.accessory.getService(this.Service.MotionSensor)
      || this.accessory.addService(this.Service.MotionSensor, this.accessory.displayName + ' Motion Detect');
  }

  async onDeviceStatusUpdate(status: TuyaDeviceStatus[]) {
    super.onDeviceStatusUpdate(status);

    const doorbellRingSchema = this.getSchema(...SCHEMA_CODE.DOORBELL_RING);
    const alarmMessageSchema = this.getSchema(...SCHEMA_CODE.ALARM_MESSAGE);
    if (this.getSchema(...SCHEMA_CODE.DOORBELL) && (doorbellRingSchema || alarmMessageSchema)) {
      const doorbellRingStatus = doorbellRingSchema && status.find(_status => _status.code === doorbellRingSchema.code);
      const alarmMessageStatus = alarmMessageSchema && status.find(_status => _status.code === alarmMessageSchema.code);
      if (doorbellRingStatus && (doorbellRingStatus.value as string).length > 1) { // Compared with '1' in order to filter value '$'
        onProgrammableSwitchEvent(this, this.getDoorbellService(), doorbellRingStatus);
      } else if (alarmMessageStatus && (alarmMessageStatus.value as string).length > 1) {
        onProgrammableSwitchEvent(this, this.getDoorbellService(), alarmMessageStatus);
      }
    }

    const motionSchema = this.getSchema(...SCHEMA_CODE.MOTION_DETECT);
    if (motionSchema) {
      const motionStatus = status.find(_status => _status.code === motionSchema.code);
      motionStatus && this.onMotionDetected(motionStatus);
    }
  }

  private timer?: NodeJS.Timeout;
  onMotionDetected(status: TuyaDeviceStatus) {
    if (!this.intialized) {
      return;
    }

    const data = Buffer.from(status.value as string, 'base64').toString('binary');
    if (data.length === 0) {
      return;
    }

    this.log.info('Motion event:', data);
    const characteristic = this.getMotionService().getCharacteristic(this.Characteristic.MotionDetected);
    characteristic.updateValue(true);

    this.timer && clearTimeout(this.timer);
    this.timer = setTimeout(() => characteristic.updateValue(false), 30 * 1000);
  }

}
