'use strict';
// The window gets presence flags instead of saved keys and passwords.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Store } = require('../src/main/store');
const { UI_URL } = require('../src/main/security');

const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };
const SECRETS = { legacy: 'legacy-key-view-0001', image: 'image-key-view-0002', voice: 'voice-key-view-0003', mail: 'mail-pass-view-0004' };
const ALL = { geminiApiKey: SECRETS.legacy, images: { geminiApiKey: SECRETS.image }, audio: { elevenApiKey: SECRETS.voice },
  kindle: { smtp: { host: 'smtp.example.test', pass: SECRETS.mail } } };
const secretPattern = new RegExp(Object.values(SECRETS).join('|'));

const handlers = new Map();
const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
function loadIpc() {
  const original = Module._load;
  try {
    Module._load = function (name, parent, isMain) { return name === 'electron' ? electron : original.call(this, name, parent, isMain); };
    delete require.cache[require.resolve('../src/main/ipc')];
    return require('../src/main/ipc').registerIpc;
  } finally { Module._load = original; }
}
function app(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-settings-view-'));
  const store = new Store(dir, { secretStorage: codec });
  handlers.clear();
  const ipc = loadIpc()(store);
  t.after(() => { ipc.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const frame = { url: UI_URL };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, send: () => {} } };
  return { store, dir, call: (channel, ...args) => handlers.get(channel)(event, ...args) };
}
const flags = (s) => [s.geminiApiKeySet, s.images.geminiApiKeySet, s.audio.elevenApiKeySet, s.kindle.smtp.passSet];

test('settings:get never returns a saved key or password and reports which are set', async (t) => {
  const { store, call } = app(t);
  const empty = (await call('settings:get')).data;
  assert.deepEqual(flags(empty), [false, false, false, false]);
  store.saveSettings(ALL);
  const reply = await call('settings:get');
  assert.equal(reply.ok, true);
  assert.doesNotMatch(JSON.stringify(reply), secretPattern);
  assert.deepEqual(flags(reply.data), [true, true, true, true]);
  assert.deepEqual([reply.data.geminiApiKey, reply.data.images.geminiApiKey, reply.data.audio.elevenApiKey, reply.data.kindle.smtp.pass], ['', '', '', '']);
  assert.equal(reply.data.kindle.smtp.host, 'smtp.example.test');
  assert.equal(store.getSettings().images.geminiApiKey, SECRETS.image); // the main process still reads the real value
});

test('settings:save returns the same view and never echoes a key it just saved', async (t) => {
  const { store, call } = app(t);
  const reply = await call('settings:save', ALL);
  assert.equal(reply.ok, true);
  assert.doesNotMatch(JSON.stringify(reply), secretPattern);
  assert.deepEqual(flags(reply.data), [true, true, true, true]);
  assert.equal(store.getSettings().audio.elevenApiKey, SECRETS.voice);
  const cleared = await call('settings:save', { audio: { elevenApiKey: null } });
  assert.equal(cleared.data.audio.elevenApiKeySet, false);
  assert.equal(cleared.data.images.geminiApiKeySet, true);
  assert.equal(store.getSettings().audio.elevenApiKey, '');
});

test('reading the settings and saving the whole object back keeps every stored secret', async (t) => {
  const { store, call, dir } = app(t);
  store.saveSettings({ ...ALL, authorName: 'Before' });
  const view = (await call('settings:get')).data;
  view.authorName = 'After';
  const saved = await call('settings:save', view);
  assert.equal(saved.ok, true);
  assert.equal(saved.data.authorName, 'After');
  assert.deepEqual(flags(saved.data), [true, true, true, true]);
  const real = new Store(dir, { secretStorage: codec }).getSettings();
  assert.deepEqual([real.geminiApiKey, real.images.geminiApiKey, real.audio.elevenApiKey, real.kindle.smtp.pass],
    [SECRETS.legacy, SECRETS.image, SECRETS.voice, SECRETS.mail]);
  assert.equal(real.authorName, 'After');
  // a second round trip changes nothing either
  await call('settings:save', (await call('settings:get')).data);
  assert.equal(new Store(dir, { secretStorage: codec }).getSettings().kindle.smtp.pass, SECRETS.mail);
});

test('the window code reads no saved key or password, only the presence flags', () => {
  const dir = path.join(__dirname, '..', 'src', 'renderer');
  const reads = /\.(geminiApiKey|elevenApiKey)(?!Set)\b|\.pass\b|\[['"](geminiApiKey|elevenApiKey|pass)['"]\]/;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js') || f.endsWith('.html'))) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    text.split('\n').forEach((line, i) => assert.doesNotMatch(line, reads, `${file}:${i + 1}`));
  }
});

test('the key inputs in the window are never given a value', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  for (const id of ['s-img-key', 's-aud-key', 's-smtp-pass']) {
    const line = text.split('\n').find((l) => l.includes(`id: '${id}'`));
    assert.ok(line, id);
    assert.doesNotMatch(line, /value:/, id);
    assert.match(line, /type: 'password'/, id);
  }
});
