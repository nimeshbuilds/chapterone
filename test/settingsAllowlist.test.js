'use strict';
// settings saves accept only the keys the app defines.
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

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-allowlist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logged = [];
  const logger = { warn: (...a) => logged.push(a.join(' ')), log: (...a) => logged.push(a.join(' ')), error: (...a) => logged.push(a.join(' ')) };
  return { dir, logged, store: new Store(dir, { secretStorage: codec, logger }) };
}

// Every key the app's own windows and main process write today.
const WRITTEN_BY_THE_APP = {
  provider: 'codex', chain: ['codex', 'claude'], claudeModel: 'opus', codexModel: 'm', geminiModel: 'm', grokModel: 'm',
  claudeCommand: 'claude', codexCommand: 'codex', grokCommand: 'grok', imageMode: 'ai', research: false, polish: false,
  forceSubscription: false, authorName: 'A. Writer', pdfEmailTo: 'a@example.test',
  images: { geminiApiKey: 'img-key-allow-1', model: 'image-model' },
  audio: { elevenApiKey: 'voice-key-allow-2', model: 'voice-model', voiceId: 'v1', voiceIdKids: 'v2' },
  kindle: { method: 'smtp', toAddress: 'k@kindle.com', fromAddress: 'f@example.test', preferredFormat: 'pdf',
    smtp: { host: 'smtp.example.test', port: 465, secure: true, user: 'u', pass: 'mail-pass-allow-3' } },
};

test('every key the app writes is accepted and nothing is reported', (t) => {
  const { store, logged } = fixture(t);
  const saved = store.saveSettings(WRITTEN_BY_THE_APP);
  assert.deepEqual(logged, []);
  for (const key of ['provider', 'chain', 'claudeModel', 'imageMode', 'authorName', 'pdfEmailTo']) assert.deepEqual(saved[key], WRITTEN_BY_THE_APP[key]);
  assert.deepEqual(saved.audio, WRITTEN_BY_THE_APP.audio);
  assert.deepEqual(saved.kindle, WRITTEN_BY_THE_APP.kindle);
  assert.equal(store.getSettings().images.geminiApiKey, 'img-key-allow-1');
});

test('unknown keys are ignored, and only their names are logged', (t) => {
  const { store, logged } = fixture(t);
  const VALUE = 'UNKNOWN-VALUE-do-not-print-9f3';
  const saved = store.saveSettings({ authorName: 'Kept', surprise: VALUE, images: { model: 'm1', extra: VALUE },
    kindle: { smtp: { host: 'h.example.test', relay: VALUE } }, deep: { nested: VALUE } });
  assert.equal(saved.authorName, 'Kept');
  assert.equal(saved.images.model, 'm1');
  assert.equal(saved.kindle.smtp.host, 'h.example.test');
  for (const where of [saved, store.getSettings(), JSON.parse(fs.readFileSync(store.settingsPath, 'utf8'))]) {
    assert.equal('surprise' in where, false);
    assert.equal('deep' in where, false);
    assert.equal('extra' in where.images, false);
    assert.equal('relay' in where.kindle.smtp, false);
  }
  assert.doesNotMatch(fs.readFileSync(store.settingsPath, 'utf8'), /UNKNOWN-VALUE/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ignored unknown setting keys: surprise, images\.extra, kindle\.smtp\.relay, deep/);
  assert.doesNotMatch(logged[0], /UNKNOWN-VALUE/);
  assert.doesNotMatch(logged[0], /Kept|m1|h\.example/);
});

test('prototype keys and wrong shapes are ignored', (t) => {
  const { store, logged } = fixture(t);
  const hostile = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"x":1},"images":"not an object","chain":"claude","kindle":{"smtp":[1]},"research":{"a":1},"authorName":"Fine"}');
  const saved = store.saveSettings(hostile);
  assert.equal(({}).polluted, undefined);
  assert.equal(saved.authorName, 'Fine');
  assert.equal(typeof saved.images, 'object');
  assert.deepEqual(saved.chain, ['claude']);
  assert.equal(saved.research, true);
  assert.equal(typeof saved.kindle.smtp, 'object');
  assert.equal(logged.length, 1);
  for (const name of ['__proto__', 'constructor', 'images', 'chain', 'kindle.smtp', 'research']) assert.ok(logged[0].includes(name), name);
});

test('logged key names are shortened and printable', (t) => {
  const { store, logged } = fixture(t);
  const update = {};
  for (let i = 0; i < 25; i++) update[`k${i}`] = 1;
  update['bad name\n\u0007' + 'z'.repeat(100)] = 1;
  store.saveSettings(update);
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /[\n\u0007]/);
  assert.match(logged[0], /and 6 more$/);
  assert.ok(logged[0].length < 600);
});

test('presence flags and custom providers in a save are dropped without being reported', (t) => {
  const { store, logged } = fixture(t);
  store.saveSettings({ authorName: 'Round trip', geminiApiKeySet: true, images: { model: 'm', geminiApiKeySet: true },
    audio: { elevenApiKeySet: true }, kindle: { smtp: { passSet: true } }, customProviders: [{ id: 'custom:x' }] });
  assert.deepEqual(logged, []);
  const raw = fs.readFileSync(store.settingsPath, 'utf8');
  assert.doesNotMatch(raw, /KeySet|passSet|custom:x/);
});

test('settings:save ignores unknown keys', async (t) => {
  const { store, dir } = fixture(t);
  const handlers = new Map();
  const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
  const original = Module._load;
  let registerIpc;
  try {
    Module._load = function (name, parent, isMain) { return name === 'electron' ? electron : original.call(this, name, parent, isMain); };
    delete require.cache[require.resolve('../src/main/ipc')];
    registerIpc = require('../src/main/ipc').registerIpc;
  } finally { Module._load = original; }
  const ipc = registerIpc(store);
  t.after(() => ipc.dispose());
  const frame = { url: UI_URL };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, send: () => {} } };
  const reply = await handlers.get('settings:save')(event, { authorName: 'Via IPC', injected: { baseUrl: 'https://evil.example/' } });
  assert.equal(reply.ok, true);
  assert.equal(reply.data.authorName, 'Via IPC');
  assert.equal('injected' in reply.data, false);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), /evil\.example|injected/);
});
