import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DetectionImages, DETECTION_IMAGES_PER_TYPE } from '../src/detectionImages.js';

/** A clock a few minutes after the times of the tests. */
const CLOCK = () => 1_000_000;

/**
 * A distinct small "JPEG" per number, as Gladys holds camera images.
 * @param {number} n - Which image.
 * @returns {string} The `image/jpg;base64,...` string.
 */
const jpeg = (n) => `image/jpg;base64,${Buffer.from(`jpeg-${n}`).toString('base64')}`;

/**
 * The images, a detections widget being shown, which starts the saving.
 * @param {DetectionImages} images - The images.
 * @returns {Promise<DetectionImages>} The same, saving.
 */
async function shown(images) {
  await images.markShown();
  return images;
}

/**
 * Run a test in a fresh folder, removed afterwards.
 * @param {Function} body - `(dir) => Promise`.
 * @returns {Promise<void>} Resolves once done.
 */
async function inFolder(body) {
  const dir = await mkdtemp(join(tmpdir(), 'reolink-images-'));
  try {
    await body(join(dir, 'detection-images'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a detection image is saved, listed and served', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir }));
    assert.equal(await images.add('cam-1', 'people', 1000, jpeg(1)), true);
    const [entry] = images.list();
    assert.equal(entry.camera, 'cam-1');
    assert.equal(entry.kind, 'people');
    assert.equal(entry.at, 1000);
    assert.match(entry.key, /^det-[0-9a-f]{20}$/);
    assert.equal(await images.imageOf(entry.key), jpeg(1).split(',')[1]);
    assert.ok(DetectionImages.owns(entry.key));
    assert.ok(!DetectionImages.owns('img-0123'));
    await assert.rejects(images.imageOf('det-00000000000000000000'), /REOLINK_IMAGE_UNKNOWN/);
  }));

test('the last images are kept per camera and per type: motions never push a person out', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir }));
    await images.add('cam-1', 'people', 1, jpeg(0));
    for (let i = 1; i <= DETECTION_IMAGES_PER_TYPE + 3; i += 1) {
      await images.add('cam-1', 'motion', 1 + i, jpeg(i));
    }
    const kinds = images.list().map((entry) => entry.kind);
    assert.equal(kinds.filter((kind) => kind === 'motion').length, DETECTION_IMAGES_PER_TYPE);
    assert.deepEqual(
      kinds.filter((kind) => kind === 'people'),
      ['people'],
    );
    // Newest first.
    const times = images.list().map((entry) => entry.at);
    assert.deepEqual(
      times,
      [...times].sort((a, b) => b - a),
    );
    // The pruned images are removed from the disk.
    const files = (await readdir(dir)).filter((name) => name.endsWith('.jpg'));
    assert.equal(files.length, DETECTION_IMAGES_PER_TYPE + 1);
  }));

test('one capture for two types is one file, kept while either uses it', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir, keep: 1 }));
    await images.add('cam-1', 'motion', 1, jpeg(1));
    await images.add('cam-1', 'people', 1, jpeg(1));
    assert.equal(images.list().length, 2);
    assert.equal((await readdir(dir)).filter((name) => name.endsWith('.jpg')).length, 1);

    // A newer motion replaces the motion entry: the person still uses the file.
    await images.add('cam-1', 'motion', 2, jpeg(2));
    const person = images.list().find((entry) => entry.kind === 'people');
    assert.equal(await images.imageOf(person.key), jpeg(1).split(',')[1]);
  }));

test('the saved detections come back after a restart, unused files are swept', () =>
  inFolder(async (dir) => {
    const first = await shown(new DetectionImages({ now: CLOCK, dir }));
    await first.add('cam-1', 'people', 1000, jpeg(1));
    await first.add('cam-2', 'vehicle', 2000, jpeg(2));
    // A write cut by a stop leaves a file no detection uses.
    await writeFile(join(dir, 'ffffffffffffffffffff.jpg'), 'orphan');
    await writeFile(join(dir, 'index.json.tmp'), '{');

    const second = new DetectionImages({ now: CLOCK, dir });
    await second.load();
    assert.deepEqual(second.list(), first.list());
    const names = (await readdir(dir)).sort();
    assert.equal(names.length, 3, names.join(', '));
    assert.ok(names.includes('index.json'));
    assert.equal(await second.imageOf(second.list()[0].key), jpeg(2).split(',')[1]);
  }));

test('an unreadable or foreign index starts empty', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir }));
    await images.load(); // no folder yet
    assert.deepEqual(images.list(), []);
    await images.add('cam-1', 'motion', 1, jpeg(1));
    await writeFile(join(dir, 'index.json'), JSON.stringify({ version: 99, entries: [] }));
    const other = new DetectionImages({ now: CLOCK, dir });
    await other.load();
    assert.deepEqual(other.list(), []);
  }));

test('an image that cannot be written is not listed, and never throws', () =>
  inFolder(async (dir) => {
    // The folder is a file: every write fails.
    await writeFile(join(dir, '..', 'blocker'), '');
    const images = await shown(
      new DetectionImages({ now: CLOCK, dir: join(dir, '..', 'blocker', 'images') }),
    );
    assert.equal(await images.add('cam-1', 'motion', 1, jpeg(1)), false);
    assert.deepEqual(images.list(), []);
    // Not an image: ignored.
    assert.equal(await images.add('cam-1', 'motion', 2, 'not an image'), false);
    assert.deepEqual(images.list(), []);
  }));

test('the index is plain JSON with ISO times', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir }));
    await images.add('cam-1', 'doorbell', Date.UTC(2026, 11, 18, 21, 39), jpeg(1));
    const saved = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.entries[0].at, '2026-12-18T21:39:00.000Z');
  }));

/**
 * The JPEG files of the folder.
 * @param {string} dir - The folder.
 * @returns {Promise<string[]>} Their names.
 */
const jpegFiles = async (dir) => (await readdir(dir)).filter((name) => name.endsWith('.jpg'));

test('past the total size, the oldest images go first, a shared file counted once', () =>
  inFolder(async (dir) => {
    // Every test image is 6 bytes ("jpeg-<n>"): room for 3.
    const images = await shown(new DetectionImages({ now: CLOCK, dir, maxBytes: 18 }));
    await images.add('cam-1', 'people', 1, jpeg(1));
    await images.add('cam-2', 'motion', 2, jpeg(2));
    await images.add('cam-2', 'people', 2, jpeg(2));
    await images.add('cam-3', 'motion', 3, jpeg(3));
    assert.equal(images.list().length, 4, 'the capture of cam-2 is one file');
    await images.add('cam-4', 'vehicle', 4, jpeg(4));
    assert.deepEqual(
      images.list().map((entry) => entry.camera),
      ['cam-4', 'cam-3', 'cam-2', 'cam-2'],
    );
    assert.equal((await jpegFiles(dir)).length, 3);
  }));

test('an image past the age bound is no longer listed, then removed from the disk', () =>
  inFolder(async (dir) => {
    let now = 1000;
    const images = await shown(new DetectionImages({ dir, maxAgeMs: 5000, now: () => now }));
    await images.add('cam-1', 'people', 1000, jpeg(1));
    await images.add('cam-1', 'motion', 4000, jpeg(2));
    now = 5500;
    assert.equal(images.list().length, 2);

    now = 7000;
    assert.deepEqual(
      images.list().map((entry) => entry.kind),
      ['motion'],
    );
    await images.flush();
    assert.equal((await jpegFiles(dir)).length, 1);
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    assert.equal(index.entries.length, 1);

    // Read back later, the second one is past the bound too.
    now = 10_000;
    const later = new DetectionImages({ dir, maxAgeMs: 5000, now: () => now });
    await later.load();
    assert.deepEqual(later.list(), []);
    assert.deepEqual(await jpegFiles(dir), []);
  }));

test('the images of a deleted camera are removed, from memory and from the disk', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir }));
    await images.add('cam-1', 'people', 1, jpeg(1));
    await images.add('cam-2', 'people', 2, jpeg(2));
    await images.add('cam-3', 'motion', 3, jpeg(3));

    const [gone] = images.list().filter((entry) => entry.camera === 'cam-1');
    assert.equal(await images.forget('cam-1'), true);
    assert.equal(await images.forget('cam-1'), false, 'nothing left to remove');
    await assert.rejects(images.imageOf(gone.key), /REOLINK_IMAGE_UNKNOWN/);
    assert.deepEqual(
      images.list().map((entry) => entry.camera),
      ['cam-3', 'cam-2'],
    );

    // Deleted while the integration was stopped: removed at the next start.
    assert.equal(await images.keepOnly(new Set(['cam-3'])), true);
    assert.deepEqual(
      images.list().map((entry) => entry.camera),
      ['cam-3'],
    );
    assert.equal((await jpegFiles(dir)).length, 1);
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    assert.deepEqual(
      index.entries.map((entry) => entry.camera),
      ['cam-3'],
    );
  }));

test('a detection whose file is gone is dropped when read back', () =>
  inFolder(async (dir) => {
    const first = await shown(new DetectionImages({ now: CLOCK, dir }));
    await first.add('cam-1', 'people', 1, jpeg(1));
    await first.add('cam-1', 'motion', 2, jpeg(2));
    const [motion] = first.list();
    await unlink(join(dir, `${motion.key.slice(4)}.jpg`));

    const second = new DetectionImages({ now: CLOCK, dir });
    await second.load();
    assert.deepEqual(
      second.list().map((entry) => entry.kind),
      ['people'],
    );
    assert.equal(second.list()[0].bytes, 6);
  }));

test('nothing is saved until a detections widget is shown, then across restarts', () =>
  inFolder(async (dir) => {
    const images = new DetectionImages({ now: CLOCK, dir });
    await images.load();
    assert.equal(await images.add('cam-1', 'people', 1, jpeg(1)), false);
    assert.deepEqual(images.list(), []);
    await assert.rejects(readdir(dir), { code: 'ENOENT' });

    await images.markShown();
    assert.equal(await images.add('cam-1', 'people', 2, jpeg(2)), true);
    // After a restart, the index says when a widget was shown.
    const restarted = new DetectionImages({ now: CLOCK, dir });
    await restarted.load();
    assert.equal(await restarted.add('cam-1', 'motion', 3, jpeg(3)), true);
    assert.equal(restarted.list().length, 2);
  }));

test('read again at a reconnection, the detections are not doubled', () =>
  inFolder(async (dir) => {
    const images = await shown(new DetectionImages({ now: CLOCK, dir, keep: 2 }));
    await images.add('cam-1', 'motion', 1, jpeg(1));
    await images.add('cam-1', 'motion', 2, jpeg(2));
    await images.load();
    await images.load();
    assert.deepEqual(
      images.list().map((entry) => entry.at),
      [2, 1],
    );
    assert.equal((await jpegFiles(dir)).length, 2);
  }));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * When the index says a widget was last shown.
 * @param {string} dir - The folder.
 * @returns {Promise<number>} The time, in ms.
 */
const shownAtOf = async (dir) =>
  Date.parse(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).shown_at);

test('the saving stops 30 days after the widget was last shown, and starts again with it', () =>
  inFolder(async (dir) => {
    const start = Date.UTC(2026, 11, 1);
    let now = start;
    const clock = () => now;
    const images = await shown(new DetectionImages({ dir, now: clock }));

    // Three weeks of holidays: still saving, and the last days are there.
    now = start + 21 * DAY;
    assert.equal(await images.add('cam-1', 'people', now, jpeg(1)), true);
    assert.equal(images.list().length, 1);

    now = start + 30 * DAY;
    assert.equal(await images.add('cam-1', 'people', now, jpeg(2)), true);

    // The widget was removed: nothing more, a restart included.
    now = start + 30 * DAY + 1;
    assert.equal(await images.add('cam-1', 'people', now, jpeg(3)), false);
    const restarted = new DetectionImages({ dir, now: clock });
    await restarted.load();
    assert.equal(await restarted.add('cam-1', 'people', now, jpeg(3)), false);

    // The last images go at their age, no widget asking for them.
    now = start + 38 * DAY;
    assert.equal(await restarted.expire(), true);
    assert.deepEqual(await jpegFiles(dir), []);
    assert.equal(await restarted.expire(), false, 'nothing left: nothing written');

    await restarted.markShown();
    assert.equal(await restarted.add('cam-1', 'people', now, jpeg(4)), true);
  }));

test('the time the widget was shown is written at most once an hour', () =>
  inFolder(async (dir) => {
    const start = Date.UTC(2026, 11, 1);
    let now = start;
    const images = await shown(new DetectionImages({ dir, now: () => now }));
    assert.equal(await shownAtOf(dir), start);

    now = start + HOUR - 1;
    await images.markShown();
    assert.equal(await shownAtOf(dir), start);

    now = start + HOUR;
    await images.markShown();
    assert.equal(await shownAtOf(dir), start + HOUR);

    // The clock was ahead and is set right: no time left in the future.
    now = start - 300 * DAY;
    await images.markShown();
    assert.equal(await shownAtOf(dir), now);
  }));

test('a widget shown before the index is read does not empty it', () =>
  inFolder(async (dir) => {
    const first = await shown(new DetectionImages({ now: CLOCK, dir }));
    await first.add('cam-1', 'people', 1, jpeg(1));

    // A dashboard already open asks as soon as the integration connects.
    const later = () => CLOCK() + DAY;
    const second = new DetectionImages({ now: later, dir });
    await Promise.all([second.markShown(), second.load()]);
    assert.equal(second.list().length, 1);
    assert.equal((await jpegFiles(dir)).length, 1);
    assert.equal(await shownAtOf(dir), later());
  }));
