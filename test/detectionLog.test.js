import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DetectionLog } from '../src/reolink/detectionLog.js';

const AT = Date.parse('2026-12-18T14:02:00.000Z');

/** A fresh directory, standing for /data. */
async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'reolink-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the detection times survive a restart', async (t) => {
  const file = join(await dataDir(t), 'detections.json');
  const log = new DetectionLog({ file, now: () => AT, saveDelayMs: 60_000 });
  await log.load(); // no file yet: empty
  log.record('cam-1', 'people');
  log.record('cam-1', 'motion');
  // One write for the burst, done at shutdown at the latest.
  await log.flush();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 1,
    cameras: {
      'cam-1': { people: '2026-12-18T14:02:00.000Z', motion: '2026-12-18T14:02:00.000Z' },
    },
  });

  const next = new DetectionLog({ file });
  await next.load();
  assert.deepEqual(next.timesOf('cam-1'), { people: AT, motion: AT });
  assert.deepEqual(next.timesOf('cam-2'), {});
});

test('a detection recorded before the file is read is kept', async (t) => {
  const file = join(await dataDir(t), 'detections.json');
  await writeFile(
    file,
    JSON.stringify({ version: 1, cameras: { 'cam-1': { motion: '2026-12-17T08:00:00.000Z' } } }),
  );
  const log = new DetectionLog({ file, now: () => AT, saveDelayMs: 60_000 });
  log.record('cam-1', 'motion');
  await log.load();
  assert.deepEqual(log.timesOf('cam-1'), { motion: AT });
  await log.flush();
});

test('an unreadable file or an unwritable /data never stops the integration', async (t) => {
  const dir = await dataDir(t);
  const file = join(dir, 'detections.json');
  await writeFile(file, '{ half a file');
  const log = new DetectionLog({ file, now: () => AT, saveDelayMs: 60_000 });
  await log.load();
  assert.deepEqual(log.timesOf('cam-1'), {});

  const nowhere = new DetectionLog({
    file: join(dir, 'missing', 'detections.json'),
    saveDelayMs: 1,
  });
  nowhere.record('cam-1', 'motion');
  await nowhere.save(); // logged, not thrown
  assert.equal(nowhere.saveFailed, true);
  assert.deepEqual(Object.keys(nowhere.timesOf('cam-1')), ['motion']);
  await nowhere.flush();
});

test('the times of a camera no longer in Gladys are forgotten, in the file too', async (t) => {
  const file = join(await dataDir(t), 'detections.json');
  const log = new DetectionLog({ file, now: () => AT, saveDelayMs: 60_000 });
  log.record('cam-1', 'people');
  log.record('cam-2', 'motion');
  await log.flush();
  log.keepOnly(new Set(['cam-2']));
  await log.flush();
  assert.deepEqual(log.timesOf('cam-1'), {});
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).cameras), ['cam-2']);
});

test('a deleted camera takes only its own times with it', async (t) => {
  const file = join(await dataDir(t), 'detections.json');
  const log = new DetectionLog({ file, now: () => AT, saveDelayMs: 60_000 });
  log.record('cam-1', 'people');
  log.record('cam-2', 'motion');
  await log.flush();
  log.forget('cam-1');
  log.forget('cam-unknown');
  await log.flush();
  assert.deepEqual(log.timesOf('cam-1'), {});
  assert.deepEqual(Object.keys(log.timesOf('cam-2')), ['motion']);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).cameras), ['cam-2']);
});
