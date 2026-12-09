'use strict';
// Error replies to the settings window mask saved values of every length.
// Values shorter than 8 characters are masked as whole tokens, the same rule
// used for provider text.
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

const handlers = new Map();
const electron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  dialog: { showSaveDialog: async () => ({ canceled: true }) }, BrowserWindow: { getFocusedWindow: () => null }, shell: {} };
function app(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-ipc-short-'));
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
/** Loopback SMTP server that refuses the login and repeats the password it got. */
function refusingServer(t, echo) {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.write('220 local test ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^(EHLO|HELO)/i.test(line)) sock.write('250-local\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN /i.test(line)) {
          const pass = Buffer.from(line.slice(11), 'base64').toString().split('\0')[2];
          sock.write(`535 5.7.8 credentials rejected for ${echo(pass)}\r\n`);
        } else if (/^QUIT/i.test(line)) { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { t.after(() => server.close()); resolve(server.address().port); }));
}
const verifyWith = async (t, pass, echo) => {
  const { store, call } = app(t);
  const port = await refusingServer(t, echo);
  store.saveSettings({ kindle: { smtp: { host: '127.0.0.1', port, secure: false, user: 'me@example.test', pass } } });
  const reply = await call('kindle:verify');
  assert.equal(reply.ok, false);
  return reply.error;
};

test('a saved password of 1 to 7 characters repeated by the server is masked in the error reply', async (t) => {
  for (const pass of ['Q', 'Q9', 'Q9z', 'Q9zk', 'Q9zk7', 'Q9zk7w', 'Q9zk7wX']) {
    const error = await verifyWith(t, pass, (p) => `${p}.`);
    assert.match(error, /credentials rejected for \[redacted\]\./, `length ${pass.length}: ${error}`);
    assert.equal(new RegExp(`(?<![A-Za-z0-9_])${pass}(?![A-Za-z0-9_])`).test(error), false, `length ${pass.length}: ${error}`);
  }
});

test('8 characters and longer are still masked anywhere in the error reply', async (t) => {
  const pass = 'Q9zk7wXy';
  const error = await verifyWith(t, pass, (p) => `x${p}y`);
  assert.match(error, /credentials rejected for x\[redacted\]y/);
});

test('a short value inside a longer word is left as it is, so ordinary words are not changed', async (t) => {
  const error = await verifyWith(t, 'Q9zk7w', () => 'user-xQ9zk7wy');
  assert.match(error, /credentials rejected for user-xQ9zk7wy/);
  assert.match(error, /535/);
});
