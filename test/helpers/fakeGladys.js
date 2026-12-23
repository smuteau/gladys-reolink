// -----------------------------------------------------------------------------
// A stand-in for the SDK, so the modules that talk to Gladys can be tested
// without a running host.
//
// It records what was published rather than asserting on it: each test then
// checks the one thing it cares about, which keeps the helper free of
// test-specific knowledge.
// -----------------------------------------------------------------------------

/**
 * Build a fake SDK instance.
 * @param {object} [options] - What the fake should pretend.
 * @param {object[]} [options.devices] - The devices `getDevices` returns.
 * @param {object[]} [options.scanResults] - What `scanNetwork` returns.
 * @param {Error} [options.scanError] - Thrown by `scanNetwork` instead.
 * @returns {object} The fake, carrying the recorded calls.
 * @example
 * const gladys = fakeGladys({ devices: [device] });
 */
export function fakeGladys({ devices = [], scanResults = [], scanError = null } = {}) {
  const selector = 'ext-dev-reolink';
  return {
    selector,
    devices,
    /** Everything published, in order. */
    published: {
      states: [],
      images: [],
      discovered: [],
      connectionStatus: [],
      sceneEvents: [],
    },

    externalIds(type, platformId) {
      const device = `ext:${selector}:${type}:${platformId}`;
      return { device, feature: (key) => `${device}:${key}` };
    },

    async getDevices() {
      return devices;
    },

    async publishState(featureExternalId, value) {
      this.published.states.push({ featureExternalId, value });
      return { success: true };
    },

    async publishCameraImage(deviceExternalId, image) {
      this.published.images.push({ deviceExternalId, image });
      return { success: true };
    },

    async publishSceneEvent(key, data) {
      this.published.sceneEvents.push({ key, data });
      return { success: true };
    },

    async publishDiscoveredDevices(list) {
      this.published.discovered.push(list);
      return { success: true, count: list.length };
    },

    async setConnectionStatus(connected, message) {
      this.published.connectionStatus.push({ connected, message });
      return { success: true };
    },

    async scanNetwork() {
      if (scanError) {
        throw scanError;
      }
      return scanResults;
    },
  };
}

/**
 * Build a Gladys device the way this integration publishes it.
 * @param {object} [overrides] - Params to change.
 * @returns {object} The device.
 * @example
 * const device = fakeDevice({ capabilities: 'battery' });
 */
export function fakeDevice({
  platformId = 'UID0000000000001',
  name = 'Garden',
  ip = '192.168.1.42',
  port = 80,
  https = false,
  capabilities = '',
  features = [],
  channel = 0,
  onvifPort = 0,
} = {}) {
  return {
    name,
    external_id: `ext:ext-dev-reolink:camera:${platformId}`,
    features,
    params: [
      { name: 'REOLINK_IP', value: ip },
      { name: 'REOLINK_PORT', value: String(port) },
      { name: 'REOLINK_HTTPS', value: https ? '1' : '0' },
      { name: 'REOLINK_UID', value: platformId },
      { name: 'REOLINK_MODEL', value: 'RLC-810A' },
      { name: 'REOLINK_CAPABILITIES', value: capabilities },
      { name: 'REOLINK_CHANNEL', value: String(channel) },
      { name: 'REOLINK_ONVIF_PORT', value: String(onvifPort) },
    ],
  };
}

/**
 * Build a fake session pool handing out one scripted client.
 *
 * The real pool keys its clients by address; here a single client is enough, and
 * `swap` lets a test change what the camera answers between two rounds.
 * @param {object} client - The `{ api, camera }` to hand out.
 * @returns {object} The fake pool, recording the drops it received.
 * @example
 * const sessions = fakeSessions({ api, camera: { name: 'Garden', channel: 0 } });
 */
export function fakeSessions(client) {
  return {
    client,
    dropped: 0,
    for() {
      return this.client;
    },
    drop() {
      this.dropped += 1;
      this.client = null;
    },
    reset() {
      this.client = null;
    },
    /**
     * Replace the client, as if the camera now answered differently.
     * @param {object} next - The new client.
     */
    swap(next) {
      this.client = next;
    },
  };
}

/**
 * Build a fake API client, answering a scripted batch.
 * @param {object} answers - Answers keyed by command name.
 * @returns {object} The fake client, recording the batches it received.
 * @example
 * const api = fakeApi({ GetMdState: { state: 1 } });
 */
export function fakeApi(answers = {}) {
  return {
    /** Every batch received, in order. */
    batches: [],
    port: 80,
    https: false,

    async sendBatch(commands) {
      this.batches.push(commands);
      return commands.map((command) => {
        const value = answers[command.cmd];
        if (value === undefined) {
          return { cmd: command.cmd, code: 1, error: { rspCode: -9 } };
        }
        return { cmd: command.cmd, code: 0, value };
      });
    },

    async send(cmd, param) {
      const [result] = await this.sendBatch([{ cmd, action: 0, param }]);
      return Number(result.code) === 0 ? result.value : null;
    },

    async logout() {},
  };
}

/**
 * Build a fake doorbell with its chimes, answering `GetDingDongList` and
 * `DingDongOpt` the way the firmware does.
 * @param {object[]} chimes - `{ deviceId, deviceName, netState, volLevel, ledState }`.
 * @param {object} [options] - How it misbehaves.
 * @param {number[]} [options.refuses] - The ids of the chimes that refuse a command.
 * @param {boolean} [options.listed] - False for an empty list, with chimes that work.
 * @returns {object} The fake client: `chimes` is their state, `rung` what was played.
 * @example
 * const api = fakeChimes([{ deviceId: 7, deviceName: 'Hall', netState: 2, volLevel: 4, ledState: 1 }]);
 */
export function fakeChimes(chimes, { refuses = [], listed = true } = {}) {
  const refused = (cmd, rspCode) => ({ cmd, code: 1, error: { rspCode } });
  return {
    chimes,
    rung: [],
    /** Every command received, in order. */
    sent: [],

    async sendBatch(commands) {
      this.sent.push(...commands);
      return commands.map(({ cmd, param }) => {
        if (cmd === 'GetDingDongList') {
          const pairedlist = (listed ? chimes : []).map(({ deviceId, deviceName, netState }) => ({
            deviceId,
            deviceName,
            netState,
          }));
          return { cmd, code: 0, value: { DingDongList: { pairedlist } } };
        }
        if (cmd !== 'DingDongOpt') {
          return refused(cmd, -9);
        }
        const { id, option, name, volLevel, ledState, musicId } = param.DingDong;
        const chime = chimes.find((entry) => entry.deviceId === id);
        if (!chime || refuses.includes(id)) {
          return refused(cmd, -13);
        }
        if (option === 2) {
          return {
            cmd,
            code: 0,
            value: {
              DingDong: {
                name: chime.deviceName,
                volLevel: chime.volLevel,
                ledState: chime.ledState,
              },
            },
          };
        }
        if (option === 3) {
          // The three are written together, whatever is missing.
          Object.assign(chime, { deviceName: name, volLevel, ledState });
          return { cmd, code: 0, value: { rspCode: 200 } };
        }
        if (option === 4) {
          this.rung.push({ id, musicId });
          return { cmd, code: 0, value: { rspCode: 200 } };
        }
        return refused(cmd, -4);
      });
    },
  };
}
