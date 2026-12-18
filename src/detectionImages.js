// -----------------------------------------------------------------------------
// The image of the last detections, kept across restarts.
//
// The camera image Gladys holds is replaced at every refresh (every minute on a
// wired camera), so the image of a detection is gone within a minute. The
// "Reolink detections" widget shows them again: each image taken at the start
// of a detection is saved under `/data`, the one writable place of the
// container, with the camera, the type and the time.
//
// Bounded: the last few images per camera AND per type, so that a run of
// motions (a light turning on) never pushes a person out. One JPEG file per
// image, named by its content: a person and a motion caught by the same
// capture share one file. An index lists the detections; both are replaced
// through a rename, so a container stopped mid-write never leaves half a file.
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@gladysassistant/integration-sdk';
import { rawBase64 } from './widgetImages.js';

const FILE_VERSION = 1;
const INDEX_FILE = 'index.json';
const KEY_PREFIX = 'det-';
const KEY_REGEX = /^det-[0-9a-f]{20}$/;

/** How many images are kept per camera and per detection type. */
export const DETECTION_IMAGES_PER_TYPE = 8;

/**
 * Sort detections newest first (stable: same time, order of arrival).
 * @param {object[]} entries - The detections.
 * @returns {object[]} A new array.
 * @example
 * newestFirst(entries);
 */
function newestFirst(entries) {
  return [...entries].sort((a, b) => b.at - a.at);
}

/**
 * Keep the newest `keep` detections of each camera and type.
 * @param {object[]} entries - The detections, newest first.
 * @param {number} keep - How many per camera and type.
 * @returns {object[]} The kept ones, newest first.
 * @example
 * prune(entries, 8);
 */
function prune(entries, keep) {
  const counts = new Map();
  return entries.filter((entry) => {
    const group = `${entry.camera}\u0000${entry.kind}`;
    const count = (counts.get(group) || 0) + 1;
    counts.set(group, count);
    return count <= keep;
  });
}

/**
 * The saved images of the last detections.
 * @example
 * const images = new DetectionImages({ dir: '/data/detection-images' });
 * await images.load();
 * await images.add(device.external_id, 'people', Date.now(), image);
 */
export class DetectionImages {
  /**
   * @param {object} options - Options.
   * @param {string} options.dir - The folder, created when needed.
   * @param {number} [options.keep] - Images kept per camera and type.
   */
  constructor({ dir, keep = DETECTION_IMAGES_PER_TYPE }) {
    this.dir = dir;
    this.keep = keep;
    /** @type {{ camera: string, kind: string, at: number, key: string }[]} Newest first. */
    this.entries = [];
    // The writes run one after the other: two detections a second apart must
    // not write the index at the same time.
    this.queue = Promise.resolve();
    this.writeFailed = false;
  }

  /**
   * The file of an image.
   * @param {string} key - The image key.
   * @returns {string} The path.
   * @example
   * images.fileOf('det-0123456789abcdef0123');
   */
  fileOf(key) {
    return join(this.dir, `${key.slice(KEY_PREFIX.length)}.jpg`);
  }

  /**
   * Read the saved detections, and remove the files no detection uses (a write
   * cut by a stop). Never rejects: an unreadable index starts empty. Queued
   * with the writes: run on every reconnection, it must not sweep the file of
   * a detection being saved.
   * @returns {Promise<void>} Resolves once read.
   * @example
   * await images.load();
   */
  load() {
    const run = this.queue.then(() => this.loadNow());
    this.queue = run.catch(() => {});
    return this.queue;
  }

  /**
   * Read the saved detections, the previous writes being done.
   * @returns {Promise<void>} Resolves once read.
   * @example
   * await images.loadNow();
   */
  async loadNow() {
    let saved;
    try {
      saved = JSON.parse(await readFile(join(this.dir, INDEX_FILE), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') {
        logger.warn(`The detection images could not be read, starting empty: ${e.message}`);
      }
      return;
    }
    const loaded = (
      saved?.version === FILE_VERSION && Array.isArray(saved.entries) ? saved.entries : []
    )
      .map((entry) => ({
        camera: entry?.camera,
        kind: entry?.kind,
        at: Date.parse(entry?.at),
        key: entry?.key,
      }))
      .filter(
        (entry) =>
          typeof entry.camera === 'string' &&
          typeof entry.kind === 'string' &&
          Number.isFinite(entry.at) &&
          KEY_REGEX.test(String(entry.key)),
      );
    // Merged with what this run already recorded: a detection may come in
    // before the index is read.
    this.entries = prune(newestFirst([...this.entries, ...loaded]), this.keep);
    await this.removeUnused();
  }

  /**
   * Remove the files of the folder that no detection uses.
   * @returns {Promise<void>} Resolves once done; never rejects.
   * @example
   * await images.removeUnused();
   */
  async removeUnused() {
    const used = new Set(this.entries.map((entry) => this.fileOf(entry.key)));
    let names;
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    await Promise.all(
      names
        .filter((name) => name !== INDEX_FILE && !used.has(join(this.dir, name)))
        .map((name) => unlink(join(this.dir, name)).catch(() => {})),
    );
  }

  /**
   * Save the image of a detection. Never rejects: a detection must not be lost
   * because its image could not be written.
   * @param {string} camera - The device external id.
   * @param {string} kind - The detection type (`motion`, `people`...).
   * @param {number} at - When it started, in ms.
   * @param {string} image - The `image/jpg;base64,...` string.
   * @returns {Promise<boolean>} True once saved and listed, false when it failed.
   * @example
   * await images.add(device.external_id, 'people', Date.now(), image);
   */
  add(camera, kind, at, image) {
    const run = this.queue.then(() => this.addNow(camera, kind, at, image)).catch(() => false);
    this.queue = run.then(() => {});
    return run;
  }

  /**
   * Save the image of a detection, the previous writes being done.
   * @param {string} camera - The device external id.
   * @param {string} kind - The detection type.
   * @param {number} at - When it started, in ms.
   * @param {string} image - The `image/jpg;base64,...` string.
   * @returns {Promise<boolean>} True once saved and listed.
   * @example
   * await images.addNow(device.external_id, 'people', Date.now(), image);
   */
  async addNow(camera, kind, at, image) {
    const raw = rawBase64(image);
    if (!raw) {
      return false;
    }
    const key = `${KEY_PREFIX}${createHash('sha1').update(raw).digest('hex').slice(0, 20)}`;
    try {
      await mkdir(this.dir, { recursive: true });
      const file = this.fileOf(key);
      if (!this.entries.some((entry) => entry.key === key)) {
        await writeFile(`${file}.tmp`, Buffer.from(raw, 'base64'));
        await rename(`${file}.tmp`, file);
      }
      const before = new Set([key, ...this.entries.map((entry) => entry.key)]);
      const entries = prune(newestFirst([{ camera, kind, at, key }, ...this.entries]), this.keep);
      await this.saveIndex(entries);
      // Listed only once its file and the index are written: the widget never
      // shows a detection whose image is missing.
      this.entries = entries;
      const kept = new Set(entries.map((entry) => entry.key));
      await Promise.all(
        [...before]
          .filter((old) => !kept.has(old))
          .map((old) => unlink(this.fileOf(old)).catch(() => {})),
      );
      this.writeFailed = false;
      return true;
    } catch (e) {
      if (!this.writeFailed) {
        logger.warn(`The image of a detection could not be saved: ${e.message}`);
      }
      this.writeFailed = true;
      return false;
    }
  }

  /**
   * Write the index.
   * @param {object[]} entries - The detections, newest first.
   * @returns {Promise<void>} Resolves once written.
   * @example
   * await images.saveIndex(entries);
   */
  async saveIndex(entries) {
    const file = join(this.dir, INDEX_FILE);
    const content = {
      version: FILE_VERSION,
      entries: entries.map((entry) => ({ ...entry, at: new Date(entry.at).toISOString() })),
    };
    await writeFile(`${file}.tmp`, JSON.stringify(content));
    await rename(`${file}.tmp`, file);
  }

  /**
   * The saved detections.
   * @returns {object[]} `{ camera, kind, at, key }`, newest first.
   * @example
   * images.list();
   */
  list() {
    return [...this.entries];
  }

  /**
   * Tell whether a widget image key is one of these images.
   * @param {string} key - The image key.
   * @returns {boolean} True for a detection image key.
   * @example
   * DetectionImages.owns('det-0123456789abcdef0123'); // true
   */
  static owns(key) {
    return typeof key === 'string' && key.startsWith(KEY_PREFIX);
  }

  /**
   * The image of a key, for the widget image route.
   * @param {string} key - The image key.
   * @returns {Promise<string>} The raw base64 JPEG.
   * @example
   * const base64 = await images.imageOf('det-0123456789abcdef0123');
   */
  async imageOf(key) {
    if (!KEY_REGEX.test(String(key)) || !this.entries.some((entry) => entry.key === key)) {
      throw new Error('REOLINK_IMAGE_UNKNOWN');
    }
    return (await readFile(this.fileOf(key))).toString('base64');
  }

  /**
   * Wait for the writes in progress, before a shutdown.
   * @returns {Promise<void>} Resolves once they are done.
   * @example
   * await images.flush();
   */
  async flush() {
    await this.queue;
  }
}
