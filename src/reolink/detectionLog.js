// -----------------------------------------------------------------------------
// When each camera last detected something, kept across restarts.
//
// The dashboard widgets show the time of the last detection of each kind
// (motion, person, vehicle, animal, doorbell). Gladys keeps the history of the
// detection features, but the integration cannot read it, and a time held in
// memory only would be lost at every restart or update of the integration. So
// it is saved under `/data`, the one writable place of the container.
//
// One small JSON file, written a few seconds after a detection rather than on
// each one: a person walking past fires motion and person within a second, and
// one write covers both. The file is replaced through a rename, so a container
// stopped mid-write never leaves half a file behind.
// -----------------------------------------------------------------------------

import { readFile, writeFile, rename } from 'node:fs/promises';
import { logger } from '@gladysassistant/integration-sdk';

/** The format of the file, in case it ever has to change. */
const FILE_VERSION = 1;

/** How long after a detection the file is written. */
export const DETECTION_LOG_SAVE_DELAY_MS = 5 * 1000;

/**
 * The last detection times, by camera and kind.
 * @example
 * const log = new DetectionLog({ file: '/data/detections.json' });
 * await log.load();
 * log.record(device.external_id, 'people');
 */
export class DetectionLog {
  /**
   * @param {object} options - Where and how to save.
   * @param {string} options.file - The JSON file.
   * @param {() => number} [options.now] - The clock; replaced in the tests.
   * @param {number} [options.saveDelayMs] - How long before writing.
   */
  constructor({ file, now = Date.now, saveDelayMs = DETECTION_LOG_SAVE_DELAY_MS }) {
    this.file = file;
    this.now = now;
    this.saveDelayMs = saveDelayMs;
    /**
     * Per device external id, per detection kind: the time it last started.
     * @type {Map<string, Record<string, number>>}
     */
    this.cameras = new Map();
    /** @type {NodeJS.Timeout|null} */
    this.saveTimer = null;
    /** Logged once: a /data that cannot be written stays so. */
    this.saveFailed = false;
  }

  /**
   * Read the times saved by the previous run.
   *
   * A missing or unreadable file is an empty log: the widgets then show no time
   * until the next detection, which is what they did before this file existed.
   * @returns {Promise<void>} Resolves once read.
   * @example
   * await log.load();
   */
  async load() {
    let saved;
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') {
        logger.warn(`The detection times could not be read, starting empty: ${e.message}`);
      }
      return;
    }
    const cameras = saved?.version === FILE_VERSION ? saved.cameras : null;
    if (!cameras || typeof cameras !== 'object') {
      return;
    }
    for (const [externalId, kinds] of Object.entries(cameras)) {
      const times = {};
      for (const [kind, at] of Object.entries(kinds || {})) {
        const time = Date.parse(at);
        if (Number.isFinite(time)) {
          times[kind] = time;
        }
      }
      // Merged under what this run already recorded: a detection may come in
      // before the file is read.
      this.cameras.set(externalId, { ...times, ...this.cameras.get(externalId) });
    }
  }

  /**
   * Record that a detection just started.
   * @param {string} externalId - The device external id.
   * @param {string} kind - The detection kind (`motion`, `people`, …).
   * @example
   * log.record(device.external_id, 'motion');
   */
  record(externalId, kind) {
    const times = this.cameras.get(externalId) || {};
    times[kind] = this.now();
    this.cameras.set(externalId, times);
    this.scheduleSave();
  }

  /**
   * Forget one camera, deleted from Gladys.
   * @param {string} externalId - The device external id.
   * @example
   * log.forget(device.external_id);
   */
  forget(externalId) {
    if (this.cameras.delete(externalId)) {
      this.scheduleSave();
    }
  }

  /**
   * Forget the cameras no longer in Gladys: deleted while the integration was
   * stopped.
   * @param {Set<string>} externalIds - The device external ids still in Gladys.
   * @example
   * log.keepOnly(new Set(devices.map((device) => device.external_id)));
   */
  keepOnly(externalIds) {
    const gone = [...this.cameras.keys()].filter((externalId) => !externalIds.has(externalId));
    gone.forEach((externalId) => this.cameras.delete(externalId));
    if (gone.length > 0) {
      this.scheduleSave();
    }
  }

  /**
   * The last detection times of one camera.
   * @param {string} externalId - The device external id.
   * @returns {Record<string, number>} The time of each kind seen, in ms.
   * @example
   * log.timesOf(device.external_id); // { motion: 1734520000000 }
   */
  timesOf(externalId) {
    return { ...this.cameras.get(externalId) };
  }

  /**
   * Write the file a little later, once for a burst of detections.
   * @example
   * log.scheduleSave();
   */
  scheduleSave() {
    if (this.saveTimer) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, this.saveDelayMs);
    // A pending write must not keep the process alive on shutdown: `flush`
    // writes it then.
    this.saveTimer.unref?.();
  }

  /**
   * Write now what is still waiting, at shutdown.
   * @returns {Promise<void>} Resolves once written (or failed).
   * @example
   * await log.flush();
   */
  async flush() {
    if (!this.saveTimer) {
      return;
    }
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.save();
  }

  /**
   * Write the file, through a temporary file and a rename.
   * @returns {Promise<void>} Resolves once written; never rejects.
   * @example
   * await log.save();
   */
  async save() {
    const cameras = {};
    for (const [externalId, times] of this.cameras) {
      cameras[externalId] = Object.fromEntries(
        Object.entries(times).map(([kind, at]) => [kind, new Date(at).toISOString()]),
      );
    }
    const temporary = `${this.file}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: FILE_VERSION, cameras }));
      await rename(temporary, this.file);
      this.saveFailed = false;
    } catch (e) {
      if (!this.saveFailed) {
        logger.warn(`The detection times could not be saved: ${e.message}`);
      }
      this.saveFailed = true;
    }
  }
}
