// -----------------------------------------------------------------------------
// Entry point of the Reolink external integration.
//
// Role of this file: wire the SDK to the discovery, the capture, the event
// watcher and the actuators.
//
// Everything here happens on the LOCAL network — there is no Reolink cloud
// account involved, which is why the manifest declares only the `local`
// transport. A camera is reached directly, over its documented HTTP API.
//
// The image reaches Gladys three ways, and all three are needed:
//   - `onGetImage`, when the dashboard live view or the chat asks for a fresh
//     frame;
//   - `onPoll` and the refresh loop, which PUSH an image, because the dashboard
//     widget displays the last published one rather than requesting a new one;
//   - a detection, so the image is already there when the user opens the
//     notification.
// -----------------------------------------------------------------------------

import { GladysIntegration, logger } from '@gladysassistant/integration-sdk';
import { normalizeConfig, isConfigured } from './src/config.js';
import {
  buildDiscoveredDevices,
  newDiscoveryReport,
  deviceHasCapability,
  getParam,
  cameraIds,
  parsePlatformId,
  chimeIdOf,
  isChime,
} from './src/devices.js';
import { captureImage, reencode } from './src/reolink/snapshot.js';
import { EventWatcher, DETECTION_KINDS } from './src/reolink/events.js';
import { Reachability } from './src/reolink/reachability.js';
import { DetectionLog } from './src/reolink/detectionLog.js';
import { WidgetImages } from './src/widgetImages.js';
import { DetectionImages } from './src/detectionImages.js';
import {
  ALL,
  WIDGETS,
  WIDGET_ACTIONS,
  OVERVIEW_MAX_CAMERAS,
  WidgetNudger,
  DetectionsBrowser,
  cameraView,
  buildCameraContent,
  buildOverviewContent,
  buildDetectionsContent,
  buildChimeContent,
  withChimeNote,
  matchingDetections,
  browseDetections,
  isCamera,
  pick,
} from './src/widgets.js';
import { SessionPool } from './src/reolink/sessions.js';
import { sweepLocalNetwork } from './src/reolink/sweep.js';
import { BatteryGuard } from './src/reolink/batteryGuard.js';
import { ReolinkAuthError } from './src/reolink/api.js';
import {
  setFloodlight,
  setSiren,
  setIrLights,
  goToPreset,
  listPresets,
  parseSound,
  ptzStep,
  setSound,
} from './src/reolink/commands.js';
import { readChime, ringChime, setChime } from './src/reolink/chime.js';
import {
  CAPABILITIES,
  CHIME_SUFFIXES,
  CHIME_VOLUMES,
  FEATURE_SUFFIXES,
  DEVICE_PARAMS,
} from './src/reolink/constants.js';
import {
  MESSAGES,
  CAMERA_NOTES,
  ActionFailure,
  fail,
  testOk,
  testFailed,
  apiUnreachable,
  apiOff,
  authRefused,
  passwordNeeded,
  duplicateDevices,
  joinMessages,
  presetList,
  refreshResult,
  WIDGET_TEXTS,
  widgetDone,
  widgetFailure,
  chimeNotCamera,
  chimesNote,
} from './src/messages.js';

const gladys = new GladysIntegration();
// Guards the battery of wire-free cameras: capturing is what drains them, so it
// backs off well before the cell reaches a level it may not recover from.
const batteryGuard = new BatteryGuard();
// ONE session per camera, shared by the capture, the actuators and the event
// watcher. A camera only accepts a handful, and a poll round touches it three
// times — see sessions.js.
const sessions = new SessionPool();

let config = normalizeConfig();

/** When each device was last captured, to honour its own refresh interval. */
const lastCaptureAt = new Map();

/**
 * The capture in progress for each device.
 *
 * The refresh loop, `onPoll`, a detection and the dashboard can all ask for the
 * same camera within a second of each other. Sharing the capture in flight
 * means one wake-up and one Snap instead of up to four — which on a battery
 * camera is the difference that matters.
 */
const capturesInFlight = new Map();

/**
 * The lighting settings a spotlight had before Gladys turned it on, by device,
 * so turning it off restores them instead of wiping the schedule set in the
 * Reolink app.
 */
const floodlightSettings = new Map();

/**
 * When each camera last detected something, for the dashboard widgets. Saved
 * under /data, the only writable place: the times survive a restart.
 */
const detectionLog = new DetectionLog({ file: '/data/detections.json' });

/**
 * The image of the last detections, for the detections widget: the camera
 * image is replaced at every refresh, these are not. Under /data too.
 */
const detectionImages = new DetectionImages({ dir: '/data/detection-images' });

/** Removes the images past their age, even when no widget looks at them. */
const detectionImagesExpiry = setInterval(() => detectionImages.expire(), 60 * 60 * 1000);
detectionImagesExpiry.unref();

/** Where each detections widget stands: its filter and the detection shown. */
const detectionsBrowser = new DetectionsBrowser();

/** The images the dashboard widgets show, by key. */
const widgetImages = new WidgetImages({
  // 160 px wide: the overview draws it 48 px wide, sharp on a high-density screen.
  shrink: (jpeg) => reencode(jpeg, 160, 5, 10000),
});

/**
 * The cameras whose siren this run turned on and not yet off, by external id:
 * the widget offers to stop them whatever Gladys last recorded.
 */
const sirensSounding = new Set();

/**
 * Asks the core to refresh the camera and overview widgets after a new image
 * or detection. Not the detections widget: the core answers at most 30
 * contents a minute for the whole integration, and every refresh of a camera
 * image would spend one of them on a widget it does not change.
 */
const widgetNudger = new WidgetNudger({ gladys, keys: [WIDGETS.CAMERA, WIDGETS.OVERVIEW] });

/** Asks the core to refresh the detections widget, once a detection image is saved. */
const detectionsNudger = new WidgetNudger({ gladys, keys: [WIDGETS.DETECTIONS] });

/**
 * Publish a new image of a camera, and have the widgets show it.
 * @param {object} device - The Gladys device.
 * @param {string} image - The `image/jpg;base64,...` string.
 * @returns {Promise<void>} Resolves once published.
 * @example
 * await publishImage(device, image);
 */
async function publishImage(device, image) {
  await gladys.publishCameraImage(device.external_id, image);
  widgetNudger.nudge();
}

/**
 * Tell whether a device is one of the battery/solar cameras.
 *
 * Read from the declared capability rather than from a battery reading: the
 * capability is known before the camera has ever answered, and it is precisely
 * the camera that never answers which must not be captured on a loop.
 * @param {object} device - The Gladys device.
 * @returns {boolean} True when the battery rules apply.
 * @example
 * isBatteryDevice(device);
 */
function isBatteryDevice(device) {
  return (
    batteryGuard.isBatteryCamera(device.external_id) ||
    deviceHasCapability(device, CAPABILITIES.BATTERY)
  );
}

/**
 * How long to wait between two automatic captures of a device.
 *
 * Battery cameras get their own interval on purpose: the two used to share one
 * setting, so sparing a solar camera meant letting every wired camera's image go
 * stale as well. They are unrelated costs and now unrelated settings.
 * @param {object} device - The Gladys device.
 * @returns {number} The interval, in seconds.
 * @example
 * refreshIntervalFor(device);
 */
function refreshIntervalFor(device) {
  return isBatteryDevice(device)
    ? config.battery_image_refresh_interval
    : config.image_refresh_interval;
}

/**
 * Tell whether the automatic refresh of a device is due.
 *
 * The scheduler ticks far more often than a battery camera should be captured —
 * `onPoll` alone fires every minute, and it must keep firing to read the
 * battery, the actuators and the detections. This is what keeps that frequent
 * tick from turning into a frequent capture.
 * @param {object} device - The Gladys device.
 * @returns {boolean} True when enough time has passed.
 * @example
 * if (isRefreshDue(device)) { ... }
 */
function isRefreshDue(device) {
  const last = lastCaptureAt.get(device.external_id);
  if (last === undefined) {
    return true;
  }
  return Date.now() - last >= refreshIntervalFor(device) * 1000;
}

/**
 * Capture a fresh image of a device and return it in the Gladys format.
 * @param {object} device - The Gladys device.
 * @returns {Promise<string>} The `image/jpg;base64,...` string.
 * @example
 * const image = await captureDeviceImage(device);
 */
async function captureDeviceImage(device) {
  const inFlight = capturesInFlight.get(device.external_id);
  if (inFlight) {
    return inFlight;
  }
  const capture = captureDeviceImageNow(device).finally(() => {
    capturesInFlight.delete(device.external_id);
  });
  capturesInFlight.set(device.external_id, capture);
  return capture;
}

/**
 * Capture a fresh image of a device, without sharing it with other callers.
 * @param {object} device - The Gladys device.
 * @returns {Promise<string>} The `image/jpg;base64,...` string.
 * @example
 * const image = await captureDeviceImageNow(device);
 */
async function captureDeviceImageNow(device) {
  if (!batteryGuard.allowsOnDemand(device.external_id)) {
    throw new Error(`REOLINK_BATTERY_TOO_LOW:${batteryGuard.levelOf(device.external_id)}%`);
  }
  const client = sessions.for(device, config);
  if (!client) {
    throw new Error('REOLINK_CAMERA_ADDRESS_UNKNOWN');
  }
  // Stamped before the capture: what costs the battery is waking the camera up,
  // so a capture that then fails still has to count against the interval.
  // Stamping on success only would let a flaky camera be retried every tick.
  lastCaptureAt.set(device.external_id, Date.now());
  try {
    return await captureImage(client.api, client.camera, config);
  } catch (e) {
    // Only a TRANSPORT failure suggests the session is the problem. An image
    // that came back too large is a perfectly healthy session answering a
    // question we did not like, and dropping it would cost a needless login on
    // every refresh round.
    if (isTransportFailure(e)) {
      sessions.drop(device);
    }
    throw e;
  }
}

/**
 * Tell whether a failure suggests the session, rather than the request, is what
 * went wrong.
 * @param {Error} error - The failure.
 * @returns {boolean} True when the session is worth reopening.
 * @example
 * isTransportFailure(new Error('REOLINK_TIMEOUT'));
 */
function isTransportFailure(error) {
  const message = String(error?.message || '');
  // The application-level refusals this integration raises on its own: they say
  // nothing about the connection.
  if (/^REOLINK_(IMAGE_TOO_LARGE|BATTERY_TOO_LOW|CAMERA_ADDRESS_UNKNOWN)/.test(message)) {
    return false;
  }
  return true;
}

/**
 * Capture and publish the image of every camera passed in.
 *
 * Sequential on purpose: several captures at once would compete for bandwidth,
 * and a camera answers faster when it is alone — which matters most on the
 * battery models that have to wake up first.
 * @param {object[]} devices - The devices to refresh.
 * @param {object} [options] - How to run the round.
 * @param {boolean} [options.force] - Ignore the per-device interval, for a
 * refresh the user explicitly asked for.
 * @returns {Promise<{ published: number, failures: string[] }>} What happened.
 * @example
 * const { published } = await refreshImages(await gladys.getDevices());
 */
async function refreshImages(devices, { force = false } = {}) {
  const cameras = (devices || []).filter((device) =>
    (device.features || []).some((feature) => feature.category === 'camera'),
  );
  let published = 0;
  /** @type {string[]} */
  const failures = [];

  for (const device of cameras) {
    // The scheduled refresh is the expensive part, so it is the first thing a
    // draining battery gives up — an explicit request still goes through.
    if (!force && !batteryGuard.allowsScheduled(device.external_id)) {
      continue;
    }
    // Each camera keeps its own pace: a battery model is captured far less often
    // than a wired one, and the loop ticks at the fastest of the two.
    if (!force && !isRefreshDue(device)) {
      continue;
    }
    try {
      const image = await captureDeviceImage(device);
      await publishImage(device, image);
      published += 1;
    } catch (e) {
      logger.warn(`Refreshing the image of "${device.name}" failed: ${e.message}`);
      failures.push(device.name);
    }
  }
  return { published, failures };
}

/** Handle of the image refresh loop, so a config change can restart it. */
let refreshTimer = null;
/**
 * Whether a refresh round is still running. A round captures cameras one after
 * the other, and with a few battery cameras taking their full timeout it can
 * outlast the interval: the next tick is then skipped rather than started on
 * top of it.
 */
let refreshRunning = false;

/**
 * Start (or restart) the loop that keeps the dashboard images up to date.
 *
 * Why the integration drives this itself rather than relying on `onPoll`: Gladys
 * only wires a device into its poll scheduler when the device is CREATED. A
 * camera added before this integration declared `should_poll` therefore never
 * gets polled, and no re-publish can change that — the image would freeze on the
 * one captured at startup, which is exactly what happens without this loop.
 * @example
 * startImageRefresh();
 */
function startImageRefresh() {
  stopImageRefresh();
  // The loop ticks at the SHORTEST of the two intervals; each camera is then
  // filtered on its own by `isRefreshDue`. Ticking at the longest one would cap
  // every wired camera at the battery pace, which is what this split undoes.
  const intervalSeconds = Math.max(
    5,
    Math.min(config.image_refresh_interval, config.battery_image_refresh_interval),
  );
  refreshTimer = setInterval(async () => {
    if (refreshRunning) {
      return;
    }
    refreshRunning = true;
    try {
      // Re-read the devices every round: a camera may have been added or removed.
      const devices = await gladys.getDevices();
      await refreshImages(devices);
    } catch (e) {
      logger.debug(`The image refresh round failed: ${e.message}`);
    } finally {
      refreshRunning = false;
    }
  }, intervalSeconds * 1000);
  logger.info(
    `Refreshing the camera images every ${config.image_refresh_interval}s (battery cameras: every ${config.battery_image_refresh_interval}s)`,
  );
}

/**
 * Stop the image refresh loop.
 * @example
 * stopImageRefresh();
 */
function stopImageRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

// --- Scene triggers: a camera stops answering, or comes back -----------------
// The watcher notices it, `Reachability` decides when it is a real outage.
const reachability = new Reachability({
  onChange: async (device, online) => {
    if (online) {
      logger.info(`"${device.name}" answers again`);
    } else {
      logger.warn(`"${device.name}" stopped answering: reported offline`);
    }
    widgetNudger.nudge();
    await gladys
      .publishSceneEvent(online ? 'camera_online' : 'camera_offline', {
        camera: device.external_id,
        camera_name: device.name,
      })
      .catch((e) => logger.debug(`Firing the reachability scene trigger failed: ${e.message}`));
  },
});

// --- Event watching: motion, AI detections, doorbell, battery ----------------
// A detection also pushes a fresh image, so the dashboard widget shows what
// triggered it without waiting for the user to open it.
const watcher = new EventWatcher({
  gladys,
  batteryGuard,
  sessions,
  reachability,
  detectionLog,
  onDetectionChange: () => widgetNudger.nudge(),
  onDetection: async (device, kind) => {
    // The time the detection log recorded, so both widgets show the same one.
    const at = detectionLog.timesOf(device.external_id)[kind] ?? Date.now();
    const image = await captureDeviceImage(device);
    if (await detectionImages.add(device.external_id, kind, at, image)) {
      detectionsNudger.nudge();
    }
    await publishImage(device, image);
  },
});

/**
 * Say why no camera came out of a discovery round.
 *
 * A camera that answered but refused the password, or one that is there but
 * keeps its API closed, each have a precise fix; only when nothing at all
 * answered is the generic message the honest one. When no camera was seen at
 * all and the network search is off, it is suggested: it finds the cameras the
 * broadcast misses.
 * @param {object} report - What discovery recorded (see `newDiscoveryReport`).
 * @param {object} [fallback] - The message when nothing more precise applies.
 * @returns {object} The multi-language message.
 * @example
 * noCameraMessage(report);
 */
function noCameraMessage(report, fallback = MESSAGES.noCameraFound) {
  const parts = reportMessages(report);
  const message = parts.length > 0 ? joinMessages(...parts) : fallback;
  const cameraSeen = report.authRefused.length > 0 || report.passwordNeeded.length > 0;
  return config.network_sweep || cameraSeen ? message : joinMessages(message, MESSAGES.sweepHint);
}

/**
 * The messages of what discovery found but could not use, each naming its
 * addresses.
 * @param {object} report - What discovery recorded (see `newDiscoveryReport`).
 * @returns {object[]} The multi-language messages, possibly none.
 * @example
 * reportMessages(report);
 */
function reportMessages(report) {
  const parts = [];
  if (report.passwordNeeded.length > 0) {
    parts.push(passwordNeeded(report.passwordNeeded));
  }
  if (report.authRefused.length > 0) {
    parts.push(authRefused(report.authRefused));
  }
  if (report.unreachable.length > 0) {
    parts.push(apiUnreachable(report.unreachable));
  }
  if (report.apiOff.length > 0) {
    parts.push(apiOff(report.apiOff));
  }
  if (report.duplicates.length > 0) {
    parts.push(duplicateDevices(report.duplicates));
  }
  return parts;
}

/**
 * The discovery options of the configuration: the network sweep only when the
 * user turned it on.
 * @returns {object} The options of `buildDiscoveredDevices`.
 * @example
 * await buildDiscoveredDevices(gladys, config, report, discoveryOptions());
 */
function discoveryOptions() {
  return { sweep: config.network_sweep ? sweepLocalNetwork : null };
}

/** The discovery running now, if any: the next one starts after it. */
let discoveryChain = Promise.resolve();

/**
 * Find the cameras, one discovery at a time.
 *
 * Gladys runs one network scan per integration at a time and refuses the
 * others. Saving the configuration starts a discovery: a connection test
 * clicked right after used to run its own alongside, get its SSDP search
 * refused, have no network to sweep, and fail although the camera was there.
 * @param {object} report - Filled with the addresses that failed (see `newDiscoveryReport`).
 * @returns {Promise<object[]>} The devices found.
 * @example
 * const devices = await discover(newDiscoveryReport());
 */
function discover(report) {
  const run = discoveryChain.then(async () => {
    // Gladys updates the address and the UID of a device at each scan without
    // telling the SDK: read the devices again, a camera is recognized by them.
    await gladys
      .getDevices()
      .catch((e) => logger.debug(`Reading the devices again failed: ${e.message}`));
    return buildDiscoveredDevices(gladys, config, report, discoveryOptions());
  });
  discoveryChain = run.catch(() => {});
  return run;
}

/**
 * Refresh the configuration, find the cameras and publish them.
 * @returns {Promise<object[]>} The published devices.
 * @example
 * const devices = await publishDevices();
 */
async function publishDevices() {
  config = normalizeConfig(await gladys.getConfig());

  if (!isConfigured(config)) {
    // Searched all the same, without logging in: the status names what was
    // found and says the password is what is missing.
    const report = newDiscoveryReport();
    await discover(report);
    await gladys
      .setConnectionStatus(false, noCameraMessage(report, MESSAGES.notConfigured))
      .catch(() => {});
    return [];
  }

  const report = newDiscoveryReport();
  const devices = await discover(report);
  await gladys.publishDiscoveredDevices(devices);

  // Declare the battery models to the guard right away. It must know a camera
  // runs on battery BEFORE that camera has ever reported a level: a battery
  // camera that never answers is the one most in need of being spared, and
  // waiting for a reading is waiting for something that may never come.
  devices.filter(isBatteryDevice).forEach((device) => {
    batteryGuard.trackBatteryCamera(device.external_id);
  });

  if (report.duplicates.length > 0) {
    // The camera answers, so the integration is connected, but it is missing
    // from the Discover tab: this message is where the user learns why.
    await gladys.setConnectionStatus(true, joinMessages(...reportMessages(report))).catch(() => {});
  } else if (devices.length > 0) {
    await gladys.setConnectionStatus(true).catch(() => {});
  } else {
    await gladys.setConnectionStatus(false, noCameraMessage(report)).catch(() => {});
  }
  return devices;
}

// --- Discovery: the user asks for the list of devices ------------------------
gladys.onScanRequest(async () => {
  logger.info('onScanRequest -> looking for the Reolink cameras');
  await publishDevices();
});

// --- Image: Gladys needs a fresh frame ---------------------------------------
gladys.onGetImage(async (device) => {
  logger.debug(`onGetImage <- ${device.external_id}`);
  try {
    return await captureDeviceImage(device);
  } catch (e) {
    // The widget only shows a generic error, so the reason has to reach the logs
    // or the failure is undiagnosable.
    logger.warn(`Capturing the image of "${device.name}" failed: ${e.message}`);
    throw e;
  }
});

// --- Actuators: the user flips a switch on the dashboard ---------------------
gladys.onSetValue(async (device, feature, value) => {
  // The feature id ends with the suffix that says what it drives.
  const suffix = String(feature.external_id || '')
    .split(':')
    .pop();
  if (isChime(device)) {
    await commandChime(device, suffix, value);
    return;
  }

  const client = sessions.for(device, config);
  if (!client) {
    throw new Error('REOLINK_CAMERA_ADDRESS_UNKNOWN');
  }
  const on = Number(value) === 1;

  try {
    switch (suffix) {
      case FEATURE_SUFFIXES.FLOODLIGHT: {
        const saved = await setFloodlight(client.api, on, {
          channel: client.camera.channel,
          previous: floodlightSettings.get(device.external_id) ?? null,
        });
        if (on && saved) {
          floodlightSettings.set(device.external_id, saved);
        } else if (!on) {
          floodlightSettings.delete(device.external_id);
        }
        await publishCommandedState(feature, on);
        break;
      }
      case FEATURE_SUFFIXES.SIREN:
        await setSiren(client.api, on, { channel: client.camera.channel });
        if (on) {
          sirensSounding.add(device.external_id);
        } else {
          sirensSounding.delete(device.external_id);
        }
        break;
      case FEATURE_SUFFIXES.IR_LIGHTS:
        await setIrLights(client.api, on, { channel: client.camera.channel });
        await publishCommandedState(feature, on);
        break;
      case FEATURE_SUFFIXES.VOLUME: {
        // The dashboard slider sends a text, and a scene may send decimals.
        // `Number('')` is 0: an empty value must not mute the doorbell.
        const volume = String(value ?? '').trim() === '' ? NaN : Math.round(Number(value));
        if (!(volume >= 0 && volume <= 100)) {
          throw new Error(`"${value}" is not a volume, from 0 to 100`);
        }
        await setSound(client.api, { volume }, { channel: client.camera.channel });
        await publishCommandedState(feature, volume);
        break;
      }
      case FEATURE_SUFFIXES.BUTTON_SOUND:
        await setSound(client.api, { buttonSound: on }, { channel: client.camera.channel });
        await publishCommandedState(feature, on);
        break;
      case FEATURE_SUFFIXES.PTZ_MOVE:
        // A bounded step that stops itself: a lone value from a scene must
        // never leave the camera turning.
        await ptzStep(client.api, Number(value), { channel: client.camera.channel });
        break;
      case FEATURE_SUFFIXES.PTZ_PRESET: {
        // The value IS the preset number here, not a boolean. 0 means "no
        // preset", which the camera would refuse, so it is treated as a no-op.
        const presetId = Number(value);
        if (!Number.isInteger(presetId) || presetId <= 0) {
          logger.debug(`Ignoring the preset ${value} of "${device.name}": not a preset number`);
          return;
        }
        await goToPreset(client.api, presetId, { channel: client.camera.channel });
        break;
      }
      default:
        logger.debug(`Nothing to do for the feature ${feature.external_id}`);
        return;
    }
    logger.info(`"${device.name}": ${suffix} set to ${value}`);
    // The widget buttons of the spotlight and the siren read the new state.
    devicesRead = null;
    widgetNudger.nudge();
  } catch (e) {
    // A command that failed may have failed on the session; the next one gets a
    // fresh login rather than repeating the same rejection.
    sessions.drop(device);
    throw e;
  }
});

// --- The chime of a doorbell --------------------------------------------------

/** The last command or read of each chime, by device: the next one waits for it. */
const chimeTurns = new Map();

/**
 * Run the commands and the reads of a chime one at a time.
 *
 * Its volume and its LED are written together: two changes at once would undo
 * each other, and a poll read before a change would publish the former value.
 * @param {object} device - The chime.
 * @param {() => Promise<void>} run - What to do with it.
 * @returns {Promise<void>} Resolves, or fails, as `run` does.
 * @example
 * await inChimeTurn(device, async () => { ... });
 */
function inChimeTurn(device, run) {
  const previous = chimeTurns.get(device.external_id) ?? Promise.resolve();
  const turn = previous.then(run);
  chimeTurns.set(
    device.external_id,
    turn.catch(() => {}),
  );
  return turn;
}

/**
 * Publish the volume and the LED of a chime, when they changed.
 * @param {object} device - The chime.
 * @param {{ volume: number, led: boolean }} settings - Its settings.
 * @returns {Promise<void>} Resolves once published.
 * @example
 * await publishChimeSettings(device, { volume: 0, led: true });
 */
async function publishChimeSettings(device, { volume, led }) {
  const featureId = (suffix) => `${device.external_id}:${suffix}`;
  await gladys
    .publishChangedStates([
      { device_feature_external_id: featureId(CHIME_SUFFIXES.VOLUME), text: String(volume) },
      { device_feature_external_id: featureId(CHIME_SUFFIXES.LED), state: led ? 1 : 0 },
    ])
    .catch((e) => logger.debug(`Publishing the chime "${device.name}" failed: ${e.message}`));
}

/**
 * Read a chime and publish what it says. One that does not answer keeps the
 * last values: nothing else is known about it.
 * @param {object} device - The chime.
 * @returns {Promise<void>} Resolves once done, whatever happened.
 * @example
 * await refreshChime(device);
 */
async function refreshChime(device) {
  await inChimeTurn(device, async () => {
    const client = sessions.for(device, config);
    if (client) {
      const { channel } = client.camera;
      await publishChimeSettings(
        device,
        await readChime(client.api, chimeIdOf(device), { channel }),
      );
    }
  }).catch((e) => logger.debug(`Reading the chime "${device.name}" failed: ${e.message}`));
}

/**
 * Run the command of a chime feature.
 * @param {object} device - The chime.
 * @param {string} suffix - The feature, one of `CHIME_SUFFIXES`.
 * @param {string|number} value - The value Gladys sent.
 * @returns {Promise<void>} Resolves once the chime accepted it.
 * @example
 * await commandChime(device, 'volume', '0');
 */
async function commandChime(device, suffix, value) {
  const id = chimeIdOf(device);
  await inChimeTurn(device, async () => {
    try {
      // Now rather than before the turn: the previous command may have failed,
      // and dropped the session.
      const client = sessions.for(device, config);
      if (!client) {
        throw new Error('REOLINK_CAMERA_ADDRESS_UNKNOWN');
      }
      const options = { channel: client.camera.channel };
      switch (suffix) {
        case CHIME_SUFFIXES.VOLUME: {
          // Compared as texts: `Number('')` is 0, and would turn the chime down.
          const volume = CHIME_VOLUMES.find((level) => String(level) === String(value));
          if (volume === undefined) {
            throw new Error(`"${value}" is not a volume, from 0 (a single beep) to 4`);
          }
          await publishChimeSettings(device, await setChime(client.api, id, { volume }, options));
          break;
        }
        case CHIME_SUFFIXES.LED:
          await publishChimeSettings(
            device,
            await setChime(client.api, id, { led: Number(value) === 1 }, options),
          );
          break;
        case CHIME_SUFFIXES.MELODY:
          await ringChime(client.api, id, String(value), options);
          // Back to no choice: a list sends nothing when the melody it already
          // shows is picked again.
          await gladys
            .publishState(`${device.external_id}:${CHIME_SUFFIXES.MELODY}`, { text: '' })
            .catch((e) => logger.debug(`Resetting the melody failed: ${e.message}`));
          break;
        default:
          logger.debug(`Nothing to do for the chime feature "${suffix}"`);
          return;
      }
      logger.info(`"${device.name}": ${suffix} set to ${value}`);
    } catch (e) {
      // The session may be what failed: the next command opens a fresh one.
      sessions.drop(device);
      logger.warn(`"${device.name}": setting ${suffix} to ${value} failed: ${e.message}`);
      throw e;
    }
  });
}

// --- Polling: Gladys asks to refresh a device --------------------------------
// The image itself is pulled by `onGetImage`, so a poll is the moment to push
// what the widget does not ask for: the image, the actuator states and the
// detections the event loop may have missed.
gladys.onPoll(async (device) => {
  if (isChime(device) && isConfigured(config)) {
    await refreshChime(device);
    return;
  }
  if (!parsePlatformId(device.external_id) || !isConfigured(config)) {
    return;
  }

  // The battery is read FIRST, and the capture decision is taken after it.
  //
  // Reading the battery, the actuators and the detections is cheap and is never
  // gated, while capturing is what drains the cell. Capturing first meant every
  // decision below was taken against the PREVIOUS round's level — and, on a
  // camera that had just crossed a threshold, one more capture was let through.
  await publishActuatorStates(device).catch((e) =>
    logger.debug(`Reading the actuators of "${device.name}" failed: ${e.message}`),
  );

  await watcher
    .checkDevice(device)
    .catch((e) => logger.debug(`Poll of "${device.name}" failed: ${e.message}`));

  // The dashboard camera widget does NOT ask for a fresh image: it displays the
  // last one published, and shows an error when none is recent enough. So the
  // image has to be PUSHED — `onGetImage` alone only covers the live view and
  // the chat intent, which would leave the widget permanently empty.
  const hasCamera = (device.features || []).some((feature) => feature.category === 'camera');
  if (!hasCamera || !batteryGuard.allowsScheduled(device.external_id)) {
    return;
  }
  // This poll IS a scheduled refresh, so it answers to the refresh interval too.
  // Without this it captured on every tick, pinned at POLL_FREQUENCY_MS, and no
  // interval setting could slow it down.
  if (!isRefreshDue(device)) {
    return;
  }

  try {
    const image = await captureDeviceImage(device);
    await publishImage(device, image);
    logger.debug(`Image of "${device.name}" refreshed`);
  } catch (e) {
    logger.warn(`Refreshing the image of "${device.name}" failed: ${e.message}`);
  }
});

/** The battery doorbells whose sound settings were read since the start. */
const batterySoundRead = new Set();

/**
 * Tell whether the sound settings of a camera are to be read this time.
 *
 * They only change in the Reolink app: a doorbell on battery is asked once, not
 * on every poll. The features are looked at rather than the capabilities: a
 * doorbell added before them gets its capabilities on the next scan, and these
 * features when the user updates it.
 * @param {object} device - The Gladys device.
 * @returns {boolean} True when they are to be read.
 * @example
 * wantsSound(device);
 */
function wantsSound(device) {
  const hasSound = (device.features || []).some((feature) =>
    [FEATURE_SUFFIXES.VOLUME, FEATURE_SUFFIXES.BUTTON_SOUND].some((suffix) =>
      feature.external_id?.endsWith(`:${suffix}`),
    ),
  );
  return hasSound && !(isBatteryDevice(device) && batterySoundRead.has(device.external_id));
}

/**
 * Re-read the actuators the camera can change on its own.
 *
 * The spotlight follows the camera's own night schedule and the infrared LEDs
 * switch with the light sensor, so Gladys would otherwise show whatever it last
 * commanded — which stops being true within hours.
 * @param {object} device - The Gladys device.
 * @returns {Promise<void>} Resolves once published.
 * @example
 * await publishActuatorStates(device);
 */
async function publishActuatorStates(device) {
  const readable =
    deviceHasCapability(device, CAPABILITIES.FLOODLIGHT) ||
    deviceHasCapability(device, CAPABILITIES.IR_LIGHTS) ||
    wantsSound(device);
  if (!readable) {
    return;
  }

  const client = sessions.for(device, config);
  const platformId = parsePlatformId(device.external_id);
  if (!client || !platformId) {
    return;
  }

  const ids = cameraIds(gladys, platformId);
  // Every state in one round trip: on a battery camera each request is a radio
  // wakeup, and this runs on every poll.
  const states = await readActuatorStates(client, device);

  // Changes only: this runs every minute per camera, and an unchanged light
  // re-published each time would add a history point per minute and eat into
  // the 300 states per minute Gladys accepts from the integration.
  await gladys
    .publishChangedStates(
      Object.entries(states)
        .filter(([, state]) => state !== null)
        .map(([suffix, state]) => ({
          device_feature_external_id: ids.feature(suffix),
          state: Number(state),
        })),
    )
    .catch((e) =>
      logger.debug(`Publishing the actuators of "${device.name}" failed: ${e.message}`),
    );
}

/**
 * Publish the state an actuator was just switched to.
 *
 * The spotlight, the infrared LEDs and the sound of a doorbell are declared
 * `has_feedback`: Gladys does not record the value it sent and waits for the
 * integration to report it.
 * Without this, the dashboard switch would flip back until the next poll read
 * the camera, up to a minute later.
 * @param {object} feature - The feature that was set.
 * @param {boolean|number} state - The state the camera accepted.
 * @returns {Promise<void>} Resolves once published.
 * @example
 * await publishCommandedState(feature, true);
 */
async function publishCommandedState(feature, state) {
  await gladys
    .publishChangedStates([
      { device_feature_external_id: feature.external_id, state: Number(state) },
    ])
    .catch((e) => logger.debug(`Publishing ${feature.external_id} failed: ${e.message}`));
}

/**
 * Read the actuator states of one camera in a single batch.
 * @param {object} client - `{ api, camera }`.
 * @param {object} device - The Gladys device, for its capabilities.
 * @returns {Promise<Record<string, boolean|number|null>>} The states, by feature
 * suffix, null for an unreadable one.
 * @example
 * const states = await readActuatorStates(client, device);
 */
async function readActuatorStates(client, device) {
  const wanted = [];
  if (deviceHasCapability(device, CAPABILITIES.FLOODLIGHT)) {
    wanted.push({
      cmd: 'GetWhiteLed',
      read: (value) => ({
        [FEATURE_SUFFIXES.FLOODLIGHT]: Number(value?.WhiteLed?.state) === 1,
      }),
    });
  }
  if (deviceHasCapability(device, CAPABILITIES.IR_LIGHTS)) {
    wanted.push({
      cmd: 'GetIrLights',
      read: (value) => ({
        [FEATURE_SUFFIXES.IR_LIGHTS]: String(value?.IrLights?.state ?? 'Off') !== 'Off',
      }),
    });
  }
  if (wantsSound(device)) {
    wanted.push({
      cmd: 'GetAudioCfg',
      read: (value) => {
        batterySoundRead.add(device.external_id);
        const { volume, buttonSound } = parseSound(value);
        return {
          [FEATURE_SUFFIXES.VOLUME]: volume,
          [FEATURE_SUFFIXES.BUTTON_SOUND]: buttonSound,
        };
      },
    });
  }

  const answers = await client.api.sendBatch(
    wanted.map((entry) => ({
      cmd: entry.cmd,
      action: 0,
      param: { channel: client.camera.channel },
    })),
  );

  /** @type {Record<string, boolean|number|null>} */
  const states = {};
  wanted.forEach((entry, index) => {
    const answer = answers[index];
    // Unreadable: left out, publishing `false` here would show the spotlight as
    // off while it is on.
    if (Number(answer?.code) === 0) {
      Object.assign(states, entry.read(answer.value));
    }
  });
  return states;
}

// --- Manifest action: test the connection ------------------------------------
// Green only when at least one camera answered; every other outcome is thrown,
// so it shows in red.
gladys.onAction('test_connection', async () => {
  try {
    config = normalizeConfig(await gladys.getConfig());
    if (!isConfigured(config)) {
      const report = newDiscoveryReport();
      await discover(report);
      fail(noCameraMessage(report, MESSAGES.testNotConfigured));
    }

    const report = newDiscoveryReport();
    // A chime is not a camera: it is not counted, but named with its doorbell.
    const found = await discover(report);
    const devices = found.filter(isCamera);
    const chimes = found.filter(isChime);
    if (devices.length === 0) {
      if (report.duplicates.length > 0) {
        // It answered: what is missing is a choice of the user, not a camera.
        return joinMessages(...reportMessages(report));
      }
      fail(noCameraMessage(report, MESSAGES.testNoAnswer));
    }

    // Report what each camera can do and how it is watched: it is what decides
    // the features created, and a missing spotlight switch or a live view that
    // never starts is otherwise a mystery.
    const details = Object.fromEntries(
      ['en', 'fr', 'de', 'es'].map((language) => [
        language,
        devices.map((device) => describeCamera(device, language, chimes)).join(', '),
      ]),
    );
    // Cameras found, and others that could not be used (a different password,
    // HTTP off): name them too.
    return joinMessages(testOk(devices.length, details), ...reportMessages(report));
  } catch (e) {
    if (e instanceof ActionFailure) {
      throw e;
    }
    logger.error('The Reolink connection test failed', e);
    if (e instanceof ReolinkAuthError) {
      fail(MESSAGES.testAuthRefused);
    }
    fail(testFailed(e.message));
  }
});

/**
 * Describe one camera for the connection test.
 * @param {object} device - The device about to be published.
 * @param {string} language - The language of the notes.
 * @param {object[]} chimes - The chimes found, whichever their doorbell.
 * @returns {string} The name, the capabilities and the notes.
 * @example
 * describeCamera(device, 'fr', []);
 */
function describeCamera(device, language, chimes) {
  const notes = [];
  const capabilities = getParam(device, DEVICE_PARAMS.CAPABILITIES);
  if (capabilities) {
    notes.push(capabilities);
  }
  const onvif = config.onvif_events && Number(getParam(device, DEVICE_PARAMS.ONVIF_PORT)) > 0;
  notes.push(onvif ? CAMERA_NOTES.onvif[language] : CAMERA_NOTES.polled[language]);
  if (getParam(device, DEVICE_PARAMS.RTSP_DISABLED) === '1') {
    notes.push(CAMERA_NOTES.rtspDisabled[language]);
  }
  // A chime carries the address and the channel of its doorbell.
  const own = chimes.filter((chime) =>
    [DEVICE_PARAMS.IP, DEVICE_PARAMS.CHANNEL].every(
      (param) => getParam(chime, param) === getParam(device, param),
    ),
  );
  if (own.length > 0) {
    notes.push(chimesNote(own.map((chime) => chime.name))[language]);
  }
  return `${device.name} (${notes.join('; ')})`;
}

// --- Manifest action: list the PTZ presets -----------------------------------
// The preset feature is a labeled list, but it is built at discovery: this
// shows what each camera has saved NOW, after a preset was added in the app.
gladys.onAction('list_presets', async () => {
  const devices = await gladys.getDevices();
  const ptzCameras = devices.filter((device) =>
    deviceHasCapability(device, CAPABILITIES.PTZ_PRESETS),
  );

  if (ptzCameras.length === 0) {
    fail(MESSAGES.noPtzCamera);
  }

  const cameras = [];
  for (const device of ptzCameras) {
    const client = sessions.for(device, config);
    if (!client) {
      continue;
    }
    try {
      cameras.push({
        name: device.name,
        presets: await listPresets(client.api, client.camera.channel),
      });
    } catch (e) {
      sessions.drop(device);
      cameras.push({ name: device.name, presets: null, error: e.message });
    }
  }
  const message = presetList(cameras);
  // One unreadable camera is enough to show the whole list in red.
  if (cameras.some((entry) => !entry.presets)) {
    fail(message);
  }
  return message;
});

// --- Manifest action: refresh every image ------------------------------------
gladys.onAction('refresh_images', async () => {
  const devices = await gladys.getDevices();
  const cameras = devices.filter((device) =>
    (device.features || []).some((feature) => feature.category === 'camera'),
  );
  if (cameras.length === 0) {
    fail(MESSAGES.noCameraCreated);
  }

  // Forced: the user pressed the button, so the per-device interval does not
  // apply. The battery floor still does — `captureDeviceImage` enforces it, so a
  // camera below the hard limit reports a failure instead of being captured.
  const { published, failures } = await refreshImages(cameras, { force: true });
  const message = refreshResult(published, failures);
  // One camera left uncaptured is enough to show the result in red.
  if (failures.length > 0) {
    fail(message);
  }
  return message;
});

// --- Scene action: take a fresh image of one camera --------------------------
// For "someone rang -> fresh image -> send it": the core's "Send a camera
// image" action sends the last image published, so this one has to publish a
// new image before resolving. A scene asked for it, so the per-device interval
// does not apply and a sleeping battery camera is woken up, as with the
// "Refresh the images" button; the battery floor still does
// (`captureDeviceImage` enforces it). A failure is thrown: the scene logs it
// and goes on with its next action.
gladys.onSceneAction('take_fresh_image', async (fields) => {
  const devices = await gladys.getDevices();
  const device = devices.find((entry) => entry.external_id === fields.camera);
  if (!device) {
    throw new Error(`The camera "${fields.camera}" is no longer in Gladys`);
  }
  if (isChime(device)) {
    const message = `${chimeNotCamera([device.name]).en} Choose a camera in the scene action "take a fresh image"`;
    logger.warn(message);
    throw new Error(message);
  }
  if (!(device.features || []).some((feature) => feature.category === 'camera')) {
    throw new Error(`"${device.name}" has no camera image`);
  }
  try {
    const image = await captureDeviceImage(device);
    await publishImage(device, image);
  } catch (e) {
    logger.warn(`Taking a fresh image of "${device.name}" for a scene failed: ${e.message}`);
    throw new Error(`Taking a fresh image of "${device.name}" failed: ${e.message}`, { cause: e });
  }
});

// --- Dashboard widgets: one camera, and an overview --------------------------
// Built from what Gladys and the integration already know (src/widgets.js):
// showing a dashboard never sends a request to a camera, only the buttons do.

/**
 * The language of the last dashboard that asked for a widget.
 *
 * A widget button tells the integration neither who tapped it nor in which
 * language, and the core shows its failure as one plain text: this is the best
 * guess for that text.
 */
let widgetLanguage = 'en';

/** The devices asked for within the last 2 s, shared by the widgets. */
let devicesRead = null;

/**
 * The devices with the last value of each feature.
 *
 * Shared for 2 s: a new image refreshes every widget of every open dashboard at
 * once, and each would otherwise ask Gladys for all the devices, images
 * included.
 * @returns {Promise<object[]>} The devices.
 * @example
 * const devices = await freshDevices();
 */
function freshDevices() {
  if (devicesRead && Date.now() - devicesRead.at < 2000) {
    return devicesRead.promise;
  }
  const promise = gladys.getDevices();
  devicesRead = { at: Date.now(), promise };
  promise.catch(() => {
    devicesRead = null;
  });
  return promise;
}

/**
 * Describe a camera for the widgets.
 * @param {object} device - The Gladys device.
 * @returns {object|null} The view (see `cameraView`).
 * @example
 * viewOf(device);
 */
function viewOf(device) {
  return cameraView(device, {
    gladys,
    images: widgetImages,
    detectionLog,
    watcher,
    reachability,
    batteryGuard,
    sirens: sirensSounding,
  });
}

/**
 * The camera a widget is set to, or a failure in the widget's last language.
 * @param {object} settings - The widget settings.
 * @returns {Promise<object>} The device.
 * @example
 * const device = await widgetCamera(settings);
 */
async function widgetCamera(settings) {
  const devices = await freshDevices();
  const device = devices.find((entry) => entry.external_id === settings?.camera);
  if (device && isChime(device)) {
    throw new Error(pick(chimeNotCamera([device.name]), widgetLanguage));
  }
  if (!device || !isCamera(device)) {
    throw new Error(pick(WIDGET_TEXTS.cameraGone, widgetLanguage));
  }
  return device;
}

gladys.onWidgetGet(WIDGETS.CAMERA, async ({ settings, language }) => {
  widgetLanguage = language || 'en';
  const devices = await freshDevices();
  const device = devices.find((entry) => entry.external_id === settings?.camera);
  if (device && isChime(device)) {
    return buildChimeContent([device.name], widgetLanguage);
  }
  return buildCameraContent(device && isCamera(device) ? viewOf(device) : null, widgetLanguage);
});

gladys.onWidgetGet(WIDGETS.OVERVIEW, async ({ settings, language }) => {
  widgetLanguage = language || 'en';
  const devices = await freshDevices();
  const views = overviewShown(devices, settings).map(viewOf);
  const chimes = chimesChosen(devices, settings);
  if (views.length === 0 && chimes.length > 0) {
    return buildChimeContent(chimes, widgetLanguage);
  }
  return withChimeNote(buildOverviewContent(views, widgetLanguage), chimes, widgetLanguage);
});

/**
 * The cameras of an overview widget: the ones chosen, every camera when none is.
 * @param {object[]} devices - The Gladys devices.
 * @param {object} settings - The widget settings.
 * @returns {object[]} The cameras, in the order of Gladys (by name).
 * @example
 * overviewCameras(devices, { cameras: [] });
 */
function overviewCameras(devices, settings) {
  const chosen = Array.isArray(settings?.cameras) ? settings.cameras : [];
  return devices.filter(
    (device) => isCamera(device) && (chosen.length === 0 || chosen.includes(device.external_id)),
  );
}

/**
 * The chimes chosen in a widget made for cameras.
 * @param {object[]} devices - The Gladys devices.
 * @param {object} settings - The widget settings.
 * @returns {string[]} Their names.
 * @example
 * chimesChosen(devices, { cameras: ['ext:ext-dev-reolink:chime:7'] });
 */
function chimesChosen(devices, settings) {
  const chosen = Array.isArray(settings?.cameras) ? settings.cameras : [];
  return devices
    .filter((device) => isChime(device) && chosen.includes(device.external_id))
    .map((device) => device.name);
}

/**
 * The cameras an overview widget lists: the first ones of its setting, as many
 * as the core shows. Its button captures these only, so that it never wakes a
 * camera the widget does not show.
 * @param {object[]} devices - The Gladys devices.
 * @param {object} settings - The widget settings.
 * @returns {object[]} The cameras, in the order of the list.
 * @example
 * overviewShown(devices, { cameras: [] });
 */
function overviewShown(devices, settings) {
  return overviewCameras(devices, settings)
    .filter((device) => parsePlatformId(device.external_id))
    .slice(0, OVERVIEW_MAX_CAMERAS);
}

gladys.onWidgetGetImage((imageKey) =>
  DetectionImages.owns(imageKey) ? detectionImages.imageOf(imageKey) : widgetImages.get(imageKey),
);

/**
 * The cameras of a detections widget and the detection types they have.
 * @param {object} settings - The widget settings.
 * @returns {Promise<{ cameras: { id: string, name: string }[], kinds: string[], chimes: string[] }>}
 * The cameras chosen (every camera when none is), their types, in the order of
 * the detection rows, and the names of the chimes chosen by mistake.
 * @example
 * const { cameras, kinds } = await detectionsWidget({ cameras: [] });
 */
async function detectionsWidget(settings) {
  const all = await freshDevices();
  const devices = overviewCameras(all, settings);
  const has = new Set(
    devices.flatMap((device) => viewOf(device)?.detections.map((detection) => detection.key) ?? []),
  );
  return {
    cameras: devices.map((device) => ({ id: device.external_id, name: device.name })),
    kinds: DETECTION_KINDS.map((kind) => kind.key).filter((kind) => has.has(kind)),
    chimes: chimesChosen(all, settings),
  };
}

gladys.onWidgetGet(WIDGETS.DETECTIONS, async ({ settings, language }) => {
  widgetLanguage = language || 'en';
  // The images are saved only while this widget is in use: a user who never
  // places it, or who removed it, keeps no picture.
  await detectionImages.markShown();
  const { cameras, kinds, chimes } = await detectionsWidget(settings);
  if (cameras.length === 0 && chimes.length > 0) {
    return buildChimeContent(chimes, widgetLanguage);
  }
  const content = buildDetectionsContent({
    entries: detectionImages.list(),
    state: detectionsBrowser.stateOf(settings),
    cameras,
    kinds,
    language: widgetLanguage,
  });
  return withChimeNote(content, chimes, widgetLanguage);
});

gladys.onWidgetAction(WIDGETS.DETECTIONS, async (actionKey, params, { settings, values }) => {
  const { cameras, kinds } = await detectionsWidget(settings);
  const state = detectionsBrowser.stateOf(settings);
  const { list } = matchingDetections(detectionImages.list(), state, cameras, kinds);
  const browsing = actionKey === WIDGET_ACTIONS.OLDER || actionKey === WIDGET_ACTIONS.NEWER;
  if (browsing && list.length === 0) {
    return WIDGET_TEXTS.noDetectionImage;
  }
  switch (actionKey) {
    case WIDGET_ACTIONS.OLDER:
      // An empty message shows nothing: the image itself changes.
      return browseDetections(state, list, 1) ? '' : WIDGET_TEXTS.noOlder;
    case WIDGET_ACTIONS.NEWER:
      return browseDetections(state, list, -1) ? '' : WIDGET_TEXTS.noNewer;
    case WIDGET_ACTIONS.FILTER_CAMERA: {
      // The core checked the value against the options of the form.
      const camera = String(values?.camera ?? ALL);
      state.camera = cameras.some((entry) => entry.id === camera) ? camera : ALL;
      state.shown = null;
      return '';
    }
    case WIDGET_ACTIONS.FILTER_TYPE: {
      const kind = String(values?.type ?? ALL);
      state.kind = kinds.includes(kind) ? kind : ALL;
      state.shown = null;
      return '';
    }
    default:
      throw new Error(`Unknown widget action "${actionKey}"`);
  }
});

gladys.onWidgetAction(WIDGETS.CAMERA, async (actionKey, params, { settings, values }) => {
  const device = await widgetCamera(settings);
  // An older core drops the preset form and sends no values: nothing to move to.
  const presetId = Number(values?.preset);
  if (actionKey === WIDGET_ACTIONS.PRESET && !(Number.isInteger(presetId) && presetId > 0)) {
    throw new Error(pick(WIDGET_TEXTS.presetNeeded, widgetLanguage));
  }
  try {
    return await runCameraAction(actionKey, device, presetId);
  } catch (e) {
    logger.warn(`The widget button "${actionKey}" of "${device.name}" failed: ${e.message}`);
    throw new Error(pick(widgetFailure(device.name, e), widgetLanguage), { cause: e });
  } finally {
    // The core asks for the content again right after a button: it must not
    // get the devices read before the button changed them.
    devicesRead = null;
  }
});

/**
 * Record the siren state in Gladys, which keeps what was commanded (the siren
 * has no readable state): the dashboard switch then matches the widget.
 * @param {object} device - The camera.
 * @param {number} value - 1 sounding, 0 stopped.
 * @returns {Promise<void>} Resolves once published.
 * @example
 * await publishSirenState(device, 1);
 */
async function publishSirenState(device, value) {
  const siren = viewOf(device)?.siren;
  if (siren) {
    await gladys.publishState(siren.featureId, value).catch(() => {});
  }
  widgetNudger.nudge();
}

/**
 * Run a button of the one-camera widget.
 * @param {string} actionKey - The button.
 * @param {object} device - The camera.
 * @param {number} presetId - The preset chosen, for the preset button.
 * @returns {Promise<object>} The toast.
 * @example
 * await runCameraAction('take_image', device);
 */
async function runCameraAction(actionKey, device, presetId) {
  if (actionKey === WIDGET_ACTIONS.TAKE_IMAGE) {
    // As the scene action: asked for, so the interval does not apply and a
    // sleeping camera is woken; the battery floor still does.
    await publishImage(device, await captureDeviceImage(device));
    return widgetDone('imageTaken', device.name);
  }
  const client = sessions.for(device, config);
  if (!client) {
    throw new Error('REOLINK_CAMERA_ADDRESS_UNKNOWN');
  }
  try {
    switch (actionKey) {
      case WIDGET_ACTIONS.SIREN: {
        await setSiren(client.api, true, { channel: client.camera.channel });
        sirensSounding.add(device.external_id);
        await publishSirenState(device, 1);
        return widgetDone('sirenOn', device.name);
      }
      case WIDGET_ACTIONS.SIREN_STOP: {
        await setSiren(client.api, false, { channel: client.camera.channel });
        sirensSounding.delete(device.external_id);
        await publishSirenState(device, 0);
        return widgetDone('sirenOff', device.name);
      }
      case WIDGET_ACTIONS.PRESET: {
        await goToPreset(client.api, presetId, { channel: client.camera.channel });
        const preset = viewOf(device)?.presets.find((entry) => entry.id === presetId);
        return widgetDone('presetMoving', device.name, preset?.name ?? String(presetId));
      }
      default:
        throw new Error(`REOLINK_UNKNOWN_WIDGET_ACTION:${actionKey}`);
    }
  } catch (e) {
    // As for the dashboard switches: the next command gets a fresh login.
    sessions.drop(device);
    throw e;
  }
}

gladys.onWidgetAction(WIDGETS.OVERVIEW, async (actionKey, params, { settings }) => {
  if (actionKey !== WIDGET_ACTIONS.REFRESH_IMAGES) {
    throw new Error(`Unknown widget action "${actionKey}"`);
  }
  // The cameras the widget shows, captured now as with the configuration
  // button: the interval does not apply, the battery floor does.
  const cameras = overviewShown(await freshDevices(), settings);
  const { published, failures } = await refreshImages(cameras, { force: true });
  const message = refreshResult(published, failures);
  if (failures.length > 0) {
    throw new Error(pick(message, widgetLanguage));
  }
  return message;
});

// --- A camera was just added by the user -------------------------------------
// Gladys drops the states of a feature that does not exist yet, so everything
// read before this moment (battery level, spotlight, detections, image) never
// reached the new device — and the watcher only publishes CHANGES, so a steady
// battery or light would have stayed blank for hours.
gladys.onDeviceCreated(async (device) => {
  if (isChime(device) && isConfigured(config)) {
    logger.info(`"${device.name}" was added -> publishing its settings`);
    // A widget set to it says so: read the devices again.
    devicesRead = null;
    await refreshChime(device);
    return;
  }
  if (!parsePlatformId(device.external_id) || !isConfigured(config)) {
    return;
  }
  logger.info(`"${device.name}" was added -> publishing its current state`);
  batterySoundRead.delete(device.external_id);

  // The SDK already forgot what publishChangedStates sent; the watcher keeps
  // its own memory of the battery and detections, forgotten here too.
  watcher.forgetDevice(device.external_id);
  // Its camera filter lists the new camera: read the devices again for it.
  devicesRead = null;
  detectionsNudger.nudge();
  if (isBatteryDevice(device)) {
    batteryGuard.trackBatteryCamera(device.external_id);
  }
  // Open its ONVIF stream now rather than at the next watcher round.
  watcher.syncOnvif(gladys.devices || []);

  await publishActuatorStates(device).catch((e) =>
    logger.debug(`Reading the actuators of "${device.name}" failed: ${e.message}`),
  );
  // Battery first, as in onPoll: the capture below is decided on this reading.
  await watcher
    .checkDevice(device)
    .catch((e) => logger.debug(`First read of "${device.name}" failed: ${e.message}`));

  if (!batteryGuard.allowsScheduled(device.external_id)) {
    return;
  }
  try {
    const image = await captureDeviceImage(device);
    await publishImage(device, image);
  } catch (e) {
    logger.warn(`Capturing the first image of "${device.name}" failed: ${e.message}`);
  }
});

// --- A camera was deleted by the user ----------------------------------------
// Its detection images are pictures of the people who passed by: they go with
// it. The ones of a camera deleted while the integration was stopped go at the
// next start (`connected`).
gladys.onDeviceDeleted(async (device) => {
  // This camera only: a list of the devices still there, read right after a
  // start, could be empty and would take the other cameras with it.
  chimeTurns.delete(device.external_id);
  detectionLog.forget(device.external_id);
  widgetImages.forget(device.external_id);
  await detectionImages.forget(device.external_id);
  // The widgets no longer list it: read the devices again for them.
  devicesRead = null;
  widgetNudger.nudge();
  detectionsNudger.nudge();
});

// --- Configuration updated by the user ---------------------------------------
gladys.onConfigUpdated(async () => {
  logger.info('onConfigUpdated -> reloading the configuration');
  await publishDevices().catch((e) => logger.error('Re-publish after config update failed', e));
  if (isConfigured(config)) {
    // Thresholds first: the watcher polls straight away, and a tick landing
    // before the new thresholds were applied would decide on the old ones.
    batteryGuard.configure(config);
    watcher.start(config);
    startImageRefresh();
  } else {
    watcher.stop();
    stopImageRefresh();
  }
});

// --- Connection lifecycle ----------------------------------------------------
gladys.on('connected', async () => {
  try {
    await detectionLog.load();
    await detectionImages.load();
    // Load the devices the user created, so the event watcher knows what to poll.
    const devices = await gladys.getDevices();
    const present = new Set(devices.map((device) => device.external_id));
    detectionLog.keepOnly(present);
    await detectionImages.keepOnly(present);
    await publishDevices();
    if (isConfigured(config)) {
      // Thresholds before anything captures, and battery models declared before
      // the startup refresh: a camera the guard does not yet know about would be
      // captured on the spot, which on a flat cell is the one capture to avoid.
      batteryGuard.configure(config);
      devices.filter(isBatteryDevice).forEach((device) => {
        batteryGuard.trackBatteryCamera(device.external_id);
      });
      watcher.start(config);
      startImageRefresh();

      // Read the battery of every camera BEFORE the startup capture. At boot the
      // guard has no readings at all, so without this pass a battery camera is
      // judged on nothing — and the widget being populated one round sooner is
      // not worth a capture on a camera that may be nearly empty.
      await Promise.all(
        devices.map((device) =>
          watcher
            .checkDevice(device)
            .catch((e) =>
              logger.debug(`Initial battery read of "${device.name}" failed: ${e.message}`),
            ),
        ),
      );
      await Promise.all(devices.filter(isChime).map(refreshChime));

      // Publish a first image right away, so the widget is populated at once
      // instead of waiting a full refresh round.
      await refreshImages(devices);
    }
  } catch (err) {
    logger.error('Post-connection initialization failed', err);
    await gladys.setConnectionStatus(false, MESSAGES.initFailed).catch(() => {});
  }
});

// --- Graceful shutdown -------------------------------------------------------
gladys.handleShutdown(async (signal) => {
  logger.info(`Received ${signal} -> graceful shutdown`);
  watcher.stop();
  stopImageRefresh();
  widgetNudger.stop();
  detectionsNudger.stop();
  clearInterval(detectionImagesExpiry);
  await detectionLog.flush();
  await detectionImages.flush();
  // Hand the sessions back: the camera keeps them open on its side and only
  // accepts a handful, so a restart would otherwise find them all taken.
  sessions.reset();
});

// --- Last-resort guards ------------------------------------------------------
// A camera socket dying at the wrong moment must never take the integration
// down: the supervisor would restart it and every camera would lose its images
// until the next round. These handlers keep the process alive and leave a trace.
process.on('uncaughtException', (err) => {
  logger.error(`Uncaught exception, the integration keeps running: ${err.message}`, err);
});
process.on('unhandledRejection', (reason) => {
  logger.error(`Unhandled rejection, the integration keeps running: ${reason}`);
});

// --- Startup -----------------------------------------------------------------
logger.info('Starting the Reolink integration...');
gladys.connect().catch((err) => {
  logger.error('Initial connection failed', err);
  process.exit(1);
});
