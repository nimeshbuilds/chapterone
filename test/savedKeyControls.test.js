'use strict';
// The settings window offers one "Remove saved key" button per key, shown only
// while that key is saved, and each button sends null for its own key.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
const calls = [...source.matchAll(/savedKeyNote\(([^\n]*)\),?\n/g)].map((m) => m[1]);

test('each saved key has its own Remove saved key control, driven by its presence flag', () => {
  assert.equal(calls.length, 3, calls.join('\n'));
  const [mail, image, voice] = calls;
  assert.match(mail, /^sm\.passSet,.*\{ kindle: \{ smtp: \{ pass: null \} \} \}$/);
  assert.match(image, /^imgs\.geminiApiKeySet \|\| s\.geminiApiKeySet,.*images: \{ geminiApiKey: null \}, geminiApiKey: null/);
  assert.match(voice, /^aud\.elevenApiKeySet,.*\{ audio: \{ elevenApiKey: null \} \}$/);
});

test('the control is hidden when no key is saved and asks before removing', () => {
  const body = source.slice(source.indexOf('function savedKeyNote'), source.indexOf('function afterKeySave'));
  assert.match(body, /if \(!isSet\) return null;/);
  assert.match(body, /Remove saved key/);
  assert.match(body, /await confirmDialog\(/);
  assert.match(body, /await updateSettings\(clearPatch\)/);
});

test('saving a key field empties it, and blank fields send an empty string that keeps the saved key', () => {
  assert.match(source, /afterKeySave\('#s-img-key'/);
  assert.match(source, /afterKeySave\('#s-aud-key'/);
  assert.match(source, /afterKeySave\('#s-smtp-pass'/);
  assert.doesNotMatch(source, /(geminiApiKey|elevenApiKey|pass): null[^\n]*onClick: save/);
});
