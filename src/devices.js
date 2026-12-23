// -----------------------------------------------------------------------------
// Device orchestration: turning cameras into Gladys devices.
//
// One camera becomes one device whose features depend on what it can actually
// do (see reolink/capabilities.js) — a wired RLC-810A, a battery Argus and a
// video doorbell all speak the same API but have very different hardware:
//
//   camera/image           the snapshot shown by the dashboard widget (always);
//   motion-sensor/binary   motion detection (always), and the person / vehicle
//                          / animal AI detections on the models that run them;
//   doorbell/ring          the doorbell press (doorbell models);
//   battery/integer        the battery level (battery models);
//   battery/charging       whether that battery is being recharged (idem);
//   light/binary           the spotlight;
//   siren/binary           the siren;
//   switch/binary          the infrared LEDs;
//   camera/move            the PTZ arrows (motorized models);
//   camera/preset          the saved PTZ positions (motorized models).
//
// A device keeps everything needed to reach it in its params (address, port,
// scheme, capabilities), so a poll or an `onGetImage` never needs a discovery
// round again.
//
// A Reolink Chime paired with a doorbell becomes a device of its own, with its
// volume, its melodies and its LED. It is commanded through the doorbell, so
// its params are those of the doorbell.
// -----------------------------------------------------------------------------

import {
  logger,
  DEVICE_FEATURE_CATEGORIES,
  DEVICE_FEATURE_TYPES,
  DEVICE_FEATURE_UNITS,
} from '@gladysassistant/integration-sdk';
import { ReolinkApi, ReolinkAuthError } from './reolink/api.js';
import { abilityVersion, resolveCapabilities } from './reolink/capabilities.js';
import { buildRtspUrl, readCodecs, readNetPorts } from './reolink/rtsp.js';
import { getSound, listPresets } from './reolink/commands.js';
import { listChimes } from './reolink/chime.js';
import { discoverCameras } from './reolink/discovery.js';
import { listChannels, isMultiChannelHost } from './reolink/channels.js';
import { resolveAccount, isConfigured } from './config.js';
import {
  EXTERNAL_ID_TYPE,
  CHIME_ID_TYPE,
  CHIME_ABILITY,
  CHIME_MELODIES,
  CHIME_MODEL,
  CHIME_SUFFIXES,
  CHIME_VOLUMES,
  DEVICE_PARAMS,
  FEATURE_SUFFIXES,
  CAPABILITIES,
  POLL_FREQUENCY_MS,
  DEFAULT_CHANNEL,
  CAMERA_MOVE,
} from './reolink/constants.js';

/**
 * Default labels of the canonical movements. The dashboard renders arrows, so
 * these only surface in the scene editor; English on purpose — Gladys
 * translates its own canonical labels.
 */
const MOVEMENT_LABELS = {
  [CAMERA_MOVE.PAN_LEFT]: 'Pan left',
  [CAMERA_MOVE.PAN_RIGHT]: 'Pan right',
  [CAMERA_MOVE.TILT_UP]: 'Tilt up',
  [CAMERA_MOVE.TILT_DOWN]: 'Tilt down',
  [CAMERA_MOVE.ZOOM_IN]: 'Zoom in',
  [CAMERA_MOVE.ZOOM_OUT]: 'Zoom out',
};

/**
 * The movements a camera can make, from its capabilities.
 * @param {string[]} capabilities - The camera capabilities.
 * @returns {number[]} `CAMERA_MOVE` values, STOP excluded (always supported).
 * @example
 * supportedMovements(['ptz_pan_tilt']); // [1, 2, 3, 4]
 */
export function supportedMovements(capabilities = []) {
  const movements = [];
  if (capabilities.includes(CAPABILITIES.PTZ_PAN_TILT)) {
    movements.push(
      CAMERA_MOVE.PAN_LEFT,
      CAMERA_MOVE.PAN_RIGHT,
      CAMERA_MOVE.TILT_UP,
      CAMERA_MOVE.TILT_DOWN,
    );
  }
  if (capabilities.includes(CAPABILITIES.PTZ_ZOOM)) {
    movements.push(CAMERA_MOVE.ZOOM_IN, CAMERA_MOVE.ZOOM_OUT);
  }
  return movements;
}

/**
 * Build the external ids of one camera through the SDK. Gladys namespaces every
 * external id as `ext:<selector>:<type>:<platformId>` and rejects anything else,
 * so these ids must never be assembled by hand.
 *
 * The UID plays the `platformId` part: it is the only identifier that survives a
 * rename or a DHCP lease change. A camera that announces no UID falls back to
 * its MAC, which is just as stable; the address is the last resort and the only
 * one that can drift.
 * @param {object} gladys - The SDK instance.
 * @param {string} platformId - The camera identity.
 * @returns {object} The device id and the feature id factory.
 * @example
 * const ids = cameraIds(gladys, '95270005ZBCDEFGH');
 * ids.device; // 'ext:ext-dev-reolink:camera:95270005ZBCDEFGH'
 */
export function cameraIds(gladys, platformId) {
  return gladys.externalIds(EXTERNAL_ID_TYPE, platformId);
}

/**
 * Tell whether an announced identity actually identifies ONE camera.
 *
 * Some firmwares answer `GetDevInfo` with a placeholder serial — empty, all
 * zeroes, or a single character repeated — which is the same on every camera of
 * the model. Taking it as the identity gives two cameras one external id, and
 * Gladys upserts devices on that id: the second camera then overwrites the first
 * instead of being created. A useless identity must fall through to the MAC.
 * @param {unknown} value - The announced uid or serial.
 * @returns {boolean} True when the value can identify one camera.
 * @example
 * isUsableIdentity('00000000000000'); // false
 */
export function isUsableIdentity(value) {
  const identity = String(value || '').trim();
  if (identity.length < 4) {
    return false;
  }
  // A single character repeated (`000…`, `FFF…`) is a placeholder, never a UID.
  return !/^(.)\1*$/.test(identity);
}

/**
 * Pick the most stable identity a camera offers.
 *
 * The order matters: a UID never changes, a MAC changes only if the hardware
 * does, and an address changes whenever the DHCP lease does. Falling back to the
 * address means a camera that later reveals its UID would be seen as a NEW
 * device — unavoidable, but rare enough to prefer over refusing the camera.
 * @param {object} camera - What is known about the camera.
 * @returns {string} The platform id.
 * @example
 * platformIdOf({ uid: null, mac: 'AA:BB:CC:DD:EE:FF' }); // 'AABBCCDDEEFF'
 */
export function platformIdOf(camera) {
  if (isUsableIdentity(camera.uid)) {
    return String(camera.uid).toUpperCase();
  }
  if (camera.mac) {
    // Colons are stripped: Gladys external ids use `:` as their own separator,
    // so a MAC kept raw would split the id into the wrong number of parts.
    return String(camera.mac).toUpperCase().replace(/:/g, '');
  }
  return String(camera.ip || '').replace(/[.:]/g, '-');
}

/**
 * Extract the platform id of a given type from an external id.
 * @param {string} externalId - The external id of a device or of a feature.
 * @param {string} type - The type expected.
 * @returns {string|null} The platform id, or null when it is of another type.
 * @example
 * platformIdOfType('ext:ext-dev-reolink:chime:7:volume', 'chime'); // '7'
 */
function platformIdOfType(externalId, type) {
  // `ext:<selector>:<type>:<platformId>[:<feature>]` — the platform id is the
  // fourth segment, whether the id points at the device or at one of its features.
  const parts = String(externalId || '').split(':');
  if (parts[0] !== 'ext' || parts[2] !== type || !parts[3]) {
    return null;
  }
  return parts[3];
}

/**
 * Extract the platform id of a camera from a device or feature external id.
 * @param {string} externalId - The external id.
 * @returns {string|null} The platform id, or null when it is not a camera's.
 * @example
 * parsePlatformId('ext:ext-dev-reolink:camera:UID1:image'); // 'UID1'
 */
export function parsePlatformId(externalId) {
  return platformIdOfType(externalId, EXTERNAL_ID_TYPE);
}

/**
 * The id of a chime for its doorbell, from its device.
 * @param {object} device - The Gladys device.
 * @returns {number|null} The id, or null when the device is not a chime.
 * @example
 * chimeIdOf({ external_id: 'ext:ext-dev-reolink:chime:7' }); // 7
 */
export function chimeIdOf(device) {
  const id = platformIdOfType(device?.external_id, CHIME_ID_TYPE);
  return id === null ? null : Number(id);
}

/**
 * Tell a chime from a camera.
 * @param {object} device - The Gladys device.
 * @returns {boolean} True for a chime.
 * @example
 * isChime(device);
 */
export function isChime(device) {
  return chimeIdOf(device) !== null;
}

/**
 * Read a device param by name.
 * @param {object} device - The Gladys device.
 * @param {string} name - The param name.
 * @returns {string|null} The value, or null when absent.
 * @example
 * getParam(device, 'REOLINK_IP');
 */
export function getParam(device, name) {
  const param = (device.params || []).find((entry) => entry.name === name);
  return param ? String(param.value) : null;
}

/**
 * The AI detections, mapped to the feature they produce.
 *
 * Published as `motion-sensor` / `binary`, named after what they detect. The
 * `presence-sensor` category would read better, but Gladys only renders it for
 * the `push` type: a `presence-sensor` + `binary` feature shows up with no
 * label, no icon and a "seen 9 hours ago" instead of a yes/no. A motion sensor
 * called "Person" is displayed, historised and offered as a scene trigger
 * properly today — which is what a user builds "a person is at the gate" on.
 */
const AI_FEATURES = [
  { capability: CAPABILITIES.AI_PEOPLE, suffix: FEATURE_SUFFIXES.AI_PEOPLE, label: 'Person' },
  { capability: CAPABILITIES.AI_VEHICLE, suffix: FEATURE_SUFFIXES.AI_VEHICLE, label: 'Vehicle' },
  { capability: CAPABILITIES.AI_ANIMAL, suffix: FEATURE_SUFFIXES.AI_ANIMAL, label: 'Animal' },
];

/**
 * Build the features of a camera, from what it can do.
 * @param {object} gladys - The SDK instance, which namespaces the ids.
 * @param {object} camera - The resolved camera.
 * @returns {object[]} The features.
 * @example
 * buildFeatures(gladys, camera);
 */
export function buildFeatures(gladys, camera) {
  const ids = cameraIds(gladys, camera.platformId);
  const has = (capability) => (camera.capabilities || []).includes(capability);

  const features = [
    {
      name: camera.name,
      external_id: ids.feature(FEATURE_SUFFIXES.IMAGE),
      category: DEVICE_FEATURE_CATEGORIES.CAMERA,
      type: DEVICE_FEATURE_TYPES.CAMERA.IMAGE,
      read_only: false,
      keep_history: false,
      has_feedback: false,
      min: 0,
      max: 0,
    },
    {
      name: `${camera.name} - Motion`,
      external_id: ids.feature(FEATURE_SUFFIXES.MOTION),
      category: DEVICE_FEATURE_CATEGORIES.MOTION_SENSOR,
      type: DEVICE_FEATURE_TYPES.SENSOR.BINARY,
      read_only: true,
      keep_history: true,
      has_feedback: false,
      min: 0,
      max: 1,
    },
  ];

  if (has(CAPABILITIES.DOORBELL)) {
    features.push({
      name: `${camera.name} - Doorbell`,
      external_id: ids.feature(FEATURE_SUFFIXES.DOORBELL),
      // The dedicated category (Gladys 4.84.2+): the dashboard shows "Ringing"
      // then the time of the last ring, and the scene editor offers "when the
      // doorbell rings". The value is a 1 -> 0 pulse, like a motion.
      category: DEVICE_FEATURE_CATEGORIES.DOORBELL,
      type: DEVICE_FEATURE_TYPES.DOORBELL.RING,
      read_only: true,
      keep_history: true,
      has_feedback: false,
      min: 0,
      max: 1,
    });
  }

  if (has(CAPABILITIES.BATTERY)) {
    features.push({
      name: `${camera.name} - Battery`,
      external_id: ids.feature(FEATURE_SUFFIXES.BATTERY),
      category: DEVICE_FEATURE_CATEGORIES.BATTERY,
      type: DEVICE_FEATURE_TYPES.BATTERY.INTEGER,
      unit: DEVICE_FEATURE_UNITS.PERCENT,
      read_only: true,
      keep_history: true,
      has_feedback: false,
      min: 0,
      max: 100,
    });
    features.push({
      name: `${camera.name} - Charging`,
      external_id: ids.feature(FEATURE_SUFFIXES.BATTERY_CHARGING),
      // Gladys 5.0.0+: "Charging" on the dashboard, and a scene can tell when a
      // solar panel or a charger starts or stops refilling the camera.
      category: DEVICE_FEATURE_CATEGORIES.BATTERY,
      type: DEVICE_FEATURE_TYPES.BATTERY.CHARGING,
      read_only: true,
      keep_history: true,
      has_feedback: false,
      min: 0,
      max: 1,
    });
  }

  AI_FEATURES.filter((entry) => has(entry.capability)).forEach((entry) => {
    features.push({
      name: `${camera.name} - ${entry.label}`,
      external_id: ids.feature(entry.suffix),
      category: DEVICE_FEATURE_CATEGORIES.MOTION_SENSOR,
      type: DEVICE_FEATURE_TYPES.SENSOR.BINARY,
      read_only: true,
      keep_history: true,
      has_feedback: false,
      min: 0,
      max: 1,
    });
  });

  if (has(CAPABILITIES.FLOODLIGHT)) {
    features.push({
      name: `${camera.name} - Spotlight`,
      external_id: ids.feature(FEATURE_SUFFIXES.FLOODLIGHT),
      category: DEVICE_FEATURE_CATEGORIES.LIGHT,
      type: DEVICE_FEATURE_TYPES.LIGHT.BINARY,
      read_only: false,
      keep_history: true,
      // The camera is the source of truth for its own light: it may switch it
      // off on its own schedule, and the poll re-reads the real state.
      has_feedback: true,
      min: 0,
      max: 1,
    });
  }

  if (has(CAPABILITIES.SIREN)) {
    features.push({
      name: `${camera.name} - Siren`,
      external_id: ids.feature(FEATURE_SUFFIXES.SIREN),
      category: DEVICE_FEATURE_CATEGORIES.SIREN,
      type: DEVICE_FEATURE_TYPES.SIREN.BINARY,
      read_only: false,
      keep_history: true,
      // Unlike the spotlight, the siren has no readable state: the firmware
      // exposes no "is it sounding right now". Gladys keeps what it commanded.
      has_feedback: false,
      min: 0,
      max: 1,
    });
  }

  if (has(CAPABILITIES.IR_LIGHTS)) {
    features.push({
      name: `${camera.name} - Infrared`,
      external_id: ids.feature(FEATURE_SUFFIXES.IR_LIGHTS),
      category: DEVICE_FEATURE_CATEGORIES.SWITCH,
      type: DEVICE_FEATURE_TYPES.SWITCH.BINARY,
      read_only: false,
      keep_history: false,
      has_feedback: true,
      min: 0,
      max: 1,
    });
  }

  if (has(CAPABILITIES.VOLUME)) {
    features.push({
      name: `${camera.name} - Volume`,
      external_id: ids.feature(FEATURE_SUFFIXES.VOLUME),
      // Gladys has no volume of its own for a speaker. The one of a television
      // is a plain slider named "Volume"; the one of a music player would list
      // the doorbell among the players.
      category: DEVICE_FEATURE_CATEGORIES.TELEVISION,
      type: DEVICE_FEATURE_TYPES.TELEVISION.VOLUME,
      unit: DEVICE_FEATURE_UNITS.PERCENT,
      read_only: false,
      keep_history: false,
      has_feedback: true,
      min: 0,
      max: 100,
    });
  }

  // After the infrared LEDs: a former scene that switches a whole device drives
  // its first switch.
  if (has(CAPABILITIES.BUTTON_SOUND)) {
    features.push({
      name: `${camera.name} - Button sound`,
      external_id: ids.feature(FEATURE_SUFFIXES.BUTTON_SOUND),
      category: DEVICE_FEATURE_CATEGORIES.SWITCH,
      type: DEVICE_FEATURE_TYPES.SWITCH.BINARY,
      read_only: false,
      keep_history: false,
      has_feedback: true,
      min: 0,
      max: 1,
    });
  }

  // PTZ arrows: only the movements the head actually has, so a zoom-only bullet
  // camera shows a zoom and no arrows (the capability lives in the options).
  const movements = supportedMovements(camera.capabilities);
  if (movements.length > 0) {
    features.push({
      name: `${camera.name} - Move`,
      external_id: ids.feature(FEATURE_SUFFIXES.PTZ_MOVE),
      category: DEVICE_FEATURE_CATEGORIES.CAMERA,
      type: DEVICE_FEATURE_TYPES.CAMERA.MOVE,
      read_only: false,
      // A movement is a command, not a measurement.
      keep_history: false,
      has_feedback: false,
      min: CAMERA_MOVE.STOP,
      max: CAMERA_MOVE.ZOOM_OUT,
      supported_options: movements.map((value, index) => ({
        value,
        label: MOVEMENT_LABELS[value],
        sort_order: index,
      })),
    });
  }

  // Saved positions, as a labeled list. The option VALUE is the Reolink preset
  // number itself, exactly what the former numeric feature took: the external
  // id is unchanged too, so a scene that sent `2` still moves to preset 2.
  const presets = camera.presets || [];
  if (has(CAPABILITIES.PTZ_PRESETS) && presets.length > 0) {
    features.push({
      name: `${camera.name} - Preset`,
      external_id: ids.feature(FEATURE_SUFFIXES.PTZ_PRESET),
      category: DEVICE_FEATURE_CATEGORIES.CAMERA,
      type: DEVICE_FEATURE_TYPES.CAMERA.PRESET,
      read_only: false,
      keep_history: false,
      // Writing the preset number moves the camera; there is nothing to read
      // back, since the camera reports no "current preset".
      has_feedback: false,
      min: Math.min(...presets.map((preset) => preset.id)),
      max: Math.max(...presets.map((preset) => preset.id)),
      supported_options: presets.map((preset, index) => ({
        value: preset.id,
        label: preset.name,
        sort_order: index,
      })),
    });
  }

  return features;
}

/**
 * Build the Gladys device of one camera.
 * @param {object} gladys - The SDK instance, which namespaces the ids.
 * @param {object} camera - The resolved camera.
 * @returns {object} The device, ready to be published.
 * @example
 * buildDevice(gladys, camera);
 */
export function buildDevice(gladys, camera) {
  return {
    name: camera.name,
    external_id: cameraIds(gladys, camera.platformId).device,
    model: camera.model || null,
    // The dashboard widget shows the last PUBLISHED image, never a fresh one, so
    // the poll is what keeps it up to date (see `onPoll`). Without this, the
    // widget would stay empty until something else published an image.
    should_poll: true,
    poll_frequency: POLL_FREQUENCY_MS,
    features: buildFeatures(gladys, camera),
    params: [
      { name: DEVICE_PARAMS.IP, value: camera.ip || '' },
      { name: DEVICE_PARAMS.PORT, value: String(camera.port || '') },
      { name: DEVICE_PARAMS.HTTPS, value: camera.https ? '1' : '0' },
      { name: DEVICE_PARAMS.UID, value: camera.uid || '' },
      { name: DEVICE_PARAMS.MODEL, value: camera.model || '' },
      { name: DEVICE_PARAMS.CAPABILITIES, value: (camera.capabilities || []).join(',') },
      // Behind a Home Hub or an NVR, this is what tells the cameras apart: they
      // share the address, the port and the session, and differ only here.
      { name: DEVICE_PARAMS.CHANNEL, value: String(camera.channel ?? DEFAULT_CHANNEL) },
      { name: DEVICE_PARAMS.HOST_UID, value: camera.hostUid || '' },
      // The live view of the dashboard widget calls the rtsp-camera service,
      // which streams ANY device carrying a CAMERA_URL param — whatever service
      // owns it. Publishing the RTSP URL here is therefore what unlocks the live
      // video for an external integration.
      { name: DEVICE_PARAMS.CAMERA_URL, value: camera.streamUrl || '' },
      { name: DEVICE_PARAMS.CAMERA_ROTATION, value: '0' },
      // Where to subscribe to the camera's own events, '0' when there is no
      // ONVIF server to subscribe to (see reolink/onvif.js).
      { name: DEVICE_PARAMS.ONVIF_PORT, value: String(camera.onvifPort || 0) },
      { name: DEVICE_PARAMS.RTSP_DISABLED, value: camera.rtspEnabled === false ? '1' : '0' },
    ],
  };
}

/**
 * Build the Gladys device of one chime.
 *
 * Its params say where its DOORBELL is: a chime has no address. Gladys updates
 * them at each search, as for the cameras.
 * @param {object} gladys - The SDK instance, which namespaces the ids.
 * @param {object} chime - `{ id, name }`, from `listChimes`.
 * @param {object} doorbell - The resolved camera it is paired with.
 * @returns {object} The device, ready to be published.
 * @example
 * buildChimeDevice(gladys, { id: 7, name: 'Hall' }, camera);
 */
export function buildChimeDevice(gladys, chime, doorbell) {
  const ids = gladys.externalIds(CHIME_ID_TYPE, String(chime.id));
  const setting = {
    read_only: false,
    keep_history: false,
    // The chime is the source of truth: the Reolink app changes it too.
    has_feedback: true,
  };
  const list = (options) => ({
    category: DEVICE_FEATURE_CATEGORIES.TEXT,
    type: DEVICE_FEATURE_TYPES.TEXT.SELECT,
    min: 0,
    max: 0,
    supported_options: options.map((option, index) => ({ ...option, sort_order: index })),
  });
  return {
    name: chime.name,
    external_id: ids.device,
    model: CHIME_MODEL,
    // Every read goes through the radio of the doorbell: one on battery is left
    // asleep, its chime is read at the start and after each command.
    should_poll: !doorbell.capabilities.includes(CAPABILITIES.BATTERY),
    poll_frequency: POLL_FREQUENCY_MS,
    features: [
      {
        ...setting,
        // A list rather than a slider: five levels, 0 leaving a single beep.
        ...list(CHIME_VOLUMES.map((volume) => ({ value: String(volume), label: String(volume) }))),
        name: `${chime.name} - Volume`,
        external_id: ids.feature(CHIME_SUFFIXES.VOLUME),
      },
      {
        ...setting,
        // Choosing a melody plays it.
        ...list(Object.entries(CHIME_MELODIES).map(([value, { label }]) => ({ value, label }))),
        name: `${chime.name} - Melody`,
        external_id: ids.feature(CHIME_SUFFIXES.MELODY),
      },
      {
        ...setting,
        name: `${chime.name} - LED`,
        external_id: ids.feature(CHIME_SUFFIXES.LED),
        category: DEVICE_FEATURE_CATEGORIES.SWITCH,
        type: DEVICE_FEATURE_TYPES.SWITCH.BINARY,
        min: 0,
        max: 1,
      },
    ],
    params: [
      { name: DEVICE_PARAMS.IP, value: doorbell.ip || '' },
      { name: DEVICE_PARAMS.PORT, value: String(doorbell.port || '') },
      { name: DEVICE_PARAMS.HTTPS, value: doorbell.https ? '1' : '0' },
      { name: DEVICE_PARAMS.MODEL, value: CHIME_MODEL },
      { name: DEVICE_PARAMS.CHANNEL, value: String(doorbell.channel ?? DEFAULT_CHANNEL) },
    ],
  };
}

/**
 * Build the devices of the chimes of every camera found.
 * @param {object} gladys - The SDK instance.
 * @param {object[]} cameras - The resolved cameras.
 * @returns {object[]} The devices, one per chime.
 * @example
 * buildChimeDevices(gladys, cameras);
 */
export function buildChimeDevices(gladys, cameras) {
  const devices = new Map();
  for (const camera of cameras) {
    for (const chime of camera.chimes ?? []) {
      // A doorbell found twice, directly and behind its NVR, lists the same
      // chime twice: one route is enough.
      if (devices.has(chime.id)) {
        logger.debug(`The chime "${chime.name}" is also reached through "${camera.name}"`);
      } else {
        devices.set(chime.id, buildChimeDevice(gladys, chime, camera));
      }
    }
  }
  return [...devices.values()];
}

/**
 * The chimes paired with a camera.
 *
 * Only a camera that can have one is asked. A battery doorbell behind a hub is
 * not: its chimes are paired with the hub, under commands not handled here.
 * @param {object} api - The API client of the host.
 * @param {object} camera - What is known about the camera.
 * @param {object|null} camera.ability - The `Ability` block of the host.
 * @param {string[]} camera.capabilities - Its capabilities.
 * @param {number} camera.channel - Its video channel.
 * @param {boolean} camera.multiChannel - Whether it is behind a hub or an NVR.
 * @returns {Promise<{ id: number, name: string }[]>} The chimes, possibly none.
 * @example
 * await chimesOf(api, { ability, capabilities, channel: 0, multiChannel: false });
 */
async function chimesOf(api, { ability, capabilities, channel, multiChannel }) {
  const possible =
    capabilities.includes(CAPABILITIES.DOORBELL) ||
    abilityVersion(ability, CHIME_ABILITY, channel) > 0;
  if (!possible || (multiChannel && capabilities.includes(CAPABILITIES.BATTERY))) {
    return [];
  }
  try {
    return await listChimes(api, channel);
  } catch (e) {
    logger.debug(`Listing the chimes of channel ${channel} failed: ${e.message}`);
    return [];
  }
}

/**
 * Build the platform id of one camera behind a multi-channel host.
 *
 * The channel number alone would be a terrible identity: it is a POSITION, and
 * a camera re-paired to a hub commonly lands on a different one — every Gladys
 * device would then point at the wrong camera, silently.
 *
 * So the camera's own UID is used whenever the hub announces one. When it does
 * not, the identity falls back to the HOST plus the channel: stable as long as
 * nothing is re-paired, which is the best a firmware that hides the UID allows.
 * @param {object} entry - The channel, from `listChannels`.
 * @param {object} host - The host, as `{ uid, mac, ip }`.
 * @returns {string} The platform id.
 * @example
 * channelPlatformId({ channel: 1, uid: null }, { uid: 'HUBUID0123456789' });
 */
export function channelPlatformId(entry, host) {
  if (isUsableIdentity(entry.uid)) {
    return String(entry.uid).toUpperCase();
  }
  return `${platformIdOf(host)}-ch${entry.channel}`;
}

/**
 * What tells a UID of the Reolink app from the serial older versions stored in
 * `REOLINK_UID`: 16 letters and digits, where a serial is a number.
 */
const APP_UID = /^(?=.*[A-Z])[0-9A-Z]{16}$/;

/**
 * Read the UID the Reolink app shows (Info → UID), from `GetP2p`.
 *
 * The serial of `GetDevInfo` is not always fixed: on the Video Doorbell PoE
 * (firmware v3.0.0.6460) it changes at every boot, and a camera identified by
 * it comes back from a power cut as a new device. The P2P UID does not change.
 * @param {object} api - The API client of the host.
 * @returns {Promise<string|null>} The UID, or null when the camera has none.
 * @throws {Error} When the camera does not answer, even the second time (see
 * `sendBatch`): it may have one, see `adoptKnownDevices`.
 * @example
 * await readP2pUid(api); // '95270005ZBCDEFGH'
 */
export async function readP2pUid(api) {
  const value = await api.send('GetP2p');
  const uid = value?.P2p?.uid;
  return isUsableIdentity(uid) ? String(uid).trim() : null;
}

/**
 * The identity of a host, and the one it had before the P2P UID was read.
 *
 * A camera reached directly prefers its P2P UID to its serial. Not a Home Hub
 * or an NVR: the UID of each of its cameras comes from its channel list, and
 * its own identity builds the `<host>-ch<n>` ids of the cameras that hide
 * theirs, which must never move.
 * @param {object} identity - What is known about the host.
 * @param {object} identity.candidate - What discovery knew about the address.
 * @param {object} identity.devInfo - The `DevInfo` of the host.
 * @param {string|null} identity.p2pUid - Its P2P UID, see `readP2pUid`.
 * @param {boolean} identity.multiChannel - Whether the host fronts several cameras.
 * @returns {{ uid: string|null, legacyUid: string|null }} The UID to use, and
 * the one versions before the P2P UID used.
 * @example
 * hostIdentity({ candidate: {}, devInfo: { serial: '141400000000003' }, p2pUid: '9527000ABCDEFGHJ', multiChannel: false });
 */
export function hostIdentity({ candidate, devInfo, p2pUid, multiChannel }) {
  const legacyUid = [candidate.uid, devInfo.serial].find(isUsableIdentity) || null;
  if (multiChannel) {
    return { uid: legacyUid, legacyUid };
  }
  // The UID announced over UDP first: it already identifies the cameras that
  // answer the broadcast, whose ids must not change.
  const uid = [candidate.uid, p2pUid, devInfo.serial].find(isUsableIdentity) || null;
  return { uid, legacyUid };
}

/**
 * Give each camera the device the user already created for it, when the id it
 * would get today is not that device's.
 *
 * A camera now identified by its P2P UID keeps the external id it was created
 * with, so its history, scenes and widgets stay. In order, each step for every
 * camera before the next one:
 *   1. the device whose `REOLINK_UID` is its P2P UID (adopted before);
 *   2. the device it had before the P2P UID was read, under its serial (or MAC,
 *      or address): an exact match, taken directly;
 *   3. a device on the same address, channel and model, for a serial that
 *      changed since. Never the device of another camera, on this address
 *      because of a DHCP lease: one that already carries a UID of the Reolink
 *      app (step 1 would have found it, were it this camera's), or the former
 *      device of another camera of the scan.
 * Found once, a device gets the P2P UID in its params, and step 1 finds it from
 * then on.
 *
 * When several devices qualify in step 3 (duplicates created by the changing
 * serial), none is chosen: the user decides which one to keep. Until then the
 * camera is left out, because offering it as new would only add one more
 * duplicate, and `report.duplicates` names the devices.
 *
 * A camera that did not answer when asked for its P2P UID (`p2pUidUnread`) only
 * has the serial of this boot. When no device has that id but one is on the same
 * address, channel and model, it is left out of this scan too: that device is
 * most likely its own, and the next scan tells. With no such device it is
 * offered as usual, or a model that never answers could not be added. Recognized
 * by its serial, it keeps the UID its device already has.
 * @param {object} gladys - The SDK instance, which namespaces the ids.
 * @param {object[]} cameras - The resolved cameras; their `platformId` may change.
 * @param {object[]} [devices] - The devices the user created.
 * @param {object} [report] - Collects the duplicates (see `newDiscoveryReport`).
 * @returns {object[]} The cameras to offer: the same ones, without those that
 * wait for the user to choose between duplicates, or for the next scan.
 * @example
 * const cameras = adoptKnownDevices(gladys, resolved, gladys.devices, report);
 */
export function adoptKnownDevices(
  gladys,
  cameras,
  devices = gladys.devices || [],
  report = newDiscoveryReport(),
) {
  const ours = devices.filter((device) => parsePlatformId(device.external_id) !== null);
  const normalized = (value) =>
    String(value || '')
      .trim()
      .toUpperCase();
  const deviceIdOf = (platformId) => cameraIds(gladys, platformId).device;
  const formerIdOf = (camera) =>
    camera.legacyPlatformId ? deviceIdOf(camera.legacyPlatformId) : null;

  // A device already matching a camera's id belongs to that camera.
  const claimed = new Set(
    cameras
      .map((camera) => deviceIdOf(camera.platformId))
      .filter((id) => ours.some((device) => device.external_id === id)),
  );
  let waiting = cameras.filter(
    (camera) => normalized(camera.p2pUid) && !claimed.has(deviceIdOf(camera.platformId)),
  );

  const hasUidOf = (device, camera) =>
    normalized(getParam(device, DEVICE_PARAMS.UID)) === normalized(camera.p2pUid);
  const adopt = (camera, device) => {
    if (!hasUidOf(device, camera)) {
      logger.info(
        `"${device.name}" is now recognized by the UID of the Reolink app, which does not change when the camera reboots`,
      );
    }
    camera.platformId = parsePlatformId(device.external_id);
    claimed.add(device.external_id);
  };
  // One step for every camera still waiting: `matches` tells whether a device
  // nobody claimed is the camera's.
  const adoptExact = (matches) => {
    waiting = waiting.filter((camera) => {
      const device = ours.find(
        (entry) => !claimed.has(entry.external_id) && matches(entry, camera),
      );
      if (device) {
        adopt(camera, device);
      }
      return !device;
    });
  };
  adoptExact(hasUidOf);
  adoptExact((device, camera) => device.external_id === formerIdOf(camera));

  const seenUids = new Set(cameras.map((camera) => normalized(camera.p2pUid)).filter(Boolean));
  // The camera of that UID may be off: it does not have to be in the scan.
  const isIdentified = (device) => {
    const uid = normalized(getParam(device, DEVICE_PARAMS.UID));
    return APP_UID.test(uid) || seenUids.has(uid);
  };
  const atSamePlace = (device, camera) =>
    !getParam(device, DEVICE_PARAMS.HOST_UID) &&
    getParam(device, DEVICE_PARAMS.IP) === camera.ip &&
    Number(getParam(device, DEVICE_PARAMS.CHANNEL) ?? DEFAULT_CHANNEL) === camera.channel &&
    (getParam(device, DEVICE_PARAMS.MODEL) || '') === (camera.model || '');
  const formerIds = new Set(cameras.map(formerIdOf).filter(Boolean));
  const leftOut = new Set();
  waiting.forEach((camera) => {
    const candidates = ours.filter(
      (device) =>
        !claimed.has(device.external_id) &&
        !formerIds.has(device.external_id) &&
        !isIdentified(device) &&
        atSamePlace(device, camera),
    );
    if (candidates.length > 1) {
      const names = candidates.map((device) => device.name);
      logger.warn(
        `${names.map((name) => `"${name}"`).join(', ')} match the same camera (${camera.model || 'Reolink'} at ${camera.ip}). It is left out of the Discover tab until only one is left: delete the others, then search again. The one kept will be recognized from then on, even after a reboot.`,
      );
      report.duplicates.push({ model: camera.model || 'Reolink', ip: camera.ip, names });
      leftOut.add(camera);
    } else if (candidates.length === 1) {
      adopt(camera, candidates[0]);
    }
  });

  cameras
    .filter((camera) => camera.p2pUidUnread)
    .forEach((camera) => {
      const own = ours.find((entry) => entry.external_id === deviceIdOf(camera.platformId));
      if (own) {
        // Recognized by its serial: publishing it as the UID would erase the one
        // that finds the device after the next reboot.
        const uid = normalized(getParam(own, DEVICE_PARAMS.UID));
        camera.uid = APP_UID.test(uid) ? uid : camera.uid;
        return;
      }
      // Under the serial of this boot it may look new while its device is right
      // there: missing from one scan beats a duplicate.
      const device = ours.find(
        (entry) => !claimed.has(entry.external_id) && atSamePlace(entry, camera),
      );
      if (device) {
        logger.warn(
          `The camera at ${camera.ip} did not answer when asked for its UID. It is probably "${device.name}": it is left out of this scan rather than offered as a new camera. Search again.`,
        );
        leftOut.add(camera);
      }
    });

  return cameras.filter((camera) => !leftOut.has(camera));
}

/**
 * Tell which sound settings a doorbell has, by reading them.
 *
 * No other camera is asked. A doorbell that refuses the command keeps
 * everything else: only its sound is missing.
 * @param {object} api - The camera API client.
 * @param {number} channel - The channel of the camera.
 * @param {string[]} capabilities - What the camera is known to do.
 * @returns {Promise<string[]>} The capabilities to add.
 * @example
 * await soundCapabilities(api, 0, ['doorbell']); // ['volume', 'button_sound']
 */
async function soundCapabilities(api, channel, capabilities) {
  if (!capabilities.includes(CAPABILITIES.DOORBELL)) {
    return [];
  }
  try {
    const { volume, buttonSound } = await getSound(api, channel);
    return [
      ...(volume === null ? [] : [CAPABILITIES.VOLUME]),
      ...(buttonSound === null ? [] : [CAPABILITIES.BUTTON_SOUND]),
    ];
  } catch (e) {
    logger.info(
      `The doorbell of channel ${channel} does not give its sound settings: ${e.message}`,
    );
    return [];
  }
}

/**
 * Resolve ONE camera sitting on one channel of a host.
 *
 * Every command here names its channel: behind a hub the same address answers
 * for every camera, and a missing channel silently returns the state of the
 * first one — which is how five cameras end up all reporting the motion of one.
 * @param {object} context - The host context.
 * @param {object} context.api - The API client of the host.
 * @param {object} context.candidate - What discovery knew about the address.
 * @param {object} context.devInfo - The `DevInfo` of the host.
 * @param {object} context.account - The credentials for this address.
 * @param {boolean} context.multiChannel - Whether the host fronts several cameras.
 * @param {object} [context.netPorts] - The RTSP/ONVIF servers of the host.
 * @param {string|null} [context.p2pUid] - Its P2P UID, see `readP2pUid`.
 * @param {boolean} [context.p2pUidUnread] - It did not answer when asked for it.
 * @param {object} config - The normalized configuration.
 * @param {object} entry - The channel, from `listChannels`.
 * @returns {Promise<object|null>} The resolved camera, or null.
 * @example
 * await resolveChannel(context, config, { channel: 1 });
 */
export async function resolveChannel(
  { api, candidate, devInfo, account, multiChannel, netPorts, p2pUid = null, p2pUidUnread = false },
  config,
  entry,
) {
  const { channel } = entry;

  // `GetAbility` is answered by the HOST, not by the camera on this channel, so
  // its per-channel `abilityChn[channel]` block is what actually describes this
  // camera. `resolveCapabilities` already looks there.
  const [ability, aiState] = await Promise.all([
    api.getAbility(),
    api.send('GetAiState', { channel }),
  ]);

  const capabilities = resolveCapabilities({ ability, aiState, devInfo, channel });

  // Behind a hub the doorbell cannot be read from abilities: the hub declares
  // its own, and it has no button. The per-channel model string is the only
  // marker left.
  if (entry.isDoorbell && !capabilities.includes(CAPABILITIES.DOORBELL)) {
    capabilities.push(CAPABILITIES.DOORBELL);
  }

  capabilities.push(...(await soundCapabilities(api, channel, capabilities)));

  const codecs = await readCodecs(api, channel);

  // The presets become the options of a labeled list, so they are read now. A
  // camera that cannot list them keeps its arrows; only the list is missing.
  const presets = capabilities.includes(CAPABILITIES.PTZ_PRESETS)
    ? await listPresets(api, channel).catch((e) => {
        logger.debug(`Reading the presets of channel ${channel} failed: ${e.message}`);
        return [];
      })
    : [];

  const chimes = await chimesOf(api, { ability, capabilities, channel, multiChannel });

  const ports = netPorts || {};
  // ONVIF events only for a wired camera reached directly: battery models have
  // no ONVIF server, and behind a hub the events do not say reliably which
  // camera they come from.
  const onvifUsable =
    !multiChannel &&
    ports.onvifEnabled !== false &&
    Boolean(ports.onvifPort) &&
    !capabilities.includes(CAPABILITIES.BATTERY);

  const identity = hostIdentity({ candidate, devInfo, p2pUid, multiChannel });
  const host = {
    uid: identity.uid,
    mac: candidate.mac || null,
    ip: candidate.ip,
  };

  const camera = {
    // Behind a hub, the name of the CHANNEL is the one the user set in the
    // Reolink app for that camera; `devInfo.name` is the hub's own name, which
    // would label all five cameras identically.
    name:
      entry.name ||
      (multiChannel
        ? `${devInfo.name || 'Reolink'} - channel ${channel + 1}`
        : devInfo.name || candidate.name || `Reolink ${candidate.ip}`),
    model: entry.model || devInfo.model || '',
    ip: candidate.ip,
    port: api.port,
    https: api.https,
    channel,
    // The hub answers for a sleeping camera, so this is known here and worth
    // carrying: it decides whether the camera may be talked to at all.
    sleeping: entry.sleeping,
    uid: multiChannel ? entry.uid : host.uid,
    hostUid: multiChannel ? host.uid : null,
    mac: multiChannel ? null : host.mac,
    capabilities,
    codecs,
    presets,
    chimes,
    rtspPort: ports.rtspPort || null,
    rtspEnabled: ports.rtspEnabled !== false,
    onvifPort: onvifUsable ? ports.onvifPort : 0,
  };

  camera.platformId = multiChannel ? channelPlatformId(entry, host) : platformIdOf(camera);
  if (p2pUid && identity.uid === p2pUid) {
    // What `adoptKnownDevices` needs to find the device created before the P2P
    // UID was read, under the id of that time.
    camera.p2pUid = p2pUid;
    camera.legacyPlatformId = platformIdOf({ ...camera, uid: identity.legacyUid });
  }
  if (p2pUidUnread) {
    camera.p2pUidUnread = true;
  }
  camera.streamUrl = buildRtspUrl(camera, account, config.stream_quality);

  logger.info(
    `"${camera.name}" (${camera.model} at ${camera.ip}${multiChannel ? `, channel ${channel}` : ''}) offers: ${capabilities.join(', ') || 'image and motion only'}`,
  );
  if (chimes.length > 0) {
    logger.info(
      `"${camera.name}" has ${chimes.length} chime(s): ${chimes.map((chime) => `"${chime.name}"`).join(', ')}`,
    );
  }
  if (!camera.rtspEnabled) {
    logger.warn(
      `"${camera.name}": the RTSP server is disabled, so the live view will not start. Enable it in the Reolink app (Settings → Network → Advanced → Server settings).`,
    );
  }
  return camera;
}

/**
 * Ask one address who it is and what it can do.
 *
 * This is the only place that talks to a camera during discovery, and it is
 * deliberately tolerant: an address that does not answer, or answers something
 * that is not a Reolink API, yields an empty list rather than failing the whole
 * scan — the network may well hold devices that are not cameras.
 *
 * One address may yield SEVERAL cameras: a Home Hub or an NVR fronts one camera
 * per channel, all sharing this address, port and session.
 *
 * Tolerant does not mean silent, though. An address the user typed, or one that
 * answered the Reolink broadcast, IS a camera: when it stays mute the user needs
 * to hear why, and the reason is recorded in `report` for the caller to show.
 * @param {object} candidate - `{ ip, port, uid, mac, name, manual }`.
 * @param {object} config - The normalized configuration.
 * @param {object} [report] - Collects the addresses that failed, by reason
 * (see `newDiscoveryReport`).
 * @returns {Promise<object[]>} The resolved cameras, possibly empty.
 * @example
 * const cameras = await resolveCameras({ ip: '192.168.1.42' }, config);
 */
export async function resolveCameras(candidate, config, report = newDiscoveryReport()) {
  const account = resolveAccount(config, candidate.ip);
  const api = new ReolinkApi({
    ip: candidate.ip,
    port: candidate.port || undefined,
    username: account.username,
    password: account.password,
    timeoutMs: config.capture_timeout * 1000,
  });

  try {
    const devInfo = await api.getDevInfo();
    if (!devInfo) {
      const message = `${candidate.ip} answered, but not like a Reolink camera`;
      if (candidate.manual) {
        logger.warn(message);
      } else {
        logger.debug(message);
      }
      return [];
    }

    const multiChannel = isMultiChannelHost(devInfo);
    const channels = await listChannels(api, devInfo);
    // Once per ADDRESS: the servers belong to the host, a hub serves the RTSP
    // streams of all its cameras on one port.
    const netPorts = await readNetPorts(api).catch(() => null);
    // A hub has no use for it, see `hostIdentity`.
    let p2pUid = null;
    let p2pUidUnread = false;
    if (!multiChannel) {
      try {
        p2pUid = await readP2pUid(api);
      } catch (e) {
        logger.debug(`Reading the P2P UID of ${candidate.ip} failed: ${e.message}`);
        p2pUidUnread = true;
      }
    }
    const context = {
      api,
      candidate,
      devInfo,
      account,
      multiChannel,
      netPorts,
      p2pUid,
      p2pUidUnread,
    };

    // Sequential on purpose, unlike the per-address parallelism above: these
    // all share ONE session on ONE device, and firing a dozen batches at a hub
    // is how its firmware starts refusing commands mid-scan.
    const cameras = [];
    for (const entry of channels) {
      try {
        cameras.push(await resolveChannel(context, config, entry));
      } catch (e) {
        // One unreadable camera must not cost the others: a hub commonly holds
        // one camera that is out of range while the rest answer fine.
        logger.warn(
          `The camera on channel ${entry.channel} of ${candidate.ip} could not be identified: ${e.message}`,
        );
      }
    }
    return cameras;
  } catch (e) {
    if (e instanceof ReolinkAuthError) {
      // Worth a warning rather than a debug line: the camera IS there and the
      // user has a fix to apply, which a silent skip would never reveal.
      logger.warn(
        `${candidate.ip} refused the credentials. Check the username and password, or add a specific account for this camera.`,
      );
      report.authRefused.push(candidate.ip);
    } else if (String(e.message).startsWith('REOLINK_UNREACHABLE')) {
      // The usual cause on recent firmwares: the HTTP and HTTPS servers ship
      // disabled, and enabling RTSP alone (enough for a plain RTSP camera in
      // Gladys) leaves the API this integration relies on closed.
      const ports = candidate.port ? `port ${candidate.port}` : 'the HTTP (80) or HTTPS (443) port';
      logger.warn(
        `${candidate.ip} did not answer on ${ports} (${e.message}). Check the address, and enable HTTP or HTTPS in the Reolink app (Settings → Network → Advanced → Server settings): RTSP alone is not enough. A battery-powered camera usually has no such menu and needs a Reolink Home Hub.`,
      );
      report.unreachable.push(candidate.ip);
    } else if (candidate.manual) {
      // Typed by the user, so a failure is news to them, whatever its cause.
      logger.warn(`${candidate.ip} could not be identified as a Reolink camera: ${e.message}`);
    } else {
      logger.debug(`${candidate.ip} could not be identified: ${e.message}`);
    }
    return [];
  } finally {
    await api.logout().catch(() => {});
  }
}

/**
 * Start an empty record of the addresses discovery could not use.
 *
 * Kept apart from the devices because nothing about it is published: it is what
 * lets the connection test and the integration status say WHY a camera is
 * missing, instead of a generic "no camera found". `apiOff` holds the Reolink
 * devices the network sweep found with HTTP and HTTPS off, `passwordNeeded`
 * the Reolink devices found while no username or password is filled in,
 * `duplicates` the cameras left out because several devices of the user match
 * them (see `adoptKnownDevices`).
 * @returns {{ unreachable: string[], authRefused: string[], apiOff: string[], passwordNeeded: string[], duplicates: Array<{ model: string, ip: string, names: string[] }> }} The empty report.
 * @example
 * const report = newDiscoveryReport();
 */
export function newDiscoveryReport() {
  return { unreachable: [], authRefused: [], apiOff: [], passwordNeeded: [], duplicates: [] };
}

/**
 * Record the Reolink devices the sweep found with HTTP and HTTPS off.
 *
 * Such a camera cannot be used, but its owner can fix that: say where it is. A
 * typed address that the sweep found so is reported the same way, more precise
 * than "no answer"; one whose login said more (a refused password) keeps that.
 * @param {string[]} apiOff - The addresses found with HTTP and HTTPS off.
 * @param {Map<string, object>} candidates - The addresses logged into.
 * @param {object} report - The discovery report.
 * @returns {void}
 * @example
 * reportApiOff(['192.168.1.42'], candidates, report);
 */
function reportApiOff(apiOff, candidates, report) {
  for (const ip of apiOff) {
    const typed = candidates.has(ip);
    if (typed && !report.unreachable.includes(ip)) {
      continue;
    }
    if (!typed) {
      logger.warn(
        `${ip} is a Reolink device (it answers the Reolink app on port 9000), but its HTTP and HTTPS are off. Enable HTTP or HTTPS in the Reolink app (Settings → Network → Advanced → Server settings), RTSP for the live view and ONVIF for instant detections.`,
      );
    }
    report.unreachable = report.unreachable.filter((other) => other !== ip);
    report.apiOff.push(ip);
  }
}

/**
 * Find every camera and build the devices to publish, those of the chimes
 * included.
 *
 * The sources are merged rather than chosen between: the scan finds what is
 * reachable by broadcast, the network sweep (when given) every address where a
 * Reolink API answers, and the manual list covers what neither reaches (a
 * camera on another VLAN). A manually entered address always wins, since the
 * user typed it precisely because the automatic path did not suit.
 * @param {object} gladys - The SDK instance.
 * @param {object} config - The normalized configuration.
 * @param {object} [report] - Filled with the addresses that failed (see
 * `newDiscoveryReport`).
 * @param {object} [options] - Optional sources.
 * @param {Function} [options.sweep] - `(gladys, knownAddresses) => Promise<{ api, apiOff }>`,
 * the network sweep (`sweepLocalNetwork`); left out, nothing is swept.
 * @returns {Promise<object[]>} The devices.
 * @example
 * const devices = await buildDiscoveredDevices(gladys, config, report, { sweep: sweepLocalNetwork });
 */
export async function buildDiscoveredDevices(
  gladys,
  config,
  report = newDiscoveryReport(),
  { sweep = null } = {},
) {
  const discovered = await discoverCameras(gladys);

  /** @type {Map<string, object>} */
  const candidates = new Map();
  discovered.forEach((camera) => candidates.set(camera.ip, camera));

  let apiOff = [];
  if (sweep) {
    // The networks to sweep are those of every address already known: typed,
    // found by broadcast, or of a camera created earlier.
    const known = [
      ...discovered.map((camera) => camera.ip),
      ...config.camera_addresses.map((entry) => entry.ip),
      ...(gladys.devices || []).map((device) => getParam(device, DEVICE_PARAMS.IP)),
    ].filter(Boolean);
    const swept = await sweep(gladys, known);
    swept.api
      .filter((ip) => !candidates.has(ip))
      .forEach((ip) => candidates.set(ip, { ip, swept: true }));
    apiOff = swept.apiOff;
  }

  // Without credentials nothing is logged into: what was found is only named,
  // so that the user sees the search works and what is missing.
  if (!isConfigured(config)) {
    report.passwordNeeded.push(...candidates.keys());
    reportApiOff(apiOff, candidates, report);
    return [];
  }
  // Added last so a manual entry overwrites the discovered one for that address:
  // it may carry a port the scan could not know about.
  config.camera_addresses.forEach((entry) => {
    candidates.set(entry.ip, {
      ...candidates.get(entry.ip),
      ip: entry.ip,
      port: entry.port,
      manual: true,
    });
  });

  // Identifying is I/O bound and independent per ADDRESS, so resolve them
  // together rather than paying the timeout of each unreachable one in turn.
  // One address may yield several cameras when a Home Hub or an NVR fronts them.
  const perAddress = await Promise.all(
    [...candidates.values()].map((candidate) => resolveCameras(candidate, config, report)),
  );

  reportApiOff(apiOff, candidates, report);

  // Before the dedupe: the id a camera ends up with is the one of the device the
  // user created for it, which the dedupe must then see.
  const resolved = dedupePlatformIds(
    adoptKnownDevices(
      gladys,
      perAddress.flat().filter((camera) => camera !== null),
      gladys.devices || [],
      report,
    ),
  );
  return [
    ...resolved.map((camera) => buildDevice(gladys, camera)),
    ...buildChimeDevices(gladys, resolved),
  ];
}

/**
 * Make sure two distinct cameras never carry the same platform id.
 *
 * Gladys upserts a device on its `external_id`, so two cameras sharing one id do
 * not produce two devices: the second overwrites the first, and the user sees
 * both in the Discovery screen but only one in Devices. That is a silent loss —
 * the very failure this function turns into a warning plus a distinct id.
 *
 * The first camera keeps the contested id, so an installation that already works
 * does not see its device recreated under a new id; the others fall back to what
 * still tells them apart, the MAC then the address.
 * @param {object[]} cameras - The resolved cameras, each carrying a platformId.
 * @returns {object[]} The same cameras, with unique platform ids.
 * @example
 * dedupePlatformIds([camA, camB]);
 */
export function dedupePlatformIds(cameras) {
  /** @type {Map<string, object>} */
  const taken = new Map();

  cameras.forEach((camera) => {
    const first = taken.get(camera.platformId);
    if (!first) {
      taken.set(camera.platformId, camera);
      return;
    }

    // The MAC is per-hardware, the address is at least per-host: either one tells
    // these two cameras apart when the announced identity did not.
    const contested = camera.platformId;
    const address = String(camera.ip || '').replace(/[.:]/g, '-');
    let fallback = platformIdOf({ uid: null, mac: camera.mac, ip: camera.ip });

    // The MAC may be shared too — the same camera answering on two addresses, or
    // a MAC read from the wrong interface. The address then has to join the id,
    // and a counter closes the last gap, because the whole point here is that no
    // camera is ever dropped for want of a distinct id.
    if (fallback !== address && taken.has(fallback)) {
      fallback = `${fallback}-${address}`;
    }
    let unique = fallback;
    for (let suffix = 2; taken.has(unique); suffix += 1) {
      unique = `${fallback}-${suffix}`;
    }

    logger.warn(
      `"${camera.name}" (${camera.ip}) announced the same identity "${contested}" as "${first.name}" (${first.ip}). Using "${unique}" instead, so both cameras exist in Gladys. Check the UID of these cameras in the Reolink app if either one behaves oddly.`,
    );
    camera.platformId = unique;
    taken.set(camera.platformId, camera);
  });

  return cameras;
}

/**
 * Rebuild an API client from a device Gladys created, so a capture or a command
 * needs no discovery round.
 * @param {object} device - The Gladys device.
 * @param {object} config - The normalized configuration.
 * @returns {object|null} `{ api, camera }`, or null when the device has no address.
 * @example
 * const { api, camera } = clientFromDevice(device, config);
 */
export function clientFromDevice(device, config) {
  const ip = getParam(device, DEVICE_PARAMS.IP);
  if (!ip) {
    return null;
  }

  const port = Number(getParam(device, DEVICE_PARAMS.PORT)) || undefined;
  const https = getParam(device, DEVICE_PARAMS.HTTPS) === '1';
  const account = resolveAccount(config, ip);

  // A device created before hub support carries no channel param; channel 0 is
  // exactly right for it, since it could only ever have been a direct camera.
  const storedChannel = Number(getParam(device, DEVICE_PARAMS.CHANNEL));
  const channel =
    Number.isInteger(storedChannel) && storedChannel >= 0 ? storedChannel : DEFAULT_CHANNEL;

  const camera = {
    name: device.name || 'Reolink camera',
    ip,
    port,
    https,
    channel,
    model: getParam(device, DEVICE_PARAMS.MODEL) || '',
    uid: getParam(device, DEVICE_PARAMS.UID) || '',
    capabilities: (getParam(device, DEVICE_PARAMS.CAPABILITIES) || '')
      .split(',')
      .filter((entry) => entry.length > 0),
  };

  const api = new ReolinkApi({
    ip,
    port,
    // The stored scheme is only a hint: a camera switched to HTTPS since it was
    // added would make every request fail, so an unknown port re-probes.
    https: port ? https : undefined,
    username: account.username,
    password: account.password,
    timeoutMs: config.capture_timeout * 1000,
  });

  return { api, camera };
}

/**
 * Tell whether a device declares one capability.
 * @param {object} device - The Gladys device.
 * @param {string} capability - One of `CAPABILITIES`.
 * @returns {boolean} True when the camera announced it at discovery time.
 * @example
 * deviceHasCapability(device, CAPABILITIES.BATTERY);
 */
export function deviceHasCapability(device, capability) {
  const capabilities = getParam(device, DEVICE_PARAMS.CAPABILITIES) || '';
  return capabilities.split(',').includes(capability);
}
