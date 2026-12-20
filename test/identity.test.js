// -----------------------------------------------------------------------------
// The identity of a camera reached directly: its P2P UID, which survives a
// reboot, where the serial of `GetDevInfo` may not (issue #18), and the device
// created before that UID was read, which the camera keeps.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adoptKnownDevices, hostIdentity, readP2pUid } from '../src/devices.js';
import { fakeApi, fakeDevice, fakeGladys } from './helpers/fakeGladys.js';

const gladys = fakeGladys();
const P2P_UID = '9527000TESTUID01';
const MODEL = 'Reolink Video Doorbell PoE';

/**
 * A device created for the doorbell, under the serial it had that day.
 * @param {object} options - What differs.
 * @param {string} options.serial - Its platform id, and its `REOLINK_UID`.
 * @param {string} [options.name] - Its name.
 * @param {string} [options.ip] - Its address.
 * @param {string} [options.uid] - Its `REOLINK_UID`, when not the serial.
 * @returns {object} The device.
 */
function doorbellDevice({ serial, name = 'Doorbell', ip = '192.168.1.119', uid = serial }) {
  const device = fakeDevice({ platformId: serial, name, ip });
  device.params = device.params.map((param) => {
    if (param.name === 'REOLINK_MODEL') {
      return { ...param, value: MODEL };
    }
    return param.name === 'REOLINK_UID' ? { ...param, value: uid } : param;
  });
  return device;
}

/**
 * The doorbell as a scan resolves it today: identified by its P2P UID, with
 * the serial of this boot as its former id.
 * @param {object} [overrides] - What to change.
 * @returns {object} The camera.
 */
function doorbell(overrides = {}) {
  return {
    name: 'Doorbell',
    model: MODEL,
    ip: '192.168.1.119',
    channel: 0,
    uid: P2P_UID,
    platformId: P2P_UID,
    p2pUid: P2P_UID,
    legacyPlatformId: '141400000000003',
    ...overrides,
  };
}

test('the P2P UID is read from GetP2p', async () => {
  const api = fakeApi({ GetP2p: { P2p: { enable: 1, uid: ` ${P2P_UID} ` } } });
  assert.equal(await readP2pUid(api), P2P_UID);
  assert.deepEqual(
    api.batches.map((batch) => batch.map((command) => command.cmd)),
    [['GetP2p']],
  );
});

test('a camera without GetP2p, or with a placeholder UID, has no P2P UID', async () => {
  assert.equal(await readP2pUid(fakeApi()), null);
  assert.equal(await readP2pUid(fakeApi({ GetP2p: { P2p: { uid: '0000000000000000' } } })), null);
  const failing = {
    async send() {
      throw new Error('REOLINK_UNREACHABLE');
    },
  };
  assert.equal(await readP2pUid(failing), null);
});

test('a camera reached directly prefers its P2P UID to its serial', () => {
  const devInfo = { serial: '141400000000003' };
  assert.deepEqual(hostIdentity({ candidate: {}, devInfo, p2pUid: P2P_UID, multiChannel: false }), {
    uid: P2P_UID,
    legacyUid: '141400000000003',
  });
  // Without a P2P UID, nothing changes.
  assert.deepEqual(hostIdentity({ candidate: {}, devInfo, p2pUid: null, multiChannel: false }), {
    uid: '141400000000003',
    legacyUid: '141400000000003',
  });
});

test('the UID announced over UDP stays first, and a hub keeps its own identity', () => {
  const devInfo = { serial: '141400000000003' };
  const candidate = { uid: '95270000UDPUID01' };
  assert.equal(
    hostIdentity({ candidate, devInfo, p2pUid: P2P_UID, multiChannel: false }).uid,
    '95270000UDPUID01',
  );
  assert.equal(
    hostIdentity({ candidate: {}, devInfo, p2pUid: P2P_UID, multiChannel: true }).uid,
    '141400000000003',
  );
});

test('the device of a former serial is adopted once, on the same address, channel and model', () => {
  const original = doorbellDevice({ serial: '141400000000001' });
  const [camera] = adoptKnownDevices(gladys, [doorbell()], [original]);
  assert.equal(camera.platformId, '141400000000001');
  assert.equal(camera.uid, P2P_UID);
});

test('the device of the serial of this boot is adopted too, even on another address', () => {
  // A camera whose serial never changed, and whose DHCP lease did: before the
  // P2P UID, its serial found it; it must still be found.
  const original = doorbellDevice({ serial: '141400000000003', ip: '192.168.1.200' });
  const [camera] = adoptKnownDevices(gladys, [doorbell()], [original]);
  assert.equal(camera.platformId, '141400000000003');
});

test('a device adopted before is found by its P2P UID, wherever it is and whatever is around', () => {
  const adopted = doorbellDevice({ serial: '141400000000001', ip: '192.168.1.200', uid: P2P_UID });
  const duplicate = doorbellDevice({ serial: '141400000000002', name: 'Doorbell 2' });
  const [camera] = adoptKnownDevices(gladys, [doorbell()], [duplicate, adopted]);
  assert.equal(camera.platformId, '141400000000001');
});

test('among duplicates none is chosen: the user keeps the one to keep', () => {
  const devices = [
    doorbellDevice({ serial: '141400000000001' }),
    doorbellDevice({ serial: '141400000000002', name: 'Doorbell 2' }),
  ];
  const [camera] = adoptKnownDevices(gladys, [doorbell()], devices);
  assert.equal(camera.platformId, P2P_UID);
});

test('the device of another camera seen in the scan is never adopted', () => {
  // Another doorbell of the same model, adopted before, has its device on this
  // address and has moved: that device is still the other doorbell's.
  const other = doorbellDevice({ serial: '141400000000009', uid: '9527000OTHERUID1' });
  const cameras = [
    doorbell(),
    doorbell({
      ip: '192.168.1.120',
      uid: '9527000OTHERUID1',
      platformId: '9527000OTHERUID1',
      p2pUid: '9527000OTHERUID1',
      legacyPlatformId: '141400000000010',
    }),
  ];
  const [camera, second] = adoptKnownDevices(gladys, cameras, [other]);
  assert.equal(camera.platformId, P2P_UID);
  assert.equal(second.platformId, '141400000000009');
});

test('a camera whose id already has its device is left alone, and keeps that device', () => {
  const own = doorbellDevice({ serial: P2P_UID });
  const older = doorbellDevice({ serial: '141400000000001' });
  const cameras = adoptKnownDevices(gladys, [doorbell()], [older, own]);
  assert.equal(cameras[0].platformId, P2P_UID);
});

test('a camera without a P2P UID, or behind a hub, is never moved', () => {
  const devices = [doorbellDevice({ serial: '141400000000001' })];
  const withoutUid = doorbell({ p2pUid: undefined, platformId: '141400000000003' });
  const [camera] = adoptKnownDevices(gladys, [withoutUid], devices);
  assert.equal(camera.platformId, '141400000000003');
});
