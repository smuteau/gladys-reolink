import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MESSAGES,
  CAMERA_NOTES,
  chimeNotCamera,
  chimesNote,
  testOk,
  testFailed,
  apiUnreachable,
  apiOff,
  authRefused,
  passwordNeeded,
  duplicateDevices,
  joinMessages,
  presetList,
  refreshResult,
  WIDGET_TEXTS,
  widgetPosition,
  widgetDone,
  widgetFailure,
} from '../src/messages.js';

const LANGUAGES = ['en', 'fr', 'de', 'es'];

/**
 * Check that a message carries every language of Gladys, none of them empty.
 * @param {string} name - What is being checked, for the failure message.
 * @param {object} message - The multi-language message.
 */
function assertTranslated(name, message) {
  assert.deepEqual(Object.keys(message).sort(), [...LANGUAGES].sort(), `${name}: languages`);
  for (const language of LANGUAGES) {
    assert.ok(message[language].trim().length > 0, `${name}.${language} is empty`);
  }
}

test('every user-facing message exists in the four languages of Gladys', () => {
  for (const [name, message] of Object.entries({ ...MESSAGES, ...CAMERA_NOTES })) {
    assertTranslated(name, message);
  }
  assertTranslated('testOk', testOk(1, { en: 'a', fr: 'a', de: 'a', es: 'a' }));
  assertTranslated('testFailed', testFailed('REOLINK_TIMEOUT'));
  assertTranslated('apiUnreachable', apiUnreachable(['192.168.1.42']));
  assertTranslated('refreshResult', refreshResult(1, []));
  assertTranslated('refreshResult', refreshResult(1, ['Garage']));
  assertTranslated('presetList', presetList([{ name: 'Gate', presets: [] }]));
  for (const names of [['Hall'], ['Hall', 'Landing']]) {
    assertTranslated('chimesNote', chimesNote(names));
    assertTranslated('chimeNotCamera', chimeNotCamera(names));
  }
});

test('the preset list names each preset with its number', () => {
  const message = presetList([
    { name: 'Gate', presets: [{ id: 2, name: 'Door' }] },
    { name: 'Yard', presets: null, error: 'REOLINK_TIMEOUT' },
  ]);
  assert.equal(message.en, 'Saved presets — Gate: 2 = Door | Yard: unreadable (REOLINK_TIMEOUT)');
  assert.match(message.de, /^Gespeicherte Positionen — Gate: 2 = Door/);
});

test('the unreachable message names the addresses and the switch to turn on', () => {
  const message = apiUnreachable(['192.168.1.42', '192.168.1.43']);
  for (const language of LANGUAGES) {
    assert.match(message[language], /192\.168\.1\.42, 192\.168\.1\.43/);
    assert.match(message[language], /HTTPS/);
    // Battery cameras have no such menu: the message must not send their
    // owner looking for it.
    assert.match(message[language], /Home Hub/);
  }
});

test('the HTTP-off message names the addresses and every switch to turn on', () => {
  const message = apiOff(['192.168.1.119', '192.168.1.120']);
  for (const language of LANGUAGES) {
    assert.match(message[language], /192\.168\.1\.119, 192\.168\.1\.120/);
    for (const server of ['HTTPS', 'RTSP', 'ONVIF']) {
      assert.match(message[language], new RegExp(server));
    }
  }
});

test('the duplicates message names the devices, their camera, and where to go', () => {
  const message = duplicateDevices([
    { model: 'Reolink Video Doorbell PoE', ip: '192.168.1.119', names: ['Door', 'Door 2'] },
    { model: 'RLC-810A', ip: '192.168.1.120', names: ['Yard', 'Yard'] },
  ]);
  assertTranslated('duplicateDevices', message);
  // The names of the tabs, as the Gladys interface translates them.
  const tabs = {
    en: ['Devices', 'Discover'],
    fr: ['Appareils', 'Découverte'],
    de: ['Geräte', 'Entdecken'],
    es: ['Dispositivos', 'Descubrir'],
  };
  for (const language of LANGUAGES) {
    assert.match(
      message[language],
      /Door\W+Door 2.+\(Reolink Video Doorbell PoE, 192\.168\.1\.119\)/,
    );
    assert.match(message[language], /Yard\W+Yard.+\(RLC-810A, 192\.168\.1\.120\)/);
    for (const tab of tabs[language]) {
      assert.ok(message[language].includes(tab), `${language}: ${tab}`);
    }
  }
});

test('joined messages keep each language apart', () => {
  const joined = joinMessages(apiUnreachable(['10.0.0.2']), apiOff(['10.0.0.3']));
  assert.deepEqual(Object.keys(joined), LANGUAGES);
  for (const language of LANGUAGES) {
    assert.equal(
      joined[language],
      `${apiUnreachable(['10.0.0.2'])[language]} ${apiOff(['10.0.0.3'])[language]}`,
    );
  }
});

test('the password messages name the cameras concerned', () => {
  // Cameras with different passwords: the message must say which one to fix.
  for (const message of [authRefused(['192.168.1.42']), passwordNeeded(['192.168.1.42'])]) {
    assert.deepEqual(Object.keys(message), LANGUAGES);
    for (const language of LANGUAGES) {
      assert.match(message[language], /192\.168\.1\.42/);
    }
  }
});

test('the widget texts exist in the four languages of Gladys', () => {
  for (const [name, text] of Object.entries(WIDGET_TEXTS)) {
    if (name === 'kinds') {
      for (const [kind, label] of Object.entries(text)) {
        assertTranslated(`kinds.${kind}`, label);
      }
    } else {
      assertTranslated(name, text);
    }
  }
  assertTranslated('position', widgetPosition(2, 8));
  for (const what of ['imageTaken', 'sirenOn', 'presetMoving']) {
    assertTranslated(what, widgetDone(what, 'Gate', 'Door'));
  }
  assertTranslated('battery', widgetFailure('Gate', new Error('REOLINK_BATTERY_TOO_LOW:5%')));
  assertTranslated('address', widgetFailure('Gate', new Error('REOLINK_CAMERA_ADDRESS_UNKNOWN')));
  assertTranslated('other', widgetFailure('Gate', new Error('REOLINK_TIMEOUT')));
});

test('a capture refused for the battery reads as a sentence, not a code', () => {
  const message = widgetFailure('Gate', new Error('REOLINK_BATTERY_TOO_LOW:5%'));
  assert.equal(
    message.fr,
    "La batterie de Gate est trop faible (5 %) : aucune image n'est prise, pour la préserver.",
  );
  assert.doesNotMatch(message.en, /REOLINK_/);
});
