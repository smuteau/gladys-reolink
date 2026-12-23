// -----------------------------------------------------------------------------
// The Reolink Chime: the plug-in unit that rings indoors when someone presses
// the doorbell.
//
// It has no address of its own: it is paired with one doorbell by radio, and
// every command goes through the HTTP API of that doorbell, naming the chime by
// its id. Several can be paired with the same doorbell.
//
// The HTTP API guide of Reolink (v8, 2023) does not describe these commands.
// Their names and shapes are the ones the `reolink_aio` library uses (MIT).
// -----------------------------------------------------------------------------

import { errorCodeOf } from './api.js';
import { sendSetting } from './commands.js';
import {
  API_ERROR_CODES,
  CHIME_MELODIES,
  CHIME_MODEL,
  CHIME_ONLINE,
  CHIME_OPTIONS,
  CHIME_VOLUMES,
  DEFAULT_CHANNEL,
} from './constants.js';

/**
 * The `value` of one answer, or a failure carrying the error code: `api.send`
 * only answers `null`.
 * @param {string} cmd - The command name.
 * @param {object} result - Its answer, from `sendBatch`.
 * @returns {object} The `value` of the answer.
 * @example
 * valueOf('GetDingDongList', result);
 */
function valueOf(cmd, result) {
  const code = errorCodeOf(result);
  if (code === API_ERROR_CODES.ABILITY_ERROR) {
    throw new Error('this camera does not support the Reolink Chime');
  }
  if (code !== 0) {
    throw new Error(`REOLINK_${cmd}_REFUSED:${code}`);
  }
  return result?.value ?? {};
}

const listCommand = (channel) => ({ cmd: 'GetDingDongList', action: 0, param: { channel } });

const pairedOf = (value) => value?.DingDongList?.pairedlist ?? [];

/**
 * Refuse a command to a chime its doorbell says is out of its socket.
 *
 * One missing from the list is given its chance: some firmwares answer an empty
 * list for a while, although the chimes work.
 * @param {object} listed - The answer to `GetDingDongList`, from `sendBatch`.
 * @param {number} id - The id of the chime.
 * @returns {void}
 * @example
 * checkPluggedIn(listed, 7);
 */
function checkPluggedIn(listed, id) {
  const chime = pairedOf(listed?.value).find((entry) => Number(entry.deviceId) === id);
  if (chime?.netState !== undefined && Number(chime.netState) !== CHIME_ONLINE) {
    throw new Error('the chime does not answer: is it plugged in?');
  }
}

/**
 * List the chimes paired with a doorbell, those out of their socket included:
 * they stay paired.
 * @param {object} api - The API client of the doorbell.
 * @param {number} [channel] - Its video channel.
 * @returns {Promise<{ id: number, name: string }[]>} The chimes, possibly none.
 * @example
 * const chimes = await listChimes(api, 0);
 */
export async function listChimes(api, channel = DEFAULT_CHANNEL) {
  const [result] = await api.sendBatch([listCommand(channel)]);
  return pairedOf(valueOf('GetDingDongList', result))
    .map((chime) => ({
      id: Number(chime.deviceId ?? NaN),
      name: String(chime.deviceName || CHIME_MODEL),
    }))
    .filter((chime) => Number.isInteger(chime.id) && chime.id >= 0);
}

/**
 * Read the settings of a chime.
 * @param {object} api - The API client of the doorbell.
 * @param {number} id - The id of the chime.
 * @param {object} [options] - Extra options.
 * @param {number} [options.channel] - The video channel of the doorbell.
 * @returns {Promise<{ name: string, volume: number, led: boolean }>} The settings.
 * @example
 * const { volume } = await readChime(api, 7);
 */
export async function readChime(api, id, { channel = DEFAULT_CHANNEL } = {}) {
  const [listed, read] = await api.sendBatch([
    listCommand(channel),
    {
      cmd: 'DingDongOpt',
      action: 0,
      param: { DingDong: { channel, id, option: CHIME_OPTIONS.READ } },
    },
  ]);
  checkPluggedIn(listed, id);
  const current = valueOf('DingDongOpt', read).DingDong;
  const volume = Number(current?.volLevel ?? NaN);
  // The three are written together: one missing would be lost at the next write.
  if (current?.name === undefined || current.ledState === undefined || Number.isNaN(volume)) {
    throw new Error('REOLINK_CHIME_UNREADABLE');
  }
  return { name: current.name, volume, led: Number(current.ledState) === 1 };
}

/**
 * Change the volume of a chime, or its status LED.
 *
 * The command writes the name, the volume and the LED together: they are read
 * first, and what was not asked for is written back as it is.
 * @param {object} api - The API client of the doorbell.
 * @param {number} id - The id of the chime.
 * @param {object} change - What to change.
 * @param {number} [change.volume] - 0 (muted) to 4.
 * @param {boolean} [change.led] - Whether the LED is on.
 * @param {object} [options] - Extra options.
 * @param {number} [options.channel] - The video channel of the doorbell.
 * @returns {Promise<{ name: string, volume: number, led: boolean }>} The settings now.
 * @example
 * await setChime(api, 7, { volume: 0 });
 */
export async function setChime(api, id, { volume, led }, { channel = DEFAULT_CHANNEL } = {}) {
  if (volume !== undefined && !CHIME_VOLUMES.includes(volume)) {
    throw new Error(`REOLINK_CHIME_VOLUME_OUT_OF_RANGE:${volume}`);
  }
  const current = await readChime(api, id, { channel });
  const next = { ...current, volume: volume ?? current.volume, led: led ?? current.led };
  await sendSetting(api, 'DingDongOpt', {
    DingDong: {
      channel,
      id,
      option: CHIME_OPTIONS.WRITE,
      name: next.name,
      volLevel: next.volume,
      ledState: next.led ? 1 : 0,
    },
  });
  return next;
}

/**
 * Play a melody on a chime, at its current volume: a muted one stays silent.
 * @param {object} api - The API client of the doorbell.
 * @param {number} id - The id of the chime.
 * @param {string} melody - One of `CHIME_MELODIES`.
 * @param {object} [options] - Extra options.
 * @param {number} [options.channel] - The video channel of the doorbell.
 * @returns {Promise<void>} Resolves once the chime accepted it.
 * @example
 * await ringChime(api, 7, 'originaltune');
 */
export async function ringChime(api, id, melody, { channel = DEFAULT_CHANNEL } = {}) {
  if (!Object.hasOwn(CHIME_MELODIES, melody)) {
    throw new Error(`REOLINK_CHIME_UNKNOWN_MELODY:${melody}`);
  }
  const [listed] = await api.sendBatch([listCommand(channel)]);
  checkPluggedIn(listed, id);
  await sendSetting(api, 'DingDongOpt', {
    DingDong: { channel, id, option: CHIME_OPTIONS.RING, musicId: CHIME_MELODIES[melody].id },
  });
}
