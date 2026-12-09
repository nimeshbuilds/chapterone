'use strict';
// A saved mail password is only used with the server and account it was saved
// for. Checked through the real IPC handlers against a loopback SMTP server.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Store } = require('../src/main/store');
const { UI_URL } = require('../src/main/security');

const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + Buffer.from(s).toString('hex')),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'hex').toString() };
const PASS = 'mail-pass-destination-0001';
const USER = 'me@example.test';

const handlers = new Map();
const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
function app(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-smtp-dest-'));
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
  return { store, call: (channel, ...args) => handlers.get(channel)(event, ...args) };
}

/** Loopback SMTP server that records every byte and any credentials it is given. */
function mailServer(t) {
  const seen = { raw: '', pass: null, authLines: 0 };
  const server = net.createServer((sock) => {
    let buf = ''; let step = '';
    sock.write('220 local test ESMTP\r\n');
    sock.on('data', (chunk) => {
      seen.raw += chunk.toString('latin1');
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (step === 'user') { step = 'pass'; sock.write('334 UGFzc3dvcmQ6\r\n'); }
        else if (step === 'pass') { seen.pass = Buffer.from(line, 'base64').toString(); step = ''; sock.write('235 ok\r\n'); }
        else if (/^(EHLO|HELO)/i.test(line)) sock.write('250-local\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH PLAIN /i.test(line)) { seen.authLines++; seen.pass = Buffer.from(line.slice(11), 'base64').toString().split('\0')[2]; sock.write('235 ok\r\n'); }
        else if (/^AUTH LOGIN/i.test(line)) { seen.authLines++; step = 'user'; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (/^QUIT/i.test(line)) { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => server.close());
    resolve({ port: server.address().port, seen });
  }));
}
const credentialBytes = (raw) => [PASS, Buffer.from(PASS).toString('base64'), Buffer.from(`\0${USER}\0${PASS}`).toString('base64')]
  .filter((form) => raw.includes(form));
const smtp = (store) => store.getSettings().kindle.smtp;

test('changing the mail server without a new password removes the saved one, and verify sends no password', async (t) => {
  const { store, call } = app(t);
  store.saveSettings({ kindle: { smtp: { host: 'smtp.saved.example', port: 587, secure: false, user: USER, pass: PASS } } });
  const server = await mailServer(t);
  const saved = await call('settings:save', { kindle: { smtp: { host: '127.0.0.1', port: server.port, secure: false, user: USER, pass: '' } } });
  assert.equal(saved.ok, true);
  assert.equal(saved.data.kindle.smtp.passSet, false);
  assert.equal(smtp(store).pass, '');
  await call('kindle:verify');
  assert.equal(server.seen.pass === PASS, false);
  assert.deepEqual(credentialBytes(server.seen.raw), []);
  assert.doesNotMatch(fs.readFileSync(store.settingsPath + '.bak', 'utf8'), new RegExp(Buffer.from(PASS).toString('hex')));
});

for (const [label, change] of [
  ['host', { host: 'smtp.other.example' }], ['host with a different port', { port: 2525 }],
  ['TLS mode', { secure: true }], ['username', { user: 'someone-else@example.test' }],
]) {
  test(`changing the ${label} with a blank, missing or undefined password removes the saved one`, (t) => {
    for (const pass of ['', undefined, '   ']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-smtp-dest-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const store = new Store(dir, { secretStorage: codec });
      store.saveSettings({ kindle: { smtp: { host: 'smtp.saved.example', port: 587, secure: false, user: USER, pass: PASS } } });
      const update = { kindle: { smtp: { ...change } } };
      if (pass !== undefined) update.kindle.smtp.pass = pass;
      assert.equal(store.saveSettings(update).kindle.smtp.pass, '', JSON.stringify(update));
      assert.equal(new Store(dir, { secretStorage: codec }).getSettings().kindle.smtp.pass, '');
    }
  });
}

test('when nothing about the mail server changes, the saved password is kept and used by verify', async (t) => {
  const { store, call } = app(t);
  const server = await mailServer(t);
  store.saveSettings({ kindle: { smtp: { host: '127.0.0.1', port: server.port, secure: false, user: USER, pass: PASS } } });
  // What the Settings screen sends on Save: the same server fields, a blank password, other changes.
  const saved = await call('settings:save', { kindle: { toAddress: 'reader@kindle.example', preferredFormat: 'epub',
    smtp: { host: '127.0.0.1', port: String(server.port), secure: false, user: USER, pass: '' } } });
  assert.equal(saved.data.kindle.smtp.passSet, true);
  assert.equal(smtp(store).pass, PASS);
  const verified = await call('kindle:verify');
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(server.seen.pass, PASS);
});

test('changing the mail server together with a new password stores and uses the new password', async (t) => {
  const { store, call } = app(t);
  store.saveSettings({ kindle: { smtp: { host: 'smtp.saved.example', port: 587, secure: false, user: USER, pass: PASS } } });
  const server = await mailServer(t);
  const fresh = 'mail-pass-new-server-0002';
  await call('settings:save', { kindle: { smtp: { host: '127.0.0.1', port: server.port, secure: false, user: USER, pass: fresh } } });
  assert.equal(smtp(store).pass, fresh);
  assert.equal((await call('kindle:verify')).ok, true);
  assert.equal(server.seen.pass, fresh);
  assert.deepEqual(credentialBytes(server.seen.raw), []);
});
