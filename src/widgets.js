// -----------------------------------------------------------------------------
// The three dashboard widgets: one camera, an overview of several, and the
// images of the last detections.
//
// Their settings are declared in the manifest and are forever (a placed widget
// keeps them in the dashboard): `camera` for the first, `cameras` for the
// other two. Their content is built here from what Gladys and the integration
// already know — the last image, the battery, the actuators, the detection
// times and images — so showing a dashboard never sends a request to a
// camera. Only the buttons of the first two do.
//
// The core renders the content (theme, dark mode, phone layout) from a fixed
// vocabulary; see the "Dashboard widgets" section of the SDK README.
// -----------------------------------------------------------------------------

import { WIDGET_COLORS } from '@gladysassistant/integration-sdk';
import { cameraIds, parsePlatformId } from './devices.js';
import { FEATURE_SUFFIXES } from './reolink/constants.js';
import { DETECTION_KINDS } from './reolink/events.js';
import { WIDGET_TEXTS, chimeNotCamera, widgetPosition } from './messages.js';

/** The widget keys, as declared in the manifest. Forever. */
export const WIDGETS = { CAMERA: 'camera', OVERVIEW: 'overview', DETECTIONS: 'detections' };

/** The keys of the widget buttons. */
export const WIDGET_ACTIONS = {
  TAKE_IMAGE: 'take_image',
  SIREN: 'siren',
  SIREN_STOP: 'siren_stop',
  PRESET: 'preset',
  REFRESH_IMAGES: 'refresh_images',
  OLDER: 'older',
  NEWER: 'newer',
  FILTER_CAMERA: 'filter_camera',
  FILTER_TYPE: 'filter_type',
};

/** The filter value that keeps every camera, or every type. */
export const ALL = 'all';

/**
 * How long the core keeps a content before asking again. The widgets are also
 * nudged on each new image and detection, so this only catches what moves on
 * its own: the "today" / "yesterday" of the times.
 */
export const WIDGET_TTL_SECONDS = 60;

/**
 * How long the core keeps the content of the detections widget: it changes on
 * a new detection image, nudged, and on a button, which reloads it. Up to the
 * next midnight at most, when "today" becomes a date.
 * @param {number} now - The current time, in ms.
 * @returns {number} Seconds, within the 10 to 3600 of the core.
 * @example
 * detectionsTtl(Date.now()); // 3600, or less before midnight
 */
export function detectionsTtl(now) {
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  // A few seconds past midnight, so that the next content is already dated.
  const untilMidnight = Math.ceil((midnight.getTime() - now) / 1000) + 5;
  return Math.max(10, Math.min(3600, untilMidnight));
}

/** The core shows at most 8 rows in a list. */
export const OVERVIEW_MAX_CAMERAS = 8;

/** The core takes one refresh request per widget every 10 seconds. */
export const WIDGET_NUDGE_INTERVAL_MS = 10 * 1000;

/**
 * Cut a text to the length the core accepts for its place.
 * @param {string} text - The text.
 * @param {number} max - The most characters.
 * @returns {string} The text, ending with "…" when cut.
 * @example
 * clip('Front door camera', 10); // 'Front doo…'
 */
function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * A text in the user's language, English when it has none.
 * @param {Record<string, string>} text - The multi-language text.
 * @param {string} language - The user's language.
 * @returns {string} The text.
 * @example
 * pick({ en: 'Motion', fr: 'Mouvement' }, 'fr'); // 'Mouvement'
 */
export function pick(text, language) {
  return text[language] ?? text.en;
}

/**
 * When something happened: the time alone today, the date and the time
 * before (a time alone, seen days later, would not say which day). In the
 * container's time zone, which the core sets to the one of Gladys.
 * @param {number} at - The time, in ms.
 * @param {string} language - The user's language.
 * @param {number} [now] - The current time, in ms.
 * @returns {string} `14:02`, or `17/12/26 14:02`.
 * @example
 * formatWhen(Date.now(), 'fr'); // '14:02'
 */
export function formatWhen(at, language, now = Date.now()) {
  const date = new Date(at);
  const time = { hour: '2-digit', minute: '2-digit' };
  if (date.toDateString() === new Date(now).toDateString()) {
    return date.toLocaleTimeString(language, time);
  }
  return date.toLocaleString(language, {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    ...time,
  });
}

/**
 * The badge colour of each detection type in the overview: one each, none
 * grey, so that the type reads at a glance.
 */
export const KIND_COLORS = {
  motion: WIDGET_COLORS.INFO,
  people: WIDGET_COLORS.WARNING,
  vehicle: WIDGET_COLORS.PRIMARY,
  animal: WIDGET_COLORS.SUCCESS,
  doorbell: WIDGET_COLORS.DANGER,
};

/**
 * A battery level, written the way the language writes a percentage.
 * @param {number} level - The level.
 * @param {string} language - The user's language.
 * @returns {string} `45%` or `45 %`.
 * @example
 * formatPercent(45, 'fr'); // '45 %'
 */
function formatPercent(level, language) {
  return language === 'en' ? `${level}%` : `${level}\u202f%`;
}

/**
 * The content of a widget set to nothing but chimes: say what is wrong rather
 * than show no camera.
 * @param {string[]} chimes - The names of the chimes chosen.
 * @param {string} language - The user's language.
 * @returns {object} The widget content.
 * @example
 * buildChimeContent(['Hall'], 'fr');
 */
export function buildChimeContent(chimes, language) {
  const why = clip(pick(chimeNotCamera(chimes), language), 200);
  const text = `${why} ${pick(WIDGET_TEXTS.chooseCamera, language)}`;
  return {
    ttl_seconds: WIDGET_TTL_SECONDS,
    components: [{ type: 'text', variant: 'body', text }],
  };
}

/**
 * Add under a content the chimes chosen along with its cameras.
 * @param {object} content - The content of the cameras.
 * @param {string[]} chimes - The names of the chimes chosen, possibly none.
 * @param {string} language - The user's language.
 * @returns {object} The content.
 * @example
 * withChimeNote(buildOverviewContent(views, 'fr'), ['Hall'], 'fr');
 */
export function withChimeNote(content, chimes, language) {
  if (chimes.length === 0) {
    return content;
  }
  const text = clip(pick(chimeNotCamera(chimes), language), 80);
  return {
    ...content,
    components: [...content.components, { type: 'text', variant: 'caption', text }],
  };
}

/**
 * Tell whether a device has a camera image.
 * @param {object} device - The Gladys device.
 * @returns {boolean} True for a camera.
 * @example
 * isCamera(device);
 */
export function isCamera(device) {
  return (device.features || []).some((feature) => feature.category === 'camera');
}

/**
 * Everything the widgets show about one camera, read from what Gladys and the
 * integration already know.
 * @param {object} device - The Gladys device, as `getDevices` returns it (with
 * the last value of each feature).
 * @param {object} sources - Where each part comes from.
 * @param {object} sources.gladys - The SDK instance, for the ids.
 * @param {object} sources.images - The `WidgetImages`.
 * @param {object} sources.detectionLog - The `DetectionLog`.
 * @param {object} sources.watcher - The `EventWatcher`, for the detections
 * firing now.
 * @param {object} sources.reachability - The `Reachability`.
 * @param {object} sources.batteryGuard - The `BatteryGuard`.
 * @returns {object|null} The view, or null for a device that is not a camera.
 * @example
 * cameraView(device, { gladys, images, detectionLog, watcher, reachability, batteryGuard });
 */
export function cameraView(
  device,
  { gladys, images, detectionLog, watcher, reachability, batteryGuard, sirens = new Set() },
) {
  const platformId = parsePlatformId(device.external_id);
  if (!platformId) {
    return null;
  }
  const ids = cameraIds(gladys, platformId);
  const featureOf = (suffix) =>
    (device.features || []).find((feature) => feature.external_id === ids.feature(suffix));

  const image = featureOf(FEATURE_SUFFIXES.IMAGE);
  const times = detectionLog.timesOf(device.external_id);
  const battery = featureOf(FEATURE_SUFFIXES.BATTERY);
  const level = batteryGuard.levelOf(device.external_id) ?? battery?.last_value ?? null;
  const floodlight = featureOf(FEATURE_SUFFIXES.FLOODLIGHT);
  const siren = featureOf(FEATURE_SUFFIXES.SIREN);
  const preset = featureOf(FEATURE_SUFFIXES.PTZ_PRESET);

  return {
    externalId: device.external_id,
    name: device.name,
    images: image ? images.remember(device.external_id, image.last_value_string) : null,
    battery: battery
      ? { featureId: battery.external_id, level: Number.isFinite(level) ? level : null }
      : null,
    offline: reachability.isOffline(device.external_id),
    // Only the detections this camera has a feature for.
    detections: DETECTION_KINDS.filter((kind) => featureOf(kind.suffix)).map((kind) => ({
      key: kind.key,
      active: watcher.isDetecting(ids.feature(kind.suffix)),
      at: times[kind.key] ?? null,
    })),
    floodlight: floodlight
      ? { featureId: floodlight.external_id, on: Number(floodlight.last_value) === 1 }
      : null,
    // Sounding as Gladys last recorded it, or as this run last commanded it:
    // the stop button must show even before Gladys has the new value.
    siren: siren
      ? {
          featureId: siren.external_id,
          on: Number(siren.last_value) === 1 || sirens.has(device.external_id),
        }
      : null,
    presets: [...(preset?.supported_options || [])]
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
      .map((option) => ({ id: Number(option.value), name: String(option.label) })),
  };
}

/**
 * The content of the one-camera widget.
 * @param {object|null} view - What `cameraView` returned, null when the
 * chosen camera is no longer in Gladys.
 * @param {string} language - The user's language.
 * @param {number} [now] - The current time, in ms.
 * @returns {object} The widget content.
 * @example
 * buildCameraContent(view, 'fr');
 */
export function buildCameraContent(view, language, now = Date.now()) {
  const t = (text) => pick(text, language);
  if (!view) {
    return {
      ttl_seconds: WIDGET_TTL_SECONDS,
      components: [{ type: 'text', variant: 'body', text: t(WIDGET_TEXTS.cameraGone) }],
    };
  }

  const components = [];
  components.push(
    view.images
      ? {
          type: 'image',
          key: view.images.full,
          alt: `${t(WIDGET_TEXTS.imageAlt)} ${view.name}`,
          // The whole frame, even from a 4:3 doorbell: the core frame is 16:9.
          fit: 'contain',
        }
      : { type: 'text', variant: 'caption', text: t(WIDGET_TEXTS.noImage) },
  );

  if (view.battery) {
    // Bound to the feature: the core keeps it live, no refresh needed.
    components.push({
      type: 'value',
      label: t(WIDGET_TEXTS.battery),
      device_feature: view.battery.featureId,
    });
  }

  if (view.detections.length > 0) {
    components.push({
      type: 'status',
      items: view.detections.map((detection) => ({
        label: t(WIDGET_TEXTS.kinds[detection.key]),
        value: detectionValue(detection, language, now),
        color: detection.active ? WIDGET_COLORS.WARNING : WIDGET_COLORS.NEUTRAL,
      })),
    });
  }

  components.push({
    type: 'button',
    label: t(WIDGET_TEXTS.newImage),
    icon: 'camera',
    style: 'primary',
    action: { key: WIDGET_ACTIONS.TAKE_IMAGE },
  });
  if (view.floodlight) {
    components.push({
      type: 'button',
      label: t(view.floodlight.on ? WIDGET_TEXTS.spotlightOff : WIDGET_TEXTS.spotlightOn),
      icon: 'sun',
      style: 'secondary',
      device_feature: view.floodlight.featureId,
      value: view.floodlight.on ? 0 : 1,
    });
  }
  if (view.siren) {
    // Sounding it asks first, so that a tap on a phone never sets it off by
    // mistake; stopping it does not.
    components.push(
      view.siren.on
        ? {
            type: 'button',
            label: t(WIDGET_TEXTS.sirenStop),
            icon: 'bell-off',
            style: 'secondary',
            action: { key: WIDGET_ACTIONS.SIREN_STOP },
          }
        : {
            type: 'button',
            label: t(WIDGET_TEXTS.siren),
            icon: 'bell',
            style: 'danger',
            action: { key: WIDGET_ACTIONS.SIREN, confirm: true },
          },
    );
  }
  if (view.presets.length > 0) {
    components.push({
      type: 'button',
      label: t(WIDGET_TEXTS.preset),
      icon: 'move',
      style: 'secondary',
      action: {
        key: WIDGET_ACTIONS.PRESET,
        fields: [
          {
            key: 'preset',
            type: 'select',
            required: true,
            label: WIDGET_TEXTS.preset,
            options: view.presets.map((preset) => ({
              value: String(preset.id),
              label: { en: preset.name },
            })),
            default: String(view.presets[0].id),
          },
        ],
      },
    });
  }

  return { ttl_seconds: WIDGET_TTL_SECONDS, components };
}

/**
 * The value of one detection row: "now" while it fires, else its last time.
 * @param {{ active: boolean, at: number|null }} detection - The detection.
 * @param {string} language - The user's language.
 * @param {number} now - The current time, in ms.
 * @returns {string} The value.
 * @example
 * detectionValue({ active: false, at: null }, 'fr'); // 'aucune'
 */
function detectionValue(detection, language, now) {
  if (detection.active) {
    return pick(WIDGET_TEXTS.now, language);
  }
  return detection.at
    ? formatWhen(detection.at, language, now)
    : pick(WIDGET_TEXTS.never, language);
}

/**
 * The content of the overview widget.
 * @param {object[]} views - What `cameraView` returned for each camera.
 * @param {string} language - The user's language.
 * @param {number} [now] - The current time, in ms.
 * @returns {object} The widget content.
 * @example
 * buildOverviewContent(views, 'fr');
 */
export function buildOverviewContent(views, language, now = Date.now()) {
  const t = (text) => pick(text, language);
  if (views.length === 0) {
    return {
      ttl_seconds: WIDGET_TTL_SECONDS,
      components: [{ type: 'text', variant: 'body', text: t(WIDGET_TEXTS.noCamera) }],
    };
  }
  const items = views.slice(0, OVERVIEW_MAX_CAMERAS).map((view) => {
    const item = { title: view.name, ...overviewRow(view, language, now) };
    if (view.images) {
      item.image = view.images.thumb;
    }
    return item;
  });
  return {
    ttl_seconds: WIDGET_TTL_SECONDS,
    components: [
      { type: 'card-list', display: 'list', items },
      {
        type: 'button',
        label: t(WIDGET_TEXTS.refreshImages),
        icon: 'refresh-cw',
        style: 'secondary',
        action: { key: WIDGET_ACTIONS.REFRESH_IMAGES },
      },
    ],
  };
}

/**
 * The subtitle and the badge of a camera row.
 *
 * The badge is the type of the last detection, in its colour; the subtitle
 * its time, after "Offline" when the camera stopped answering, before the
 * battery level of a battery camera.
 * @param {object} view - What `cameraView` returned.
 * @param {string} language - The user's language.
 * @param {number} now - The current time, in ms.
 * @returns {{ subtitle: string, badge?: object }} The row parts.
 * @example
 * overviewRow(view, 'fr', Date.now());
 */
function overviewRow(view, language, now) {
  const t = (text) => pick(text, language);
  const active = view.detections.find((detection) => detection.active);
  const latest =
    active || view.detections.filter((detection) => detection.at).sort((a, b) => b.at - a.at)[0];
  const level = view.battery?.level;
  const parts = [];
  if (view.offline) {
    // First: a narrow column cuts the end of the line.
    parts.push(t(WIDGET_TEXTS.offline));
  }
  parts.push(latest ? detectionValue(latest, language, now) : t(WIDGET_TEXTS.noDetection));
  // An offline camera's level is its last reading, not worth the room.
  if (!view.offline && Number.isFinite(level)) {
    parts.push(`${t(WIDGET_TEXTS.battery)} ${formatPercent(level, language)}`);
  }
  const row = { subtitle: parts.join(' · ') };
  if (latest) {
    row.badge = { text: t(WIDGET_TEXTS.kinds[latest.key]), color: KIND_COLORS[latest.key] };
  }
  return row;
}

/**
 * The identity of a saved detection, to keep showing it while new ones come.
 * @param {{ camera: string, kind: string, at: number }} entry - The detection.
 * @returns {string} The id.
 * @example
 * detectionId({ camera: 'reolink:UID', kind: 'people', at: 1 }); // 'reolink:UID|people|1'
 */
export function detectionId(entry) {
  return `${entry.camera}|${entry.kind}|${entry.at}`;
}

/**
 * Where each detections widget stands: its filter and the detection shown.
 *
 * Kept by the integration for each widget settings (the core sends no widget
 * id), in memory: after a restart, every camera and type, the newest one.
 * @example
 * const browser = new DetectionsBrowser();
 * browser.stateOf({ cameras: [] }); // { camera: 'all', kind: 'all', shown: null }
 */
export class DetectionsBrowser {
  constructor() {
    /** @type {Map<string, { camera: string, kind: string, shown: string|null }>} */
    this.states = new Map();
  }

  /**
   * The state of the widgets with these settings.
   * @param {object} settings - The widget settings.
   * @returns {{ camera: string, kind: string, shown: string|null }} Its state;
   * `shown` null follows the newest detection.
   * @example
   * browser.stateOf(settings);
   */
  stateOf(settings) {
    const cameras = Array.isArray(settings?.cameras) ? [...settings.cameras].sort() : [];
    const key = JSON.stringify(cameras);
    let state = this.states.get(key);
    if (!state) {
      state = { camera: ALL, kind: ALL, shown: null };
      this.states.set(key, state);
    }
    return state;
  }
}

/**
 * The detections a widget shows, newest first, with its filter made valid: a
 * camera no longer shown, or a type none of them has, falls back to all.
 * @param {object[]} entries - The saved detections, newest first.
 * @param {{ camera: string, kind: string }} state - The widget state.
 * @param {{ id: string }[]} cameras - The cameras of the widget.
 * @param {string[]} kinds - The detection types these cameras have.
 * @returns {{ camera: string, kind: string, list: object[] }} The filter and
 * the matching detections.
 * @example
 * matchingDetections(images.list(), state, cameras, ['motion', 'people']);
 */
export function matchingDetections(entries, state, cameras, kinds) {
  const shown = new Set(cameras.map((camera) => camera.id));
  const camera = shown.has(state.camera) ? state.camera : ALL;
  const kind = kinds.includes(state.kind) ? state.kind : ALL;
  const list = entries.filter(
    (entry) =>
      shown.has(entry.camera) &&
      (camera === ALL || entry.camera === camera) &&
      (kind === ALL || entry.kind === kind),
  );
  return { camera, kind, list };
}

/**
 * The position of the detection shown in the matching ones.
 * @param {object[]} list - The matching detections, newest first.
 * @param {{ shown: string|null }} state - The widget state.
 * @returns {number} Its index; the newest (0) when it is gone.
 * @example
 * shownIndex(list, state);
 */
export function shownIndex(list, state) {
  const index = state.shown ? list.findIndex((entry) => detectionId(entry) === state.shown) : -1;
  return index === -1 ? 0 : index;
}

/**
 * Move to an older (+1) or a newer (-1) detection.
 * @param {{ shown: string|null }} state - The widget state, changed in place.
 * @param {object[]} list - The matching detections, newest first.
 * @param {number} step - +1 older, -1 newer.
 * @returns {boolean} False at the end of the list.
 * @example
 * browseDetections(state, list, 1);
 */
export function browseDetections(state, list, step) {
  const next = shownIndex(list, state) + step;
  if (next < 0 || next >= list.length) {
    return false;
  }
  // Back on the newest: follow the ones to come, as before browsing.
  state.shown = next === 0 ? null : detectionId(list[next]);
  return true;
}

/**
 * The content of the detections widget.
 * @param {object} params - What it shows.
 * @param {object[]} params.entries - The saved detections, newest first.
 * @param {{ camera: string, kind: string, shown: string|null }} params.state - Its state.
 * @param {{ id: string, name: string }[]} params.cameras - Its cameras, in order.
 * @param {string[]} params.kinds - The detection types these cameras have.
 * @param {string} params.language - The user's language.
 * @param {number} [params.now] - The current time, in ms.
 * @returns {object} The widget content.
 * @example
 * buildDetectionsContent({ entries, state, cameras, kinds, language: 'fr' });
 */
export function buildDetectionsContent({
  entries,
  state,
  cameras,
  kinds,
  language,
  now = Date.now(),
}) {
  const t = (text) => pick(text, language);
  if (cameras.length === 0) {
    return {
      ttl_seconds: detectionsTtl(now),
      components: [{ type: 'text', variant: 'body', text: t(WIDGET_TEXTS.noCamera) }],
    };
  }
  const names = new Map(cameras.map((camera) => [camera.id, camera.name]));
  const { camera, kind, list } = matchingDetections(entries, state, cameras, kinds);
  const components = [];

  if (list.length > 0) {
    const index = shownIndex(list, state);
    const entry = list[index];
    const what = `${t(WIDGET_TEXTS.kinds[entry.kind] ?? { en: entry.kind })} · ${names.get(entry.camera)}`;
    const position = t(widgetPosition(index + 1, list.length));
    const when = formatWhen(entry.at, language, now);
    components.push(
      // The end first: cut, the caption keeps the time and the position.
      {
        type: 'text',
        variant: 'caption',
        text: `${clip(what, 80 - when.length - position.length - 6)} · ${when} (${position})`,
      },
      { type: 'image', key: entry.key, alt: clip(what, 100), fit: 'contain' },
    );
  } else {
    components.push({ type: 'text', variant: 'body', text: t(WIDGET_TEXTS.noDetectionImage) });
  }

  components.push({
    type: 'status',
    items: [
      {
        label: t(WIDGET_TEXTS.camera),
        value: clip(camera === ALL ? t(WIDGET_TEXTS.allCameras) : names.get(camera), 40),
      },
      {
        label: t(WIDGET_TEXTS.type),
        value: kind === ALL ? t(WIDGET_TEXTS.allTypes) : t(WIDGET_TEXTS.kinds[kind]),
      },
    ],
  });

  // Always the four buttons, so that none moves: at an end, or with nothing
  // to browse, Older and Newer answer with a message.
  components.push(
    {
      type: 'button',
      label: t(WIDGET_TEXTS.older),
      icon: 'chevron-left',
      style: 'secondary',
      action: { key: WIDGET_ACTIONS.OLDER },
    },
    {
      type: 'button',
      label: t(WIDGET_TEXTS.newer),
      icon: 'chevron-right',
      style: 'secondary',
      action: { key: WIDGET_ACTIONS.NEWER },
    },
    {
      type: 'button',
      label: t(WIDGET_TEXTS.camera),
      icon: 'video',
      style: 'secondary',
      action: {
        key: WIDGET_ACTIONS.FILTER_CAMERA,
        fields: [
          {
            key: 'camera',
            type: 'select',
            required: true,
            label: WIDGET_TEXTS.camera,
            options: [
              { value: ALL, label: WIDGET_TEXTS.allCameras },
              ...cameras.map((entry) => ({ value: entry.id, label: { en: clip(entry.name, 40) } })),
            ],
            default: camera,
          },
        ],
      },
    },
    {
      type: 'button',
      label: t(WIDGET_TEXTS.type),
      icon: 'tag',
      style: 'secondary',
      action: {
        key: WIDGET_ACTIONS.FILTER_TYPE,
        fields: [
          {
            key: 'type',
            type: 'select',
            required: true,
            label: WIDGET_TEXTS.type,
            options: [
              { value: ALL, label: WIDGET_TEXTS.allTypes },
              ...kinds.map((entry) => ({ value: entry, label: WIDGET_TEXTS.kinds[entry] })),
            ],
            default: kind,
          },
        ],
      },
    },
  );
  return { ttl_seconds: detectionsTtl(now), components };
}

/**
 * Asks the core to refresh the widgets, at most once per interval.
 *
 * The core drops the requests beyond one per 10 seconds per widget, silently:
 * a detection that ends right after the image of its start would then never
 * show. So the requests in between are held and sent as one, at the end of
 * the interval.
 * @example
 * const nudger = new WidgetNudger({ gladys, keys: ['camera', 'overview'] });
 * nudger.nudge();
 */
export class WidgetNudger {
  /**
   * @param {object} options - The dependencies.
   * @param {object} options.gladys - The SDK instance.
   * @param {string[]} options.keys - The widgets to refresh.
   * @param {number} [options.intervalMs] - The minimum time between two.
   * @param {() => number} [options.now] - The clock; replaced in the tests.
   */
  constructor({ gladys, keys, intervalMs = WIDGET_NUDGE_INTERVAL_MS, now = Date.now }) {
    this.gladys = gladys;
    this.keys = keys;
    this.intervalMs = intervalMs;
    this.now = now;
    this.lastAt = -Infinity;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
  }

  /**
   * Ask for a refresh, now or at the end of the interval.
   * @example
   * nudger.nudge();
   */
  nudge() {
    if (this.timer) {
      return;
    }
    const wait = this.lastAt + this.intervalMs - this.now();
    if (wait <= 0) {
      this.send();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.send();
    }, wait);
    this.timer.unref?.();
  }

  /**
   * Send the refresh requests.
   * @example
   * nudger.send();
   */
  send() {
    this.lastAt = this.now();
    for (const key of this.keys) {
      try {
        this.gladys.requestWidgetRefresh(key);
      } catch {
        // Only a malformed key throws, and the keys are constants.
      }
    }
  }

  /**
   * Drop a refresh still waiting, at shutdown.
   * @example
   * nudger.stop();
   */
  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
