'use strict';
// Provider error text from the Gemini, image and narration services is masked
// before it is normalized or shortened, and saved keys are masked on every
// channel's error reply.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { GeminiAdapter } = require('../src/main/cli/geminiAdapter');
const nanoBanana = require('../src/main/book/nanoBanana');
const elevenlabs = require('../src/main/book/elevenlabs');
const { Store } = require('../src/main/store');
const { UI_URL } = require('../src/main/security');

const KEY = 'AIzaSyKeyForErrorTextTests-0123456789';
const PART = /AIzaSy|KeyForError|0123456789/;

// The key starts 12 characters before the 200-character limit.
const pad = (n) => 'x'.repeat(n);
const straddling = () => `${pad(200 - 12)}${KEY} and more text`;

function mockHttps(t, status, body) {
  t.mock.method(https, 'request', (options, callback) => {
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => {
      const res = new EventEmitter();
      res.statusCode = status;
      callback(res);
      res.emit('data', Buffer.from(body));
      res.emit('end');
      req.emit('close');
    });
    return req;
  });
}
const json = (message) => JSON.stringify({ error: { message } });

for (const [shape, body] of [['a JSON body', () => json(straddling())], ['a plain text body', () => straddling()]]) {
  test(`Gemini error text is masked when the key sits across the 200-character limit in ${shape}`, async (t) => {
    mockHttps(t, 500, body());
    const r = await new GeminiAdapter({ apiKey: KEY }).checkAuth();
    assert.equal(r.ok, false);
    assert.match(r.detail, /Gemini API error \(HTTP 500\)/);
    assert.match(r.detail, /\[redacted\]/);
    assert.doesNotMatch(r.detail, PART);
  });

  test(`image error text is masked when the key sits across the 200-character limit in ${shape}`, async (t) => {
    mockHttps(t, 400, body());
    const err = await nanoBanana.verifyKey(KEY, 'gemini-3.1-flash-image').catch((e) => e);
    assert.match(err.message, /Nano Banana rejected the request \(400\)/);
    assert.match(err.message, /\[redacted\]/);
    assert.doesNotMatch(err.message, PART);
  });

  test(`narration error text is masked when the key sits across the 200-character limit in ${shape}`, async (t) => {
    mockHttps(t, 500, shape === 'a JSON body' ? JSON.stringify({ detail: { message: straddling() } }) : straddling());
    const err = await elevenlabs.verifyKey(KEY).catch((e) => e);
    assert.match(err.message, /ElevenLabs error 500/);
    assert.match(err.message, /\[redacted\]/);
    assert.doesNotMatch(err.message, PART);
  });
}

test('error text is shown whole when it holds no key', async (t) => {
  mockHttps(t, 500, json('upstream   unavailable\tright now'));
  const r = await new GeminiAdapter({ apiKey: KEY }).checkAuth();
  assert.equal(r.detail, 'Gemini API error (HTTP 500): upstream unavailable right now');
});

test('error text is shortened to 200 characters after masking', async (t) => {
  mockHttps(t, 500, json('y'.repeat(500)));
  const r = await new GeminiAdapter({ apiKey: KEY }).checkAuth();
  assert.equal(r.detail, `Gemini API error (HTTP 500): ${'y'.repeat(200)}`);
});

// ---------- Error replies on every channel ----------
const handlers = new Map();
const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
function loadIpc(stubs) {
  const originalLoad = Module._load;
  try {
    Module._load = function (name, parent, isMain) {
      if (name === 'electron') return electron;
      for (const [suffix, stub] of Object.entries(stubs)) if (name.endsWith(suffix)) return stub;
      return originalLoad.call(this, name, parent, isMain);
    };
    delete require.cache[require.resolve('../src/main/ipc')];
    return require('../src/main/ipc').registerIpc;
  } finally { Module._load = originalLoad; }
}
const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };

test('an error reply from any channel masks saved keys and passwords', async (t) => {
  const SECRETS = { image: 'img-key-AAAA-1111', voice: 'voice-key-BBBB-2222', mail: 'mail-pass-CCCC-3333' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-error-text-'));
  const store = new Store(dir, { secretStorage: codec });
  store.saveSettings({ images: { geminiApiKey: SECRETS.image }, audio: { elevenApiKey: SECRETS.voice },
    kindle: { smtp: { pass: SECRETS.mail } } });
  handlers.clear();
  const stub = { verifyKey: async () => { throw new Error(`Upstream rejected ${SECRETS.voice}; also saw ${SECRETS.image} and ${SECRETS.mail}. HTTP 401 stays.`); } };
  const ipc = loadIpc({ '/book/elevenlabs': stub })(store);
  t.after(() => { ipc.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const frame = { url: UI_URL };
  const event = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, send: () => {} } };
  const reply = await handlers.get('audio:verify')(event);
  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'Upstream rejected [redacted]; also saw [redacted] and [redacted]. HTTP 401 stays.');
});
