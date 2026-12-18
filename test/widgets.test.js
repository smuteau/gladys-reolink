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
} from '../src/widgets.js';
import { WidgetImages } from '../src/widgetImages.js';
import { buildDevice } from '../src/devices.js';
import { fakeGladys } from './helpers/fakeGladys.js';
import { SAMPLE_CAMERAS } from './helpers/samples.js';

const IMAGE = 'image/jpg;base64,/9j/4AAQSkZJRgABAQ';
const THRESHOLDS = { pauseRefresh: 50, stopAll: 30 };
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

test('the overview: one row per camera, last detection, battery or offline badge', () => {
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
  const content = buildOverviewContent(views, 'fr', THRESHOLDS, NOW);

  assert.deepEqual(validateWidgetContent(content), []);
  const [list] = byType(content, 'card-list');
  assert.equal(list.display, 'list');
  const [first, second, third] = list.items;

  assert.equal(first.title, 'Front door');
  assert.match(first.image, /^thumb-[0-9a-f]{20}$/);
  // The latest of the times, with its kind.
  assert.equal(first.subtitle, `Personne · ${formatWhen(NOW - 60_000, 'fr', NOW)}`);
  // Below the pause threshold: orange.
  assert.deepEqual(first.badge, { text: '42\u202f%', color: 'warning' });

  // A wired camera that answers: the badge is the type of its last detection,
  // in its colour, and the subtitle its time. No image yet: no image key.
  assert.deepEqual(second.badge, { text: 'Personne', color: 'warning' });
  assert.equal(second.subtitle, formatWhen(NOW - 60_000, 'fr', NOW));
  assert.equal(second.image, undefined);
  assert.deepEqual(third.badge, { text: 'Hors ligne', color: 'danger' });

  const [button] = byType(content, 'button');
  assert.deepEqual(button.action, { key: WIDGET_ACTIONS.REFRESH_IMAGES });
});

test('the overview colours the battery by the thresholds of the configuration', () => {
  const doorbell = deviceWith(SAMPLE_CAMERAS.batteryDoorbell);
  const badgeAt = (level) => {
    const view = cameraView(doorbell, sources({ levels: { [doorbell.external_id]: level } }));
    return buildOverviewContent([view], 'en', THRESHOLDS, NOW).components[0].items[0].badge;
  };
  assert.deepEqual(badgeAt(80), { text: '80%' });
  assert.deepEqual(badgeAt(49), { text: '49%', color: 'warning' });
  assert.deepEqual(badgeAt(29), { text: '29%', color: 'danger' });
});

test('the overview shows a detection firing now, and at most 8 cameras', () => {
  const shed = deviceWith(SAMPLE_CAMERAS.bare);
  const view = cameraView(shed, sources({ detecting: ['motion'] }));
  const content = buildOverviewContent(Array(10).fill(view), 'en', THRESHOLDS, NOW);
  const [list] = byType(content, 'card-list');
  assert.equal(list.items.length, OVERVIEW_MAX_CAMERAS);
  assert.equal(list.items[0].subtitle, 'now');
  assert.deepEqual(list.items[0].badge, { text: 'Motion', color: 'neutral' });
  assert.deepEqual(validateWidgetContent(content), []);
});

test('an overview with no camera says so', () => {
  const content = buildOverviewContent([], 'en', THRESHOLDS, NOW);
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
    keys: Object.values(WIDGETS),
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

test('the overview row: a battery above the pause threshold goes to the subtitle', () => {
  const doorbell = deviceWith(SAMPLE_CAMERAS.batteryDoorbell);
  const times = { motion: NOW - 3_600_000, people: NOW - 60_000 };
  const row = (level, extra = {}) =>
    buildOverviewContent(
      [
        cameraView(
          doorbell,
          sources({ times, levels: { [doorbell.external_id]: level }, ...extra }),
        ),
      ],
      'fr',
      THRESHOLDS,
      NOW,
    ).components[0].items[0];

  // Fine battery: the badge is the detection, the level joins the time.
  const fine = row(85);
  assert.deepEqual(fine.badge, { text: 'Personne', color: 'warning' });
  assert.equal(fine.subtitle, `${formatWhen(NOW - 60_000, 'fr', NOW)} · 85\u202f%`);

  // Below the threshold where nothing is captured: red, the detection moves
  // to the subtitle.
  const empty = row(20);
  assert.deepEqual(empty.badge, { text: '20\u202f%', color: 'danger' });
  assert.equal(empty.subtitle, `Personne · ${formatWhen(NOW - 60_000, 'fr', NOW)}`);

  // No detection yet: the level, without colour.
  const quiet = buildOverviewContent(
    [cameraView(doorbell, sources({ levels: { [doorbell.external_id]: 85 } }))],
    'fr',
    THRESHOLDS,
    NOW,
  ).components[0].items[0];
  assert.deepEqual(quiet.badge, { text: '85\u202f%' });
  assert.equal(quiet.subtitle, 'Aucune détection');
});
