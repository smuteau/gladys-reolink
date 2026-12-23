// -----------------------------------------------------------------------------
// index.js end to end, against the fake Gladys of the SDK.
//
// index.js builds its own `GladysIntegration` and connects on import, so the
// SDK module is mocked to hand it the fake instead, and the two modules that
// reach a camera (the session pool and the snapshot) are mocked to answer a
// scripted camera. Nothing touches the network.
//
// Needs `--experimental-test-module-mocks` (see the `test` script).
// -----------------------------------------------------------------------------

import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import * as sdk from '@gladysassistant/integration-sdk';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';

import { buildChimeDevice, buildDevice } from '../src/devices.js';
import { fakeGladys, fakeApi, fakeChimes } from './helpers/fakeGladys.js';
import { SAMPLE_CAMERAS } from './helpers/samples.js';
import { CAPABILITIES } from '../src/reolink/constants.js';
import {
  MESSAGES,
  apiOff,
  passwordNeeded,
  duplicateDevices,
  joinMessages,
} from '../src/messages.js';

const IMAGE = 'image/jpg;base64,/9j/AAAA';

// A wired camera with a spotlight and infrared LEDs, without ONVIF so that no
// event stream is opened.
const camera = { ...SAMPLE_CAMERAS.wiredPtz, onvifPort: 0 };
const device = buildDevice(fakeGladys(), camera);
const featureId = (suffix) => `${device.external_id}:${suffix}`;

const answers = {
  GetWhiteLed: { WhiteLed: { state: 1, mode: 1 } },
  GetIrLights: { IrLights: { state: 'Auto' } },
  GetMdState: { state: 0 },
  GetAiState: {},
  SetWhiteLed: { rspCode: 200 },
  SetIrLights: { rspCode: 200 },
};
const api = fakeApi(answers);

const gladys = createFakeGladys({
  selector: 'ext-dev-reolink',
  config: { username: 'admin', password: 'secret' },
});

const { default: _default, ...namedExports } = sdk;
mock.module('@gladysassistant/integration-sdk', {
  namedExports: {
    ...namedExports,
    GladysIntegration: function GladysIntegration() {
      return gladys;
    },
  },
});
mock.module('../src/reolink/sessions.js', {
  namedExports: {
    SessionPool: class {
      for() {
        return { api, camera: { name: camera.name, channel: 0 } };
      }
      drop() {}
      reset() {}
    },
  },
});
// The network sweep would ask real addresses: it answers what a test sets in
// `sweep.result`, and counts its runs.
const sweep = { runs: 0, running: 0, mostAtOnce: 0, result: { api: [], apiOff: [] } };
mock.module('../src/reolink/sweep.js', {
  namedExports: {
    sweepLocalNetwork: async () => {
      sweep.runs += 1;
      sweep.running += 1;
      sweep.mostAtOnce = Math.max(sweep.mostAtOnce, sweep.running);
      await sleep(20);
      sweep.running -= 1;
      return sweep.result;
    },
  },
});
mock.module('../src/reolink/snapshot.js', {
  namedExports: { captureImage: async () => IMAGE, reencode: async (jpeg) => jpeg },
});

await import('../index.js');
// index.js connects on its own: wait for its `connected` handler to settle.
for (let i = 0; i < 100 && gladys.fake.connectionStatuses.length === 0; i += 1) {
  await sleep(10);
}

after(() => gladys.fake.shutdown());

/** The states published for one feature, in order. */
const statesOf = (suffix) =>
  gladys.fake.states
    .filter((state) => state.device_feature_external_id === featureId(suffix))
    .map((state) => state.state);

test('a camera just created gets its actuators, detections and image at once', async () => {
  await gladys.fake.deviceCreated(device);

  assert.deepEqual(statesOf('floodlight'), [1]);
  assert.deepEqual(statesOf('ir-lights'), [1]);
  // The first round initialises the sensors to "quiet".
  assert.deepEqual(statesOf('motion'), [0]);
  assert.deepEqual(
    gladys.fake.cameraImages.map((entry) => entry.device_external_id),
    [device.external_id],
  );
});

test('a poll publishes the actuators only when they change', async () => {
  await gladys.fake.poll(device);
  assert.deepEqual(statesOf('floodlight'), [1]);
});

test('a camera created again is published again, unchanged values included', async () => {
  await gladys.fake.deviceDeleted(device);
  await gladys.fake.deviceCreated(device);
  assert.deepEqual(statesOf('floodlight'), [1, 1]);
  assert.deepEqual(statesOf('motion'), [0, 0]);
});

test('switching the spotlight reports its new state without waiting for a poll', async () => {
  const spotlight = device.features.find((feature) => feature.external_id.endsWith(':floodlight'));
  const ack = await gladys.fake.setValue(device, spotlight, 0);
  assert.equal(ack.success, true, ack.error);
  assert.equal(gladys.fake.lastState(featureId('floodlight')), 0);
});

test('switching the infrared LEDs reports their new state too', async () => {
  const infrared = device.features.find((feature) => feature.external_id.endsWith(':ir-lights'));
  const ack = await gladys.fake.setValue(device, infrared, 0);
  assert.equal(ack.success, true, ack.error);
  assert.equal(gladys.fake.lastState(featureId('ir-lights')), 0);
});

// The sound of a doorbell, on the same scripted API.
const audio = { AudioCfg: { volume: 85, visitorLoudspeaker: 1 } };
const soundCapabilities = [CAPABILITIES.DOORBELL, CAPABILITIES.VOLUME, CAPABILITIES.BUTTON_SOUND];

/**
 * Build a doorbell with its sound settings, and count how often they are read.
 * @param {string} platformId - Its id.
 * @param {string[]} [capabilities] - What it can do on top.
 * @returns {object} The device, its states and its reads.
 */
function soundDoorbell(platformId, capabilities = []) {
  const doorbell = buildDevice(fakeGladys(), {
    ...SAMPLE_CAMERAS.bare,
    platformId,
    capabilities: [...soundCapabilities, ...capabilities],
  });
  return {
    doorbell,
    set: (suffix, value) =>
      gladys.fake.setValue(
        doorbell,
        doorbell.features.find((feature) => feature.external_id.endsWith(`:${suffix}`)),
        value,
      ),
    states: (suffix) =>
      gladys.fake.states
        .filter((state) => state.device_feature_external_id === `${doorbell.external_id}:${suffix}`)
        .map((state) => state.state),
    reads: () => api.batches.flat().filter(({ cmd }) => cmd === 'GetAudioCfg').length,
  };
}

/** The last sound setting sent to the doorbell. */
const lastSound = () =>
  api.batches
    .flat()
    .filter(({ cmd }) => cmd === 'SetAudioCfg')
    .at(-1)?.param.AudioCfg;

test('the sound of a doorbell follows the Reolink app, and is commanded from Gladys', async () => {
  answers.GetAudioCfg = audio;
  answers.SetAudioCfg = { rspCode: 200 };
  const { doorbell, set, states } = soundDoorbell('UIDSOUND00000001');

  await gladys.fake.poll(doorbell);
  assert.deepEqual(states('volume'), [85]);
  assert.deepEqual(states('button-sound'), [1]);

  // The dashboard slider sends a text, a scene a number.
  for (const [value, volume] of [
    ['37', 37],
    [0, 0],
    [66.6, 67],
  ]) {
    const ack = await set('volume', value);
    assert.equal(ack.success, true, ack.error);
    assert.deepEqual(lastSound(), { channel: 0, volume });
    assert.equal(states('volume').at(-1), volume);
  }

  const ack = await set('button-sound', 0);
  assert.equal(ack.success, true, ack.error);
  assert.deepEqual(lastSound(), { channel: 0, visitorLoudspeaker: 0 });
  assert.equal(states('button-sound').at(-1), 0);

  // Changed in the Reolink app since.
  await gladys.fake.poll(doorbell);
  assert.equal(states('volume').at(-1), 85);
  assert.equal(states('button-sound').at(-1), 1);
});

test('a value that is no volume does not mute the doorbell', async () => {
  const { set } = soundDoorbell('UIDSOUND00000001');
  const before = lastSound();
  for (const value of ['', ' ', 'loud', -1, 101, null]) {
    const ack = await set('volume', value);
    assert.equal(ack.success, false, `"${value}"`);
  }
  assert.deepEqual(lastSound(), before);
});

test('a doorbell on battery is asked for its sound once, not on every poll', async () => {
  const { doorbell, states, reads } = soundDoorbell('UIDSOUND00000002', [CAPABILITIES.BATTERY]);
  const before = reads();
  await gladys.fake.poll({ ...doorbell, features: doorbell.features.slice(0, 3) });
  assert.equal(reads(), before, 'the user has not added these features yet');

  delete answers.GetAudioCfg;
  await gladys.fake.poll(doorbell);
  assert.equal(reads(), before + 1);
  answers.GetAudioCfg = audio;
  await gladys.fake.poll(doorbell);
  assert.equal(reads(), before + 2, 'refused the first time: asked again');
  await gladys.fake.poll(doorbell);
  await gladys.fake.poll(doorbell);
  assert.equal(reads(), before + 2);
  assert.deepEqual(states('volume'), [85]);
});

// A message returned by an action shows in green under its button, a thrown one
// in red: the failures are thrown, with their four languages.
test('refreshing the images reports in green when every camera was captured', async () => {
  const ack = await gladys.fake.action('refresh_images');
  assert.equal(ack.success, true, ack.error);
  assert.equal(ack.data.message.fr, '1 image(s) rafraîchie(s).');
});

test('a scene takes a fresh image of the camera it names', async () => {
  const before = gladys.fake.cameraImages.length;
  const ack = await gladys.fake.sceneAction('take_fresh_image', { camera: device.external_id });
  assert.equal(ack.success, true, ack.error);
  assert.deepEqual(
    gladys.fake.cameraImages.slice(before).map((entry) => entry.device_external_id),
    [device.external_id],
  );
});

test('a scene naming a camera no longer in Gladys fails, with nothing captured', async () => {
  const before = gladys.fake.cameraImages.length;
  const ack = await gladys.fake.sceneAction('take_fresh_image', { camera: 'reolink:gone' });
  assert.equal(ack.success, false);
  assert.match(String(ack.error?.message ?? ack.error), /no longer in Gladys/);
  assert.equal(gladys.fake.cameraImages.length, before);
});

/** The chime of the tests, plugged in and at full volume. */
const HALL = { deviceId: 7, deviceName: 'Hall', netState: 2, volLevel: 4, ledState: 1 };
const chime = buildChimeDevice(fakeGladys(), { id: 7, name: 'Hall' }, camera);
const chimeFeature = (suffix) =>
  chime.features.find((feature) => feature.external_id.endsWith(`:${suffix}`));
const chimeState = (suffix) => gladys.fake.lastState(`${chime.external_id}:${suffix}`);

/**
 * Run a test with a doorbell that answers for its chimes, then put the camera
 * of the other tests back.
 * @param {object} doorbell - From `fakeChimes`.
 * @param {() => Promise<void>} run - The test.
 */
async function withChimes(doorbell, run) {
  const { sendBatch } = api;
  api.sendBatch = (commands) => doorbell.sendBatch(commands);
  try {
    await run();
  } finally {
    api.sendBatch = sendBatch;
  }
}

test('a chime just added shows its volume and its LED, and is read again by the poll', async () => {
  const doorbell = fakeChimes([{ ...HALL }]);
  await withChimes(doorbell, async () => {
    const images = gladys.fake.cameraImages.length;
    await gladys.fake.deviceCreated(chime);
    assert.equal(chimeState('volume'), '4');
    assert.equal(chimeState('led'), 1);

    // Changed in the Reolink app.
    Object.assign(doorbell.chimes[0], { volLevel: 2, ledState: 0 });
    await gladys.fake.poll(chime);
    assert.equal(chimeState('volume'), '2');
    assert.equal(chimeState('led'), 0);

    // Unchanged: nothing is published.
    const published = gladys.fake.states.length;
    await gladys.fake.poll(chime);
    assert.equal(gladys.fake.states.length, published);

    // Out of its socket: the last values stay, and the poll does not fail.
    doorbell.chimes[0].netState = 1;
    await gladys.fake.poll(chime);
    assert.equal(gladys.fake.states.length, published);
    assert.equal(gladys.fake.cameraImages.length, images, 'a chime has no image');
  });
});

test('the chime is turned down and back up, and Gladys gets its real settings', async () => {
  const doorbell = fakeChimes([{ ...HALL }]);
  await withChimes(doorbell, async () => {
    for (const volume of ['0', '4']) {
      const ack = await gladys.fake.setValue(chime, chimeFeature('volume'), volume);
      assert.equal(ack.success, true, ack.error);
      assert.equal(doorbell.chimes[0].volLevel, Number(volume));
      assert.equal(chimeState('volume'), volume);
    }
    const ack = await gladys.fake.setValue(chime, chimeFeature('led'), 0);
    assert.equal(ack.success, true, ack.error);
    assert.deepEqual(doorbell.chimes, [{ ...HALL, ledState: 0 }]);
    assert.equal(chimeState('led'), 0);
  });
});

test('a value that is no volume does not turn the chime down', async () => {
  const doorbell = fakeChimes([{ ...HALL }]);
  await withChimes(doorbell, async () => {
    for (const value of ['', ' ', 'mute', '5', null]) {
      const ack = await gladys.fake.setValue(chime, chimeFeature('volume'), value);
      assert.equal(ack.success, false, `"${value}" was accepted`);
    }
    assert.equal(doorbell.chimes[0].volLevel, 4);
  });
});

test('the volume and the LED changed at the same time are both kept', async () => {
  const doorbell = fakeChimes([{ ...HALL }]);
  const { sendBatch } = doorbell;
  doorbell.sendBatch = async function slow(commands) {
    await sleep(5);
    return sendBatch.call(this, commands);
  };
  await withChimes(doorbell, async () => {
    await Promise.all([
      gladys.fake.setValue(chime, chimeFeature('volume'), '0'),
      gladys.fake.setValue(chime, chimeFeature('led'), 0),
    ]);
    assert.deepEqual(doorbell.chimes, [{ ...HALL, volLevel: 0, ledState: 0 }]);
  });
});

test('choosing a melody plays it, and it can be chosen again', async () => {
  const doorbell = fakeChimes([{ ...HALL }]);
  await withChimes(doorbell, async () => {
    for (let i = 1; i <= 2; i += 1) {
      const before = gladys.fake.states.length;
      const ack = await gladys.fake.setValue(chime, chimeFeature('melody'), 'goodday');
      assert.equal(ack.success, true, ack.error);
      assert.equal(doorbell.rung.length, i);
      // The list goes back to no choice each time.
      assert.deepEqual(
        gladys.fake.states
          .slice(before)
          .map((state) => [state.device_feature_external_id, state.text]),
        [[`${chime.external_id}:melody`, '']],
      );
    }
    assert.deepEqual(doorbell.rung[0], { id: 7, musicId: 6 });
  });
});

test('a chime that fails says why, and the next command goes through', async () => {
  const doorbell = fakeChimes([{ ...HALL, netState: 1 }]);
  await withChimes(doorbell, async () => {
    const failed = await gladys.fake.setValue(chime, chimeFeature('volume'), '0');
    assert.equal(failed.success, false);
    assert.match(String(failed.error?.message ?? failed.error), /is it plugged in/);

    doorbell.chimes[0].netState = 2;
    const ack = await gladys.fake.setValue(chime, chimeFeature('volume'), '0');
    assert.equal(ack.success, true, ack.error);
    assert.equal(doorbell.chimes[0].volLevel, 0);
  });
});

test('a scene asking a chime for an image fails and says what it is', async () => {
  const ack = await gladys.fake.sceneAction('take_fresh_image', { camera: chime.external_id });
  assert.equal(ack.success, false);
  assert.match(String(ack.error?.message ?? ack.error), /"Hall" is a chime, not a camera/);
});

test('a camera whose presets cannot be read turns the preset list red', async () => {
  const send = api.send;
  api.send = async () => {
    throw new Error('REOLINK_TIMEOUT');
  };
  try {
    const ack = await gladys.fake.action('list_presets');
    assert.equal(ack.success, false);
    assert.equal(ack.error.fr, 'Positions enregistrées — Driveway: illisible (REOLINK_TIMEOUT)');
    assert.deepEqual(Object.keys(ack.error), ['en', 'fr', 'de', 'es']);
  } finally {
    api.send = send;
  }
});

// --- Dashboard widgets ---------------------------------------------------------

test('the camera widget shows the last image Gladys has, without capturing', async () => {
  // Gladys hands over the last image of each camera with the devices.
  const stored = gladys.fake.devices.find((entry) => entry.external_id === device.external_id);
  stored.features.find((feature) => feature.category === 'camera').last_value_string = IMAGE;
  const before = api.batches.length;
  const ack = await gladys.fake.widgetGet('camera', {
    settings: { camera: device.external_id },
    language: 'fr',
  });
  assert.equal(ack.success, true, ack.error);
  assert.deepEqual(validateWidgetContent(ack.data.content), []);
  // Showing a dashboard never sends a request to a camera.
  assert.equal(api.batches.length, before);

  const image = ack.data.content.components.find((component) => component.type === 'image');
  const served = await gladys.fake.widgetGetImage(image.key);
  assert.equal(served.success, true, served.error);
  assert.equal(served.data.image, IMAGE.split(',')[1]);
});

test('the "New image" button captures and publishes the camera image', async () => {
  const before = gladys.fake.cameraImages.length;
  const ack = await gladys.fake.widgetAction('camera', 'take_image', undefined, {
    settings: { camera: device.external_id },
  });
  assert.equal(ack.success, true, ack.error);
  assert.equal(ack.data.message.fr, 'Nouvelle image de Driveway.');
  assert.equal(gladys.fake.cameraImages.length, before + 1);
});

test('a widget button that fails says why in the language of the dashboard', async () => {
  // Shown once by the "fr" dashboard above: the failure comes in French.
  const siren = await gladys.fake.widgetAction('camera', 'siren', undefined, {
    settings: { camera: device.external_id },
  });
  assert.equal(siren.success, false);
  assert.match(String(siren.error), /^Driveway n'a pas répondu/);

  // An older core sends the preset button without its form.
  const preset = await gladys.fake.widgetAction('camera', 'preset', undefined, {
    settings: { camera: device.external_id },
  });
  assert.equal(preset.success, false);
  assert.equal(String(preset.error), 'Choisissez un préréglage.');
});

test('the overview lists every camera when none is chosen', async () => {
  const ack = await gladys.fake.widgetGet('overview', {
    settings: { cameras: [] },
    language: 'en',
  });
  assert.equal(ack.success, true, ack.error);
  assert.deepEqual(validateWidgetContent(ack.data.content), []);
  const [list] = ack.data.content.components;
  assert.deepEqual(
    list.items.map((item) => item.title),
    ['Driveway'],
  );
});

test('a widget set to a chime says it is one, and asks for a camera', async () => {
  const notCamera = 'Choisissez une caméra dans les réglages du widget.';
  for (const [widget, settings] of [
    ['camera', { camera: chime.external_id }],
    ['overview', { cameras: [chime.external_id] }],
    ['detections', { cameras: [chime.external_id] }],
  ]) {
    const ack = await gladys.fake.widgetGet(widget, { settings, language: 'fr' });
    assert.equal(ack.success, true, ack.error);
    assert.deepEqual(validateWidgetContent(ack.data.content), []);
    assert.deepEqual(
      ack.data.content.components.map((component) => component.text),
      [`« Hall » est un carillon, pas une caméra. ${notCamera}`],
      widget,
    );
  }
  const button = await gladys.fake.widgetAction('camera', 'take_image', undefined, {
    settings: { camera: chime.external_id },
  });
  assert.equal(button.success, false);
  assert.equal(String(button.error), '« Hall » est un carillon, pas une caméra.');
});

test('a chime chosen along with a camera is named under it, one not chosen is not', async () => {
  for (const widget of ['overview', 'detections']) {
    const notes = async (cameras) => {
      const ack = await gladys.fake.widgetGet(widget, { settings: { cameras }, language: 'en' });
      assert.equal(ack.success, true, ack.error);
      assert.deepEqual(validateWidgetContent(ack.data.content), []);
      return ack.data.content.components
        .map((component) => component.text)
        .filter((text) => /chime/i.test(text ?? ''));
    };
    assert.deepEqual(await notes([device.external_id, chime.external_id]), [
      '"Hall" is a chime, not a camera.',
    ]);
    assert.deepEqual(await notes([device.external_id]), []);
    assert.deepEqual(await notes([]), [], 'every camera: nothing was chosen by mistake');
  }
});

test('the overview refreshes the images of the cameras it lists, no other', async () => {
  // Ten cameras, more than the widget shows.
  const others = Array.from({ length: 9 }, (_, i) =>
    buildDevice(fakeGladys(), {
      ...camera,
      name: `Channel ${i}`,
      uid: `CHANNEL0000000${i}`,
      platformId: `CHANNEL0000000${i}`,
    }),
  );
  for (const other of others) {
    await gladys.fake.deviceCreated(other);
  }
  try {
    const settings = { cameras: [] };
    const shown = await gladys.fake.widgetGet('overview', { settings, language: 'en' });
    const [list] = shown.data.content.components;
    assert.equal(list.items.length, 8);

    const before = gladys.fake.cameraImages.length;
    const ack = await gladys.fake.widgetAction('overview', 'refresh_images', undefined, {
      settings,
    });
    assert.equal(ack.success, true, ack.error);
    assert.equal(ack.data.message.en, '8 image(s) refreshed.');
    const names = new Map(gladys.fake.devices.map((entry) => [entry.external_id, entry.name]));
    assert.deepEqual(
      gladys.fake.cameraImages.slice(before).map((entry) => names.get(entry.device_external_id)),
      list.items.map((item) => item.title),
    );
  } finally {
    for (const other of others) {
      await gladys.fake.deviceDeleted(other);
    }
  }
});

test('the detections widget starts empty, with its four buttons', async () => {
  const ack = await gladys.fake.widgetGet('detections', {
    settings: { cameras: [] },
    language: 'fr',
  });
  assert.equal(ack.success, true, ack.error);
  assert.deepEqual(validateWidgetContent(ack.data.content), []);
  const buttons = ack.data.content.components.filter((component) => component.type === 'button');
  assert.deepEqual(
    buttons.map((button) => button.label),
    ['Plus ancienne', 'Plus récente', 'Caméra', 'Type'],
  );
  // Nothing to browse yet: a message rather than nothing.
  const older = await gladys.fake.widgetAction('detections', 'older', undefined, {
    settings: { cameras: [] },
  });
  assert.equal(older.success, true, older.error);
  assert.match(older.data.message.fr, /^Pas encore d'image de détection/);

  const filtered = await gladys.fake.widgetAction('detections', 'filter_type', undefined, {
    settings: { cameras: [] },
    values: { type: 'motion' },
  });
  assert.equal(filtered.success, true, filtered.error);
  const after = await gladys.fake.widgetGet('detections', {
    settings: { cameras: [] },
    language: 'fr',
  });
  const status = after.data.content.components.find((component) => component.type === 'status');
  assert.deepEqual(
    status.items.map((item) => item.value),
    ['Toutes', 'Mouvement'],
  );

  // An image key that is not a saved detection is refused.
  const image = await gladys.fake.widgetGetImage('det-00000000000000000000');
  assert.equal(image.success, false);
});

test('a camera widget set to a camera no longer in Gladys says so', async () => {
  const ack = await gladys.fake.widgetGet('camera', { settings: { camera: 'reolink:gone' } });
  assert.equal(ack.success, true, ack.error);
  assert.match(ack.data.content.components[0].text, /no longer in Gladys/);
});

test('with no camera created, refreshing the images and listing the presets fail in red', async () => {
  await gladys.fake.deviceDeleted(device);

  const refresh = await gladys.fake.action('refresh_images');
  assert.equal(refresh.success, false);
  assert.deepEqual(refresh.error, MESSAGES.noCameraCreated);

  const presets = await gladys.fake.action('list_presets');
  assert.equal(presets.success, false);
  assert.deepEqual(presets.error, MESSAGES.noPtzCamera);
});

test('a connection test where no camera answers fails in red', async () => {
  const runs = sweep.runs;
  const ack = await gladys.fake.action('test_connection');
  assert.equal(ack.success, false);
  // The network search, off, is suggested.
  assert.deepEqual(ack.error, joinMessages(MESSAGES.testNoAnswer, MESSAGES.sweepHint));
  // Off by default: nothing is swept unless the user turns it on.
  assert.equal(sweep.runs, runs);
});

test('two discoveries asked at once run one after the other', async () => {
  // Gladys refuses a second network scan while one runs: a test clicked right
  // after saving the configuration used to lose its SSDP search that way.
  const saved = gladys.fake.config;
  gladys.fake.config = { ...saved, network_sweep: true };
  sweep.mostAtOnce = 0;
  try {
    const runs = sweep.runs;
    await Promise.all([
      gladys.fake.action('test_connection'),
      gladys.fake.action('test_connection'),
      gladys.fake.scanRequest(),
    ]);
    assert.equal(sweep.runs, runs + 3);
    assert.equal(sweep.mostAtOnce, 1);
  } finally {
    gladys.fake.config = saved;
  }
});

test('with the sweep on, a Reolink found with HTTP and HTTPS off is named in red', async () => {
  const saved = gladys.fake.config;
  gladys.fake.config = { ...saved, network_sweep: true };
  sweep.result = { api: [], apiOff: ['192.168.1.119'] };
  try {
    const runs = sweep.runs;
    const ack = await gladys.fake.action('test_connection');
    assert.equal(sweep.runs, runs + 1);
    assert.equal(ack.success, false);
    assert.deepEqual(ack.error, apiOff(['192.168.1.119']));
  } finally {
    gladys.fake.config = saved;
    sweep.result = { api: [], apiOff: [] };
  }
});

test('without a password, the connection test names the cameras the search found', async () => {
  const saved = gladys.fake.config;
  gladys.fake.config = { network_sweep: true };
  sweep.result = { api: ['192.168.1.119'], apiOff: [] };
  try {
    const ack = await gladys.fake.action('test_connection');
    assert.equal(ack.success, false);
    assert.deepEqual(ack.error, passwordNeeded(['192.168.1.119']));
  } finally {
    gladys.fake.config = saved;
    sweep.result = { api: [], apiOff: [] };
  }
});

/**
 * A doorbell answering the Reolink API on this machine: its serial changes at
 * every boot, its P2P UID does not.
 * @returns {Promise<object>} `{ port, serial, silent, close }`: `serial` and
 * `silent` (no answer to `GetP2p`) being settable.
 */
async function fakeDoorbell() {
  const doorbell = { serial: '141400000000003', silent: false, chimes: null };
  const answers = {
    Login: () => ({ Token: { name: 'TOKEN', leaseTime: 3600 } }),
    Logout: () => ({ rspCode: 200 }),
    GetDevInfo: () => ({
      DevInfo: {
        model: 'Reolink Video Doorbell PoE',
        name: 'Doorbell',
        serial: doorbell.serial,
        channelNum: 1,
      },
    }),
    GetP2p: () => ({ P2p: { enable: 1, uid: '9527000TESTUID01' } }),
    GetDingDongList: () => doorbell.chimes && { DingDongList: { pairedlist: doorbell.chimes } },
  };
  const server = http.createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await request.toArray()).toString('utf-8') || '[]');
    if (doorbell.silent && body.some(({ cmd }) => cmd === 'GetP2p')) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify(
        body.map(({ cmd }) => {
          const value = answers[cmd]?.();
          return value
            ? { cmd, code: 0, value }
            : { cmd, code: 1, error: { rspCode: -9, detail: 'not support' } };
        }),
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  doorbell.port = server.address().port;
  doorbell.close = () => new Promise((resolve) => server.close(resolve));
  return doorbell;
}

test('Discover offers each chime of a doorbell, and nothing without a chime', async () => {
  const saved = gladys.fake.config;
  const doorbell = await fakeDoorbell();
  gladys.fake.config = { ...saved, camera_addresses: `127.0.0.1:${doorbell.port}` };
  const offered = async () => {
    await gladys.fake.scanRequest();
    return gladys.fake.discoveredDevices.map((found) => [found.external_id, found.name]);
  };
  const itself = ['ext:ext-dev-reolink:camera:9527000TESTUID01', 'Doorbell'];
  try {
    assert.deepEqual(await offered(), [itself]);
    doorbell.chimes = [];
    assert.deepEqual(await offered(), [itself]);

    doorbell.chimes = [
      { deviceId: 864, deviceName: 'Hall', netState: 2 },
      { deviceId: 1040, deviceName: 'Landing', netState: 1 },
    ];
    assert.deepEqual(await offered(), [
      itself,
      ['ext:ext-dev-reolink:chime:864', 'Hall'],
      ['ext:ext-dev-reolink:chime:1040', 'Landing'],
    ]);

    // The connection test counts the cameras, and names the chimes with theirs.
    const tested = async () => {
      const ack = await gladys.fake.action('test_connection');
      assert.equal(ack.success, true, JSON.stringify(ack.error));
      return ack.data.message.fr;
    };
    const notes = 'doorbell; détections instantanées (ONVIF)';
    const result = (details) =>
      `Connexion OK : 1 caméra(s) trouvée(s) — Doorbell (${notes}${details}).`;
    assert.equal(await tested(), result('; carillons : Hall, Landing'));
    doorbell.chimes.pop();
    assert.equal(await tested(), result('; carillon : Hall'));
    doorbell.chimes = [];
    assert.equal(await tested(), result(''));
  } finally {
    gladys.fake.config = saved;
    await doorbell.close();
  }
});

test('a camera with several devices is left out of Discover, and the status says why', async () => {
  const saved = gladys.fake.config;
  const doorbell = await fakeDoorbell();
  gladys.fake.config = { ...saved, camera_addresses: `127.0.0.1:${doorbell.port}` };
  const status = () => gladys.fake.connectionStatuses.at(-1);
  const offered = () => gladys.fake.discoveredDevices.map((found) => found.external_id);
  /** The device a former boot created, as Gladys stores it. */
  const deviceOf = (serial, name) => {
    const [found] = gladys.fake.discoveredDevices;
    return {
      ...found,
      name,
      external_id: `ext:ext-dev-reolink:camera:${serial}`,
      features: [],
      params: found.params.map((param) =>
        param.name === 'REOLINK_UID' ? { ...param, value: serial } : param,
      ),
    };
  };

  try {
    // Never added: offered under its P2P UID, with nothing to say.
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), ['ext:ext-dev-reolink:camera:9527000TESTUID01']);
    assert.equal(status().connected, true);
    assert.equal(status().message ?? null, null);

    // Two devices of former serials: nothing is offered, the status names them.
    const first = deviceOf('141400000000001', 'Doorbell');
    const second = deviceOf('141400000000002', 'Doorbell 2');
    await gladys.fake.deviceCreated(first);
    await gladys.fake.deviceCreated(second);
    await gladys.fake.scanRequest();
    const expected = duplicateDevices([
      { model: 'Reolink Video Doorbell PoE', ip: '127.0.0.1', names: ['Doorbell', 'Doorbell 2'] },
    ]);
    assert.deepEqual(offered(), []);
    assert.equal(status().connected, true);
    assert.deepEqual(status().message, expected);

    // The connection test says the same, in green: the camera answered.
    const ack = await gladys.fake.action('test_connection');
    assert.equal(ack.success, true, JSON.stringify(ack.error));
    assert.deepEqual(ack.data.message, expected);

    // One left: it is recognized, and the message goes away.
    await gladys.fake.deviceDeleted(second);
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), [first.external_id]);
    assert.equal(status().message ?? null, null);

    // Gladys stored its P2P UID at that scan, without telling the integration.
    // A reboot later, with another serial and even another duplicate around, it
    // is recognized by that UID.
    const { params } = gladys.fake.discoveredDevices[0];
    gladys.fake.upsertDevice({ ...first, params });
    await gladys.fake.deviceCreated(second);
    doorbell.serial = '141400000000099';
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), [first.external_id]);
    assert.equal(status().message ?? null, null);

    // A scan where it does not give that UID: never offered as a new camera.
    await gladys.fake.deviceDeleted(second);
    doorbell.silent = true;
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), []);
    doorbell.silent = false;
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), [first.external_id]);

    // Never added, it is offered even so: it may be a model that never answers.
    await gladys.fake.deviceDeleted(first);
    doorbell.silent = true;
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), ['ext:ext-dev-reolink:camera:141400000000099']);

    // Added under that serial, then recognized: a silent scan keeps its UID.
    const uidOf = () =>
      gladys.fake.discoveredDevices[0].params.find((param) => param.name === 'REOLINK_UID').value;
    const third = deviceOf('141400000000099', 'Doorbell');
    await gladys.fake.deviceCreated(third);
    doorbell.silent = false;
    await gladys.fake.scanRequest();
    assert.equal(uidOf(), '9527000TESTUID01');
    gladys.fake.upsertDevice({ ...third, params: gladys.fake.discoveredDevices[0].params });
    doorbell.silent = true;
    await gladys.fake.scanRequest();
    assert.deepEqual(offered(), [third.external_id]);
    assert.equal(uidOf(), '9527000TESTUID01');
    await gladys.fake.deviceDeleted(third);
  } finally {
    gladys.fake.config = saved;
    await doorbell.close();
  }
});
