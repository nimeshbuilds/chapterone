'use strict';
// An explicit undefined at a saved-key path keeps the saved value, the same as
// a missing or blank one. Only null clears it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/main/store');

const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };
function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-undefined-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, s: new Store(dir, { secretStorage: codec, logger: { warn() {}, log() {}, error() {} } }) };
}
const PATHS = [
  ['Gemini key (legacy top level)', (v) => ({ geminiApiKey: v }), (x) => x.geminiApiKey],
  ['Gemini and image key', (v) => ({ images: { geminiApiKey: v } }), (x) => x.images.geminiApiKey],
  ['ElevenLabs key', (v) => ({ audio: { elevenApiKey: v } }), (x) => x.audio.elevenApiKey],
  ['mail password', (v) => ({ kindle: { smtp: { pass: v } } }), (x) => x.kindle.smtp.pass],
];
const SAVED = 'saved-value-kept-0001';

for (const [label, make, read] of PATHS) {
  test(`${label}: an explicit undefined keeps the saved value, also after a reload`, (t) => {
    const { dir, s } = store(t);
    s.saveSettings(make(SAVED));
    const payload = structuredClone(make(undefined)); // the shape that arrives over IPC
    const result = s.saveSettings(payload);
    assert.equal(read(result), SAVED);
    assert.equal(read(new Store(dir, { secretStorage: codec }).getSettings()), SAVED);
  });
}

test('undefined next to other changes keeps every saved key and applies the rest', (t) => {
  const { dir, s } = store(t);
  s.saveSettings({ geminiApiKey: SAVED, images: { geminiApiKey: SAVED }, audio: { elevenApiKey: SAVED }, kindle: { smtp: { pass: SAVED } } });
  s.saveSettings({ authorName: 'Changed', geminiApiKey: undefined, images: { geminiApiKey: undefined, model: 'gemini-2.5-flash-image' },
    audio: { elevenApiKey: undefined }, kindle: { smtp: { pass: undefined } } });
  const real = new Store(dir, { secretStorage: codec }).getSettings();
  assert.deepEqual(PATHS.map(([, , read]) => read(real)), [SAVED, SAVED, SAVED, SAVED]);
  assert.equal(real.authorName, 'Changed');
  assert.equal(real.images.model, 'gemini-2.5-flash-image');
});

test('null still clears, and undefined does not undo a clear', (t) => {
  const { s } = store(t);
  s.saveSettings({ audio: { elevenApiKey: SAVED } });
  assert.equal(s.saveSettings({ audio: { elevenApiKey: null } }).audio.elevenApiKey, '');
  assert.equal(s.saveSettings({ audio: { elevenApiKey: undefined } }).audio.elevenApiKey, '');
});
