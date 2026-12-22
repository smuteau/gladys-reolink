// -----------------------------------------------------------------------------
// The image of the last detections, kept across restarts.
//
// The camera image Gladys holds is replaced at every refresh (every minute on a
// wired camera), so the image of a detection is gone within a minute. The
// "Reolink detections" widget shows them again: each image taken at the start
// of a detection is saved under `/data`, the one writable place of the
// container, with the camera, the type and the time.
//
// These are pictures of the people who passed by, so they are saved only while
// a detections widget is in use, shown in the last 30 days: a user who never
// places one, or who removed it, keeps no picture. They are bounded three ways:
// the last few images per camera AND per type (a run of motions, a light
// turning on, never pushes a person out), a total size for all the cameras (an
// NVR has 16 of them), and an age. The images of a camera go with it when it is
// deleted from Gladys.
//
// One JPEG file per image, named by its content: a person and a motion caught
// by the same capture share one file. An index lists the detections and says
// when a detections widget was last shown; both are replaced through a rename,
// so a container stopped mid-write never leaves half a file.
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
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
 * The most the images take, all cameras together. 8 images of 5 types make
 * about 6 MB per camera: reached past 8 cameras full, an NVR of 16 channels.
 */
export const DETECTION_IMAGES_MAX_BYTES = 50 * 1024 * 1024;

/** How long an image is kept: enough to look back at a weekend away. */
export const DETECTION_IMAGES_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long the images are saved after a detections widget was last shown. The
 * core does not say when a widget is removed, only when one is displayed. Much
 * longer than the age of the images: back from three weeks of holidays, the
 * last days are there.
 */
export const DETECTION_IMAGES_UNSHOWN_MS = 30 * 24 * 60 * 60 * 1000;

/** How often, at most, the time the widget was shown is written. */
const SHOWN_WRITE_INTERVAL_MS = 60 * 60 * 1000;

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
 * Apply the bounds: the age, then the newest `keep` of each camera and type,
 * then the total size, the oldest going first.
 * @param {object[]} entries - The detections, newest first, each with its `bytes`.
 * @param {{ keep: number, maxBytes: number, maxAgeMs: number }} bounds - The bounds.
 * @param {number} now - The current time, in ms.
 * @returns {object[]} The kept ones, newest first.
 * @example
 * prune(entries, { keep: 8, maxBytes: 50 * 1024 * 1024, maxAgeMs: 7 * 86400000 }, Date.now());
 */
function prune(entries, { keep, maxBytes, maxAgeMs }, now) {
  const counts = new Map();
  const kept = entries.filter((entry) => {
    if (now - entry.at > maxAgeMs) {
      return false;
    }
    const group = `${entry.camera}\u0000${entry.kind}`;
    const count = (counts.get(group) || 0) + 1;
    counts.set(group, count);
    return count <= keep;
  });
  // A file shared by two detections counts once.
  const sizes = new Map(kept.map((entry) => [entry.key, entry.bytes]));
  let total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  while (total > maxBytes && kept.length > 1) {
    const oldest = kept.pop();
    if (!kept.some((entry) => entry.key === oldest.key)) {
      total -= oldest.bytes;
    }
  }
  return kept;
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
   * @param {number} [options.maxBytes] - The most they take, all together.
   * @param {number} [options.maxAgeMs] - How long one is kept.
   * @param {number} [options.maxUnshownMs] - How long they are saved after a
   * detections widget was last shown.
   * @param {() => number} [options.now] - The clock.
   */
  constructor({
    dir,
    keep = DETECTION_IMAGES_PER_TYPE,
    maxBytes = DETECTION_IMAGES_MAX_BYTES,
    maxAgeMs = DETECTION_IMAGES_MAX_AGE_MS,
    maxUnshownMs = DETECTION_IMAGES_UNSHOWN_MS,
    now = Date.now,
  }) {
    this.dir = dir;
    this.bounds = { keep, maxBytes, maxAgeMs };
    this.maxUnshownMs = maxUnshownMs;
    this.now = now;
    /** @type {{ camera: string, kind: string, at: number, key: string, bytes: number }[]} Newest first. */
    this.entries = [];
    this.expiring = false;
    /**
     * When a detections widget was last shown, within the hour; null when none
     * was. In the index, so that it survives a restart.
     * @type {number|null}
     */
    this.shownAt = null;
    /** Whether the index was read: writing it before would empty it. */
    this.loaded = false;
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
   * cut by a stop) and the detections whose file is gone. Never rejects: an
   * unreadable index starts empty. Queued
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
    this.loaded = true;
    let saved;
    try {
      saved = JSON.parse(await readFile(join(this.dir, INDEX_FILE), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') {
        logger.warn(`The detection images could not be read, starting empty: ${e.message}`);
      }
      return;
    }
    const shownAt = Date.parse(saved?.shown_at);
    // Read again at a reconnection: the memory is at least as recent.
    if (this.shownAt === null && Number.isFinite(shownAt)) {
      this.shownAt = shownAt;
    }
    const listed = (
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
    // The size of each file, read rather than trusted: it also drops a
    // detection whose file was removed by hand.
    const sizes = new Map(
      await Promise.all(
        [...new Set(listed.map((entry) => entry.key))].map(async (key) => [
          key,
          await stat(this.fileOf(key)).then(
            (file) => file.size,
            () => null,
          ),
        ]),
      ),
    );
    const loaded = listed
      .filter((entry) => sizes.get(entry.key) !== null)
      .map((entry) => ({ ...entry, bytes: sizes.get(entry.key) }));
    // Merged with what this run already recorded: a detection may come in
    // before the index is read, and `connected` reads it again at every
    // reconnection, the same detections being in memory already.
    const unique = new Map(
      [...this.entries, ...loaded].map((entry) => [
        `${entry.camera}\u0000${entry.kind}\u0000${entry.at}\u0000${entry.key}`,
        entry,
      ]),
    );
    const entries = prune(newestFirst([...unique.values()]), this.bounds, this.now());
    this.entries = entries;
    if (entries.length !== listed.length) {
      // Pruned by age or by a lower bound: the index says so too.
      await this.saveIndex(entries).catch(() => {});
    }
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
    if (!raw || !this.isSaving()) {
      return false;
    }
    const key = `${KEY_PREFIX}${createHash('sha1').update(raw).digest('hex').slice(0, 20)}`;
    try {
      await mkdir(this.dir, { recursive: true });
      const file = this.fileOf(key);
      let bytes = this.entries.find((entry) => entry.key === key)?.bytes;
      if (bytes === undefined) {
        const content = Buffer.from(raw, 'base64');
        await writeFile(`${file}.tmp`, content);
        await rename(`${file}.tmp`, file);
        bytes = content.length;
      }
      const before = new Set([key, ...this.entries.map((entry) => entry.key)]);
      const added = { camera, kind, at, key, bytes };
      const entries = prune(newestFirst([added, ...this.entries]), this.bounds, this.now());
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
      return entries.includes(added);
    } catch (e) {
      if (!this.writeFailed) {
        logger.warn(`The image of a detection could not be saved: ${e.message}`);
      }
      this.writeFailed = true;
      return false;
    }
  }

  /**
   * Tell whether the images are saved: a detections widget was shown recently.
   * @returns {boolean} False when none was, or not for `maxUnshownMs`.
   * @example
   * images.isSaving();
   */
  isSaving() {
    return this.shownAt !== null && this.now() - this.shownAt <= this.maxUnshownMs;
  }

  /**
   * Note that a detections widget is shown, which starts or keeps the saving
   * of the images. Written at most once an hour, a widget asking for its
   * content at every refresh. Never rejects.
   * @returns {Promise<void>} Resolves once done.
   * @example
   * await images.markShown();
   */
  markShown() {
    const run = this.queue.then(async () => {
      if (!this.loaded) {
        // A dashboard already open asks as soon as the integration connects.
        await this.loadNow();
      }
      const now = this.now();
      // Either way: a clock set back must not leave a time in the future.
      if (this.shownAt !== null && Math.abs(now - this.shownAt) < SHOWN_WRITE_INTERVAL_MS) {
        return;
      }
      this.shownAt = now;
      await mkdir(this.dir, { recursive: true });
      await this.saveIndex(this.entries);
    });
    this.queue = run.catch((e) => {
      logger.warn(`The detection images cannot be saved: ${e.message}`);
    });
    return this.queue;
  }

  /**
   * Remove the images of one camera, deleted from Gladys. Never rejects.
   * @param {string} camera - The device external id.
   * @returns {Promise<boolean>} True when some were removed.
   * @example
   * await images.forget(device.external_id);
   */
  forget(camera) {
    return this.remove((entry) => entry.camera === camera);
  }

  /**
   * Remove the images of the cameras no longer in Gladys: deleted while the
   * integration was stopped. Never rejects.
   * @param {Set<string>} cameras - The external ids of the devices in Gladys.
   * @returns {Promise<boolean>} True when some were removed.
   * @example
   * await images.keepOnly(new Set(devices.map((device) => device.external_id)));
   */
  keepOnly(cameras) {
    return this.remove((entry) => !cameras.has(entry.camera));
  }

  /**
   * Remove the images older than the age bound, once nothing else is written.
   * Run on a timer too: with no widget shown and no image added any more,
   * nothing else would remove the last ones. Never rejects.
   * @returns {Promise<boolean>} True when some were removed.
   * @example
   * await images.expire();
   */
  expire() {
    return this.remove((entry) => this.now() - entry.at > this.bounds.maxAgeMs);
  }

  /**
   * Remove some detections, queued with the writes. The memory and the files
   * go even if the index cannot be written: read back, a detection whose file
   * is gone is dropped.
   * @param {(entry: object) => boolean} removed - Tells the detections to remove.
   * @returns {Promise<boolean>} True when some were removed.
   * @example
   * await images.remove((entry) => entry.camera === 'reolink:UID');
   */
  remove(removed) {
    const run = this.queue.then(async () => {
      const entries = this.entries.filter((entry) => !removed(entry));
      if (entries.length === this.entries.length) {
        return false;
      }
      const kept = new Set(entries.map((entry) => entry.key));
      const gone = [...new Set(this.entries.map((entry) => entry.key))].filter(
        (key) => !kept.has(key),
      );
      this.entries = entries;
      await this.saveIndex(entries).catch((e) =>
        logger.warn(`The index of the detection images could not be saved: ${e.message}`),
      );
      await Promise.all(gone.map((key) => unlink(this.fileOf(key)).catch(() => {})));
      return true;
    });
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run.catch(() => false);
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
      shown_at: this.shownAt === null ? null : new Date(this.shownAt).toISOString(),
      // Not the size: read from the file itself on load.
      entries: entries.map(({ camera, kind, at, key }) => ({
        camera,
        kind,
        at: new Date(at).toISOString(),
        key,
      })),
    };
    await writeFile(`${file}.tmp`, JSON.stringify(content));
    await rename(`${file}.tmp`, file);
  }

  /**
   * The saved detections, without the ones past the age bound: those are
   * removed in the background, a widget that nobody looks at writing nothing.
   * @returns {object[]} `{ camera, kind, at, key, bytes }`, newest first.
   * @example
   * images.list();
   */
  list() {
    const now = this.now();
    const fresh = this.entries.filter((entry) => now - entry.at <= this.bounds.maxAgeMs);
    if (fresh.length !== this.entries.length && !this.expiring) {
      this.expiring = true;
      this.expire().finally(() => {
        this.expiring = false;
      });
    }
    return fresh;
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
