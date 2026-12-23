import { test } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import {
  platformIdOf,
  parsePlatformId,
  getParam,
  buildFeatures,
  buildDevice,
  buildChimeDevices,
  chimeIdOf,
  isChime,
  deviceHasCapability,
  clientFromDevice,
  isUsableIdentity,
  dedupePlatformIds,
  channelPlatformId,
  resolveCameras,
  resolveChannel,
  newDiscoveryReport,
} from '../src/devices.js';
import { normalizeConfig } from '../src/config.js';
import { buildRtspUrl } from '../src/reolink/rtsp.js';
import { CAPABILITIES, DEVICE_PARAMS, CAMERA_MOVE } from '../src/reolink/constants.js';
import { DEVICE_FEATURE_CATEGORIES, DEVICE_FEATURE_TYPES } from '@gladysassistant/integration-sdk';
import { fakeApi, fakeGladys, fakeDevice } from './helpers/fakeGladys.js';
import { SAMPLE_CAMERAS } from './helpers/samples.js';

const gladys = fakeGladys();

/**
 * Build a resolved camera, as `resolveCamera` produces one.
 * @param {object} [overrides] - What to change.
 * @returns {object} The camera.
 */
function camera(overrides = {}) {
  return {
    name: 'Garden',
    model: 'RLC-810A',
    ip: '192.168.1.42',
    port: 80,
    https: false,
    channel: 0,
    uid: 'UID1234567890ABC',
    platformId: 'UID1234567890ABC',
    capabilities: [],
    codecs: { main: 'h264', sub: 'h264' },
    ...overrides,
  };
}

test('platformIdOf prefers the identity that survives a DHCP change', () => {
  assert.equal(platformIdOf({ uid: 'uid1234567890abc', ip: '192.168.1.42' }), 'UID1234567890ABC');
  // No UID: the MAC is just as stable, but its colons would split a Gladys
  // external id into the wrong number of parts.
  assert.equal(platformIdOf({ mac: 'ec:71:db:11:22:33' }), 'EC71DB112233');
  // Last resort only: an address changes whenever the lease does.
  assert.equal(platformIdOf({ ip: '192.168.1.42' }), '192-168-1-42');
});

test('a placeholder serial is not accepted as an identity', () => {
  // Firmwares that answer `GetDevInfo` with a constant serial would give every
  // camera of the model the same external id — and Gladys upserts on that id.
  assert.equal(isUsableIdentity('00000000000000'), false);
  assert.equal(isUsableIdentity('FFFFFFFFFFFFFFFF'), false);
  assert.equal(isUsableIdentity(''), false);
  assert.equal(isUsableIdentity('   '), false);
  assert.equal(isUsableIdentity(null), false);
  assert.equal(isUsableIdentity('000'), false);
  assert.equal(isUsableIdentity('95270005ZBCDEFGH'), true);
});

test('platformIdOf falls through to the MAC when the identity is a placeholder', () => {
  // The whole point of rejecting the placeholder: the MAC still tells the two
  // cameras apart, so each one keeps its own device.
  assert.equal(
    platformIdOf({ uid: '00000000000000', mac: 'ec:71:db:11:22:33', ip: '192.168.1.42' }),
    'EC71DB112233',
  );
  assert.equal(
    platformIdOf({ uid: '00000000000000', mac: 'ec:71:db:44:55:66', ip: '192.168.1.43' }),
    'EC71DB445566',
  );
});

test('two cameras announcing one identity still become two devices', () => {
  // The reported bug: both cameras showed up in Discovery, both were marked as
  // added, and only one existed in Devices — the second had overwritten the
  // first, since Gladys upserts a device on its external_id.
  const cameras = dedupePlatformIds([
    camera({ name: 'Entrance', ip: '192.168.1.42', mac: 'EC:71:DB:11:22:33' }),
    camera({ name: 'Garden', ip: '192.168.1.43', mac: 'EC:71:DB:44:55:66' }),
  ]);

  assert.equal(cameras[0].platformId, 'UID1234567890ABC', 'the first camera keeps its id');
  assert.equal(cameras[1].platformId, 'EC71DB445566', 'the second one falls back to its MAC');
  assert.notEqual(cameras[0].platformId, cameras[1].platformId);
});

test('a contested identity is disambiguated even without a MAC', () => {
  const cameras = dedupePlatformIds([
    camera({ name: 'Entrance', ip: '192.168.1.42', mac: null }),
    camera({ name: 'Garden', ip: '192.168.1.43', mac: null }),
  ]);
  assert.equal(cameras[1].platformId, '192-168-1-43');
});

test('deduping leaves distinct cameras untouched', () => {
  const cameras = dedupePlatformIds([
    camera({ name: 'Entrance', platformId: 'UID_A' }),
    camera({ name: 'Garden', platformId: 'UID_B' }),
  ]);
  assert.deepEqual(
    cameras.map((entry) => entry.platformId),
    ['UID_A', 'UID_B'],
  );
});

test('cameras sharing both an identity and a MAC still all get their own id', () => {
  // Same MAC on several cameras — the same one answering on two addresses, or a
  // MAC read from the wrong interface. The invariant is the only thing that
  // matters here: every camera keeps an id of its own, so none is dropped.
  const cameras = dedupePlatformIds([
    camera({ name: 'Entrance', ip: '192.168.1.42', mac: 'EC:71:DB:11:22:33' }),
    camera({ name: 'Garden', ip: '192.168.1.43', mac: 'EC:71:DB:11:22:33' }),
    camera({ name: 'Gate', ip: '192.168.1.44', mac: 'EC:71:DB:11:22:33' }),
  ]);
  const ids = cameras.map((entry) => entry.platformId);
  assert.equal(new Set(ids).size, 3, `expected three distinct ids, got ${ids.join(', ')}`);
});

test('parsePlatformId reads the id back from a device or feature id', () => {
  assert.equal(parsePlatformId('ext:ext-dev-reolink:camera:UID1'), 'UID1');
  assert.equal(parsePlatformId('ext:ext-dev-reolink:camera:UID1:image'), 'UID1');
  assert.equal(parsePlatformId('ext:other:light:UID1'), null);
  assert.equal(parsePlatformId('nonsense'), null);
});

test('every camera gets an image and a motion feature', () => {
  const features = buildFeatures(gladys, camera());
  assert.equal(features.length, 2);
  assert.equal(features[0].category, 'camera');
  assert.equal(features[1].category, 'motion-sensor');
});

test('a feature is only created for a capability the camera announced', () => {
  // A spotlight switch on a camera without one would silently do nothing, which
  // is worse than not offering it.
  const bare = buildFeatures(gladys, camera());
  assert.ok(!bare.some((feature) => feature.category === 'light'));
  assert.ok(!bare.some((feature) => feature.category === 'siren'));
  assert.ok(!bare.some((feature) => feature.category === 'battery'));

  const loaded = buildFeatures(
    gladys,
    camera({
      capabilities: [
        CAPABILITIES.BATTERY,
        CAPABILITIES.FLOODLIGHT,
        CAPABILITIES.SIREN,
        CAPABILITIES.IR_LIGHTS,
        CAPABILITIES.PTZ_PRESETS,
        CAPABILITIES.AI_PEOPLE,
      ],
    }),
  );
  assert.ok(loaded.some((feature) => feature.category === 'battery'));
  assert.ok(loaded.some((feature) => feature.category === 'light'));
  assert.ok(loaded.some((feature) => feature.category === 'siren'));
  assert.ok(loaded.some((feature) => feature.name === 'Garden - Person'));
});

test('a battery camera tells whether it is charging', () => {
  const features = buildFeatures(gladys, camera({ capabilities: [CAPABILITIES.BATTERY] }));
  const charging = features.find((feature) => feature.type === 'charging');
  assert.ok(charging);
  assert.equal(charging.category, 'battery');
  assert.match(charging.external_id, /:battery-charging$/);
  assert.equal(charging.read_only, true);
  assert.deepEqual([charging.min, charging.max], [0, 1]);

  assert.ok(!buildFeatures(gladys, camera()).some((feature) => feature.type === 'charging'));
});

test('every feature uses a category and type pair Gladys knows', () => {
  // Gladys does not validate the pair: an unknown one is created without an
  // icon, a label or a place in the scene editor.
  const known = (category, type) =>
    Object.entries(DEVICE_FEATURE_CATEGORIES).some(
      ([key, value]) =>
        value === category &&
        Object.values(DEVICE_FEATURE_TYPES[key] ?? DEVICE_FEATURE_TYPES.SENSOR).includes(type),
    );
  for (const sample of Object.values(SAMPLE_CAMERAS)) {
    const all = buildFeatures(gladys, {
      ...sample,
      capabilities: [...sample.capabilities, ...Object.values(CAPABILITIES)],
      presets: [{ id: 1, name: 'Gate' }],
    });
    for (const feature of all) {
      assert.ok(known(feature.category, feature.type), `${feature.category}/${feature.type}`);
    }
  }
});

/**
 * Resolve a camera whose API answers what is scripted.
 * @param {object} answers - The answers, by command name.
 * @param {string} [model] - The model of the camera.
 * @returns {Promise<{ api: object, features: string[] }>} The API client, and the
 * suffixes of the features the camera gets.
 */
async function resolved(answers, model = 'Reolink Video Doorbell PoE') {
  const api = Object.assign(fakeApi({ GetAiState: {}, ...answers }), {
    getAbility: async () => ({ ledControl: { ver: 1 } }),
  });
  const found = await resolveChannel(
    {
      api,
      candidate: { ip: '192.168.1.119' },
      devInfo: { name: 'Doorbell', model },
      account: { username: 'admin', password: 'secret' },
      multiChannel: false,
      netPorts: null,
    },
    normalizeConfig({}),
    { channel: 0 },
  );
  const features = buildFeatures(gladys, { ...found, platformId: 'UID1234567890ABC' });
  return { api, features: features.map((feature) => feature.external_id.split(':').pop()) };
}

test('a doorbell gets the sound settings it answers, and only those', async () => {
  const common = ['image', 'motion', 'doorbell', 'ir-lights'];
  const withSound = (AudioCfg) => resolved({ GetAudioCfg: { AudioCfg } });

  const both = await withSound({ volume: 85, visitorLoudspeaker: 1 });
  // The button sound after the infrared LEDs, which stay the first switch.
  assert.deepEqual(both.features, [...common, 'volume', 'button-sound']);
  assert.deepEqual((await withSound({ volume: 85 })).features, [...common, 'volume']);
  // Refused, or lost on the way: the doorbell keeps everything else.
  assert.deepEqual((await resolved({})).features, common);
});

test('a camera that is no doorbell is not asked for its sound', async () => {
  const { api, features } = await resolved(
    { GetAudioCfg: { AudioCfg: { volume: 85, visitorLoudspeaker: 1 } } },
    'RLC-810A',
  );
  assert.deepEqual(features, ['image', 'motion', 'ir-lights']);
  assert.ok(!api.batches.flat().some(({ cmd }) => cmd === 'GetAudioCfg'));
});

test('a doorbell gets the doorbell ring feature, an ordinary camera does not', () => {
  // The dedicated category: "Ringing" on the dashboard and "when the doorbell
  // rings" in the scene editor, which a push button offers neither of.
  const doorbell = buildFeatures(gladys, camera({ capabilities: [CAPABILITIES.DOORBELL] }));
  const ring = doorbell.find((feature) => feature.category === 'doorbell');
  assert.ok(ring);
  assert.equal(ring.type, 'ring');
  assert.match(ring.external_id, /:doorbell$/, 'the external id is unchanged');

  assert.ok(!buildFeatures(gladys, camera()).some((feature) => feature.category === 'doorbell'));
});

test('a pan/tilt camera gets the four arrows, a zoom-only one the zoom only', () => {
  const ptz = buildFeatures(gladys, camera({ capabilities: [CAPABILITIES.PTZ_PAN_TILT] }));
  const move = ptz.find((feature) => feature.type === 'move');
  assert.equal(move.category, 'camera');
  assert.deepEqual(
    move.supported_options.map((option) => option.value),
    [CAMERA_MOVE.PAN_LEFT, CAMERA_MOVE.PAN_RIGHT, CAMERA_MOVE.TILT_UP, CAMERA_MOVE.TILT_DOWN],
  );

  const zoom = buildFeatures(gladys, camera({ capabilities: [CAPABILITIES.PTZ_ZOOM] }));
  assert.deepEqual(
    zoom.find((feature) => feature.type === 'move').supported_options.map((o) => o.value),
    [CAMERA_MOVE.ZOOM_IN, CAMERA_MOVE.ZOOM_OUT],
  );

  assert.ok(!buildFeatures(gladys, camera()).some((feature) => feature.type === 'move'));
});

test('the presets become a labeled list whose values are the preset numbers', () => {
  // Same external id and same values as the former numeric feature: a scene
  // that sent `3` still moves the camera to preset 3.
  const features = buildFeatures(
    gladys,
    camera({
      capabilities: [CAPABILITIES.PTZ_PRESETS],
      presets: [
        { id: 1, name: 'Gate' },
        { id: 3, name: 'Driveway' },
      ],
    }),
  );
  const preset = features.find((feature) => feature.type === 'preset');
  assert.equal(preset.category, 'camera');
  assert.match(preset.external_id, /:ptz-preset$/);
  assert.deepEqual(
    preset.supported_options.map((option) => [option.value, option.label]),
    [
      [1, 'Gate'],
      [3, 'Driveway'],
    ],
  );
  assert.equal(preset.min, 1);
  assert.equal(preset.max, 3);
});

test('a camera with no saved preset gets no empty list', () => {
  const features = buildFeatures(
    gladys,
    camera({ capabilities: [CAPABILITIES.PTZ_PRESETS], presets: [] }),
  );
  assert.ok(!features.some((feature) => feature.type === 'preset'));
});

test('the AI detections are motion sensors named after what they detect', () => {
  // Gladys cannot render a presence-sensor/binary yet (no label, no icon), so
  // the AI detections are motion sensors whose NAME says what they detect.
  const features = buildFeatures(
    gladys,
    camera({ capabilities: [CAPABILITIES.AI_PEOPLE, CAPABILITIES.AI_VEHICLE] }),
  );
  assert.ok(!features.some((feature) => feature.category === 'presence-sensor'));
  assert.deepEqual(
    features.filter((feature) => feature.category === 'motion-sensor').map((f) => f.name),
    ['Garden - Motion', 'Garden - Person', 'Garden - Vehicle'],
  );
});

test('the actuators the camera changes on its own declare feedback', () => {
  // The spotlight follows the camera night schedule and the IR LEDs switch with
  // the light sensor, so Gladys must re-read them rather than trust what it sent.
  const features = buildFeatures(
    gladys,
    camera({ capabilities: [CAPABILITIES.FLOODLIGHT, CAPABILITIES.IR_LIGHTS, CAPABILITIES.SIREN] }),
  );
  assert.equal(features.find((feature) => feature.category === 'light').has_feedback, true);
  assert.equal(features.find((feature) => feature.category === 'switch').has_feedback, true);
  // The siren has no readable state: the firmware exposes no "is it sounding".
  assert.equal(features.find((feature) => feature.category === 'siren').has_feedback, false);
});

test('buildDevice carries everything a later capture needs', () => {
  const device = buildDevice(gladys, camera({ capabilities: [CAPABILITIES.BATTERY] }));
  assert.equal(device.external_id, 'ext:ext-dev-reolink:camera:UID1234567890ABC');
  assert.equal(device.model, 'RLC-810A');
  assert.equal(device.should_poll, true);
  assert.equal(getParam(device, DEVICE_PARAMS.IP), '192.168.1.42');
  assert.equal(getParam(device, DEVICE_PARAMS.PORT), '80');
  assert.equal(getParam(device, DEVICE_PARAMS.CAPABILITIES), 'battery');
});

test('buildDevice publishes the RTSP URL the live view reads', () => {
  // The rtsp-camera service streams any device carrying CAMERA_URL, whatever
  // service owns it: this param is what unlocks the live video.
  const device = buildDevice(gladys, camera({ streamUrl: 'rtsp://admin:x@192.168.1.42:554/a' }));
  assert.equal(getParam(device, DEVICE_PARAMS.CAMERA_URL), 'rtsp://admin:x@192.168.1.42:554/a');
});

test('deviceHasCapability reads what was stored at discovery time', () => {
  const device = fakeDevice({ capabilities: 'battery,floodlight' });
  assert.equal(deviceHasCapability(device, CAPABILITIES.BATTERY), true);
  assert.equal(deviceHasCapability(device, CAPABILITIES.FLOODLIGHT), true);
  assert.equal(deviceHasCapability(device, CAPABILITIES.SIREN), false);
  assert.equal(deviceHasCapability(fakeDevice(), CAPABILITIES.BATTERY), false);
});

test('clientFromDevice rebuilds a client without any discovery round', () => {
  const config = normalizeConfig({ password: 'secret' });
  const { api, camera: rebuilt } = clientFromDevice(fakeDevice({ port: 443, https: true }), config);
  assert.equal(api.ip, '192.168.1.42');
  assert.equal(api.port, 443);
  assert.equal(api.https, true);
  assert.equal(api.username, 'admin');
  assert.equal(rebuilt.name, 'Garden');
});

test('clientFromDevice re-probes the scheme when no port was stored', () => {
  // A camera switched to HTTPS since it was added would fail every request if
  // the stale scheme were trusted.
  const device = fakeDevice({ port: '', https: false });
  const { api } = clientFromDevice(device, normalizeConfig({ password: 'secret' }));
  assert.equal(api.port, null);
  assert.equal(api.https, null, 'an unknown port must leave the scheme to be probed');
});

test('clientFromDevice applies the per-camera account', () => {
  const config = normalizeConfig({
    password: 'global',
    camera_accounts: '192.168.1.42|gladys|specific',
  });
  const { api } = clientFromDevice(fakeDevice(), config);
  assert.equal(api.username, 'gladys');
  assert.equal(api.password, 'specific');
});

test('clientFromDevice refuses a device with no address', () => {
  const device = fakeDevice();
  device.params = device.params.filter((param) => param.name !== DEVICE_PARAMS.IP);
  assert.equal(clientFromDevice(device, normalizeConfig({ password: 'x' })), null);
});

test('a camera behind a hub is identified by its own UID', () => {
  // The channel number alone would be a terrible identity: it is a POSITION,
  // and a camera re-paired to a hub commonly lands on a different one — every
  // Gladys device would then point at the wrong camera, silently.
  const host = { uid: 'HUBUID0123456789', ip: '192.168.1.50' };
  assert.equal(
    channelPlatformId({ channel: 2, uid: '95270005ZBCDEFGH' }, host),
    '95270005ZBCDEFGH',
  );
});

test('a camera whose hub hides its UID derives one from the host and channel', () => {
  // Stable as long as nothing is re-paired, which is the best a firmware that
  // omits the per-channel UID allows — and far better than the `-2` suffix the
  // dedupe would otherwise hand out, which depends on resolution ORDER.
  const host = { uid: 'HUBUID0123456789', ip: '192.168.1.50' };
  assert.equal(channelPlatformId({ channel: 0, uid: null }, host), 'HUBUID0123456789-ch0');
  assert.equal(channelPlatformId({ channel: 3, uid: null }, host), 'HUBUID0123456789-ch3');
  // A placeholder UID shared by every camera of a model must not be trusted
  // either: it would merge them all into one Gladys device.
  assert.equal(channelPlatformId({ channel: 1, uid: '0000000000' }, host), 'HUBUID0123456789-ch1');
});

test('two cameras behind one hub never collapse into a single device', () => {
  // The failure this guards against is silent: Gladys upserts on the external
  // id, so the second camera would overwrite the first and the user would see
  // four cameras in Discovery but one in Devices.
  const host = { uid: 'HUBUID0123456789', ip: '192.168.1.50' };
  const ids = [0, 1, 2, 3].map((channel) => channelPlatformId({ channel, uid: null }, host));
  assert.equal(new Set(ids).size, 4);
});

test('the channel is stored on the device, since a hub shares everything else', () => {
  // Address, port and session are common to every camera behind a hub; the
  // channel is the only thing that tells them apart on the next restart.
  const device = buildDevice(gladys, camera({ channel: 2, hostUid: 'HUBUID0123456789' }));
  assert.equal(getParam(device, DEVICE_PARAMS.CHANNEL), '2');
  assert.equal(getParam(device, DEVICE_PARAMS.HOST_UID), 'HUBUID0123456789');
});

test('a device created before hub support still works', () => {
  // It carries no channel param, and channel 0 is exactly right for it: it
  // could only ever have been a camera reached directly.
  const device = fakeDevice();
  device.params = device.params.filter((param) => param.name !== DEVICE_PARAMS.CHANNEL);

  const { camera: rebuilt } = clientFromDevice(device, normalizeConfig({ password: 'secret' }));
  assert.equal(rebuilt.channel, 0);
});

test('a camera behind a hub is rebuilt on its own channel', () => {
  // Getting this wrong points every command at whichever camera sits on channel
  // 0 — five cameras all reporting the motion of the first.
  const device = fakeDevice({ channel: 3 });
  const { camera: rebuilt } = clientFromDevice(device, normalizeConfig({ password: 'secret' }));
  assert.equal(rebuilt.channel, 3);
});

test('the RTSP url of a camera behind a hub names its own channel', () => {
  // The path is 1-based and zero-padded, unlike every other channel number in
  // this API; naming the wrong one yields "404 stream not found".
  const url = buildRtspUrl(camera({ channel: 2 }), { username: 'admin', password: 'secret' });
  assert.match(url, /Preview_03_main$/);
  // The five cameras of a hub share one address, so the channel is the ONLY
  // thing separating their streams.
  const other = buildRtspUrl(camera({ channel: 0 }), { username: 'admin', password: 'secret' });
  assert.match(other, /Preview_01_main$/);
});

/**
 * A loopback port nothing listens on: what a camera with its HTTP server turned
 * off looks like from Gladys.
 * @returns {Promise<number>} The port.
 */
async function closedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('resolveCameras reports a camera whose API does not answer', async () => {
  // The forum case: a camera streaming over RTSP, typed in by address, with its
  // HTTP server off. It used to vanish behind a debug line; the user must be
  // told which switch to turn on.
  const config = normalizeConfig({ username: 'admin', password: 'secret' });
  const report = newDiscoveryReport();
  const port = await closedPort();

  const cameras = await resolveCameras({ ip: '127.0.0.1', port, manual: true }, config, report);

  assert.deepEqual(cameras, []);
  assert.deepEqual(report.unreachable, ['127.0.0.1']);
  assert.deepEqual(report.authRefused, []);
});

// --- The chimes of a doorbell --------------------------------------------------

/** A doorbell as `resolveChannel` produces it, with its chimes. */
const doorbellWith = (chimes, overrides = {}) => ({
  name: 'Doorbell',
  ip: '192.168.1.119',
  port: 443,
  https: true,
  channel: 0,
  capabilities: ['doorbell'],
  chimes,
  ...overrides,
});

test('the ids, the types and the values of a chime are forever', () => {
  // Scenes and dashboards store them.
  const [device] = buildChimeDevices(fakeGladys(), [doorbellWith([{ id: 864, name: 'Hall' }])]);
  assert.equal(device.external_id, 'ext:ext-dev-reolink:chime:864');
  assert.deepEqual(
    device.features.map((feature) => [
      feature.external_id.replace(`${device.external_id}:`, ''),
      feature.category,
      feature.type,
      feature.min,
      feature.max,
      feature.read_only,
      feature.has_feedback,
      feature.supported_options?.map((option) => option.value),
    ]),
    [
      ['volume', 'text', 'select', 0, 0, false, true, ['0', '1', '2', '3', '4']],
      [
        'melody',
        'text',
        'select',
        0,
        0,
        false,
        true,
        [
          'citybird',
          'originaltune',
          'pianokey',
          'loop',
          'attraction',
          'hophop',
          'goodday',
          'operetta',
          'moonlight',
          'waybackhome',
        ],
      ],
      ['led', 'switch', 'binary', 0, 1, false, true, undefined],
    ],
  );
  assert.deepEqual(Object.fromEntries(device.params.map((param) => [param.name, param.value])), {
    REOLINK_IP: '192.168.1.119',
    REOLINK_PORT: '443',
    REOLINK_HTTPS: '1',
    REOLINK_MODEL: 'Reolink Chime',
    REOLINK_CHANNEL: '0',
  });
});

test('a chime is told from a camera, and its id read back', () => {
  const [device] = buildChimeDevices(fakeGladys(), [doorbellWith([{ id: 0, name: 'Hall' }])]);
  assert.equal(chimeIdOf(device), 0);
  assert.equal(isChime(device), true);
  // Nothing made for the cameras takes it for one.
  assert.equal(parsePlatformId(device.external_id), null);
  assert.equal(isChime(fakeDevice()), false);
  assert.equal(chimeIdOf(fakeDevice()), null);
});

test('the chime of a battery doorbell is never polled: it would wake it', () => {
  const chimes = [{ id: 7, name: 'Hall' }];
  const polled = (capabilities) =>
    buildChimeDevices(fakeGladys(), [doorbellWith(chimes, { capabilities })])[0].should_poll;
  assert.equal(polled(['doorbell']), true);
  assert.equal(polled(['doorbell', 'battery']), false);
});

test('a chime reached twice, directly and through an NVR, is one device', () => {
  const chimes = [{ id: 7, name: 'Hall' }];
  const devices = buildChimeDevices(fakeGladys(), [
    doorbellWith(chimes),
    doorbellWith(chimes, { ip: '192.168.1.69', channel: 3 }),
    doorbellWith([], { ip: '192.168.1.70' }),
    doorbellWith(undefined, { ip: '192.168.1.71' }),
  ]);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].params[0].value, '192.168.1.119');
});

test('only a camera that can have a chime is asked for it', async () => {
  const config = normalizeConfig({ username: 'admin', password: 'secret' });
  const chimesOf = async ({ ability = {}, model = 'RLC-810A', multiChannel = false }) => {
    const api = fakeApi({
      GetAiState: {},
      GetDingDongList: { DingDongList: { pairedlist: [{ deviceId: 7, deviceName: 'Hall' }] } },
    });
    api.getAbility = async () => ability;
    const camera = await resolveChannel(
      {
        api,
        candidate: { ip: '192.168.1.119' },
        devInfo: { model, name: 'Door' },
        account: { username: 'admin', password: 'secret' },
        multiChannel,
      },
      config,
      { channel: 0 },
    );
    const asked = api.batches.flat().some(({ cmd }) => cmd === 'GetDingDongList');
    assert.equal(asked, camera.chimes.length > 0);
    return camera.chimes.map((chime) => chime.name);
  };
  const doorbell = 'Reolink Video Doorbell PoE';
  assert.deepEqual(await chimesOf({}), []);
  assert.deepEqual(await chimesOf({ model: doorbell }), ['Hall']);
  assert.deepEqual(await chimesOf({ ability: { supportDingDongCtrl: { ver: 1 } } }), ['Hall']);
  // Its chimes are paired with the hub, and asking would wake it.
  const battery = { battery: { ver: 1 } };
  assert.deepEqual(await chimesOf({ model: doorbell, ability: battery }), ['Hall']);
  assert.deepEqual(await chimesOf({ model: doorbell, ability: battery, multiChannel: true }), []);
});
