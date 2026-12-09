'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const cli = require('../src/main/cli');
const { providerList, PROVIDER_IDS } = require('../src/main/cli/models');
const { Store } = require('../src/main/store');
const { UI_URL } = require('../src/main/security');

const ID = 'custom:123e4567-e89b-42d3-a456-426614174000';
const KEY = 'sk-chain-key-7771';
const HV = 'chain-header-value-7772';
const provider = (baseUrl = 'https://llm.example.test/v1') => ({ id: ID, name: 'Lab', baseUrl, model: 'lab-1',
  apiKey: KEY, headers: [{ name: 'X-Team', value: HV }] });

test('custom id never in resolved chain', () => {
  assert.deepEqual(cli.resolveChain({ provider: ID, chain: [ID, 'codex', 'claude'] }), ['claude', 'codex']);
  assert.deepEqual(cli.resolveChain({ provider: 'codex', chain: ['codex', ID, 'gemini'] }), ['codex', 'gemini']);
});

test('custom primary = single adapter, no built-in fallback', async () => {
  const settings = { provider: ID, chain: ['claude', 'codex', 'gemini', 'grok'], customProviders: [provider('http://127.0.0.1:9/v1')] };
  const engine = cli.createChainEngine(settings);
  assert.deepEqual(engine.chainIds(), [ID]);
  assert.ok(engine.active instanceof cli.OpenAICompatAdapter);
  assert.equal(engine.active.model, 'lab-1');
  const single = cli.createEngine(settings, { model: 'ignored-override' });
  assert.ok(single instanceof cli.OpenAICompatAdapter);
  assert.equal(single.model, 'lab-1');
  // Without the decrypted entry there is no substitute provider.
  assert.throws(() => cli.createChainEngine({ provider: ID, chain: ['claude'] }), /could not be found/);
  assert.throws(() => cli.createEngine({ provider: ID }), /could not be found/);
});

test('custom primary failure does not switch engines', async (t) => {
  const srv = http.createServer((req, res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"no"}}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  const events = [];
  const engine = cli.createChainEngine({ provider: ID, chain: ['claude', 'codex'],
    customProviders: [provider(`http://127.0.0.1:${srv.address().port}/v1`)] }, { onSwitch: (e) => events.push(e) });
  await assert.rejects(engine.complete('x'), /unauthorized/);
  assert.deepEqual(events.map((e) => e.type), ['exhausted']);
  assert.equal(events[0].fromId, ID);
  assert.equal(engine.id, ID);
});

test('built-in chains unchanged', () => {
  assert.deepEqual(cli.resolveChain({ provider: 'codex', chain: ['claude', 'codex', 'grok'] }), ['codex', 'claude', 'grok']);
  assert.deepEqual(cli.resolveChain({}), ['claude']);
  const engine = cli.createChainEngine({ provider: 'claude', chain: ['claude', 'gemini'] });
  assert.deepEqual(engine.chainIds(), ['claude', 'gemini']);
  assert.ok(cli.createEngine({ provider: 'grok' }) instanceof cli.GrokAdapter);
});

test('providerList unchanged', () => {
  assert.deepEqual(providerList().map((p) => p.id), ['claude', 'codex', 'gemini', 'grok']);
  assert.deepEqual(PROVIDER_IDS, ['claude', 'codex', 'gemini', 'grok']);
});

// ---- IPC: keys and header values never reach the renderer or book files ----
const handlers = new Map();
const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
function loadIpc() {
  const originalLoad = Module._load;
  try {
    Module._load = function (name, parent, isMain) {
      if (name === 'electron') return electron;
      return originalLoad.call(this, name, parent, isMain);
    };
    return require('../src/main/ipc').registerIpc;
  } finally { Module._load = originalLoad; }
}
const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };

test('IPC errors and saved books never contain the key or header values', async (t) => {
  const srv = http.createServer((req, res) => {
    // A gateway that echoes credentials back in its 401 body.
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid key ${req.headers.authorization} for team ${req.headers['x-team']}` } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-custom-ipc-'));
  const store = new Store(dir, { secretStorage: codec });
  handlers.clear();
  const ipc = loadIpc()(store);
  t.after(() => { ipc.dispose(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sent = [];
  const frame = { url: UI_URL };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, send: (ch, d) => sent.push([ch, d]) } };
  const untrusted = { senderFrame: { url: 'https://evil.example/' }, sender: { mainFrame: { url: 'https://evil.example/' }, isDestroyed: () => false, send: () => {} } };
  const call = (channel, ...args) => handlers.get(channel)(event, ...args);
  const secret = new RegExp(`${KEY}|${HV}|7771|7772`);

  const saved = await call('custom:save', { name: 'Echo gateway', baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
    model: 'echo-1', apiKey: KEY, headers: [{ name: 'X-Team', value: HV }] });
  assert.equal(saved.ok, true);
  const id = saved.data.id;
  assert.equal((await handlers.get('custom:save')(untrusted, { name: 'x', baseUrl: 'https://a.example/v1', model: 'm' })).ok, false);
  assert.equal((await handlers.get('custom:list')(untrusted)).ok, false);
  assert.equal((await call('settings:save', { provider: id, customProviders: [] })).ok, true);
  assert.equal(store.listCustomProviders().length, 1);

  const testResult = await call('custom:test', id);
  assert.equal(testResult.data.ok, false);
  assert.match(testResult.data.detail, /HTTP 401/);

  store.saveBook({ id: 'echo-book', title: 'Echo', author: 'A', status: 'paused', spec: { request: 'r', research: false, polish: false },
    outline: [{ number: 1, title: 'One', summary: 'First.' }], chapters: [] });
  const resumed = await call('book:resume', { id: 'echo-book', jobId: 'echo-job' });
  assert.equal(resumed.ok, false);
  assert.match(resumed.error, /unauthorized/);
  assert.match(resumed.error, /\[redacted\]/);
  const book = fs.readFileSync(store.bookPath('echo-book'), 'utf8');
  assert.match(book, /HTTP 401/);

  const renderer = [saved, testResult, resumed, await call('custom:list'), await call('settings:get'), sent];
  for (const out of [...renderer.map((x) => JSON.stringify(x)), book]) assert.doesNotMatch(out, secret);
  for (const f of [store.settingsPath, store.settingsPath + '.bak']) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), secret);
  assert.equal('customProviders' in (await call('settings:get')).data, false);
  assert.deepEqual((await call('custom:delete', id)).data, { deleted: true });
  assert.equal(store.getSettings().provider, 'claude');
});
