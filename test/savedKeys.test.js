'use strict';
// Saved keys and the mail password: a blank or missing value keeps them, a
// non-empty string replaces them, and an explicit null clears them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/main/store');

const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };
const enc = (value) => codec.encryptString(value).toString('base64');

// [label, how to build a patch for a value, how to read the saved value]
const FIELDS = [
  ['Gemini key (legacy top level)', (v) => ({ geminiApiKey: v }), (s) => s.geminiApiKey],
  ['Gemini and image key', (v) => ({ images: { geminiApiKey: v } }), (s) => s.images.geminiApiKey],
  ['ElevenLabs key', (v) => ({ audio: { elevenApiKey: v } }), (s) => s.audio.elevenApiKey],
  ['mail password', (v) => ({ kindle: { smtp: { pass: v } } }), (s) => s.kindle.smtp.pass],
];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-saved-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Store(dir, { secretStorage: codec });
}
const raw = (s) => [s.settingsPath, s.settingsPath + '.bak'].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8'));

for (const [label, patch, read] of FIELDS) {
  test(`${label}: blank, missing, whitespace and invalid values keep the saved value`, (t) => {
    const s = fixture(t);
    s.saveSettings(patch('first-saved-value'));
    for (const value of ['', '   ', 0, false, { a: 1 }, ['x']]) {
      s.saveSettings({ authorName: 'Other change', ...patch(value) });
      assert.equal(read(s.getSettings()), 'first-saved-value', JSON.stringify(value));
    }
    s.saveSettings({ authorName: 'Missing entirely' });
    assert.equal(read(s.getSettings()), 'first-saved-value');
    assert.equal(read(new Store(s.baseDir, { secretStorage: codec }).getSettings()), 'first-saved-value');
  });

  test(`${label}: a non-empty string replaces the saved value and is encrypted`, (t) => {
    const s = fixture(t);
    s.saveSettings(patch('first-saved-value'));
    s.saveSettings(patch('second-saved-value'));
    assert.equal(read(s.getSettings()), 'second-saved-value');
    const files = raw(s);
    assert.equal(files.length, 2);
    for (const text of files) {
      assert.ok(text.includes(enc('second-saved-value')));
      assert.equal(text.includes(enc('first-saved-value')), false);
      assert.doesNotMatch(text, /first-saved-value|second-saved-value/);
    }
    assert.equal(read(new Store(s.baseDir, { secretStorage: codec }).getSettings()), 'second-saved-value');
  });

  test(`${label}: null clears the saved value from both settings files`, (t) => {
    const s = fixture(t);
    s.saveSettings({ ...patch('first-saved-value'), authorName: 'Stays' });
    s.saveSettings(patch(null));
    assert.equal(read(s.getSettings()), '');
    assert.equal(s.getSettings().authorName, 'Stays');
    for (const text of raw(s)) assert.equal(text.includes(enc('first-saved-value')), false);
    s.saveSettings({ authorName: 'Later save' });
    for (const text of raw(s)) assert.equal(text.includes(enc('first-saved-value')), false);
    assert.equal(read(new Store(s.baseDir, { secretStorage: codec }).getSettings()), '');
  });
}

test('a save that does not change a key keeps the previous snapshot as the backup', (t) => {
  const s = fixture(t);
  s.saveSettings({ authorName: 'First', audio: { elevenApiKey: 'voice-two' } });
  s.saveSettings({ authorName: 'Second' });
  s.saveSettings({ authorName: 'Third', audio: { elevenApiKey: 'voice-two' } }); // same value again
  const bak = JSON.parse(fs.readFileSync(s.settingsPath + '.bak', 'utf8'));
  assert.equal(bak.authorName, 'Second');
  assert.ok(bak.audio.elevenApiKey.encrypted);
});

test('clearing one saved value leaves the others', (t) => {
  const s = fixture(t);
  s.saveSettings({ images: { geminiApiKey: 'image-one' }, audio: { elevenApiKey: 'voice-two' }, kindle: { smtp: { host: 'h.example.test', pass: 'mail-three' } } });
  s.saveSettings({ audio: { elevenApiKey: null } });
  const settings = s.getSettings();
  assert.equal(settings.audio.elevenApiKey, '');
  assert.equal(settings.images.geminiApiKey, 'image-one');
  assert.equal(settings.kindle.smtp.pass, 'mail-three');
  assert.equal(settings.kindle.smtp.host, 'h.example.test');
});

test('clear all data removes every saved key, the backup and custom providers', (t) => {
  const s = fixture(t);
  s.saveSettings({ geminiApiKey: 'legacy-one', images: { geminiApiKey: 'image-one' }, audio: { elevenApiKey: 'voice-two' }, kindle: { smtp: { pass: 'mail-three' } } });
  s.saveCustomProvider({ name: 'Gateway', baseUrl: 'https://llm.example.test/v1', model: 'm', apiKey: 'custom-four', headers: [{ name: 'X-Team', value: 'team-five' }] });
  s.saveSettings({ authorName: 'Someone' });
  assert.equal(raw(s).length, 2);
  s.clearAllData();
  assert.equal(fs.existsSync(s.settingsPath), false);
  assert.equal(fs.existsSync(s.settingsPath + '.bak'), false);
  const fresh = new Store(s.baseDir, { secretStorage: codec });
  const settings = fresh.getSettings();
  assert.equal(settings.geminiApiKey || '', '');
  assert.equal(settings.images.geminiApiKey, '');
  assert.equal(settings.audio.elevenApiKey, '');
  assert.equal(settings.kindle.smtp.pass, '');
  assert.deepEqual(fresh.listCustomProviders(), []);
  assert.deepEqual(fresh.savedSecretValues(), []);
});
