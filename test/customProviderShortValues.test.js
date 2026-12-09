'use strict';
// Very short keys or header values must not alter the app's own wording, and
// the provider's own text must still be masked.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { OpenAICompatAdapter, makeScrubber } = require('../src/main/cli/openaiCompatAdapter');
const { classifyError } = require('../src/main/book/errors');

const ID = 'custom:123e4567-e89b-42d3-a456-426614174000';
const LONG = 'sk-long-key-0123456789';
const SHORT = ['4', '40', '401', '4010', '5', '50', '500', '5000', '429', 'a', 'as', 'the', 'HTTP', 'error', 'rate'];
const EXPECTED_KIND = { 401: 'auth', 429: 'rate_limit', 500: 'network' };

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
const adapter = (baseUrl, apiKey, headers = []) => new OpenAICompatAdapter({ id: ID, name: 'Mock', baseUrl, model: 'm-1', apiKey, headers });
const reject = (status, message) => (req, body, res) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message } }));
};
const fail = (a) => a.complete('text').then(() => assert.fail('expected an error'), (e) => e);

for (const status of [401, 429, 500]) {
  test(`${status}: the app's own message is unchanged and classified correctly with secrets of 1 to 4 characters`, async (t) => {
    const base = await server(t, reject(status, 'nothing special here'));
    const reference = (await fail(adapter(base, LONG))).message;
    assert.match(reference, new RegExp(`\\(HTTP ${status}\\)`));
    assert.equal(classifyError(reference), EXPECTED_KIND[status]);
    for (const secret of SHORT) {
      const viaKey = (await fail(adapter(base, secret))).message;
      const viaHeader = (await fail(adapter(base, '', [{ name: 'X-Team', value: secret }]))).message;
      for (const message of [viaKey, viaHeader]) {
        assert.equal(message, reference, `secret ${JSON.stringify(secret)}`);
        assert.equal(classifyError(message), EXPECTED_KIND[status], `secret ${JSON.stringify(secret)}`);
      }
    }
  });
}

test('the same secrets of 1 to 4 characters do not change a test-connection result or a streamed error event', async (t) => {
  const base = await server(t, (req, body, res) => {
    if (req.method === 'GET') { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"nope"}}'); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ error: { message: 'nothing special' } })}\n\ndata: [DONE]\n\n`);
  });
  const reference = await fail(adapter(base, LONG));
  const referenceTest = await adapter(base, LONG).testConnection();
  assert.match(reference.message, /Mock reported an error: nothing special/);
  assert.equal(referenceTest.ok, false);
  for (const secret of SHORT) {
    const err = await fail(adapter(base, secret, [{ name: 'X-Team', value: secret }]));
    assert.equal(err.message, reference.message, `secret ${JSON.stringify(secret)}`);
    const tc = await adapter(base, secret).testConnection();
    assert.deepEqual(tc, referenceTest, `secret ${JSON.stringify(secret)}`);
  }
});

test('short secrets echoed by the provider are masked as whole tokens', async (t) => {
  const base = await server(t, reject(401, 'key 7 or 77 or 777 or 7777 was sent; code 17 and 7a are fine'));
  const err = await fail(adapter(base, '7', [{ name: 'X-A', value: '77' }, { name: 'X-B', value: '777' }, { name: 'X-C', value: '7777' }]));
  assert.match(err.message, /\(HTTP 401\)/);
  assert.match(err.message, /\(key \[redacted\] or \[redacted\] or \[redacted\] or \[redacted\] was sent; code 17 and 7a are fine\)$/);
  assert.equal(classifyError(err.message), 'auth');
});

test('short secrets echoed in a streamed error event are masked as whole tokens', async (t) => {
  const base = await server(t, (req, body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ error: { message: 'bad zq or zqzq' } })}\n\ndata: [DONE]\n\n`);
  });
  const err = await fail(adapter(base, 'zq'));
  assert.match(err.message, /^Mock reported an error: bad \[redacted\] or zqzq$/);
});

test('secrets of 8 or more characters are still masked wherever they appear', async (t) => {
  const key = 'abcd1234';
  const base = await server(t, reject(401, `glued xx${key}yy and ${key}.`));
  const err = await fail(adapter(base, key));
  assert.match(err.message, /\(glued xx\[redacted\]yy and \[redacted\]\.\)$/);
  assert.match(err.message, /HTTP 401/);
});

test('the scrubber masks short values only as whole tokens and long values anywhere', () => {
  const scrub = makeScrubber(['ab', 'longsecret1']);
  assert.equal(scrub('ab abc xab ab. longsecret1 xlongsecret1x'), '[redacted] abc xab [redacted]. [redacted] x[redacted]x');
  assert.equal(scrub.wholeMessage('ab abc longsecret1'), 'ab abc [redacted]');
  assert.equal(makeScrubber(['x'])('x xx x_ -x-'), '[redacted] xx x_ -[redacted]-');
});
