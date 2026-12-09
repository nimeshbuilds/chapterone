'use strict';
// A custom provider's saved key and header values stay with the base URL's
// scheme, host and port. Checked through the real custom:save and custom:test
// handlers with loopback servers that record the headers they receive.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Store } = require('../src/main/store');
const { UI_URL } = require('../src/main/security');
const { normalizeCustomProvider } = require('../src/main/cli/customValidation');

const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };
const KEY = 'sk-origin-saved-key-0001';
const HEADER = 'origin-header-value-0002';
const ID = 'custom:00000000-0000-4000-8000-000000000001';

const handlers = new Map();
const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
function app(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-custom-origin-'));
  const store = new Store(dir, { secretStorage: codec, logger: { warn() {}, log() {}, error() {} } });
  const original = Module._load;
  let registerIpc;
  try {
    Module._load = function (name, parent, isMain) { return name === 'electron' ? electron : original.call(this, name, parent, isMain); };
    delete require.cache[require.resolve('../src/main/ipc')];
    registerIpc = require('../src/main/ipc').registerIpc;
  } finally { Module._load = original; }
  handlers.clear();
  const ipc = registerIpc(store);
  t.after(() => { ipc.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const frame = { url: UI_URL };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, send: () => {} } };
  return { store, dir, call: (channel, ...args) => handlers.get(channel)(event, ...args) };
}
/** Loopback endpoint that answers /models and records request headers. */
function endpoint(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'm' }] }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => server.close());
    resolve({ url: `http://127.0.0.1:${server.address().port}`, seen });
  }));
}
const carried = (seen) => seen.filter((r) => JSON.stringify(r.headers).includes(KEY) || JSON.stringify(r.headers).includes(HEADER));
const existing = (baseUrl) => ({ id: ID, name: 'P', baseUrl, model: 'm', apiKey: KEY, headers: [{ name: 'X-Team', value: HEADER }] });
const edit = (baseUrl, headerValue = '') => ({ id: ID, name: 'P', baseUrl, model: 'm', apiKey: '', headers: [{ name: 'X-Team', value: headerValue }] });

test('save: the same scheme, host and port keeps the saved key and header values', () => {
  for (const [from, to] of [
    ['https://llm.example.test/v1', 'https://llm.example.test/v2'],
    ['https://llm.example.test/v1', 'https://llm.example.test:443/v1'],
    ['https://llm.example.test:443/v1', 'https://LLM.Example.Test/openai/v1'],
    ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/other/v1'],
  ]) {
    const out = normalizeCustomProvider(edit(to), existing(from));
    assert.equal(out.apiKey, KEY, `${from} -> ${to}`);
    assert.equal(out.headers[0].value, HEADER, `${from} -> ${to}`);
  }
});

test('save: a different scheme, host or port does not carry the saved key or header values over', () => {
  for (const [from, to] of [
    ['https://llm.example.test/v1', 'https://other.example.test/v1'],
    ['https://llm.example.test/v1', 'https://llm.example.test:8443/v1'],
    ['https://localhost/v1', 'http://localhost/v1'],
    ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8081/v1'],
    ['https://llm.example.test/v1', 'https://llm.example.test.other.test/v1'],
  ]) {
    const blanked = normalizeCustomProvider(edit(to), existing(from));
    assert.deepEqual([blanked.apiKey, blanked.headers], ['', [{ name: 'X-Team', value: '' }]], `${from} -> ${to}`);
    const noHeaders = normalizeCustomProvider({ ...edit(to), headers: [] }, existing(from));
    assert.equal(noHeaders.apiKey, '', `${from} -> ${to}`);
    const retyped = normalizeCustomProvider({ ...edit(to, 'new-header-value'), apiKey: 'sk-new-key-value' }, existing(from));
    assert.deepEqual([retyped.apiKey, retyped.headers[0].value], ['sk-new-key-value', 'new-header-value']);
  }
});

test('custom:save through IPC blanks the saved key and header values when the address changes', async (t) => {
  const { store, call, dir } = app(t);
  const saved = (await call('custom:save', { name: 'P', baseUrl: 'https://llm.example.test/v1', model: 'm', apiKey: KEY, headers: [{ name: 'X-Team', value: HEADER }] })).data;
  const moved = await call('custom:save', { ...edit('https://other.example.test/v1'), id: saved.id });
  assert.equal(moved.ok, true);
  assert.equal(moved.data.hasKey, false);
  assert.deepEqual(moved.data.headers, [{ name: 'X-Team', hasValue: false }]);
  assert.deepEqual([store.getCustomProvider(saved.id).apiKey, store.getCustomProvider(saved.id).headers[0].value], ['', '']);
  // Back at an address with no saved value, a blank header asks for a value.
  const again = await call('custom:save', { ...edit('https://other.example.test/v2'), id: saved.id });
  assert.equal(again.ok, false);
  assert.match(again.error, /Enter a value for the X-Team header/);
  const files = ['settings.json', 'settings.json.bak'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  assert.doesNotMatch(files, new RegExp(Buffer.from(KEY).toString('hex')));
});

test('custom:test sends the saved values to the same address after a path change', async (t) => {
  const { call } = app(t);
  const server = await endpoint(t);
  const saved = (await call('custom:save', { name: 'P', baseUrl: `${server.url}/v1`, model: 'm', apiKey: KEY, headers: [{ name: 'X-Team', value: HEADER }] })).data;
  assert.equal((await call('custom:save', { ...edit(`${server.url}/api/v1`), id: saved.id })).ok, true);
  await call('custom:test', saved.id);
  assert.ok(server.seen.length > 0);
  assert.equal(server.seen[0].url, '/api/v1/models');
  assert.equal(server.seen[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(server.seen[0].headers['x-team'], HEADER);
});

test('custom:test never sends the saved values to a new address, whatever the save sent', async (t) => {
  const { call } = app(t);
  const before = await endpoint(t);
  const after = await endpoint(t);
  const saved = (await call('custom:save', { name: 'P', baseUrl: `${before.url}/v1`, model: 'm', apiKey: KEY, headers: [{ name: 'X-Team', value: HEADER }] })).data;
  await call('custom:test', saved.id);
  // Blank key and blank header: moved without any saved value.
  assert.equal((await call('custom:save', { ...edit(`${after.url}/v1`), id: saved.id })).ok, true);
  await call('custom:test', saved.id);
  assert.equal(after.seen[0].headers['x-team'], '');
  // Moving back and forth does not bring the old values back.
  assert.equal((await call('custom:save', { ...edit(`${before.url}/v1`, 'typed-at-old-0004'), id: saved.id })).ok, true);
  assert.equal((await call('custom:save', { ...edit(`${after.url}/v1`, 'typed-header-0003'), id: saved.id })).ok, true);
  await call('custom:test', saved.id);
  assert.ok(after.seen.length >= 2, JSON.stringify(after.seen));
  assert.deepEqual(carried(after.seen), []);
  assert.equal(after.seen.some((r) => r.headers.authorization), false);
  assert.equal(after.seen.at(-1).headers['x-team'], 'typed-header-0003');
  assert.equal(before.seen[0].headers.authorization, `Bearer ${KEY}`); // before the move, the saved address got its values
});
