import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listChimes, readChime, ringChime, setChime } from '../src/reolink/chime.js';
import { fakeApi, fakeChimes } from './helpers/fakeGladys.js';

const hall = (extra = {}) => ({
  deviceId: 7,
  deviceName: 'Hall',
  netState: 2,
  volLevel: 4,
  ledState: 1,
  ...extra,
});
const landing = (extra = {}) => hall({ deviceId: 9, deviceName: 'Landing', ledState: 0, ...extra });

test('every paired chime is listed, one out of its socket included', async () => {
  const api = fakeChimes([hall(), landing({ netState: 1 })]);
  assert.deepEqual(await listChimes(api), [
    { id: 7, name: 'Hall' },
    { id: 9, name: 'Landing' },
  ]);
  assert.deepEqual(await listChimes(fakeChimes([])), []);
});

test('a chime without a name gets one, an entry without an id is no chime', async () => {
  const list = (pairedlist) => fakeApi({ GetDingDongList: { DingDongList: { pairedlist } } });
  assert.deepEqual(await listChimes(list([{ deviceId: 7, deviceName: '' }])), [
    { id: 7, name: 'Reolink Chime' },
  ]);
  assert.deepEqual(
    await listChimes(list([{ deviceId: -1 }, { deviceId: null }, { deviceName: 'No id' }])),
    [],
  );
  // What an NVR answers for a while after a restart.
  const empty = fakeApi({ GetDingDongList: { DingDongList: { maxPairNumber: 4 } } });
  assert.deepEqual(await listChimes(empty), []);
});

test('a camera that knows nothing of chimes says so', async () => {
  await assert.rejects(listChimes(fakeApi()), /does not support the Reolink Chime/);
});

test('the volume changes on the chime named only, its name and LED stay', async () => {
  const api = fakeChimes([hall(), landing({ volLevel: 2 })]);
  assert.deepEqual(await setChime(api, 7, { volume: 0 }), { name: 'Hall', volume: 0, led: true });
  assert.deepEqual(api.chimes, [hall({ volLevel: 0 }), landing({ volLevel: 2 })]);

  await setChime(api, 7, { volume: 4 });
  assert.deepEqual(api.chimes[0], hall());
});

test('the LED changes, the name and the volume stay', async () => {
  const api = fakeChimes([hall({ volLevel: 0 })]);
  assert.deepEqual(await setChime(api, 7, { led: false }), { name: 'Hall', volume: 0, led: false });
  assert.deepEqual(api.chimes, [hall({ volLevel: 0, ledState: 0 })]);
  await setChime(api, 7, { led: true });
  assert.deepEqual(api.chimes, [hall({ volLevel: 0 })]);
});

test('only 0 to 4 is a volume: nothing else is sent', async () => {
  const api = fakeChimes([hall()]);
  for (const volume of [-1, 5, 2.5, NaN, '4']) {
    await assert.rejects(setChime(api, 7, { volume }), /REOLINK_CHIME_VOLUME_OUT_OF_RANGE/);
  }
  assert.deepEqual(api.sent, []);
});

test('nothing is written when a setting cannot be read', async () => {
  // The write carries the three: it would rename the chime.
  for (const DingDong of [{ volLevel: 4 }, { name: 'Hall', ledState: 1 }, undefined]) {
    const api = fakeApi({
      GetDingDongList: { DingDongList: { pairedlist: [hall()] } },
      DingDongOpt: { DingDong },
    });
    await assert.rejects(setChime(api, 7, { volume: 0 }), /REOLINK_CHIME_UNREADABLE/);
    assert.equal(api.batches.length, 1, 'only the read');
  }
});

test('a melody plays on the chime named, on the channel of its doorbell', async () => {
  const api = fakeChimes([hall(), landing()]);
  await ringChime(api, 9, 'citybird', { channel: 3 });
  await ringChime(api, 7, 'waybackhome');
  assert.deepEqual(api.rung, [
    { id: 9, musicId: 0 },
    { id: 7, musicId: 9 },
  ]);
  assert.deepEqual(
    api.sent.map(({ param }) => param.channel ?? param.DingDong.channel),
    [3, 3, 0, 0],
  );
});

test('an unknown melody rings nothing', async () => {
  const api = fakeChimes([hall()]);
  for (const melody of ['jingle', undefined, '', 'toString']) {
    await assert.rejects(ringChime(api, 7, melody), /REOLINK_CHIME_UNKNOWN_MELODY/);
  }
  assert.deepEqual(api.sent, []);
});

test('a chime out of its socket is not commanded, and the reason is given', async () => {
  const api = fakeChimes([hall({ netState: 1 })]);
  const reason = /does not answer: is it plugged in/;
  await assert.rejects(readChime(api, 7), reason);
  await assert.rejects(setChime(api, 7, { volume: 0 }), reason);
  await assert.rejects(ringChime(api, 7, 'loop'), reason);
  assert.equal(api.chimes[0].volLevel, 4);
  assert.deepEqual(api.rung, []);
});

test('a chime missing from the list is commanded all the same', async () => {
  // An NVR can answer an empty list for a while, although the chimes work.
  const api = fakeChimes([hall()], { listed: false });
  await setChime(api, 7, { volume: 0 });
  assert.equal(api.chimes[0].volLevel, 0);
  await ringChime(api, 7, 'loop');
  assert.deepEqual(api.rung, [{ id: 7, musicId: 3 }]);
});

test('a refused command fails with its code', async () => {
  const api = fakeChimes([hall()], { refuses: [7] });
  const refusal = { message: 'REOLINK_DingDongOpt_REFUSED:-13' };
  await assert.rejects(setChime(api, 7, { volume: 0 }), refusal);
  await assert.rejects(ringChime(api, 7, 'loop'), refusal);
});
