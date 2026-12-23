import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DETECTION_SCENE_TYPES } from '../src/reolink/events.js';
import { WIDGETS } from '../src/widgets.js';
import { CHIME_MELODIES } from '../src/reolink/constants.js';

const manifest = JSON.parse(
  readFileSync(new URL('../gladys-assistant-integration.json', import.meta.url)),
);

test('the manifest declares the fields Gladys requires', () => {
  for (const field of [
    'manifest_version',
    'type',
    'name',
    'version',
    'docker_image',
    'gladys_version',
  ]) {
    assert.ok(manifest[field], `${field} is required`);
  }
  assert.equal(manifest.type, 'device');
});

test('the manifest respects the length limits Gladys enforces', () => {
  // Gladys rejects the whole manifest — with a generic "invalid manifest"
  // message — when these bounds are exceeded, so they are worth pinning.
  assert.ok(manifest.name.length >= 3 && manifest.name.length <= 30, 'name must be 3-30 chars');
  for (const [lang, text] of Object.entries(manifest.description)) {
    assert.ok(
      text.length >= 10 && text.length <= 100,
      `description.${lang} must be 10-100 chars, got ${text.length}`,
    );
  }
  assert.ok(manifest.description.en, 'the en description is mandatory');
});

test('the manifest root fields match the documented contract', () => {
  assert.equal(manifest.manifest_version, 1);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'strict semver');
  assert.ok(manifest.cover_image.startsWith('https://'), 'cover_image must be https');
  assert.ok(manifest.transports.every((transport) => ['local', 'cloud'].includes(transport)));
  assert.ok(manifest.actions.length >= 1 && manifest.actions.length <= 10, '1 to 10 actions');
  for (const action of manifest.actions) {
    if (action.timeout_seconds !== undefined) {
      assert.ok(
        action.timeout_seconds >= 5 && action.timeout_seconds <= 120,
        `${action.key}: timeout_seconds must be 5-120`,
      );
    }
  }
});

test('the integration declares itself local only', () => {
  // Nothing goes through a Reolink cloud account: every exchange is a direct
  // call to a camera on the LAN, and the badge shown to the user must say so.
  assert.deepEqual(manifest.transports, ['local']);
});

test('the network discovery declares the port the scan actually uses', async () => {
  // Gladys rejects a scan on an undeclared port with a 403, and the failure
  // surfaces as "no camera found" — which points nowhere.
  const { DISCOVERY_PORT } = await import('../src/reolink/constants.js');
  const declared = manifest.network_discovery.flatMap((entry) => entry.ports || []);
  assert.ok(declared.includes(DISCOVERY_PORT), `port ${DISCOVERY_PORT} must be declared`);
  assert.equal(manifest.network_discovery[0].type, 'udp-active-broadcast');
});

test('the network discovery declares the SSDP search the network sweep relies on', () => {
  // The sweep learns the local network from the devices answering SSDP; without
  // the declaration Gladys refuses the search with a 403.
  const ssdp = manifest.network_discovery.find((entry) => entry.type === 'ssdp');
  assert.ok(ssdp, 'an ssdp entry must be declared');
  assert.equal(ssdp.st, 'ssdp:all');
});

test('every config field carries the parts the Configuration screen renders', () => {
  for (const field of manifest.config_schema) {
    assert.ok(field.key, 'a config field needs a key');
    assert.match(field.key, /^[a-z0-9_]+$/, `${field.key}: invalid key`);
    assert.ok(field.label && field.label.en, `${field.key}: an en label is mandatory`);
    if (field.type === 'section') {
      // A section stores no value: declaring these would reject the manifest.
      assert.equal(field.required, undefined, `${field.key}: a section has no "required"`);
      assert.equal(field.default, undefined, `${field.key}: a section has no "default"`);
      assert.equal(field.placeholder, undefined, `${field.key}: a section has no "placeholder"`);
    }
    for (const link of field.links || []) {
      assert.ok(link.url.startsWith('https://'), `${field.key}: links must be https`);
    }
    for (const [lang, text] of Object.entries(field.description || {})) {
      assert.ok(text.length <= 1000, `${field.key}.${lang}: description must be <= 1000 chars`);
    }
  }
});

test('the passwords are declared as secrets, never as plain strings', () => {
  // A `string` field would render the password in clear in the Configuration
  // screen, and the per-camera field carries passwords too.
  for (const key of ['password', 'camera_accounts']) {
    const field = manifest.config_schema.find((entry) => entry.key === key);
    assert.ok(field, `${key} must be declared`);
    assert.equal(field.type, 'secret', `${key} must be a secret`);
  }
});

test('every select declares options containing its default', () => {
  for (const field of manifest.config_schema.filter((entry) => entry.type === 'select')) {
    assert.ok(
      Array.isArray(field.options) && field.options.length > 0,
      `${field.key}: options are mandatory`,
    );
    for (const option of field.options) {
      assert.ok(option.value && option.label && option.label.en, `${field.key}: malformed option`);
    }
    if (field.default !== undefined) {
      assert.ok(
        field.options.some((option) => option.value === field.default),
        `${field.key}: the default must be one of the options`,
      );
    }
  }
});

test('every numeric default sits within its own bounds', () => {
  for (const field of manifest.config_schema.filter((entry) => entry.type === 'number')) {
    if (field.default === undefined) {
      continue;
    }
    assert.ok(field.default >= field.min, `${field.key}: default below min`);
    assert.ok(field.default <= field.max, `${field.key}: default above max`);
  }
});

test('the default capture timeout stays under the onGetImage budget', () => {
  // Gladys waits 15 s for an image, so the DEFAULT must fit in that window.
  // The maximum is deliberately higher: a battery camera waking from sleep can
  // need longer, and the scheduled refresh has no such deadline.
  const field = manifest.config_schema.find((entry) => entry.key === 'capture_timeout');
  assert.ok(
    field.default <= 14,
    `capture_timeout default must stay under 15s, got ${field.default}`,
  );
  assert.ok(field.max >= field.default, 'the max must leave room above the default');
});

test('the battery thresholds are ordered', () => {
  // A stop threshold above the pause one would make the on-demand band
  // unreachable, so the defaults must not suggest it either.
  const pause = manifest.config_schema.find((entry) => entry.key === 'battery_pause_refresh');
  const stop = manifest.config_schema.find((entry) => entry.key === 'battery_stop_all');
  assert.ok(stop.default <= pause.default, 'the stop threshold must sit below the pause one');
});

test('the manifest version matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(manifest.version, pkg.version);
  // The release workflow keeps the image tag in lockstep with the version.
  assert.ok(
    manifest.docker_image.endsWith(`:${manifest.version}`),
    'docker_image must be tagged with the manifest version',
  );
});

test('the config defaults agree with the ones the code falls back to', async () => {
  // A drift here means the user sees one value in the form and the integration
  // uses another.
  const { DEFAULT_CONFIG } = await import('../src/config.js');
  for (const [key, value] of Object.entries(DEFAULT_CONFIG)) {
    const field = manifest.config_schema.find((entry) => entry.key === key);
    assert.ok(field, `${key} must be declared in the config_schema`);
    assert.equal(field.default, value, `${key}: default drift between manifest and code`);
  }
});

test('every action the manifest declares is handled by the code', async () => {
  // A button that does nothing is worse than no button.
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');
  for (const action of manifest.actions) {
    assert.match(
      source,
      new RegExp(`onAction\\('${action.key}'`),
      `the action "${action.key}" has no handler`,
    );
  }
});

test('every scene action the manifest declares is handled by the code', async () => {
  // A scene card that does nothing fails every scene using it, silently.
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');
  for (const action of manifest.scene_actions ?? []) {
    assert.match(
      source,
      new RegExp(`onSceneAction\\('${action.key}'`),
      `the scene action "${action.key}" has no handler`,
    );
    assert.ok(
      action.timeout_seconds >= 5 && action.timeout_seconds <= 120,
      `${action.key}: timeout_seconds must be 5-120`,
    );
  }
});

test('the scene actions and their fields are the ones agreed, forever', () => {
  // A scene keeps the key of its action, of its fields and the values picked:
  // one renamed or removed breaks it silently.
  assert.deepEqual(
    manifest.scene_actions.map((action) => [
      action.key,
      action.fields.map((field) => [
        field.key,
        field.type,
        field.source ?? field.options.map((option) => option.value),
        field.required,
      ]),
    ]),
    [
      ['take_fresh_image', [['camera', 'select', 'devices', true]]],
      [
        'ring_chime',
        [
          ['camera', 'select', 'devices', true],
          ['melody', 'select', Object.keys(CHIME_MELODIES), true],
        ],
      ],
      [
        'set_chime_volume',
        [
          ['camera', 'select', 'devices', true],
          ['volume', 'select', ['0', '1', '2', '3', '4'], true],
        ],
      ],
    ],
  );
});

test('every text of the manifest exists in the four languages of Gladys', () => {
  // A field translated in English only shows up in English in a German
  // interface; this keeps a new field from shipping half-translated.
  const missing = [];
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (!node || typeof node !== 'object') {
      return;
    }
    if (typeof node.en === 'string') {
      for (const language of ['en', 'fr', 'de', 'es']) {
        if (typeof node[language] !== 'string' || node[language].trim() === '') {
          missing.push(`${path}.${language}`);
        }
      }
      return;
    }
    Object.entries(node).forEach(([key, value]) => walk(value, `${path}.${key}`));
  };
  walk(manifest, '$');
  assert.deepEqual(missing, []);
});

test('the user documentation exists in the four languages of Gladys', () => {
  for (const language of ['en', 'fr', 'de', 'es']) {
    const doc = readFileSync(new URL(`../docs/${language}.md`, import.meta.url), 'utf-8');
    assert.ok(doc.length > 1000, `docs/${language}.md looks empty`);
  }
});

test('the minimum Gladys version covers the battery charging feature', () => {
  // battery/charging appeared in Gladys 5.0.0: an older core rejects the whole
  // discovery batch that carries it.
  const [major] = manifest.gladys_version.replace(/^>=/, '').split('.').map(Number);
  assert.ok(major >= 5, manifest.gladys_version);
});

test('catalog keywords, worldwide (Gladys 5.3.0)', () => {
  assert.equal(manifest.gladys_version, '>=5.3.0');
  const { keywords } = manifest;
  assert.ok(Array.isArray(keywords) && keywords.length >= 1 && keywords.length <= 10);
  for (const keyword of keywords) {
    assert.ok(keyword.trim().length >= 2 && keyword.trim().length <= 30, keyword);
  }
  const normalized = keywords.map((keyword) => keyword.trim().toLowerCase());
  assert.equal(new Set(normalized).size, normalized.length);
  assert.ok(!normalized.includes(manifest.name.toLowerCase()));
  // Reolink cameras are sold worldwide and talk on the LAN only.
  assert.equal(manifest.countries, undefined);
});

test('every scene trigger the manifest declares is fired by the code', async () => {
  // A trigger the code never fires is a scene card that never starts a scene.
  const source = ['../index.js', '../src/reolink/events.js']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf-8'))
    .join('\n');
  for (const trigger of manifest.scene_triggers ?? []) {
    assert.match(
      source,
      new RegExp(`'${trigger.key}'`),
      `the trigger "${trigger.key}" is never fired`,
    );
  }
});

test('the "detection" trigger offers exactly the types the code fires', () => {
  // A misspelt option would be a filter that never matches: a silent scene.
  const trigger = manifest.scene_triggers.find((entry) => entry.key === 'detection');
  const offered = trigger.fields.find((field) => field.key === 'type').options;
  assert.deepEqual(offered.map((option) => option.value).sort(), [...DETECTION_SCENE_TYPES].sort());
});

test('the scene triggers, their fields and variables are the ones agreed, forever', () => {
  // A scene keeps the key of its trigger and of its fields, and its messages
  // the names of the variables: one renamed or removed breaks it silently.
  assert.deepEqual(
    manifest.scene_triggers.map((trigger) => [
      trigger.key,
      trigger.fields.map((field) => [field.key, field.type, field.source, field.required]),
      trigger.variables.map((variable) => variable.key),
    ]),
    [
      [
        'detection',
        [
          ['camera', 'multi_select', 'devices', undefined],
          ['type', 'multi_select', undefined, undefined],
        ],
        ['camera_name', 'type'],
      ],
      ['doorbell_pressed', [['camera', 'multi_select', 'devices', undefined]], ['camera_name']],
      ['camera_offline', [['camera', 'multi_select', 'devices', undefined]], ['camera_name']],
      ['camera_online', [['camera', 'multi_select', 'devices', undefined]], ['camera_name']],
    ],
  );
});

test('the widgets and their settings are the ones agreed, forever', () => {
  // A placed widget keeps its settings in the dashboard: a key renamed or
  // removed breaks it (the core rejects the unknown setting).
  assert.deepEqual(
    manifest.widgets.map((widget) => [
      widget.key,
      widget.settings.map((setting) => [
        setting.key,
        setting.type,
        setting.source,
        setting.required,
      ]),
    ]),
    [
      [WIDGETS.CAMERA, [['camera', 'select', 'devices', true]]],
      [WIDGETS.OVERVIEW, [['cameras', 'multi_select', 'devices', undefined]]],
      [WIDGETS.DETECTIONS, [['cameras', 'multi_select', 'devices', undefined]]],
    ],
  );
  for (const widget of manifest.widgets) {
    assert.ok(
      widget.action_timeout_seconds >= 5 && widget.action_timeout_seconds <= 120,
      `${widget.key}: action_timeout_seconds must be 5-120`,
    );
  }
});

test('every widget the manifest declares is built and its buttons handled', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf-8');
  for (const name of Object.keys(WIDGETS)) {
    assert.match(source, new RegExp(`onWidgetGet\\(WIDGETS\\.${name},`), `${name}: no content`);
    assert.match(source, new RegExp(`onWidgetAction\\(WIDGETS\\.${name},`), `${name}: no buttons`);
  }
  assert.match(source, /onWidgetGetImage\(/);
});
