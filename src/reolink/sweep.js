// -----------------------------------------------------------------------------
// Sweep of the local network: every address of the /24 is asked, without a
// password, whether a Reolink API answers there.
//
// The UDP broadcast of discovery.js only finds the cameras that answer it, and
// the Configuration screen otherwise needs the address typed by hand. A camera
// this integration can use has its HTTP or HTTPS API on (80 or 443), so asking
// every address of the local network for that API finds exactly those cameras,
// and only them.
//
// The container sits on a Docker bridge: its own address says nothing about the
// LAN, and Gladys does not expose its own. The networks come from the addresses
// already known (typed, found by broadcast, of the cameras already created) and
// from an SSDP search that Gladys runs on the host network (manifest
// `network_discovery`): whoever answers it — the router, a TV, a NAS — lives on
// the local network.
//
// NO password is sent: the sweep asks up to 254 addresses per network, and a
// router or another device must never receive the camera credentials. The
// probe is `GetDevInfo` without a token: a Reolink API answers it with its
// usual JSON array, carrying a "please login first" error.
// -----------------------------------------------------------------------------

import http from 'node:http';
import https from 'node:https';
import { logger } from '@gladysassistant/integration-sdk';
import { API_PATH, API_PORTS } from './constants.js';

/** How many addresses are asked at once (each on both ports). */
export const SWEEP_CONCURRENCY = 64;

/** Hard limit of one probe, connection and answer included. */
export const SWEEP_TIMEOUT_MS = 2000;

/** How long Gladys listens for the SSDP neighbours, in seconds. */
export const NEIGHBOUR_SCAN_SECONDS = 3;

/** How many /24 networks are swept at most, the busiest first. */
export const MAX_SUBNETS = 3;

/** A Reolink answer is a short JSON array: anything longer is something else. */
const MAX_PROBE_BODY_BYTES = 64 * 1024;

const PROBE_BODY = JSON.stringify([{ cmd: 'GetDevInfo', action: 0, param: {} }]);

/**
 * The private /24 an address belongs to, as its first three numbers.
 *
 * Private ranges only: the sweep sends hundreds of requests, never to the
 * Internet.
 * @param {string} address - An IPv4 address, possibly with a port.
 * @returns {string|null} `192.168.1` for `192.168.1.42`, null otherwise.
 * @example
 * subnetOf('192.168.1.42'); // '192.168.1'
 */
export function subnetOf(address) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/.exec(
    String(address ?? '').trim(),
  );
  if (!match) {
    return null;
  }
  const [a, b, c, d] = match.slice(1).map(Number);
  if ([a, b, c, d].some((part) => part > 255)) {
    return null;
  }
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  return isPrivate ? `${a}.${b}.${c}` : null;
}

/**
 * The private /24 networks of a list of addresses, the one holding the most
 * distinct addresses first.
 * @param {string[]} addresses - IPv4 addresses; host names are ignored.
 * @returns {string[]} The networks, e.g. `['192.168.1']`.
 * @example
 * subnetsOf(['192.168.1.1', '192.168.1.20', '10.0.0.4']); // ['192.168.1', '10.0.0']
 */
export function subnetsOf(addresses) {
  const counts = new Map();
  for (const address of new Set(addresses)) {
    const subnet = subnetOf(address);
    if (subnet) {
      counts.set(subnet, (counts.get(subnet) ?? 0) + 1);
    }
  }
  return [...counts].sort((x, y) => y[1] - x[1]).map(([subnet]) => subnet);
}

/**
 * The addresses of the devices answering an SSDP search run by Gladys.
 *
 * Failures are swallowed: a core that refuses the scan (an install older than
 * the `ssdp` declaration of the manifest) or a scan running already only
 * leaves the networks of the known addresses.
 * @param {object} gladys - The SDK instance.
 * @returns {Promise<string[]>} The source addresses.
 * @example
 * const neighbours = await neighbourAddresses(gladys);
 */
export async function neighbourAddresses(gladys) {
  try {
    const replies = await gladys.scanNetwork('ssdp', { timeoutSeconds: NEIGHBOUR_SCAN_SECONDS });
    return (replies || []).map((reply) => reply.source_ip).filter(Boolean);
  } catch (e) {
    if (e.status === 403) {
      logger.warn(
        'Gladys refused the SSDP search used to find the local network: reinstall the integration to pick up the new manifest.',
      );
    } else {
      logger.debug(`The SSDP search for the local network failed: ${e.message}`);
    }
    return [];
  }
}

/**
 * Whether a body is what a Reolink API answers: a JSON array whose first entry
 * carries a `code` or an `error`.
 * @param {Buffer|string} body - The raw body.
 * @returns {boolean} True for a Reolink API answer.
 * @example
 * looksLikeReolinkAnswer('[{"cmd":"GetDevInfo","code":1,"error":{"rspCode":-6}}]'); // true
 */
export function looksLikeReolinkAnswer(body) {
  let answer;
  try {
    answer = JSON.parse(body.toString('utf-8'));
  } catch {
    return false;
  }
  const first = Array.isArray(answer) ? answer[0] : null;
  return Boolean(first) && typeof first === 'object' && ('code' in first || 'error' in first);
}

/**
 * POST the probe to one endpoint, with a hard limit on time and size.
 *
 * Not `httpRequest` of api.js: its pooled keep-alive agents would keep a socket
 * open to every device of the network that answered, and its timeout only
 * covers inactivity, so a device streaming an endless body would hold the
 * sweep forever.
 * @param {URL} url - The API URL of the endpoint.
 * @param {number} timeoutMs - Hard limit of the whole exchange.
 * @returns {Promise<{ status: number, body: Buffer }>} The answer.
 * @example
 * await postProbe(new URL('http://192.168.1.42:80/cgi-bin/api.cgi?cmd=GetDevInfo'), 2000);
 */
export function postProbe(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const request = (secure ? https : http).request(url, {
      method: 'POST',
      // No pooling, and the self-signed certificate of the cameras accepted:
      // nothing secret is sent.
      agent: false,
      rejectUnauthorized: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(PROBE_BODY),
        Connection: 'close',
      },
    });
    const timer = setTimeout(() => request.destroy(new Error('REOLINK_TIMEOUT')), timeoutMs);
    request.on('response', (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_PROBE_BODY_BYTES) {
          request.destroy(new Error('REOLINK_ANSWER_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        clearTimeout(timer);
        resolve({ status: response.statusCode || 0, body: Buffer.concat(chunks) });
      });
      // A connection cut mid-answer ends with `close` and no `end`: without
      // this the probe, and the whole sweep with it, would never settle.
      response.on('close', () => {
        clearTimeout(timer);
        if (!response.complete) {
          reject(new Error('REOLINK_ANSWER_CUT'));
        }
      });
      response.on('error', () => {});
    });
    request.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    request.end(PROBE_BODY);
  });
}

/**
 * Whether a Reolink API answers on one address, on 80 or 443.
 * @param {string} ip - The address.
 * @param {object} [options] - Test seams.
 * @param {Function} [options.post] - `(url, timeoutMs) => { status, body }`.
 * @param {number} [options.timeoutMs] - Limit of each probe.
 * @returns {Promise<boolean>} True when one of the two ports answers like Reolink.
 * @example
 * await probeAddress('192.168.1.42');
 */
export async function probeAddress(ip, { post = postProbe, timeoutMs = SWEEP_TIMEOUT_MS } = {}) {
  const answers = await Promise.all(
    API_PORTS.map(async (endpoint) => {
      const url = new URL(
        API_PATH,
        `${endpoint.https ? 'https' : 'http'}://${ip}:${endpoint.port}`,
      );
      url.searchParams.set('cmd', 'GetDevInfo');
      try {
        const response = await post(url, timeoutMs);
        return (
          response.status >= 200 && response.status < 300 && looksLikeReolinkAnswer(response.body)
        );
      } catch {
        return false;
      }
    }),
  );
  return answers.some(Boolean);
}

/**
 * Ask every address of some /24 networks.
 * @param {string[]} subnets - The networks, e.g. `['192.168.1']`.
 * @param {Function} probe - `(ip) => Promise<boolean>`.
 * @returns {Promise<string[]>} The addresses that answered, in numeric order.
 * @example
 * await sweepSubnets(['192.168.1'], probeAddress);
 */
export async function sweepSubnets(subnets, probe) {
  const addresses = subnets.flatMap((subnet) =>
    Array.from({ length: 254 }, (_, index) => `${subnet}.${index + 1}`),
  );
  const found = [];
  let next = 0;
  async function worker() {
    while (next < addresses.length) {
      const ip = addresses[next];
      next += 1;
      if (await probe(ip)) {
        found.push(ip);
      }
    }
  }
  await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, worker));
  return found.sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
}

/**
 * Find the Reolink APIs of the local network.
 * @param {object} gladys - The SDK instance, for the SSDP search.
 * @param {string[]} knownAddresses - Addresses already known, whose networks are swept too.
 * @param {object} [options] - Test seams.
 * @param {Function} [options.probe] - `(ip) => Promise<boolean>`.
 * @returns {Promise<string[]>} The addresses where a Reolink API answered.
 * @example
 * const addresses = await sweepLocalNetwork(gladys, ['192.168.1.42']);
 */
export async function sweepLocalNetwork(gladys, knownAddresses, { probe = probeAddress } = {}) {
  const neighbours = await neighbourAddresses(gladys);
  const subnets = subnetsOf([...knownAddresses, ...neighbours]).slice(0, MAX_SUBNETS);
  if (subnets.length === 0) {
    logger.info('Network sweep skipped: the local network could not be worked out');
    return [];
  }
  const started = Date.now();
  const found = await sweepSubnets(subnets, probe);
  const networks = subnets.map((subnet) => `${subnet}.x`).join(', ');
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  logger.info(
    `Network sweep of ${networks} in ${seconds}s: ${
      found.length > 0 ? `Reolink API found on ${found.join(', ')}` : 'no Reolink API found'
    }`,
  );
  return found;
}
