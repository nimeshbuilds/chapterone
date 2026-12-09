'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { OpenAICompatAdapter, pingRequest, makeScrubber, isLoopbackAddress } = require('../src/main/cli/openaiCompatAdapter');

const KEY = 'sk-adapter-key-5551';
const HV = 'header-value-5552';

/** Local OpenAI-compatible endpoint; `route(req, body, res)` decides the reply. */
async function server(t, route) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { requests.push({ method: req.method, url: req.url, headers: req.headers, body }); route(req, body, res); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  return { base: `http://127.0.0.1:${srv.address().port}/v1`, requests };
}
function adapter(base, extra = {}) {
  return new OpenAICompatAdapter({ id: 'custom:123e4567-e89b-42d3-a456-426614174000', name: 'Lab', baseUrl: base, model: 'lab-1',
    apiKey: KEY, headers: [{ name: 'X-Team', value: HV }], ...extra });
}
const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const reply = (text) => ({ choices: [{ message: { role: 'assistant', content: text } }] });

test('POST /chat/completions body+auth header+custom headers', async (t) => {
  const s = await server(t, (req, body, res) => json(res, 200, reply('Hello there')));
  const out = await adapter(s.base).complete('Write a line', { system: 'Be brief', research: true });
  assert.equal(out, 'Hello there');
  const r = s.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, '/v1/chat/completions');
  assert.equal(r.headers.authorization, `Bearer ${KEY}`);
  assert.equal(r.headers['x-team'], HV);
  assert.equal(r.headers['content-type'], 'application/json');
  const body = JSON.parse(r.body);
  assert.deepEqual(body, { model: 'lab-1', stream: true,
    messages: [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'Write a line' }] });
  assert.equal('tools' in body, false);
});

test('user Authorization header replaces the bearer key', async (t) => {
  const s = await server(t, (req, body, res) => json(res, 200, reply('ok')));
  await adapter(s.base, { headers: [{ name: 'authorization', value: 'Token user-auth' }] }).complete('x');
  assert.equal(s.requests[0].headers.authorization, 'Token user-auth');
  await adapter(s.base, { apiKey: '', headers: [] }).complete('x');
  assert.equal(s.requests[1].headers.authorization, undefined);
});

test('SSE and JSON responses', async (t) => {
  const s = await server(t, (req, body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const piece of ['Once ', 'upon ', 'a time']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    res.write(': keep-alive\n\n');
    res.end('data: [DONE]\n\n');
  });
  const deltas = [];
  assert.equal(await adapter(s.base).complete('x', { onStdout: (d) => deltas.push(d) }), 'Once upon a time');
  assert.deepEqual(deltas, ['Once ', 'upon ', 'a time']);
  const j = await server(t, (req, body, res) => json(res, 200, { choices: [{ message: { content: [{ type: 'text', text: 'Parts ' }, { type: 'text', text: 'joined' }] } }] }));
  assert.equal(await adapter(j.base).complete('x'), 'Parts joined');
  const bad = await server(t, (req, body, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>'); });
  await assert.rejects(adapter(bad.base).complete('x'), /not OpenAI-compatible/);
  const empty = await server(t, (req, body, res) => json(res, 200, reply('')));
  await assert.rejects(adapter(empty.base).complete('x'), /no text/);
  const short = await server(t, (req, body, res) => json(res, 200, reply('two words')));
  await assert.rejects(adapter(short.base).complete('x', { minWords: 50 }), /only 2 words/);
});

for (const status of [401, 429, 500]) {
  test(`${status} mapped and key never echoed in errors`, async (t) => {
    const s = await server(t, (req, body, res) => json(res, status, { error: { message: `bad key ${KEY} header ${HV} auth ${req.headers.authorization} enc ${encodeURIComponent(HV)}` } }));
    const err = await adapter(s.base).complete('x').catch((e) => e);
    assert.ok(err instanceof Error);
    assert.match(err.message, new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(err.message, new RegExp(`${KEY}|${HV}|5551|5552`));
    assert.match(err.message, /\[redacted\]/);
    const kind = require('../src/main/book/errors').classifyError(err.message);
    assert.equal(kind, { 401: 'auth', 429: 'rate_limit', 500: 'network' }[status]);
    const test = await adapter(s.base).testConnection();
    assert.equal(test.ok, false);
    assert.doesNotMatch(test.detail, new RegExp(`${KEY}|${HV}`));
  });
}

test('non-JSON error bodies are not copied into messages', async (t) => {
  const s = await server(t, (req, body, res) => { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end(`upstream said ${KEY}`); });
  const err = await adapter(s.base).complete('x').catch((e) => e);
  assert.match(err.message, /HTTP 502/);
  assert.doesNotMatch(err.message, /upstream said|sk-adapter/);
});

test('redirect not followed', async (t) => {
  let hits = 0;
  const target = await server(t, (req, body, res) => { hits++; json(res, 200, reply('should not reach')); });
  const s = await server(t, (req, body, res) => { res.writeHead(307, { Location: `${target.base}/chat/completions` }); res.end(); });
  await assert.rejects(adapter(s.base).complete('x'), /redirected the request \(HTTP 307\)/);
  assert.equal(hits, 0);
});

test('test connection sends no manuscript text', async (t) => {
  const s = await server(t, (req, body, res) => (req.url === '/v1/models' ? json(res, 200, { data: [{ id: 'lab-1' }, { id: 'lab-2' }] }) : json(res, 500, {})));
  assert.equal(adapter(s.base).testConnection.length, 0);
  const r = await adapter(s.base).testConnection('SECRET MANUSCRIPT CHAPTER');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'models');
  assert.equal(r.modelListed, true);
  assert.deepEqual(s.requests.map((q) => [q.method, q.url, q.body]), [['GET', '/v1/models', '']]);
  assert.equal(s.requests[0].headers.authorization, `Bearer ${KEY}`);
  const unlisted = await adapter(s.base, { model: 'other' }).testConnection();
  assert.equal(unlisted.ok, true);
  assert.equal(unlisted.modelListed, false);
  assert.equal((await adapter(s.base).verifyModel('lab-2')).valid, true);
  assert.equal((await adapter(s.base).verifyModel('nope')).valid, false);
});

test('/models then ping fallback', async (t) => {
  const s = await server(t, (req, body, res) => (req.url === '/v1/models' ? json(res, 404, { error: 'no list' }) : json(res, 200, reply('p'))));
  const r = await adapter(s.base).testConnection();
  assert.equal(r.ok, true);
  assert.equal(r.via, 'ping');
  assert.deepEqual(s.requests.map((q) => [q.method, q.url]), [['GET', '/v1/models'], ['POST', '/v1/chat/completions']]);
  assert.deepEqual(JSON.parse(s.requests[1].body), pingRequest('lab-1'));
  assert.deepEqual(pingRequest('lab-1'), { model: 'lab-1', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false });
  assert.equal((await adapter(s.base).verifyModel('x')).valid, null);
});

test('abort/timeout', async (t) => {
  const s = await server(t, () => { /* never answers */ });
  const controller = new AbortController();
  const pending = adapter(s.base).complete('x', { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const err = await pending.catch((e) => e);
  assert.equal(require('../src/main/book/errors').classifyError(err.message), 'cancelled');
  const timed = await adapter(s.base).complete('x', { timeoutMs: 80 }).catch((e) => e);
  assert.match(timed.message, /timed out/);
  assert.equal(require('../src/main/book/errors').classifyError(timed.message), 'network');
});

test('size cap', async (t) => {
  const s = await server(t, (req, body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const chunk = 'x'.repeat(1024 * 1024);
    let n = 0;
    const write = () => { while (n < 10) { n++; if (!res.write(chunk)) return res.once('drain', write); } res.end(); };
    res.on('error', () => {});
    write();
  });
  await assert.rejects(adapter(s.base).complete('x'), /exceeded the 8 MB limit/);
});

test('request-time validation and loopback rules', async () => {
  await assert.rejects(adapter('http://example.com/v1').complete('x'), /https/);
  await assert.rejects(adapter('https://a.example/v1', { headers: [{ name: 'Host', value: 'x' }] }).complete('x'), /managed by ChapterOne/);
  await assert.rejects(adapter('https://a.example/v1', { headers: [{ name: 'X-A', value: 'a\r\nb' }] }).complete('x'), /control/);
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('10.0.0.1'), false);
  assert.equal(isLoopbackAddress('::ffff:10.0.0.1'), false);
  const scrub = makeScrubber(['Bearer tok-1', 'a"b']);
  assert.equal(scrub('x Bearer tok-1 y tok-1 z a\\"b'), 'x [redacted] y [redacted] z [redacted]');
});

test('plain http to localhost only accepts loopback resolutions', async (t) => {
  const { loopbackLookup } = require('../src/main/cli/openaiCompatAdapter');
  const s = await server(t, (req, body, res) => json(res, 200, reply('local ok')));
  const port = new URL(s.base).port;
  assert.equal(await adapter(`http://localhost:${port}/v1`).complete('x'), 'local ok');
  const dns = require('node:dns');
  const original = dns.lookup;
  t.after(() => { dns.lookup = original; });
  dns.lookup = (host, opts, cb) => cb(null, [{ address: '203.0.113.7', family: 4 }]);
  const err = await new Promise((resolve) => loopbackLookup('localhost', { all: true }, (e) => resolve(e)));
  assert.equal(err.code, 'ENOTLOOPBACK');
  dns.lookup = (host, opts, cb) => cb(null, '127.0.0.1', 4);
  const ok = await new Promise((resolve) => loopbackLookup('localhost', {}, (e, a) => resolve([e, a])));
  assert.deepEqual(ok, [null, '127.0.0.1']);
  dns.lookup = (host, opts, cb) => cb(null, '198.51.100.2', 4);
  await assert.rejects(adapter(`http://localhost:${port}/v1`).complete('x'), /does not resolve to this computer/);
});
