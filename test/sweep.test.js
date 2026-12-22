import { test } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import assert from 'node:assert/strict';

import {
  subnetOf,
  subnetsOf,
  looksLikeReolinkAnswer,
  postProbe,
  appPortProbe,
  probeAddress,
  sweepSubnets,
  sweepLocalNetwork,
  neighbourAddresses,
  resetNeighbours,
} from '../src/reolink/sweep.js';
import { buildDiscoveredDevices, newDiscoveryReport } from '../src/devices.js';
import { normalizeConfig } from '../src/config.js';
import { resetDiscoveryCache } from '../src/reolink/discovery.js';
import { fakeGladys } from './helpers/fakeGladys.js';

// What a Reolink Video Doorbell PoE answered over HTTPS to GetDevInfo sent
// without a token (HTTP 200, served as text/html), byte for byte.
const LOGIN_FIRST =
  '[\n   {\n      "cmd" : "GetDevInfo",\n      "code" : 1,\n      "error" : {\n         "detail" : "please login first",\n         "rspCode" : -6\n      }\n   }\n]\n';

// Never the network: the app port probe is answered by the test.
const noApp = async () => false;
const appAnswers = async () => true;

/** A loopback TCP server handing each connection to `handler`. */
async function serveTcp(handler) {
  const server = net.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
    server,
  };
}

/** A loopback server answering every request with `handler`. */
async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: new URL(`http://127.0.0.1:${port}/cgi-bin/api.cgi?cmd=GetDevInfo`),
    close: () => new Promise((resolve) => server.close(resolve)),
    server,
  };
}

test('subnetOf keeps the private networks only', () => {
  assert.equal(subnetOf('192.168.1.42'), '192.168.1');
  assert.equal(subnetOf('10.0.12.3'), '10.0.12');
  assert.equal(subnetOf('172.16.5.9:443'), '172.16.5');
  assert.equal(subnetOf('172.32.5.9'), null);
  assert.equal(subnetOf('8.8.8.8'), null);
  assert.equal(subnetOf('camera.local'), null);
  assert.equal(subnetOf('192.168.1.256'), null);
  assert.equal(subnetOf(undefined), null);
});

test('subnetsOf puts the network holding the most addresses first', () => {
  assert.deepEqual(
    subnetsOf(['10.0.0.4', '192.168.1.1', '192.168.1.20', '192.168.1.20', '1.1.1.1']),
    ['192.168.1', '10.0.0'],
  );
});

test('a Reolink API answer is told apart from any other page', () => {
  assert.equal(looksLikeReolinkAnswer(Buffer.from(LOGIN_FIRST)), true);
  assert.equal(looksLikeReolinkAnswer('[{"cmd":"GetDevInfo","code":0,"value":{}}]'), true);
  assert.equal(looksLikeReolinkAnswer('<html><body>Router login</body></html>'), false);
  assert.equal(looksLikeReolinkAnswer('{"code":0}'), false);
  assert.equal(looksLikeReolinkAnswer('[]'), false);
  assert.equal(looksLikeReolinkAnswer('["text"]'), false);
});

test('the probe asks both ports for GetDevInfo, without any password', async () => {
  const asked = [];
  const found = await probeAddress('192.168.1.42', {
    post: async (url) => {
      asked.push(url.href);
      if (url.protocol === 'https:') {
        return { status: 200, body: Buffer.from(LOGIN_FIRST) };
      }
      throw new Error('ECONNREFUSED');
    },
    appProbe: appAnswers,
  });
  assert.equal(found, 'api');
  assert.deepEqual(asked.sort(), [
    'http://192.168.1.42/cgi-bin/api.cgi?cmd=GetDevInfo',
    'https://192.168.1.42/cgi-bin/api.cgi?cmd=GetDevInfo',
  ]);
});

test('an address answering something else, or an error status, is not a camera', async () => {
  const html = async () => ({ status: 200, body: Buffer.from('<html></html>') });
  const notFound = async () => ({ status: 404, body: Buffer.from(LOGIN_FIRST) });
  assert.equal(await probeAddress('192.168.1.1', { post: html, appProbe: noApp }), null);
  assert.equal(await probeAddress('192.168.1.1', { post: notFound, appProbe: noApp }), null);
});

test('a Reolink answering only its app port is told apart, HTTP and HTTPS off', async () => {
  const refused = async () => {
    throw new Error('ECONNREFUSED');
  };
  let appAsked = null;
  const found = await probeAddress('192.168.1.119', {
    post: refused,
    appProbe: async (ip) => {
      appAsked = ip;
      return true;
    },
  });
  assert.equal(found, 'app');
  assert.equal(appAsked, '192.168.1.119');
});

test('the app port probe sends the nonce request and recognizes the Baichuan answer', async () => {
  let request = null;
  const server = await serveTcp((socket) => {
    socket.once('data', (chunk) => {
      request = chunk;
      // The start of a real answer (192.168.101.119, a Reolink doorbell).
      socket.end(Buffer.from('f0debc0a010000009e000000fa01000012dd1466', 'hex'));
    });
  });
  try {
    assert.equal(await appPortProbe('127.0.0.1', 1000, server.port), true);
    // No credentials: the 20-byte header only, magic, cmd 1, no body, class 1465.
    assert.equal(request.toString('hex'), 'f0debc0a0100000000000000fa01000012dc1465');
  } finally {
    await server.close();
  }
});

test('the app port probe refuses any other service, silence and a closed port', async () => {
  const web = await serveTcp((socket) => {
    socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
  });
  // Reads what it is sent, so that the connection can end, and never answers.
  const silent = await serveTcp((socket) => socket.resume());
  try {
    assert.equal(await appPortProbe('127.0.0.1', 1000, web.port), false);
    const started = Date.now();
    assert.equal(await appPortProbe('127.0.0.1', 200, silent.port), false);
    assert.ok(Date.now() - started < 1500);
  } finally {
    await silent.close();
    await web.close();
  }
  const closed = await serveTcp(() => {});
  const { port } = closed;
  await closed.close();
  assert.equal(await appPortProbe('127.0.0.1', 1000, port), false);
});

test('postProbe sends the GetDevInfo batch and reads the answer', async () => {
  let received = null;
  const server = await serve((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      received = { method: request.method, body };
      response.setHeader('Content-Type', 'text/html');
      response.end(LOGIN_FIRST);
    });
  });
  try {
    const answer = await postProbe(server.url, 1000);
    assert.equal(answer.status, 200);
    assert.equal(looksLikeReolinkAnswer(answer.body), true);
    assert.equal(received.method, 'POST');
    assert.deepEqual(JSON.parse(received.body), [{ cmd: 'GetDevInfo', action: 0, param: {} }]);
  } finally {
    await server.close();
  }
});

test('postProbe gives up on a device that never stops answering', async () => {
  const server = await serve((request, response) => {
    response.writeHead(200);
    const timer = setInterval(() => response.write('x'.repeat(1024)), 5);
    response.on('close', () => clearInterval(timer));
  });
  try {
    const started = Date.now();
    await assert.rejects(postProbe(server.url, 400));
    assert.ok(Date.now() - started < 2000);
  } finally {
    server.server.closeAllConnections();
    await server.close();
  }
});

test('postProbe gives up on a device that accepts and stays silent', async () => {
  const server = await serve(() => {});
  try {
    await assert.rejects(postProbe(server.url, 200), /REOLINK_TIMEOUT/);
  } finally {
    server.server.closeAllConnections();
    await server.close();
  }
});

test('the sweep asks the 254 addresses of each network and lists the cameras in order', async () => {
  const asked = [];
  const found = await sweepSubnets(['192.168.1'], async (ip) => {
    asked.push(ip);
    if (ip === '192.168.1.42' || ip === '192.168.1.7') {
      return 'api';
    }
    return ip === '192.168.1.119' ? 'app' : null;
  });
  assert.deepEqual(found, { api: ['192.168.1.7', '192.168.1.42'], apiOff: ['192.168.1.119'] });
  assert.equal(asked.length, 254);
  assert.ok(!asked.includes('192.168.1.0'));
  assert.ok(!asked.includes('192.168.1.255'));
});

test('the networks swept come from the SSDP neighbours and the known addresses', async () => {
  const scans = [];
  const gladys = {
    async scanNetwork(type, options) {
      scans.push({ type, options });
      return [{ source_ip: '192.168.1.1' }, { source_ip: '192.168.1.30' }];
    },
  };
  const asked = new Set();
  await sweepLocalNetwork(gladys, ['10.0.0.12'], {
    probe: async (ip) => {
      asked.add(ip.split('.').slice(0, 3).join('.'));
      return null;
    },
  });
  assert.deepEqual(
    scans.map((scan) => scan.type),
    ['ssdp'],
  );
  assert.deepEqual([...asked], ['192.168.1', '10.0.0']);
});

test('a refused SSDP search falls back on the neighbours of the last one', async () => {
  resetNeighbours();
  const answering = { scanNetwork: async () => [{ source_ip: '192.168.1.1' }] };
  const busy = new Error('EXTERNAL_INTEGRATION_SCAN_ALREADY_RUNNING');
  busy.status = 409;
  const refusing = {
    scanNetwork: async () => {
      throw busy;
    },
  };
  assert.deepEqual(await neighbourAddresses(refusing), []);
  assert.deepEqual(await neighbourAddresses(answering), ['192.168.1.1']);
  assert.deepEqual(await neighbourAddresses(refusing), ['192.168.1.1']);
  resetNeighbours();
});

test('without any known network, nothing is swept', async () => {
  resetNeighbours();
  const refused = new Error('Forbidden');
  refused.status = 403;
  const gladys = {
    async scanNetwork() {
      throw refused;
    },
  };
  let probes = 0;
  const found = await sweepLocalNetwork(gladys, ['8.8.8.8', 'camera.local'], {
    probe: async () => {
      probes += 1;
      return 'api';
    },
  });
  assert.deepEqual(found, { api: [], apiOff: [] });
  assert.equal(probes, 0);
});

test('discovery hands the sweep every address it already knows', async () => {
  resetDiscoveryCache();
  const gladys = fakeGladys({
    devices: [{ params: [{ name: 'REOLINK_IP', value: '10.1.2.3' }] }],
  });
  const config = normalizeConfig({ username: 'admin', password: 'x', camera_addresses: '' });
  let known = null;
  const devices = await buildDiscoveredDevices(gladys, config, undefined, {
    sweep: async (_gladys, addresses) => {
      known = addresses;
      return { api: [], apiOff: [] };
    },
  });
  assert.deepEqual(devices, []);
  assert.deepEqual(known, ['10.1.2.3']);
});

test('a Reolink swept with HTTP and HTTPS off is reported, never logged into', async () => {
  resetDiscoveryCache();
  const config = normalizeConfig({ username: 'admin', password: 'x', camera_addresses: '' });
  const report = newDiscoveryReport();
  // The sweep already knows its HTTP and HTTPS are closed: a login attempt
  // would only add a wait and a second message. 192.0.2.x is reserved for
  // documentation, so even a regression would reach no device.
  const devices = await buildDiscoveredDevices(fakeGladys(), config, report, {
    sweep: async () => ({ api: [], apiOff: ['192.0.2.119'] }),
  });
  assert.deepEqual(devices, []);
  assert.deepEqual(report, {
    unreachable: [],
    authRefused: [],
    apiOff: ['192.0.2.119'],
    passwordNeeded: [],
    duplicates: [],
  });
});

test('a typed address the sweep found with HTTP and HTTPS off is reported as such', async () => {
  resetDiscoveryCache();
  const closed = await serveTcp(() => {});
  const { port } = closed;
  await closed.close();
  const config = normalizeConfig({
    username: 'admin',
    password: 'x',
    camera_addresses: `127.0.0.1:${port}`,
  });
  const report = newDiscoveryReport();
  await buildDiscoveredDevices(fakeGladys(), config, report, {
    sweep: async () => ({ api: [], apiOff: ['127.0.0.1'] }),
  });
  assert.deepEqual(report, {
    unreachable: [],
    authRefused: [],
    apiOff: ['127.0.0.1'],
    passwordNeeded: [],
    duplicates: [],
  });
});

test('without a password, the Reolink devices found are named, never logged into', async () => {
  resetDiscoveryCache();
  const config = normalizeConfig({ network_sweep: true });
  const report = newDiscoveryReport();
  // 192.0.2.x is reserved for documentation: a login attempt would reach no device.
  const devices = await buildDiscoveredDevices(fakeGladys(), config, report, {
    sweep: async () => ({ api: ['192.0.2.42'], apiOff: ['192.0.2.43'] }),
  });
  assert.deepEqual(devices, []);
  assert.deepEqual(report, {
    unreachable: [],
    authRefused: [],
    apiOff: ['192.0.2.43'],
    passwordNeeded: ['192.0.2.42'],
    duplicates: [],
  });
});
