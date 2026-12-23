// -----------------------------------------------------------------------------
// The Reolink Chime: the plug-in unit that rings indoors when someone presses
// the doorbell.
//
// It has no address of its own: it is paired with one doorbell by radio, and
// every command goes through the HTTP API of that doorbell. Up to five can be
// paired with the same one, so each command here is sent to all of them.
//
// The HTTP API guide of Reolink (v8, 2023) does not describe these commands.
// Their names and shapes are the ones the `reolink_aio` library uses (MIT).
// -----------------------------------------------------------------------------

import { logger } from '@gladysassistant/integration-sdk';
import { errorCodeOf } from './api.js';
import { sendSetting } from './commands.js';
import {
  API_ERROR_CODES,
  CHIME_MELODIES,
  CHIME_ONLINE,
  CHIME_OPTIONS,
  DEFAULT_CHANNEL,
} from './constants.js';

/**
 * Send one reading command, with the error code of a refusal in the message:
 * `api.send` only answers `null`.
 * @param {object} api - The API client of the doorbell.
 * @param {string} cmd - The command name.
 * @param {object} param - Its parameters.
 * @returns {Promise<object>} The `value` of the answer.
 * @example
 * await read(api, 'GetDingDongList', { channel: 0 });
 */
async function read(api, cmd, param) {
  const [result] = await api.sendBatch([{ cmd, action: 0, param }]);
  const code = errorCodeOf(result);
  if (code === API_ERROR_CODES.ABILITY_ERROR) {
    throw new Error('this camera does not support the Reolink Chime');
  }
  if (code !== 0) {
    throw new Error(`REOLINK_${cmd}_REFUSED:${code}`);
  }
  return result?.value ?? {};
}

/**
 * List the chimes paired with a doorbell that can receive a command.
 *
 * A chime out of its socket stays paired: it is left out, unless it is the only
 * one, where saying so beats a command nobody hears.
 * @param {object} api - The API client of the doorbell.
 * @param {number} channel - Its video channel.
 * @returns {Promise<{ id: number, name: string }[]>} The chimes, one at least.
 * @example
 * const chimes = await onlineChimes(api, 0);
 */
async function onlineChimes(api, channel) {
  const value = await read(api, 'GetDingDongList', { channel });
  const paired = (value.DingDongList?.pairedlist ?? []).map((chime) => ({
    id: Number(chime.deviceId),
    name: String(chime.deviceName || 'Reolink Chime'),
    online: chime.netState === undefined || Number(chime.netState) === CHIME_ONLINE,
  }));
  if (paired.length === 0) {
    throw new Error('no chime is paired with this camera');
  }
  const online = paired.filter((chime) => chime.online);
  if (online.length === 0) {
    throw new Error('its chime does not answer: is it plugged in?');
  }
  for (const chime of paired.filter((entry) => !entry.online)) {
    logger.warn(`The chime "${chime.name}" does not answer: it is left out`);
  }
  return online;
}

/**
 * Run a command on every chime of a doorbell. One that fails does not keep the
 * others from receiving it, but is still reported.
 * @param {object} api - The API client of the doorbell.
 * @param {number} channel - Its video channel.
 * @param {(chime: { id: number, name: string }) => Promise<void>} run - The command.
 * @returns {Promise<string[]>} The names of the chimes.
 * @example
 * await onEveryChime(api, 0, (chime) => ring(chime));
 */
async function onEveryChime(api, channel, run) {
  const chimes = await onlineChimes(api, channel);
  const failures = [];
  // One after the other: they share the radio of the doorbell.
  for (const chime of chimes) {
    try {
      await run(chime);
    } catch (e) {
      failures.push(`"${chime.name}": ${e.message}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join(', '));
  }
  return chimes.map((chime) => chime.name);
}

/**
 * Play a melody on the chimes of a doorbell, at their current volume.
 * @param {object} api - The API client of the doorbell.
 * @param {string} melody - One of `CHIME_MELODIES`.
 * @param {object} [options] - Extra options.
 * @param {number} [options.channel] - The video channel.
 * @returns {Promise<string[]>} The names of the chimes that ring.
 * @example
 * await ringChime(api, 'originaltune');
 */
export async function ringChime(api, melody, { channel = DEFAULT_CHANNEL } = {}) {
  if (!Object.hasOwn(CHIME_MELODIES, melody)) {
    throw new Error(`REOLINK_CHIME_UNKNOWN_MELODY:${melody}`);
  }
  return onEveryChime(api, channel, (chime) =>
    sendSetting(api, 'DingDongOpt', {
      DingDong: {
        channel,
        id: chime.id,
        option: CHIME_OPTIONS.RING,
        musicId: CHIME_MELODIES[melody],
      },
    }),
  );
}

/**
 * Set the volume of the chimes of a doorbell.
 *
 * The command writes the name and the status LED along with the volume, so both
 * are read first and written back as they are: they belong to the user.
 * @param {object} api - The API client of the doorbell.
 * @param {number} volume - 0 (muted) to 4.
 * @param {object} [options] - Extra options.
 * @param {number} [options.channel] - The video channel.
 * @returns {Promise<string[]>} The names of the chimes.
 * @example
 * await setChimeVolume(api, 0);
 */
export async function setChimeVolume(api, volume, { channel = DEFAULT_CHANNEL } = {}) {
  if (!Number.isInteger(volume) || volume < 0 || volume > 4) {
    throw new Error(`REOLINK_CHIME_VOLUME_OUT_OF_RANGE:${volume}`);
  }
  return onEveryChime(api, channel, async (chime) => {
    const { DingDong: current } = await read(api, 'DingDongOpt', {
      DingDong: { channel, id: chime.id, option: CHIME_OPTIONS.READ },
    });
    // Without them the write would rename the chime or switch its LED.
    if (current?.name === undefined || current?.ledState === undefined) {
      throw new Error('REOLINK_CHIME_UNREADABLE');
    }
    await sendSetting(api, 'DingDongOpt', {
      DingDong: {
        channel,
        id: chime.id,
        option: CHIME_OPTIONS.WRITE,
        name: current.name,
        volLevel: volume,
        ledState: current.ledState,
      },
    });
    logger.info(`Chime "${chime.name}": volume ${current.volLevel} -> ${volume}`);
  });
}
