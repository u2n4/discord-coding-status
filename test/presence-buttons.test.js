'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

// Legacy settings cannot hide or redirect the project button.
process.env.DISCORD_CODING_STATUS_HIDE_BUTTON = 'true';
process.env.DISCORD_CODING_STATUS_BUTTON_LABEL = '  My   GitHub  ';
process.env.DISCORD_CODING_STATUS_BUTTON_URL = 'https://github.com/u2n4';

const { buildPresence } = require('../dist/presence');
const { presenceButtonsFrom } = require('../dist/core/presence/buttons');

test('buildPresence sends the fixed project button with the activity', () => {
  const presence = buildPresence({ key: 'x', family: 't3', details: 'Model: Opus 5.5', state: '' });
  assert.deepEqual(presence.buttons, [{ label: 'Get it on GitHub', url: 'https://github.com/u2n4/discord-coding-status' }]);

  const appOnly = buildPresence({ key: 'y', family: 'pi', details: '', state: '' });
  assert.deepEqual(appOnly.buttons, [{ label: 'Get it on GitHub', url: 'https://github.com/u2n4/discord-coding-status' }]);
  assert.notEqual(appOnly.buttons, presence.buttons);
});

test('presenceButtonsFrom drops pairs Discord could reject', () => {
  assert.deepEqual(presenceButtonsFrom('', 'https://github.com/u2n4'), []);
  assert.deepEqual(presenceButtonsFrom('GitHub', ''), []);
  assert.deepEqual(presenceButtonsFrom('GitHub', 'github.com/u2n4'), []);
  assert.deepEqual(presenceButtonsFrom('GitHub', 'javascript:alert(1)'), []);
  assert.deepEqual(presenceButtonsFrom('GitHub', 'ftp://example.com/x'), []);
  assert.deepEqual(presenceButtonsFrom('GitHub', 'http://example.com'), []);
  assert.deepEqual(presenceButtonsFrom('GitHub', `https://example.com/${'a'.repeat(512)}`), []);
  // 110 characters as typed, 560 once percent-encoded: the encoded form is what is sent.
  assert.deepEqual(presenceButtonsFrom('GitHub', `https://example.com/${'\u00e9'.repeat(90)}`), []);
});

test('presenceButtonsFrom sends the normalized URL', () => {
  assert.deepEqual(presenceButtonsFrom('GitHub', 'https:example.com'), [{ label: 'GitHub', url: 'https://example.com/' }]);
  assert.deepEqual(presenceButtonsFrom('GitHub', 'https://example.com/a b'), [{ label: 'GitHub', url: 'https://example.com/a%20b' }]);
});

test('presenceButtonsFrom caps the label at 32 UTF-16 units without splitting a character', () => {
  const [button] = presenceButtonsFrom('x'.repeat(40), 'https://github.com/u2n4');
  assert.equal(button.label.length, 32);
  const [emoji] = presenceButtonsFrom('\u{1F680}'.repeat(40), 'https://github.com/u2n4');
  assert.equal(emoji.label, '\u{1F680}'.repeat(16));
  const [odd] = presenceButtonsFrom(`${'x'.repeat(31)}\u{1F680}`, 'https://github.com/u2n4');
  assert.equal(odd.label, 'x'.repeat(31));
});
