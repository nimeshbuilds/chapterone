'use strict';
// Provider error text is masked on the full upstream text before it is
// normalized or shortened, on every path that can reach the app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { OpenAICompatAdapter, makeScrubber } = require('../src/main/cli/openaiCompatAdapter');
const { Store } = require('../src/main/store');
const { UI_URL } = require('../src/main/security');

const ID = 'custom:123e4567-e89b-42d3-a456-426614174000';
const KEY = 'sk-edge-key-5150-abcdefghijklmnop';
const HV = 'edge-header-value-5151';
const MASKED = /sk-edge|5150|abcdefgh|edge-header|5151/;
const DETAIL_LIMIT = 200;

// The key starts 12 characters before the 200-character detail limit.
const PLAIN_PREFIX = 'bad key ';
const plainMessage = () => `${PLAIN_PREFIX}${'p'.repeat(DETAIL_LIMIT - PLAIN_PREFIX.length - 12)}${KEY} trailing`;
const streamMessage = () => `${'q'.repeat(DETAIL_LIMIT - 12)}${KEY}`;

async function server(t, handler) {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return `http://127.0.0.1:${srv.address().port}/v1`;
}
const sendJson = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sendStreamError = (res, message) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ error: { message } })}\n\ndata: [DONE]\n\n`);
};
const plainHandler = (req, body, res) => sendJson(res, 401, { error: { message: plainMessage() } });
const streamHandler = (req, body, res) => sendStreamError(res, streamMessage());
const adapter = (baseUrl, extra = {}) => new OpenAICompatAdapter({ id: ID, name: 'Edge', baseUrl, model: 'edge-1', apiKey: KEY,
  headers: [{ name: 'X-Team', value: HV }], ...extra });

test('the key placed across the 200-character detail limit is fully masked in a plain error response', async (t) => {
  const base = await server(t, plainHandler);
  const err = await adapter(base).complete('text').catch((e) => e);
  assert.match(err.message, /HTTP 401/);
  assert.match(err.message, /\[redacted\]/);
  assert.doesNotMatch(err.message, MASKED);
  const tc = await adapter(base).testConnection();
  assert.equal(tc.ok, false);
  assert.match(tc.detail, /\[redacted\]/);
  assert.doesNotMatch(tc.detail, MASKED);
});

test('the key placed across the 200-character detail limit is fully masked in a streamed error event', async (t) => {
  const base = await server(t, streamHandler);
  const err = await adapter(base).complete('text').catch((e) => e);
  assert.match(err.message, /reported an error/);
  assert.match(err.message, /\[redacted\]/);
  assert.doesNotMatch(err.message, MASKED);
});

test('every offset of the key around the detail limit is masked', async (t) => {
  let offset = 0;
  const base = await server(t, (req, body, res) => sendJson(res, 401, { error: { message: `${'r'.repeat(offset)}${KEY}` } }));
  for (offset = DETAIL_LIMIT - KEY.length - 2; offset <= DETAIL_LIMIT + 2; offset++) {
    const err = await adapter(base).complete('text').catch((e) => e);
    assert.doesNotMatch(err.message, MASKED, `offset ${offset}`);
  }
});

test('header values with a double space or a tab are masked when echoed back', async (t) => {
  const values = ['team  north 6060', 'team\tsouth 6061'];
  const base = await server(t, (req, body, res) => sendJson(res, 401,
    { error: { message: `first ${req.headers['x-one']} second ${req.headers['x-two']}` } }));
  const err = await adapter(base, { headers: [{ name: 'X-One', value: values[0] }, { name: 'X-Two', value: values[1] }] })
    .complete('text').catch((e) => e);
  assert.match(err.message, /first \[redacted\] second \[redacted\]/);
  assert.doesNotMatch(err.message, /6060|6061|north|south/);
});

test('header values with a double space or a tab are masked in a streamed error event', async (t) => {
  const values = ['team  east 6062', 'team\twest 6063'];
  const base = await server(t, (req, body, res) => sendStreamError(res, `${req.headers['x-one']} / ${req.headers['x-two']}`));
  const err = await adapter(base, { headers: [{ name: 'X-One', value: values[0] }, { name: 'X-Two', value: values[1] }] })
    .complete('text').catch((e) => e);
  assert.match(err.message, /\[redacted\] \/ \[redacted\]/);
  assert.doesNotMatch(err.message, /6062|6063|east|west/);
});

test('a header value echoed with its whitespace already collapsed is masked', async (t) => {
  const base = await server(t, (req, body, res) => sendJson(res, 401,
    { error: { message: `value ${String(req.headers['x-one']).replace(/\s+/g, ' ')}` } }));
  const err = await adapter(base, { headers: [{ name: 'X-One', value: 'team \t  central 6064' }] }).complete('text').catch((e) => e);
  assert.match(err.message, /value \[redacted\]/);
  assert.doesNotMatch(err.message, /6064|central/);
});

test('a header value with quotes and backslashes is masked in its JSON-escaped and plain forms', async (t) => {
  const value = 'say "hi" c:\\path 6065';
  const base = await server(t, (req, body, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    // The value appears both as a decoded string and as escaped text inside the message.
    res.end(`{"error":{"message":${JSON.stringify(`decoded ${req.headers['x-one']} escaped ${JSON.stringify(req.headers['x-one']).slice(1, -1)}`)}}}`);
  });
  const err = await adapter(base, { headers: [{ name: 'X-One', value }] }).complete('text').catch((e) => e);
  assert.match(err.message, /decoded \[redacted\] escaped \[redacted\]/);
  assert.doesNotMatch(err.message, /6065|path|hi/);
});

test('ordinary provider detail is still shown', async (t) => {
  const base = await server(t, (req, body, res) => sendJson(res, 401, { error: { message: 'invalid   model\tedge-1' } }));
  const err = await adapter(base).complete('text').catch((e) => e);
  assert.match(err.message, /HTTP 401/);
  assert.match(err.message, /\(invalid model edge-1\)/);
});

test('a shortened text that ends with the start of a key masks that start', () => {
  const scrub = makeScrubber([KEY]);
  const out = scrub.limit(`${'a'.repeat(20)}${KEY.slice(0, 14)}`, 30);
  assert.equal(out, `${'a'.repeat(20)}[redacted]`);
  assert.equal(scrub.limit('short text', 30), 'short text');
});

// ---------- Paths from the adapter to the app ----------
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

async function app(t, handler) {
  const base = await server(t, handler);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-custom-errors-'));
  const store = new Store(dir, { secretStorage: codec });
  handlers.clear();
  const ipc = loadIpc()(store);
  t.after(() => { ipc.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sent = [];
  const frame = { url: UI_URL };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, send: (ch, d) => sent.push([ch, d]) } };
  const call = (channel, ...args) => handlers.get(channel)(event, ...args);
  const saved = await call('custom:save', { name: 'Edge', baseUrl: base, model: 'edge-1', apiKey: KEY, headers: [{ name: 'X-Team', value: HV }] });
  assert.equal(saved.ok, true);
  assert.equal((await call('settings:save', { provider: saved.data.id })).ok, true);
  return { store, sent, call, id: saved.data.id };
}
async function resume(ctx) {
  ctx.store.saveBook({ id: 'edge-book', title: 'Edge', author: 'A', status: 'paused', spec: { request: 'r', research: false, polish: false },
    outline: [{ number: 1, title: 'One', summary: 'First.' }], chapters: [] });
  const out = await ctx.call('book:resume', { id: 'edge-book', jobId: 'edge-job' });
  assert.equal(out.ok, false);
  return out;
}

for (const [mode, handler, shown] of [['plain', plainHandler, /HTTP 401/], ['streamed', streamHandler, /reported an error/]]) {
  test(`${mode} error with the key across the detail limit: IPC error is masked`, async (t) => {
    const out = await resume(await app(t, handler));
    assert.match(out.error, shown);
    assert.match(out.error, /\[redacted\]/);
    assert.doesNotMatch(out.error, MASKED);
  });

  test(`${mode} error with the key across the detail limit: pausedReason is masked`, async (t) => {
    const ctx = await app(t, handler);
    await resume(ctx);
    const reason = ctx.store.getBook('edge-book').pausedReason;
    assert.ok(reason && reason.message, 'pausedReason recorded');
    assert.match(reason.message, shown);
    assert.match(reason.message, /\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(reason), MASKED);
  });

  test(`${mode} error with the key across the detail limit: saved book JSON is masked`, async (t) => {
    const ctx = await app(t, handler);
    await resume(ctx);
    const raw = fs.readFileSync(ctx.store.bookPath('edge-book'), 'utf8');
    assert.match(raw, shown);
    assert.doesNotMatch(raw, MASKED);
  });

  test(`${mode} error with the key across the detail limit: progress events are masked`, async (t) => {
    const ctx = await app(t, handler);
    await resume(ctx);
    const events = ctx.sent.map((e) => JSON.stringify(e));
    assert.ok(events.some((e) => shown.test(e)), 'a progress event carries the provider error');
    for (const e of events) assert.doesNotMatch(e, MASKED);
  });

  test(`${mode} error with the key across the detail limit: test-connection result is masked`, async (t) => {
    const ctx = await app(t, handler);
    const out = await ctx.call('custom:test', ctx.id);
    assert.equal(out.ok, true);
    assert.equal(out.data.ok, false);
    assert.match(out.data.detail, shown);
    assert.match(out.data.detail, /\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(out), MASKED);
  });
}
