'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  HEADER_DENYLIST, isCustomId, validateBaseUrl, validateHeaderName, validateHeaderValue,
  normalizeCustomProvider, redactCustomProvider, secretValuesOf,
} = require('../src/main/cli/customValidation');

const ID = 'custom:123e4567-e89b-42d3-a456-426614174000';
const newId = () => ID;
const base = { name: 'X', baseUrl: 'https://a.example/v1', model: 'm' };

test('https accepted and normalized', () => {
  assert.equal(validateBaseUrl('https://api.example.com/v1'), 'https://api.example.com/v1');
  assert.equal(validateBaseUrl(' https://api.example.com/v1/ '), 'https://api.example.com/v1');
  assert.equal(validateBaseUrl('https://gw.example.com:8443/openai/v1'), 'https://gw.example.com:8443/openai/v1');
});

test('https private hostname accepted', () => {
  assert.equal(validateBaseUrl('https://llm.internal.corp/v1'), 'https://llm.internal.corp/v1');
  assert.equal(validateBaseUrl('https://10.0.0.5/v1'), 'https://10.0.0.5/v1');
});

test('http rejected for remote host', () => {
  for (const url of ['http://api.example.com/v1', 'http://10.0.0.5/v1', 'http://127.0.0.2/v1', 'http://localhost.example.com/v1']) {
    assert.throws(() => validateBaseUrl(url), /https/, url);
  }
});

test('http accepted for localhost/127.0.0.1/[::1]', () => {
  assert.equal(validateBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(validateBaseUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  assert.equal(validateBaseUrl('http://[::1]:8080/v1'), 'http://[::1]:8080/v1');
});

test('rejects userinfo/query/fragment/ftp/file', () => {
  assert.throws(() => validateBaseUrl('https://user:pw@api.example.com/v1'), /credentials/);
  assert.throws(() => validateBaseUrl('https://user@api.example.com/v1'), /credentials/);
  assert.throws(() => validateBaseUrl('https://api.example.com/v1?key=1'), /query/);
  assert.throws(() => validateBaseUrl('https://api.example.com/v1?'), /query/);
  assert.throws(() => validateBaseUrl('https://api.example.com/v1#x'), /fragment/);
  assert.throws(() => validateBaseUrl('ftp://api.example.com/v1'), /https/);
  assert.throws(() => validateBaseUrl('file:///etc/v1'), /https/);
  assert.throws(() => validateBaseUrl('javascript:alert(1)'), /https/);
  assert.throws(() => validateBaseUrl('api.example.com/v1'), /full URL/);
  assert.throws(() => validateBaseUrl(''), /base URL/);
  assert.throws(() => validateBaseUrl('https://api.example.com/v1/chat/completions'), /up to \/v1/);
});

test('header denylist is exactly the nine managed names', () => {
  assert.deepEqual([...HEADER_DENYLIST].sort(), ['connection', 'content-length', 'cookie', 'host', 'keep-alive',
    'proxy-authorization', 'te', 'transfer-encoding', 'upgrade']);
});

const DENIED_CASES = [
  ['Host', 'hOsT'], ['Content-Length', 'content-LENGTH'], ['Transfer-Encoding', 'TRANSFER-encoding'],
  ['Connection', 'cOnNeCtIoN'], ['Cookie', 'COOKIE'], ['Proxy-Authorization', 'proxy-AUTHORIZATION'],
  ['TE', 'tE'], ['Upgrade', 'uPGRADE'], ['Keep-Alive', 'KEEP-alive'],
];
for (const [name, mixed] of DENIED_CASES) {
  test(`header denylist case-insensitive: ${name} / ${mixed}`, () => {
    assert.throws(() => validateHeaderName(name), /managed by ChapterOne/);
    assert.throws(() => validateHeaderName(mixed), /managed by ChapterOne/);
    assert.throws(() => validateHeaderName(name.toLowerCase()), /managed by ChapterOne/);
    assert.throws(() => normalizeCustomProvider({ ...base, headers: [{ name: mixed, value: 'v' }] }, null, newId), /managed by ChapterOne/);
  });
}

test('headers outside the denylist are allowed, including Authorization', () => {
  for (const name of ['Authorization', 'X-Api-Key', 'OpenAI-Organization', 'x-team', 'Hosting', 'Cookies', 'TE-Extra']) {
    assert.equal(validateHeaderName(name), name);
  }
});

test('header name token validation', () => {
  for (const bad of ['', 'Bad Name', 'X:Y', 'X\r\nY', 'Ünï', 'a(b)', 'x/y', 'x"y']) {
    assert.throws(() => validateHeaderName(bad), /header name/i, JSON.stringify(bad));
  }
  assert.throws(() => validateHeaderName(123), /required/);
});

test('header value CRLF injection rejected', () => {
  for (const bad of ['a\r\nX-Evil: 1', 'a\nb', 'a\rb', 'a\u0000b', 'a\u007fb', 'a\u001bb']) {
    assert.throws(() => validateHeaderValue(bad), /control/, JSON.stringify(bad));
  }
  assert.equal(validateHeaderValue('Bearer abc\tdef'), 'Bearer abc\tdef');
});

test('limits', () => {
  assert.throws(() => validateHeaderName('X'.repeat(65)), /64/);
  assert.equal(validateHeaderName('X'.repeat(64)).length, 64);
  assert.throws(() => validateHeaderValue('v'.repeat(4097)), /4096/);
  assert.equal(validateHeaderValue('v'.repeat(4096)).length, 4096);
  const headers = Array.from({ length: 21 }, (_, i) => ({ name: `X-H${i}`, value: 'v' }));
  assert.throws(() => normalizeCustomProvider({ ...base, headers }, null, newId), /20/);
  assert.equal(normalizeCustomProvider({ ...base, headers: headers.slice(0, 20) }, null, newId).headers.length, 20);
  assert.throws(() => validateBaseUrl('https://a.example/' + 'v'.repeat(2100)), /too long/);
  assert.throws(() => normalizeCustomProvider({ ...base, name: 'N'.repeat(81) }, null, newId), /Name/);
});

test('normalize validates fields, rejects duplicates and keeps blank secrets on edit', () => {
  const p = normalizeCustomProvider({ name: ' Lab ', baseUrl: 'https://a.example/v1/', model: 'my-model',
    apiKey: ' key-1 ', headers: [{ name: 'X-Team', value: 'team-secret' }] }, null, newId);
  assert.deepEqual(p, { id: ID, name: 'Lab', baseUrl: 'https://a.example/v1', model: 'my-model', apiKey: 'key-1',
    headers: [{ name: 'X-Team', value: 'team-secret' }] });
  const edited = normalizeCustomProvider({ id: ID, name: 'Lab 2', baseUrl: 'https://a.example/v1', model: 'm2',
    apiKey: '', headers: [{ name: 'x-team', value: '' }] }, p);
  assert.equal(edited.apiKey, 'key-1');
  assert.equal(edited.headers[0].value, 'team-secret');
  assert.equal(normalizeCustomProvider({ ...base, id: ID, clearApiKey: true }, p).apiKey, '');
  assert.throws(() => normalizeCustomProvider({ ...base, headers: [{ name: 'X-A', value: '1' }, { name: 'x-a', value: '2' }] }, null, newId), /twice/);
  assert.throws(() => normalizeCustomProvider({ ...base, headers: [{ name: 'X-New', value: '' }] }, null, newId), /value/);
  assert.throws(() => normalizeCustomProvider({ ...base, id: ID }, null), /no longer exists/);
  assert.throws(() => normalizeCustomProvider({ ...base, id: '../x' }, p), /Invalid provider id/);
  assert.throws(() => normalizeCustomProvider({ ...base, model: 'has space' }, null, newId), /spaces/);
  assert.throws(() => normalizeCustomProvider({ ...base, apiKey: 'a\nb' }, null, newId), /API key/);
  assert.throws(() => normalizeCustomProvider(null), /Invalid provider/);
});

test('redacted view and secret list', () => {
  const p = { id: ID, name: 'Lab', baseUrl: 'https://a.example/v1', model: 'm', apiKey: 'key-1',
    headers: [{ name: 'Authorization', value: 'Bearer hv' }, { name: 'X-Empty', value: '' }] };
  const view = redactCustomProvider(p);
  assert.deepEqual(view, { id: ID, name: 'Lab', baseUrl: 'https://a.example/v1', model: 'm', hasKey: true,
    headers: [{ name: 'Authorization', hasValue: true }, { name: 'X-Empty', hasValue: false }] });
  assert.doesNotMatch(JSON.stringify(view), /key-1|Bearer hv/);
  assert.deepEqual(secretValuesOf(p), ['key-1', 'Bearer hv']);
  assert.equal(isCustomId(ID), true);
  for (const bad of ['claude', 'custom:', 'custom:../x', `${ID}x`, null]) assert.equal(isCustomId(bad), false);
});
