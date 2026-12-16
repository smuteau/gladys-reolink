import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Reachability } from '../src/reolink/reachability.js';
import { OFFLINE_AFTER_FAILURES, OFFLINE_AFTER_MS } from '../src/reolink/constants.js';

/**
 * A tracker on a hand-driven clock, recording the transitions it reports.
 * @returns {object} `{ reachability, changes, clock, device }`.
 */
function setup() {
  const clock = { now: 1_000_000 };
  const changes = [];
  const reachability = new Reachability({
    onChange: (device, online) => changes.push(online ? 'online' : 'offline'),
    now: () => clock.now,
  });
  return { reachability, changes, clock, device: { external_id: 'cam-1', name: 'Garden' } };
}

/**
 * Fail the checks of a camera, one per event interval.
 * @param {object} context - The setup.
 * @param {number} count - How many checks fail.
 * @param {number} [stepMs] - Time between two checks.
 */
async function failChecks({ reachability, clock, device }, count, stepMs = 15_000) {
  for (let i = 0; i < count; i += 1) {
    clock.now += stepMs;
    await reachability.failed(device);
  }
}

test('a camera that stops answering is reported offline once, after the delay', async () => {
  const context = setup();
  await context.reachability.seen(context.device);
  // 15 s apart: the failure count is reached before the minimum time.
  await failChecks(context, OFFLINE_AFTER_FAILURES);
  assert.deepEqual(context.changes, [], 'not yet: under a minute');
  await failChecks(context, 2);
  assert.deepEqual(context.changes, ['offline']);
  // Still not answering: nothing more to say.
  await failChecks(context, 5);
  assert.deepEqual(context.changes, ['offline']);
  assert.equal(context.reachability.isOffline(context.device.external_id), true);
});

test('a long quiet spell then a single failure is not an outage', async () => {
  // The duration alone is not enough: one failed check after a minute without
  // checks (a slow round, a sleeping camera) is a blip.
  const context = setup();
  await context.reachability.seen(context.device);
  await failChecks(context, 1, OFFLINE_AFTER_MS * 2);
  assert.deepEqual(context.changes, []);
});

test('an answer in between resets the count', async () => {
  const context = setup();
  await context.reachability.seen(context.device);
  await failChecks(context, OFFLINE_AFTER_FAILURES - 1, 40_000);
  await context.reachability.seen(context.device);
  await failChecks(context, OFFLINE_AFTER_FAILURES - 1, 40_000);
  assert.deepEqual(context.changes, []);
});

test('a camera that answers again is reported back online', async () => {
  const context = setup();
  await context.reachability.seen(context.device);
  await failChecks(context, OFFLINE_AFTER_FAILURES, 40_000);
  await context.reachability.seen(context.device);
  await context.reachability.seen(context.device);
  assert.deepEqual(context.changes, ['offline', 'online']);
  assert.equal(context.reachability.isOffline(context.device.external_id), false);
});

test('a camera never seen since the start fires nothing', async () => {
  // It may have been gone for weeks: announcing it at every restart of the
  // integration would be noise, and its first answer is not a "back online".
  const context = setup();
  await failChecks(context, 10, 40_000);
  await context.reachability.seen(context.device);
  assert.deepEqual(context.changes, []);
});
