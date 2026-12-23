// -----------------------------------------------------------------------------
// The identity of a camera reached directly: its P2P UID, which survives a
// reboot, where the serial of `GetDevInfo` may not (issue #18), and the device
// created before that UID was read, which the camera keeps.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adoptKnownDevices, hostIdentity, newDiscoveryReport, readP2pUid } from '../src/devices.js';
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
});

test('a camera that does not answer GetP2p is not a camera without a P2P UID', async () => {
  // Taken for one, the doorbell would come back under the serial of this boot.
  const failing = {
    async send() {
      throw new Error('REOLINK_TIMEOUT');
    },
  };
  await assert.rejects(readP2pUid(failing), /REOLINK_TIMEOUT/);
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

test('among duplicates none is chosen, and the camera is left out until the user keeps one', () => {
  const kept = doorbellDevice({ serial: '141400000000001' });
  const duplicate = doorbellDevice({ serial: '141400000000002', name: 'Doorbell 2' });
  const report = newDiscoveryReport();
  assert.deepEqual(adoptKnownDevices(gladys, [doorbell()], [kept, duplicate], report), []);
  assert.deepEqual(report.duplicates, [
    { model: MODEL, ip: '192.168.1.119', names: ['Doorbell', 'Doorbell 2'] },
  ]);

  // The user deleted the other one: the one kept is adopted at the next scan.
  const next = newDiscoveryReport();
  const [camera] = adoptKnownDevices(gladys, [doorbell()], [kept], next);
  assert.equal(camera.platformId, '141400000000001');
  assert.deepEqual(next.duplicates, []);

  // Or deleted them all: the camera is new again.
  const [fresh] = adoptKnownDevices(gladys, [doorbell()], []);
  assert.equal(fresh.platformId, P2P_UID);
});

test('duplicates of one camera leave the other cameras of the scan alone', () => {
  const devices = [
    doorbellDevice({ serial: '141400000000001' }),
    doorbellDevice({ serial: '141400000000002', name: 'Doorbell 2' }),
  ];
  const other = doorbell({
    ip: '192.168.1.120',
    uid: '9527000OTHERUID1',
    platformId: '9527000OTHERUID1',
    p2pUid: '9527000OTHERUID1',
    legacyPlatformId: '141400000000010',
  });
  const cameras = adoptKnownDevices(gladys, [doorbell(), other], devices);
  assert.deepEqual(
    cameras.map((camera) => camera.platformId),
    ['9527000OTHERUID1'],
  );
});

test('the device of the serial of this boot wins over the others on the same address', () => {
  const devices = [
    doorbellDevice({ serial: '141400000000001' }),
    doorbellDevice({ serial: '141400000000003', name: 'Doorbell 2' }),
  ];
  const report = newDiscoveryReport();
  const [camera] = adoptKnownDevices(gladys, [doorbell()], devices, report);
  assert.equal(camera.platformId, '141400000000003');
  assert.deepEqual(report.duplicates, []);
});

test('two cameras of one model that swapped their addresses each keep their own device', () => {
  // Their serials are fixed: each finds its own device by it, and the device on
  // its new address, which is the other one's, must not count.
  const front = doorbellDevice({ serial: '141400000000003', name: 'Front', ip: '192.168.1.120' });
  const back = doorbellDevice({ serial: '141400000000010', name: 'Back', ip: '192.168.1.119' });
  const other = doorbell({
    ip: '192.168.1.120',
    uid: '9527000OTHERUID1',
    platformId: '9527000OTHERUID1',
    p2pUid: '9527000OTHERUID1',
    legacyPlatformId: '141400000000010',
  });
  for (const devices of [
    [front, back],
    [back, front],
  ]) {
    const report = newDiscoveryReport();
    const cameras = adoptKnownDevices(
      gladys,
      [doorbell(), structuredClone(other)],
      devices,
      report,
    );
    assert.deepEqual(
      cameras.map((camera) => camera.platformId),
      ['141400000000003', '141400000000010'],
    );
    assert.deepEqual(report.duplicates, []);
  }
});

test('the former device of another camera is never taken for the one on the address', () => {
  // The other camera was adopted before under another device, and its former
  // serial also has a device here, on the address this new camera got: that one
  // is a duplicate of the OTHER camera, not the device of this one.
  const adopted = doorbellDevice({
    serial: '141400000000009',
    ip: '192.168.1.120',
    uid: '9527000OTHERUID1',
  });
  const leftover = doorbellDevice({ serial: '141400000000010', name: 'Doorbell 2' });
  const other = doorbell({
    ip: '192.168.1.120',
    uid: '9527000OTHERUID1',
    platformId: '9527000OTHERUID1',
    p2pUid: '9527000OTHERUID1',
    legacyPlatformId: '141400000000010',
  });
  // Whatever the order of the scan.
  for (const order of [
    [doorbell(), structuredClone(other)],
    [structuredClone(other), doorbell()],
  ]) {
    const cameras = adoptKnownDevices(gladys, order, [leftover, adopted]);
    const idOf = (ip) => cameras.find((camera) => camera.ip === ip).platformId;
    assert.equal(idOf('192.168.1.119'), P2P_UID);
    assert.equal(idOf('192.168.1.120'), '141400000000009');
  }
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

test('the device of a camera that is off is never taken by one that got its address', () => {
  // Another doorbell, recognized by its own UID before, is unplugged: nothing
  // in this scan tells whose UID its device carries.
  const unplugged = doorbellDevice({
    serial: '141400000000009',
    name: 'Back door',
    uid: '9527000OTHERUID1',
  });
  const [fresh] = adoptKnownDevices(gladys, [doorbell()], [unplugged]);
  assert.equal(fresh.platformId, P2P_UID);

  // Nor does it count as a duplicate: the user would be told to delete it.
  const own = doorbellDevice({ serial: '141400000000001' });
  const report = newDiscoveryReport();
  const [camera] = adoptKnownDevices(gladys, [doorbell()], [unplugged, own], report);
  assert.equal(camera.platformId, '141400000000001');
  assert.deepEqual(report.duplicates, []);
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

/** The doorbell when it did not answer `GetP2p`: only the serial of this boot. */
const silentDoorbell = (overrides = {}) => ({
  name: 'Doorbell',
  model: MODEL,
  ip: '192.168.1.119',
  channel: 0,
  uid: '141400000000003',
  platformId: '141400000000003',
  p2pUidUnread: true,
  ...overrides,
});

test('a camera that did not give its P2P UID is not offered as new next to its device', () => {
  const known = [
    // Recognized by an earlier scan.
    doorbellDevice({ serial: '141400000000001', uid: P2P_UID }),
    // Not scanned yet since the update.
    doorbellDevice({ serial: '141400000000001' }),
    // Added after the update: its id is the P2P UID.
    doorbellDevice({ serial: P2P_UID }),
  ];
  for (const device of known) {
    const camera = silentDoorbell();
    const report = newDiscoveryReport();
    assert.deepEqual(adoptKnownDevices(gladys, [camera], [device], report), []);
    // Nothing for the user to choose, and the next scan finds it.
    assert.deepEqual(report, newDiscoveryReport());
    const [found] = adoptKnownDevices(gladys, [doorbell()], [device]);
    assert.equal(gladys.externalIds('camera', found.platformId).device, device.external_id);
  }
});

test('a camera that did not give its P2P UID is offered as usual without such a device', () => {
  const kept = (devices, overrides) => {
    const camera = silentDoorbell(overrides);
    const cameras = adoptKnownDevices(gladys, [camera], devices);
    return cameras.length === 1 && cameras[0].platformId === '141400000000003';
  };
  // A model that never answers can be added, and keeps its device.
  assert.ok(kept([]));
  assert.ok(kept([doorbellDevice({ serial: '141400000000003' })]));
  // Recognized by its serial: a duplicate next to its device changes nothing.
  assert.ok(
    kept([
      doorbellDevice({ serial: '141400000000001' }),
      doorbellDevice({ serial: '141400000000003' }),
    ]),
  );
  // The devices of other cameras: another address, model or channel.
  const other = doorbellDevice({ serial: '141400000000001', uid: P2P_UID });
  assert.ok(kept([other], { ip: '192.168.1.120' }));
  assert.ok(kept([other], { model: 'RLC-810A' }));
  assert.ok(kept([other], { channel: 1 }));
  // An answer without a UID is an answer: such a camera is offered.
  assert.ok(kept([other], { p2pUidUnread: undefined }));
});

test('a silent camera on the former address of another camera is offered', () => {
  // The device on that address is claimed by its own camera, now elsewhere.
  const device = doorbellDevice({ serial: '141400000000001', uid: P2P_UID });
  const moved = doorbell({ ip: '192.168.1.120' });
  const silent = silentDoorbell({ platformId: '141400000000009' });
  const cameras = adoptKnownDevices(gladys, [silent, moved], [device]);
  assert.deepEqual(
    cameras.map((camera) => camera.platformId),
    ['141400000000009', '141400000000001'],
  );
});

test('a camera that did not give its P2P UID does not erase the one its device has', () => {
  // Recognized by its serial, it would publish that serial as its UID: after the
  // next reboot nothing but its address would tell which device is its own.
  const uidAfterScan = (uid) => {
    const device = doorbellDevice({ serial: '141400000000003', uid });
    const [camera] = adoptKnownDevices(gladys, [silentDoorbell()], [device]);
    assert.equal(camera.platformId, '141400000000003');
    return camera.uid;
  };
  assert.equal(uidAfterScan(P2P_UID), P2P_UID);
  // Never read yet: the serial stays, as before.
  assert.equal(uidAfterScan('141400000000003'), '141400000000003');
});
