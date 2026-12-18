// -----------------------------------------------------------------------------
// The dashboard widgets: what they show, checked against the core vocabulary
// with the SDK's own validator ([] = rendered exactly as sent).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';

import {
  WIDGETS,
  WIDGET_ACTIONS,
  OVERVIEW_MAX_CAMERAS,
  WidgetNudger,
  cameraView,
  buildCameraContent,
  buildOverviewContent,
  formatWhen,
  KIND_COLORS,
  ALL,
  DetectionsBrowser,
  buildDetectionsContent,
  matchingDetections,
  browseDetections,
} from '../src/widgets.js';
import { DETECTION_KINDS } from '../src/reolink/events.js';
import { WidgetImages } from '../src/widgetImages.js';
import { buildDevice } from '../src/devices.js';
import { fakeGladys } from './helpers/fakeGladys.js';
import { SAMPLE_CAMERAS } from './helpers/samples.js';

const IMAGE = 'image/jpg;base64,/9j/4AAQSkZJRgABAQ';
const NOW = new Date(2026, 11, 18, 15, 0).getTime();

/**
 * A device as `getDevices` returns it: the published features with their last
 * values.
 * @param {object} camera - A sample camera.
 * @param {Record<string, object>} [values] - Extra fields per feature suffix.
 * @returns {object} The device.
 */
function deviceWith(camera, values = {}) {
  const device = buildDevice(fakeGladys(), camera);
  device.features = device.features.map((feature) => ({
    ...feature,
    ...values[feature.external_id.split(':').pop()],
  }));
  return device;
}

/**
 * The sources of `cameraView`, all quiet unless told otherwise.
 * @param {object} [overrides] - What to change.
 * @returns {object} The sources.
 */
function sources({ times = {}, detecting = [], offline = [], levels = {} } = {}) {
  return {
    gladys: fakeGladys(),
    images: new WidgetImages({ shrink: async (jpeg) => jpeg }),
    detectionLog: { timesOf: () => ({ ...times }) },
    watcher: { isDetecting: (featureId) => detecting.some((s) => featureId.endsWith(`:${s}`)) },
    reachability: { isOffline: (externalId) => offline.includes(externalId) },
    batteryGuard: { levelOf: (externalId) => levels[externalId] ?? null },
  };
}

const byType = (content, type) => content.components.filter((c) => c.type === type);

test('the camera widget: image, detections and the four buttons of a PTZ camera', () => {
  const device = deviceWith(SAMPLE_CAMERAS.wiredPtz, {
    image: { last_value_string: IMAGE },
    floodlight: { last_value: 0 },
    siren: { last_value: 0 },
  });
  const view = cameraView(
    device,
    sources({ times: { people: NOW - 60_000 }, detecting: ['motion'] }),
  );
  const content = buildCameraContent(view, 'fr', NOW);

  assert.deepEqual(validateWidgetContent(content), []);
  const [image] = byType(content, 'image');
  assert.match(image.key, /^img-[0-9a-f]{20}$/);
  assert.equal(image.fit, 'contain');

  const [status] = byType(content, 'status');
  assert.deepEqual(
    status.items.map((item) => [item.label, item.value, item.color]),
    [
      ['Mouvement', 'en cours', 'warning'],
      ['Personne', formatWhen(NOW - 60_000, 'fr', NOW), 'neutral'],
      ['Véhicule', 'aucune', 'neutral'],
      ['Animal', 'aucune', 'neutral'],
    ],
  );

  const buttons = byType(content, 'button');
  assert.deepEqual(
    buttons.map((button) => button.label),
    ['Nouvelle image', 'Allumer le projecteur', 'Sirène', 'Préréglage'],
  );
  assert.deepEqual(buttons[0].action, { key: WIDGET_ACTIONS.TAKE_IMAGE });
  assert.equal(buttons[1].device_feature, `${device.external_id}:floodlight`);
  assert.equal(buttons[1].value, 1);
  // Sounding the siren asks first.
  assert.deepEqual(buttons[2].action, { key: WIDGET_ACTIONS.SIREN, confirm: true });
  assert.equal(buttons[2].style, 'danger');
  // The presets the camera saved, chosen in a form.
  const [field] = buttons[3].action.fields;
  assert.deepEqual(
    field.options.map((option) => [option.value, option.label.en]),
    SAMPLE_CAMERAS.wiredPtz.presets.map((preset) => [String(preset.id), preset.name]),
  );
  // No battery on a wired camera.
  assert.deepEqual(byType(content, 'value'), []);
});

test('a siren this run turned on offers to stop it, even before Gladys has the value', () => {
  const device = deviceWith(SAMPLE_CAMERAS.wiredPtz, { siren: { last_value: 0 } });
  const view = cameraView(device, { ...sources(), sirens: new Set([device.external_id]) });
  const content = buildCameraContent(view, 'fr', NOW);
  const stop = byType(content, 'button').find((button) => button.label === 'Arrêter la sirène');
  assert.deepEqual(stop.action, { key: WIDGET_ACTIONS.SIREN_STOP });
});

test('a lit spotlight and a sounding siren offer to stop them, without confirmation', () => {
  const device = deviceWith(SAMPLE_CAMERAS.wiredPtz, {
    floodlight: { last_value: 1 },
    siren: { last_value: 1 },
  });
  const content = buildCameraContent(cameraView(device, sources()), 'en', NOW);
  const buttons = byType(content, 'button');
  assert.deepEqual(
    buttons.map((button) => [button.label, button.value]),
    [
      ['New image', undefined],
      ['Turn the spotlight off', 0],
      ['Stop the siren', undefined],
      ['Preset', undefined],
    ],
  );
  assert.deepEqual(buttons[2].action, { key: WIDGET_ACTIONS.SIREN_STOP });
  assert.deepEqual(validateWidgetContent(content), []);
});

test('a battery doorbell: live battery tile, doorbell row, no image yet', () => {
  const device = deviceWith(SAMPLE_CAMERAS.batteryDoorbell);
  const content = buildCameraContent(cameraView(device, sources()), 'fr', NOW);

  assert.deepEqual(validateWidgetContent(content), []);
  assert.deepEqual(byType(content, 'image'), []);
  assert.equal(byType(content, 'text')[0].text, "Pas encore d'image");
  assert.deepEqual(byType(content, 'value'), [
    { type: 'value', label: 'Batterie', device_feature: `${device.external_id}:battery` },
  ]);
  assert.deepEqual(
    byType(content, 'status')[0].items.map((item) => item.label),
    ['Mouvement', 'Personne', 'Sonnette'],
  );
  // No spotlight, siren or preset on this one.
  assert.deepEqual(
    byType(content, 'button').map((button) => button.label),
    ['Nouvelle image'],
  );
});

test('a camera no longer in Gladys says so instead of failing', () => {
  const content = buildCameraContent(null, 'fr', NOW);
  assert.deepEqual(validateWidgetContent(content), []);
  assert.match(content.components[0].text, /n'est plus dans Gladys/);
});

test('the image key changes with the image, never with anything else', () => {
  const device = deviceWith(SAMPLE_CAMERAS.bare, { image: { last_value_string: IMAGE } });
  const shared = sources();
  const first = cameraView(device, shared).images;
  assert.deepEqual(cameraView(device, shared).images, first);

  device.features[0].last_value_string = `${IMAGE}AAAA`;
  const second = cameraView(device, shared).images;
  assert.notEqual(second.full, first.full);
  assert.notEqual(second.thumb, first.thumb);
});

test('the overview: one row per camera, its last detection as a coloured badge', () => {
  const doorbell = deviceWith(SAMPLE_CAMERAS.batteryDoorbell, {
    image: { last_value_string: IMAGE },
  });
  const driveway = deviceWith(SAMPLE_CAMERAS.wiredPtz);
  const shed = deviceWith(SAMPLE_CAMERAS.bare);
  const shared = sources({
    times: { motion: NOW - 3_600_000, people: NOW - 60_000 },
    offline: [shed.external_id],
    levels: { [doorbell.external_id]: 42 },
  });
  const views = [doorbell, driveway, shed].map((device) => cameraView(device, shared));
  const content = buildOverviewContent(views, 'fr', NOW);

  assert.deepEqual(validateWidgetContent(content), []);
  const [list] = byType(content, 'card-list');
  assert.equal(list.display, 'list');
  const [first, second, third] = list.items;

  assert.equal(first.title, 'Front door');
  assert.match(first.image, /^thumb-[0-9a-f]{20}$/);
  // The badge is the type of the latest detection, in its colour; the
  // subtitle its time, then the battery level.
  const latest = formatWhen(NOW - 60_000, 'fr', NOW);
  assert.deepEqual(first.badge, { text: 'Personne', color: KIND_COLORS.people });
  assert.equal(first.subtitle, `${latest} · Batterie 42\u202f%`);

  // A wired camera: no battery. No image yet: no image key.
  assert.deepEqual(second.badge, { text: 'Personne', color: KIND_COLORS.people });
  assert.equal(second.subtitle, latest);
  assert.equal(second.image, undefined);

  // Offline first, so that a narrow column never cuts it.
  assert.deepEqual(third.badge, { text: 'Mouvement', color: KIND_COLORS.motion });
  assert.equal(third.subtitle, `Hors ligne · ${formatWhen(NOW - 3_600_000, 'fr', NOW)}`);

  const [button] = byType(content, 'button');
  assert.deepEqual(button.action, { key: WIDGET_ACTIONS.REFRESH_IMAGES });
});

test('every detection type has its own colour, none grey', () => {
  const colors = DETECTION_KINDS.map(({ key }) => KIND_COLORS[key]);
  assert.ok(colors.every(Boolean), 'a type without a colour');
  assert.equal(new Set(colors).size, colors.length);
  assert.ok(!colors.includes('neutral'));
});

test('the overview shows a detection firing now, and at most 8 cameras', () => {
  const shed = deviceWith(SAMPLE_CAMERAS.bare);
  const view = cameraView(shed, sources({ detecting: ['motion'] }));
  const content = buildOverviewContent(Array(10).fill(view), 'en', NOW);
  const [list] = byType(content, 'card-list');
  assert.equal(list.items.length, OVERVIEW_MAX_CAMERAS);
  assert.equal(list.items[0].subtitle, 'now');
  assert.deepEqual(list.items[0].badge, { text: 'Motion', color: KIND_COLORS.motion });
  assert.deepEqual(validateWidgetContent(content), []);
});

test('an overview with no camera says so', () => {
  const content = buildOverviewContent([], 'en', NOW);
  assert.deepEqual(validateWidgetContent(content), []);
  assert.equal(content.components[0].text, 'No Reolink camera in Gladys yet.');
});

test('a time is the hour today, the date and the hour before', () => {
  assert.equal(formatWhen(new Date(2026, 11, 18, 9, 5).getTime(), 'fr', NOW), '09:05');
  // Seen days later, a time alone would not say which day.
  assert.equal(formatWhen(new Date(2026, 11, 17, 9, 5).getTime(), 'fr', NOW), '17/12/26 09:05');
  assert.equal(formatWhen(new Date(2025, 0, 2, 23, 59).getTime(), 'fr', NOW), '02/01/25 23:59');
});

test('the widget refreshes are sent at once, then held and grouped', async () => {
  const sent = [];
  let now = 0;
  const nudger = new WidgetNudger({
    gladys: { requestWidgetRefresh: (key) => sent.push(key) },
    keys: [WIDGETS.CAMERA, WIDGETS.OVERVIEW],
    intervalMs: 30,
    now: () => now,
  });
  nudger.nudge();
  assert.deepEqual(sent, ['camera', 'overview']);

  // Within the interval: held, and two requests make one.
  now = 10;
  nudger.nudge();
  nudger.nudge();
  assert.equal(sent.length, 2);
  now = 30;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(sent, ['camera', 'overview', 'camera', 'overview']);
  nudger.stop();
});

test('the overview row: no detection yet, no badge', () => {
  const doorbell = deviceWith(SAMPLE_CAMERAS.batteryDoorbell);
  const view = cameraView(doorbell, sources({ levels: { [doorbell.external_id]: 85 } }));
  const [row] = buildOverviewContent([view], 'fr', NOW).components[0].items;
  assert.equal(row.badge, undefined);
  assert.equal(row.subtitle, 'Aucune détection · Batterie 85\u202f%');
});

// --- The detections widget ---------------------------------------------------

const DOORBELL = { id: 'reolink:UID1', name: 'Sonnette' };
const GATE = { id: 'reolink:UID2', name: 'Portail' };
const KINDS = ['motion', 'people', 'vehicle'];
/** Newest first, as `DetectionImages.list()` gives them. */
const ENTRIES = [
  { camera: DOORBELL.id, kind: 'motion', at: NOW - 60_000, key: 'det-00000000000000000003' },
  { camera: GATE.id, kind: 'vehicle', at: NOW - 3_600_000, key: 'det-00000000000000000002' },
  {
    camera: DOORBELL.id,
    kind: 'people',
    at: new Date(2026, 11, 17, 14, 2).getTime(),
    key: 'det-00000000000000000001',
  },
];

/**
 * The content of a detections widget showing both cameras.
 * @param {object} state - Its state.
 * @param {object[]} [entries] - The saved detections.
 * @returns {object} The content.
 */
const detectionsContent = (state, entries = ENTRIES) =>
  buildDetectionsContent({
    entries,
    state,
    cameras: [DOORBELL, GATE],
    kinds: KINDS,
    language: 'fr',
    now: NOW,
  });

test('the detections widget shows the newest image, its filter and four buttons', () => {
  const state = new DetectionsBrowser().stateOf({ cameras: [] });
  const content = detectionsContent(state);
  assert.deepEqual(validateWidgetContent(content), []);

  const [caption] = byType(content, 'text');
  assert.equal(caption.variant, 'caption');
  assert.equal(
    caption.text,
    `Mouvement · Sonnette · ${formatWhen(NOW - 60_000, 'fr', NOW)} (1 sur 3)`,
  );
  const [image] = byType(content, 'image');
  assert.equal(image.key, 'det-00000000000000000003');
  assert.equal(image.fit, 'contain');

  const [status] = byType(content, 'status');
  assert.deepEqual(
    status.items.map((item) => [item.label, item.value]),
    [
      ['Caméra', 'Toutes'],
      ['Type', 'Tous'],
    ],
  );

  const buttons = byType(content, 'button');
  // Named like the status rows they change.
  assert.deepEqual(
    buttons.map((button) => button.label),
    ['Plus ancienne', 'Plus récente', 'Caméra', 'Type'],
  );
  const [, , camera, type] = buttons;
  assert.deepEqual(
    camera.action.fields[0].options.map((option) => option.value),
    [ALL, DOORBELL.id, GATE.id],
  );
  assert.equal(camera.action.fields[0].default, ALL);
  assert.deepEqual(
    type.action.fields[0].options.map((option) => option.value),
    [ALL, ...KINDS],
  );
});

test('an older detection shows its date, and the filter narrows what is browsed', () => {
  const state = { camera: DOORBELL.id, kind: 'people', shown: null };
  const content = detectionsContent(state);
  assert.deepEqual(validateWidgetContent(content), []);
  // Seen days later, the day is there.
  assert.equal(byType(content, 'text')[0].text, 'Personne · Sonnette · 17/12/26 14:02 (1 sur 1)');
  assert.deepEqual(
    byType(content, 'status')[0].items.map((item) => item.value),
    ['Sonnette', 'Personne'],
  );
  const [, , camera, type] = byType(content, 'button');
  assert.equal(camera.action.fields[0].default, DOORBELL.id);
  assert.equal(type.action.fields[0].default, 'people');
});

test('older and newer move through the matching detections, and stop at the ends', () => {
  const state = { camera: ALL, kind: ALL, shown: null };
  const { list } = matchingDetections(ENTRIES, state, [DOORBELL, GATE], KINDS);
  assert.equal(browseDetections(state, list, -1), false, 'already the newest');
  assert.equal(browseDetections(state, list, 1), true);
  assert.equal(byType(detectionsContent(state), 'image')[0].key, 'det-00000000000000000002');
  assert.equal(browseDetections(state, list, 1), true);
  assert.equal(browseDetections(state, list, 1), false, 'no older one');

  // A new detection while browsing: the one shown stays.
  const newer = [
    { camera: GATE.id, kind: 'motion', at: NOW, key: 'det-00000000000000000004' },
    ...ENTRIES,
  ];
  assert.equal(byType(detectionsContent(state, newer), 'image')[0].key, 'det-00000000000000000001');
  assert.match(byType(detectionsContent(state, newer), 'text')[0].text, /\(4 sur 4\)$/);

  // Back on the newest, the widget follows the ones to come again.
  const { list: all } = matchingDetections(newer, state, [DOORBELL, GATE], KINDS);
  while (browseDetections(state, all, -1));
  assert.equal(state.shown, null);
});

test('a filter on a camera no longer shown, or a type none has, falls back to all', () => {
  const state = { camera: 'reolink:gone', kind: 'animal', shown: null };
  const { camera, kind, list } = matchingDetections(ENTRIES, state, [DOORBELL, GATE], KINDS);
  assert.equal(camera, ALL);
  assert.equal(kind, ALL);
  assert.equal(list.length, 3);
  // The detections of a camera outside the widget are not shown.
  assert.equal(matchingDetections(ENTRIES, state, [GATE], KINDS).list.length, 1);
});

test('the detections widget with nothing saved yet keeps its filter buttons', () => {
  const content = detectionsContent({ camera: ALL, kind: ALL, shown: null }, []);
  assert.deepEqual(validateWidgetContent(content), []);
  assert.match(byType(content, 'text')[0].text, /^Pas encore d'image de détection/);
  assert.equal(byType(content, 'image').length, 0);
  assert.deepEqual(
    byType(content, 'button').map((button) => button.action.key),
    ['filter_camera', 'filter_type'],
  );

  const none = buildDetectionsContent({
    entries: [],
    state: {},
    cameras: [],
    kinds: [],
    language: 'en',
    now: NOW,
  });
  assert.deepEqual(validateWidgetContent(none), []);
  assert.equal(none.components[0].text, 'No Reolink camera in Gladys yet.');
});

test('a long camera name is cut, never the time and the position', () => {
  const long = {
    id: GATE.id,
    name: 'Caméra du portail principal côté rue, près de la boîte aux lettres',
  };
  const content = buildDetectionsContent({
    entries: ENTRIES,
    state: { camera: GATE.id, kind: ALL, shown: null },
    cameras: [DOORBELL, long],
    kinds: KINDS,
    language: 'fr',
    now: NOW,
  });
  assert.deepEqual(validateWidgetContent(content), []);
  const [caption] = byType(content, 'text');
  assert.ok(caption.text.length <= 80, caption.text);
  assert.match(caption.text, /… · \d\d:\d\d \(1 sur 1\)$/);
});

test('each widget settings has its own state', () => {
  const browser = new DetectionsBrowser();
  const one = browser.stateOf({ cameras: ['b', 'a'] });
  one.kind = 'people';
  assert.equal(browser.stateOf({ cameras: ['a', 'b'] }).kind, 'people', 'same cameras, any order');
  assert.equal(browser.stateOf({ cameras: [] }).kind, ALL);
});
