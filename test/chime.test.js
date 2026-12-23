import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ringChime, setChimeVolume } from '../src/reolink/chime.js';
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

test('the volume changes on every chime, their name and LED stay', async () => {
  const api = fakeChimes([hall(), landing({ volLevel: 2 })]);
  assert.deepEqual(await setChimeVolume(api, 0), ['Hall', 'Landing']);
  assert.deepEqual(api.chimes, [hall({ volLevel: 0 }), landing({ volLevel: 0 })]);

  await setChimeVolume(api, 4);
  assert.deepEqual(api.chimes, [hall(), landing()]);
});

test('only 0 to 4 is a volume: nothing else is sent', async () => {
  const api = fakeChimes([hall()]);
  for (const volume of [-1, 5, 2.5, NaN]) {
    await assert.rejects(setChimeVolume(api, volume), /REOLINK_CHIME_VOLUME_OUT_OF_RANGE/);
  }
  assert.deepEqual(api.sent, []);
});

test('the volume is not written when the name and the LED cannot be read', async () => {
  // The write carries the three: it would rename the chime.
  const api = fakeApi({
    GetDingDongList: { DingDongList: { pairedlist: [hall()] } },
    DingDongOpt: { DingDong: { volLevel: 4 } },
  });
  await assert.rejects(setChimeVolume(api, 0), /"Hall": REOLINK_CHIME_UNREADABLE/);
  assert.deepEqual(
    api.batches.flat().map(({ cmd, param }) => [cmd, param.DingDong?.option]),
    [
      ['GetDingDongList', undefined],
      ['DingDongOpt', 2],
    ],
  );
});

test('a melody plays on every chime, on the channel of the doorbell', async () => {
  const api = fakeChimes([hall(), landing()]);
  assert.deepEqual(await ringChime(api, 'citybird', { channel: 3 }), ['Hall', 'Landing']);
  assert.deepEqual(api.rung, [
    { id: 7, musicId: 0 },
    { id: 9, musicId: 0 },
  ]);
  assert.deepEqual(
    api.sent.map(({ param }) => param.channel ?? param.DingDong.channel),
    [3, 3, 3],
  );
  await ringChime(api, 'waybackhome');
  assert.equal(api.rung.at(-1).musicId, 9);
});

test('an unknown melody rings nothing', async () => {
  const api = fakeChimes([hall()]);
  for (const melody of ['jingle', undefined, 'toString']) {
    await assert.rejects(ringChime(api, melody), /REOLINK_CHIME_UNKNOWN_MELODY/);
  }
  assert.deepEqual(api.sent, []);
});

test('a chime out of its socket is left out, the others obey', async () => {
  const api = fakeChimes([hall({ netState: 1 }), landing()]);
  assert.deepEqual(await setChimeVolume(api, 0), ['Landing']);
  assert.equal(api.chimes[0].volLevel, 4);
  assert.equal(api.chimes[1].volLevel, 0);

  const alone = fakeChimes([hall({ netState: 1 })]);
  await assert.rejects(setChimeVolume(alone, 0), /does not answer: is it plugged in/);
});

test('one chime that refuses does not keep the next one from obeying', async () => {
  const api = fakeChimes([hall(), landing()], { refuses: [7] });
  await assert.rejects(ringChime(api, 'loop'), {
    message: '"Hall": REOLINK_DingDongOpt_REFUSED:-13',
  });
  assert.deepEqual(api.rung, [{ id: 9, musicId: 3 }]);
});

test('a camera without a chime says so', async () => {
  await assert.rejects(ringChime(fakeChimes([]), 'loop'), /no chime is paired/);
  // A camera that does not know the command.
  await assert.rejects(ringChime(fakeApi(), 'loop'), /does not support the Reolink Chime/);
});
