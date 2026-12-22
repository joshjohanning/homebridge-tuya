# Advanced Options

**During the beta version, the options are unstable, may get changed during updates.**

The main function of `deviceOverrides` is to convert "non-standard schema" to "standard schema", making the device compatible with this plugin.

Before configuring, you may need to:
- Have basic programming skills in JavaScript (Only used in `onGet`/`onSet` handlers).
- Understand the concept of device schema (also known as Data Type): [Tuya IoT Development Platform > Cloud Development > Standard Instruction Set > Data Type](https://developer.tuya.com/en/docs/iot/datatypedescription?id=K9i5ql2jo7j1k)
- Read the documentation of your device product in [SUPPORTED_DEVICES.md](./SUPPORTED_DEVICES.md).
- Obtain device info json from `/path/to/persist/TuyaDeviceList.xxx.json` (the full path can be found from logs).
- Locate any "incorrect schema" in your device info json, and convert it to the "correct schema".


### Configuration

`options.deviceOverrides` is an **optional** array of device overriding config objects, which is used for converting "non-standard schema" to "standard schema", making the device compatible with this plugin. The structure of each element in the array is described as follows:

- `id` - **required**: Device ID, Product ID, Scene ID, or `global`.
- `category` - **optional**: Device category code. See [SUPPORTED_DEVICES.md](./SUPPORTED_DEVICES.md). Also you can use `hidden` to hide the device, product, or scene. **⚠️Overriding this property may lead to unexpected behaviors and exceptions, so please remove the accessory cache after making changes.**
- `unbridged` - **optional**: Unbridge accessories. Defaults to `false`.
- `adaptiveLighting` - **optional**: Adaptive Lighting. Defaults to `false`. Not all light device support this feature, please use it on demand.
- `addExtraFeaturesAutomatically` - **optional**: Automatically expose supported read/write datapoints that are not used by the standard accessory as extra HomeKit services. Boolean datapoints are exposed as switches, Enum datapoints as switches for their available values, and Integer datapoints as sliders. Defaults to `false`.
- `garageDoorUseContactSensorForState` - **optional**: For garage door controllers. When `true`, `CurrentDoorState` and `TargetDoorState` reads use `doorcontact_state` only, while set commands still use `switch_1`. Defaults to `false`.
- `schema` - **optional**: An array of schema overriding config objects, used for describing datapoint (DP). When your device has non-standard DP, you need to transform them manually with configuration. Each element in the schema array is described as follows:
  - `code` - **required**: DP code.
  - `newCode` - **optional**: New DP code.
  - `type` - **optional**: New DP type. One of `Boolean`, `Integer`, `Enum`, `String`, `Json`, or `Raw`.
  - `property` - **optional**: New DP property object. For `Integer` type, the object should contain `min`, `max`, `scale`, and `step`. For `Enum` type, the object should contain `range`. For more information, see `TuyaDeviceSchemaProperty` in [TuyaDevice.ts](./src/device/TuyaDevice.ts).
  - `onGet` - **optional**: A one-line JavaScript code to convert the old value to the new value. The function is called with two arguments: `device` and `value`.
  - `onSet` - **optional**: A one-line JavaScript code to convert the new value to the old value. The function is called with two arguments: `device` and `value`. Returning `undefined` means to skip sending the command.
  - `hidden` - **optional**: Hide the schema. Defaults to `false`.


## HomeKit Secure Video

HKSV is **off by default**. It requires an existing Tuya camera (`sp`) with working
`movement_detect_pic` events, a stable RTSP source, FFmpeg, an Apple home hub and
an iCloud+ plan with available camera capacity. Tuya cloud MQTT still supplies motion;
go2rtc can handle camera authentication and video connectivity.

In the Homebridge plugin settings, open **RTSP Camera**, edit the camera (or add it
once), and enable **HomeKit Secure Video**. Use the exact Tuya **Device ID**, not
a product ID, name or URL. An unmatched HKSV entry is skipped rather than creating a
second camera without native events. Keep any existing category override that makes
the device a camera. Do not change the bridge mode or clear the accessory cache.

Merge this into the Tuya platform object alongside `options`, **not** inside
`deviceOverrides`. The existing `rtspUrl` supplies live view, snapshots and recordings.
Use `127.0.0.1` only when go2rtc and Homebridge share the same network namespace.

```json
{
  "platform": "TuyaPlatform",
  "cameras": [
    {
      "deviceId": "YOUR_TUYA_DEVICE_ID",
      "rtspUrl": "rtsp://127.0.0.1:18554/pet_feeder",
      "hksv": {
        "enabled": true,
        "audio": true,
        "prebuffer": false,
        "copyVideo": false,
        "ffmpegPath": "/usr/bin/ffmpeg"
      }
    }
  ]
}
```

| `cameras[].hksv` option | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Adds recording to the existing camera controller. Restart Homebridge after changing the plugin config. |
| `audio` | `false` | Allows microphone audio only if **Record Audio** is also on in Apple Home. Live audio is independent. |
| `prebuffer` | `false` | Off opens RTSP only when Home requests a clip. On keeps one recording input open while recording is active and configured. |
| `copyVideo` | `false` | Prefer H.264 passthrough after a successful `ffprobe` check. May reduce CPU at the cost of startup latency. |
| `ffmpegPath` | Camera Utils default | Optional executable path, not a command line. Only affects recording and prebuffering. For passthrough, install `ffprobe` beside the configured executable, or on `PATH` when unset. |

### Recording behavior and limitations

The controller links the existing motion service to its recording service. Tuya
updates that sensor and resets it 30 seconds after the latest event. The home hub
decides whether to request a recording and when to end it. There is no trigger
switch, secondary sensor or automation. Existing doorbell and floodlight controls
remain separate. A camera streaming disable option would need to take precedence
over HKSV because both depend on the same controller; this feature does not add one.

FFmpeg uses RTSP over TCP and sends fragmented MP4 through pipes. The camera
offers 640x360 and 640x480 at 15 and 30 fps alongside the 720p and 1080p modes
required for legacy HAP recording. These are **output** formats, not claims
about the camera sensor. HomeKit chooses the mode. A 640x360 source stays at
640x360 when that mode is selected. If Home requests a larger frame, FFmpeg
scales to the negotiated size and pads differing aspect ratios rather than
stretching the image. This costs CPU and cannot add detail. The default
`libx264` encoder also sets the selected frame rate, bitrate and keyframe interval.

With `copyVideo` enabled, `ffprobe` checks H.264 profile, level, pixel format,
dimensions, frame rate, packet timing, bitrate and keyframe spacing. It needs
two timed keyframes. A warm buffer supplies the sample without a second camera
connection. Otherwise the probe opens a short RTSP session before FFmpeg starts
(six-second timeout). This can miss initial motion. Missing `ffprobe`, uncertain
results and mismatches fall back to encoding. A copy startup failure can retry
once with `libx264` before the MP4 header is sent. A sample cannot guarantee
the source stays compatible; if clips fail, turn copying off. This option does
not change live video encoding.

When both audio settings allow it, FFmpeg converts PCM mu-law and other supported
sources to mono AAC-LC at 32 kHz, independent of live audio. Muted recordings
and sources without an audio stream produce **video only**, not a silent AAC track.
Changing the microphone permission interrupts the current recording and clears
the prebuffer so it cannot replay previously authorized audio.

HAP requires advertising at least four seconds of prebuffer. With prebuffer off,
clips have **no pre-roll** and connection startup can miss the start of motion.
With it on, the plugin keeps one FFmpeg input open and copies video into a
rolling in-memory buffer of complete keyframe fragments. The window uses video
decode timestamps (about four seconds, capped at 16 MiB of fragments); actual
pre-roll depends on keyframe spacing. A second FFmpeg process reads the buffer
and subsequent fragments, copying already encoded AAC. Live view and snapshots
can still open separate connections. No recording files are written to disk.

If the buffer has no complete fragment or none arrived in the last four seconds,
the plugin stops that input, records directly and rebuilds the buffer after the
clip. A timestamp discontinuity or source failure discards the buffer and retries
after 5 seconds, doubling up to 60 seconds. Requests during backoff use direct
RTSP. FFmpeg times out after 20 seconds without a complete segment. A failed clip
is not resumed; the next event can retry.

### Why not HKSV 3 yet?

Homebridge 2.6.0 / HAP-NodeJS 2.4 still supports the legacy camera controller.
The [modern camera API](https://github.com/homebridge/HAP-NodeJS/blob/v2.4.0/guides/UpgradingCameraPlugins.md)
could eventually replace our recording delegate and buffer and add WebRTC.
It requires HEVC video and Opus audio for modern clients. The example feeder
provides 640x360 H.264 and PCM mu-law. Encoding HEVC on a Raspberry Pi, especially
continuously, may cost more than native buffering saves. Revisit this if the
source offers HEVC or efficient encoding is demonstrated. No HKSV 3 mode is enabled.

Design reference: [Camera FFmpeg v4.4.0](https://github.com/homebridge-plugins/homebridge-camera-ffmpeg/tree/v4.4.0/src)
(`streamingDelegate.ts`, `recordingDelegate.ts`, `prebuffer.ts`, Apache-2.0).
This plugin uses its own MIT-licensed implementation, not vendored reference code.

### Test a local package on a separate Raspberry Pi instance

1. In a clean checkout of the feature branch, build the package. Transfer the
   resulting `.tgz` to the **test** Pi. The archive contains compiled JS, not
   the build machine's FFmpeg binary.

   ```sh
   npm ci
   npm run build
   npm pack
   ```

2. Use a separate test host or isolated Homebridge instance. Do **not** install
   globally, reuse production storage, or change the working go2rtc service.
   On the test Pi with Node 22.20+ (22.x) or 24.x, run from the directory containing the archive:

   ```sh
   mkdir -p "$HOME/tuya-hksv-test/storage"
   npm install --prefix "$HOME/tuya-hksv-test" homebridge@2.6.0 ./homebridge-plugins-homebridge-tuya-2.7.1.tgz
   cd "$HOME/tuya-hksv-test"
   command -v ffmpeg
   ffprobe -v error -rtsp_transport tcp \
     -show_entries stream=codec_name,profile,level,width,height,r_frame_rate,pix_fmt,sample_rate,channels \
     -of json rtsp://127.0.0.1:18554/pet_feeder
   ```

3. Create `storage/config.json` with a **new** bridge username, port and PIN,
   a test Tuya platform account/configuration and the camera settings above.
   Use a test project with access to the camera to avoid competing with production
   for cloud events. Use the FFmpeg path and reachable URL from step 2. Start only
   the isolated instance:

   ```sh
   ./node_modules/.bin/homebridge -U "$PWD/storage" -P "$PWD/node_modules/@homebridge-plugins/homebridge-tuya" --strict-plugin-resolution
   ```

4. Pair the test bridge in a test Home with a hub. In camera settings choose
   **Stream & Allow Recording**, **Any Motion** and **Record Audio**. Verify
   live view, one motion service and a timeline clip with sound after real motion.
   Start with both optional optimizations off. Turn Record Audio off and confirm
   the next clip is silent, then restore audio. Check motion resets 30 seconds
   after the last event. Close a live view during startup and reopen it.
5. Repeat the same motion with copy only, prebuffer only, then both. Restart the
   test instance after each configuration change. Compare a cold start with a
   warmed buffer. Log missed activity, time to the first useful frame, audio sync,
   clip success rate, idle and recording CPU/RSS, and the number of connections
   and FFmpeg processes. Debug logs distinguish copying from transcoding. For
   example, `ps -C node,ffmpeg,ffprobe,go2rtc -o pid,comm,%cpu,rss` avoids
   printing authenticated command lines. Check Pi temperature and throttling
   with `vcgencmd measure_temp` and `vcgencmd get_throttled` if available.
6. Point only the test entry at an unused local RTSP port, restart and trigger
   motion. Check that Homebridge remains responsive and recording processes exit.
   Restore the URL and verify a new clip. Restart with `enabled: false` and confirm
   the same camera still streams and reports motion without recording services.
   Stop the test instance with Ctrl-C and remove only its test pairing to roll back.

Keep the working Camera FFmpeg setup until you have confirmed clips, sound,
restart recovery and CPU usage on the actual hub and Pi. These depend on the
camera stream and cannot be established by the plugin's unit tests.

## Examples

### Change category code

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "category": "xxx"
    }]
  }
}
```

### Hide device / scene

Just the same way as changing category code.

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id_or_scene_id}",
      "category": "hidden"
    }]
  }
}
```

### Hide DP

An example of hide camera's floodlight (`floodlight_switch`):
```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "floodlight_switch",
        "hidden": true
      }]
    }]
  }
}
```

### Enable Adaptive Lighting

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "adaptiveLighting": true
    }]
  }
}
```

### Automatically add manufacturer-specific features

Some devices expose manufacturer-specific datapoints that are not included in Tuya's standard device definition. Set `addExtraFeaturesAutomatically` to `true` for the device to expose supported read/write non-standard datapoints in HomeKit.

```json
{
  "options": {
    "deviceOverrides": [{
      "id": "{device_id}",
      "addExtraFeaturesAutomatically": true
    }]
  }
}
```

Boolean datapoints are added as switches, Enum datapoints are added as switches for their available values, and Integer datapoints are added as sliders. The option applies only to the device specified by `id` and leaves the standard accessory controls unchanged. Raw datapoints require an `extraRawSwitch` definition because their individual bit or byte meanings cannot be inferred automatically.

### Use garage door contact sensor for state

Some `ckmkzq` garage door controllers keep `switch_1` as `true`, which can make HomeKit show the door as stuck Opening or Closing. Enable this per-device option to read the door state from `doorcontact_state`, while commands are still sent to `switch_1`.

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "garageDoorUseContactSensorForState": true
    }]
  }
}
```


### Offline as off

If you want to display off status when device is offline:
```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "{dp_code}",
        "onGet": "(device.online && value)"
      }]
    }]
  }
}
```


### Change DP code

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
          "code": "{old_dp_code}",
          "newCode": "{new_dp_code}"
      }]
    }]
  }
}
```


### Convert from enum DP to boolean DP

An example of convert `open`/`close` into `true`/`false`:
```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "{dp_code}",
        "type": "Boolean",
        "onGet": "(value === 'open') ? true : false;",
        "onSet": "(value === true) ? 'open' : 'close';"
      }]
    }]
  }
}
```


### Adjust integer DP ranges

Some odd thermostat stores double of the real value to keep the decimal part (0.5°C).

We need override both range and value in order to make it working. (Only override value is not enough, range is required too.)

Here's an example of the invalid schema:
```js
{
  code: 'temp_set',
  mode: 'rw',
  type: 'Integer',
  property: { unit: '℃', min: 10, max: 70, scale: 1, step: 5 }
}
```

The value `41` actually represents for `20.5°C`, the range `10~70` actually represents for `5.0°C~35.0°C`.

To fix this, first we need set scale to `1`, and convert `41` to `205` when getting, convert `205` to `41` when getting, which means `value x 5` when getting, and `value / 5` when setting.

Here's the example config:
```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "temp_set",
        "onGet": "(value * 5);",
        "onSet": "(value / 5);",
        "property": {
          "min": 50,
          "max": 350,
          "scale": 1,
          "step": 5
        }
      }]
    }]
  }
}
```

After transform value using `onGet` and `onSet`, and new range in `property`, it should be working now.


### Reverse curtain motor's on/off state

Most curtain motor have "reverse mode" setting in the Tuya App, if you don't have this, you can reverse `percent_control`/`position` and `percent_state` in the plugin config:

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "percent_control",
        "onGet": "(100 - value)",
        "onSet": "(100 - value)"
      }, {
        "code": "percent_state",
        "onGet": "(100 - value)",
        "onSet": "(100 - value)"
      }]
    }]
  }
}
```

### Set an offset for the device’s status value.

Some devices return status values without applying any offset, so we override onGet and onSet to apply a custom offset.
For example, if you want to apply an offset of `+10` to the `temperature` dpCode.

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "temperature",
        "onGet": "(value + 10)",
        "onSet": "(value - 10)"
      }]
    }]
  }
}
```

### Skip send on/off command when touching brightness/speed slider

Some products (dimmer, fan) having issue when sending brightness/speed command with on/off command together. Here's an example of skip on/off command.

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "switch_led",
        "onSet": "(value === device.status.find(status => status.code === 'switch_led').value) ? undefined : value"
      }]
    }]
  }
}
```


### Convert Fahrenheit to Celsius

F = 1.8 * C + 32

C = (F - 32) / 1.8

```js
{
  "options": {
    // ...
    "deviceOverrides": [{
      "id": "{device_id}",
      "schema": [{
        "code": "temp_current",
        "onGet": "Math.round((value - 32) / 1.8);",
        "onSet": "Math.round(1.8 * value + 32);"
      }]
    }]
  }
}
```
