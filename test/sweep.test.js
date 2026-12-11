import { test } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';

import {
  subnetOf,
  subnetsOf,
  looksLikeReolinkAnswer,
  postProbe,
  probeAddress,
  sweepSubnets,
  sweepLocalNetwork,
} from '../src/reolink/sweep.js';
import { buildDiscoveredDevices } from '../src/devices.js';
import { normalizeConfig } from '../src/config.js';
import { resetDiscoveryCache } from '../src/reolink/discovery.js';
import { fakeGladys } from './helpers/fakeGladys.js';

// What a Reolink API answers to a command sent without a token.
const LOGIN_FIRST = JSON.stringify([
  {
    cmd: 'GetDevInfo',
    code: 1,
    error: { detail: 'please login first', rspCode: -6 },
  },
]);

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
  });
  assert.equal(found, true);
  assert.deepEqual(asked.sort(), [
    'http://192.168.1.42/cgi-bin/api.cgi?cmd=GetDevInfo',
    'https://192.168.1.42/cgi-bin/api.cgi?cmd=GetDevInfo',
  ]);
});

test('an address answering something else, or an error status, is not a camera', async () => {
  const html = async () => ({ status: 200, body: Buffer.from('<html></html>') });
  const notFound = async () => ({ status: 404, body: Buffer.from(LOGIN_FIRST) });
  assert.equal(await probeAddress('192.168.1.1', { post: html }), false);
  assert.equal(await probeAddress('192.168.1.1', { post: notFound }), false);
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
    return ip === '192.168.1.42' || ip === '192.168.1.7';
  });
  assert.deepEqual(found, ['192.168.1.7', '192.168.1.42']);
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
      return false;
    },
  });
  assert.deepEqual(
    scans.map((scan) => scan.type),
    ['ssdp'],
  );
  assert.deepEqual([...asked], ['192.168.1', '10.0.0']);
});

test('without any known network, nothing is swept', async () => {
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
      return true;
    },
  });
  assert.deepEqual(found, []);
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
      return [];
    },
  });
  assert.deepEqual(devices, []);
  assert.deepEqual(known, ['10.1.2.3']);
});
