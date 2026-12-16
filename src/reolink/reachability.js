// -----------------------------------------------------------------------------
// Which cameras answer, and when one stops or comes back.
//
// The event watcher talks to every camera on each round, so it is the one that
// notices a camera going quiet. This module turns what it notices into the two
// transitions a scene cares about, "offline" and "back online", with two rules:
//
//   - one failed round is not an outage. A Wi-Fi camera misses a request now
//     and then, and a scene that warns "the garden camera is offline" for a
//     blip teaches the user to ignore it. So a camera goes offline only after
//     several failed checks in a row, spread over a minimum time;
//   - the events come in pairs. "Offline" fires only for a camera seen online
//     since the integration started, and "back online" only after an
//     "offline". A camera that never answered since the start fires nothing:
//     it may have been gone for weeks, and announcing it again at every
//     restart or update of the integration would be noise.
//
// A camera asleep behind a Home Hub is neither: its hub says it is there, so it
// counts as seen without being woken.
// -----------------------------------------------------------------------------

import { OFFLINE_AFTER_FAILURES, OFFLINE_AFTER_MS } from './constants.js';

/**
 * Tracks the cameras that answer and reports when one changes.
 * @example
 * const reachability = new Reachability({ onChange: (device, online) => {} });
 * reachability.seen(device);
 */
export class Reachability {
  /**
   * @param {object} options - The dependencies.
   * @param {(device: object, online: boolean) => Promise<void>|void} options.onChange -
   * Called once per transition.
   * @param {() => number} [options.now] - The clock; replaced in the tests.
   */
  constructor({ onChange, now = Date.now }) {
    this.onChange = onChange;
    this.now = now;
    /**
     * Per device external id: `online` (true, false, or undefined while the
     * camera never answered), the failures in a row, and when it last answered.
     * @type {Map<string, { online: boolean|undefined, failures: number, lastSeenAt: number }>}
     */
    this.cameras = new Map();
  }

  /**
   * The record of one camera, created on first use.
   * @param {string} externalId - The device external id.
   * @returns {{ online: boolean|undefined, failures: number, lastSeenAt: number }} Its record.
   * @example
   * reachability.recordOf(device.external_id);
   */
  recordOf(externalId) {
    let record = this.cameras.get(externalId);
    if (!record) {
      record = { online: undefined, failures: 0, lastSeenAt: 0 };
      this.cameras.set(externalId, record);
    }
    return record;
  }

  /**
   * The camera answered.
   * @param {object} device - The Gladys device.
   * @returns {Promise<void>} Resolves once a "back online" is reported.
   * @example
   * await reachability.seen(device);
   */
  async seen(device) {
    const record = this.recordOf(device.external_id);
    const wasOffline = record.online === false;
    record.online = true;
    record.failures = 0;
    record.lastSeenAt = this.now();
    if (wasOffline) {
      await this.onChange(device, true);
    }
  }

  /**
   * The camera did not answer.
   * @param {object} device - The Gladys device.
   * @returns {Promise<void>} Resolves once an "offline" is reported.
   * @example
   * await reachability.failed(device);
   */
  async failed(device) {
    const record = this.recordOf(device.external_id);
    // Never seen, or already reported: nothing new to say.
    if (record.online !== true) {
      return;
    }
    record.failures += 1;
    const quietFor = this.now() - record.lastSeenAt;
    if (record.failures < OFFLINE_AFTER_FAILURES || quietFor < OFFLINE_AFTER_MS) {
      return;
    }
    record.online = false;
    await this.onChange(device, false);
  }

  /**
   * Tell whether a camera is currently reported offline.
   * @param {string} externalId - The device external id.
   * @returns {boolean} True after an "offline", until it answers again.
   * @example
   * reachability.isOffline(device.external_id);
   */
  isOffline(externalId) {
    return this.cameras.get(externalId)?.online === false;
  }
}
