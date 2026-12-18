import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DetectionImages, DETECTION_IMAGES_PER_TYPE } from '../src/detectionImages.js';

/**
 * A distinct small "JPEG" per number, as Gladys holds camera images.
 * @param {number} n - Which image.
 * @returns {string} The `image/jpg;base64,...` string.
 */
const jpeg = (n) => `image/jpg;base64,${Buffer.from(`jpeg-${n}`).toString('base64')}`;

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
    const images = new DetectionImages({ dir });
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
    const images = new DetectionImages({ dir });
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
    const images = new DetectionImages({ dir, keep: 1 });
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
    const first = new DetectionImages({ dir });
    await first.add('cam-1', 'people', 1000, jpeg(1));
    await first.add('cam-2', 'vehicle', 2000, jpeg(2));
    // A write cut by a stop leaves a file no detection uses.
    await writeFile(join(dir, 'ffffffffffffffffffff.jpg'), 'orphan');
    await writeFile(join(dir, 'index.json.tmp'), '{');

    const second = new DetectionImages({ dir });
    await second.load();
    assert.deepEqual(second.list(), first.list());
    const names = (await readdir(dir)).sort();
    assert.equal(names.length, 3, names.join(', '));
    assert.ok(names.includes('index.json'));
    assert.equal(await second.imageOf(second.list()[0].key), jpeg(2).split(',')[1]);
  }));

test('an unreadable or foreign index starts empty', () =>
  inFolder(async (dir) => {
    const images = new DetectionImages({ dir });
    await images.load(); // no folder yet
    assert.deepEqual(images.list(), []);
    await images.add('cam-1', 'motion', 1, jpeg(1));
    await writeFile(join(dir, 'index.json'), JSON.stringify({ version: 99, entries: [] }));
    const other = new DetectionImages({ dir });
    await other.load();
    assert.deepEqual(other.list(), []);
  }));

test('an image that cannot be written is not listed, and never throws', () =>
  inFolder(async (dir) => {
    // The folder is a file: every write fails.
    await writeFile(join(dir, '..', 'blocker'), '');
    const images = new DetectionImages({ dir: join(dir, '..', 'blocker', 'images') });
    assert.equal(await images.add('cam-1', 'motion', 1, jpeg(1)), false);
    assert.deepEqual(images.list(), []);
    // Not an image: ignored.
    assert.equal(await images.add('cam-1', 'motion', 2, 'not an image'), false);
    assert.deepEqual(images.list(), []);
  }));

test('the index is plain JSON with ISO times', () =>
  inFolder(async (dir) => {
    const images = new DetectionImages({ dir });
    await images.add('cam-1', 'doorbell', Date.UTC(2026, 11, 18, 21, 39), jpeg(1));
    const saved = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.entries[0].at, '2026-12-18T21:39:00.000Z');
  }));
