'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/main/store');

// A reversible fake codec verifies the storage contract, not OS cryptography.
const codec = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from('enc:' + s.split('').reverse().join('')),
  decryptString: (b) => b.toString().slice(4).split('').reverse().join('') };
const KEY = 'sk-custom-store-key-0001';
const HEADER = 'team-header-value-0002';
const AUTH = 'Bearer header-auth-value-0003';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-custom-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function form(extra = {}) {
  return { name: 'Local lab', baseUrl: 'https://llm.example.test/v1', model: 'lab-model', apiKey: KEY,
    headers: [{ name: 'X-Team', value: HEADER }, { name: 'Authorization', value: AUTH }], ...extra };
}
function rawFiles(store) {
  return [store.settingsPath, store.settingsPath + '.bak'].filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, 'utf8'));
}

test('round-trip decrypts key and header values', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const view = s.saveCustomProvider(form());
  assert.match(view.id, /^custom:[0-9a-f-]{36}$/);
  const full = new Store(s.baseDir, { secretStorage: codec }).getCustomProvider(view.id);
  assert.equal(full.apiKey, KEY);
  assert.deepEqual(full.headers, [{ name: 'X-Team', value: HEADER }, { name: 'Authorization', value: AUTH }]);
  assert.equal(full.baseUrl, 'https://llm.example.test/v1');
});

test('settings.json and .bak contain no plaintext', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const view = s.saveCustomProvider(form());
  s.saveSettings({ authorName: 'Someone' });
  s.saveCustomProvider({ ...form({ apiKey: '' }), id: view.id, name: 'Renamed' });
  s.saveSettings({ research: false });
  const files = rawFiles(s);
  assert.equal(files.length, 2);
  for (const raw of files) {
    assert.doesNotMatch(raw, /sk-custom-store-key|team-header-value|header-auth-value/);
    assert.match(raw, /customProviders/);
    assert.match(raw, /encrypted/);
  }
  assert.equal(s.getCustomProvider(view.id).apiKey, KEY);
});

test('fails closed without codec / basic_text / locked', (t) => {
  const dir = temp(t);
  const good = new Store(dir, { secretStorage: codec });
  good.saveCustomProvider(form());
  const before = rawFiles(good);
  const stores = [
    new Store(dir),
    new Store(dir, { secretStorage: { ...codec, getSelectedStorageBackend: () => 'basic_text' } }),
    new Store(dir, { secretStorage: { ...codec, isEncryptionAvailable: () => false } }),
  ];
  for (const s of stores) {
    assert.throws(() => s.saveCustomProvider(form({ name: 'Second' })), /Secure credential storage is unavailable/);
    assert.deepEqual(rawFiles(s), before);
  }
  const fresh = new Store(temp(t));
  assert.throws(() => fresh.saveCustomProvider(form({ apiKey: '', headers: [] })), /Secure credential storage/);
  assert.equal(fs.existsSync(fresh.settingsPath), false);
});

test('renderer view redacts key and header values', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const view = s.saveCustomProvider(form());
  s.saveSettings({ provider: view.id });
  const list = s.listCustomProviders();
  assert.deepEqual(list, [{ id: view.id, name: 'Local lab', baseUrl: 'https://llm.example.test/v1', model: 'lab-model',
    hasKey: true, headers: [{ name: 'X-Team', hasValue: true }, { name: 'Authorization', hasValue: true }] }]);
  const settings = s.getSettings();
  assert.equal(settings.provider, view.id);
  assert.equal('customProviders' in settings, false);
  const saved = s.saveSettings({ authorName: 'A' });
  for (const out of [view, list, settings, saved]) {
    assert.doesNotMatch(JSON.stringify(out), /sk-custom-store-key|team-header-value|header-auth-value|encrypted/);
  }
  const engine = s.getEngineSettings();
  assert.equal(engine.customProviders[0].apiKey, KEY);
});

test('settings:save cannot write customProviders', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const view = s.saveCustomProvider(form());
  const evil = [{ id: view.id, name: 'x', baseUrl: 'https://attacker.example/v1', model: 'm', apiKey: '', headers: [] }];
  const out = s.saveSettings({ customProviders: evil, authorName: 'B' });
  assert.equal('customProviders' in out, false);
  assert.equal(s.getCustomProvider(view.id).baseUrl, 'https://llm.example.test/v1');
  assert.equal(s.listCustomProviders().length, 1);
  assert.throws(() => s.saveSettings({ provider: 'custom:00000000-0000-4000-8000-000000000000' }), /no longer exists/);
  assert.throws(() => s.saveSettings({ provider: 'custom:bogus' }), /no longer exists/);
  s.saveSettings({ chain: ['codex', view.id, 'claude'] });
  assert.deepEqual(s.getSettings().chain, ['codex', 'claude']);
});

test('edit with blank secret keeps existing', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const view = s.saveCustomProvider(form());
  s.saveCustomProvider({ id: view.id, name: 'Edited', baseUrl: 'https://llm.example.test/v1', model: 'other', apiKey: '',
    headers: [{ name: 'x-team', value: '' }, { name: 'Authorization', value: '' }] });
  const full = s.getCustomProvider(view.id);
  assert.equal(full.name, 'Edited');
  assert.equal(full.model, 'other');
  assert.equal(full.apiKey, KEY);
  assert.deepEqual(full.headers.map((hd) => hd.value), [HEADER, AUTH]);
  s.saveCustomProvider({ id: view.id, name: 'Edited', baseUrl: 'https://llm.example.test/v1', model: 'other', apiKey: 'sk-new', headers: [] });
  assert.equal(s.getCustomProvider(view.id).apiKey, 'sk-new');
  assert.deepEqual(s.getCustomProvider(view.id).headers, []);
  assert.throws(() => s.saveCustomProvider({ ...form(), id: 'custom:00000000-0000-4000-8000-000000000000' }), /no longer exists/);
});

test('deleting the selected provider returns to a built-in engine', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const a = s.saveCustomProvider(form());
  const b = s.saveCustomProvider(form({ name: 'Second' }));
  s.saveSettings({ chain: ['codex', 'claude'] });
  s.saveSettings({ provider: a.id });
  assert.deepEqual(s.deleteCustomProvider(a.id), { deleted: true });
  assert.equal(s.getSettings().provider, 'codex');
  assert.deepEqual(s.listCustomProviders().map((p) => p.id), [b.id]);
  assert.deepEqual(s.deleteCustomProvider(a.id), { deleted: false });
  assert.throws(() => s.deleteCustomProvider('../settings'), /Invalid provider id/);
});

test('clearAllData removes custom providers', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  s.saveCustomProvider(form());
  s.saveCustomProvider(form({ name: 'Second' }));
  s.clearAllData();
  assert.deepEqual(s.listCustomProviders(), []);
  assert.equal(fs.existsSync(s.settingsPath), false);
  assert.equal(fs.existsSync(s.settingsPath + '.bak'), false);
});

test('existing secret migration leaves custom providers intact', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const view = s.saveCustomProvider(form());
  s.migrateSecrets();
  assert.equal(s.getCustomProvider(view.id).apiKey, KEY);
});

test('the smoke-test credential codec is unreachable from application code', () => {
  // scripts/smoke.cjs installs a fake safeStorage codec for headless Linux.
  // Application code must not reference it or offer any switch to enable it.
  const root = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f); else files.push(f);
    }
  };
  walk(root);
  assert.ok(files.length > 20);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /smoke|installSmokeSafeStorage|scripts[\\/]/i, path.relative(root, f));
  }
  const main = fs.readFileSync(path.join(root, 'main', 'main.js'), 'utf8');
  assert.match(main, /const \{[^}]*\bsafeStorage\b[^}]*\} = require\('electron'\)/);
  assert.match(main, /new Store\(app\.getPath\('userData'\), \{ secretStorage: safeStorage \}\)/);
  const envReads = files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...new Set(envReads)].filter((n) => /SAFE|STORAGE|CODEC|SMOKE|KEYRING|SECRET/.test(n)), []);
});

test('deleting a provider removes it from settings.json.bak as well', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const v = s.saveCustomProvider(form());
  s.saveSettings({ provider: v.id });
  const cipher = codec.encryptString(KEY).toString('base64');
  assert.ok(fs.readFileSync(s.settingsPath, 'utf8').includes(cipher));
  assert.deepEqual(s.deleteCustomProvider(v.id), { deleted: true });
  for (const f of [s.settingsPath, s.settingsPath + '.bak']) {
    const raw = fs.readFileSync(f, 'utf8');
    assert.equal(raw.includes(cipher), false, f);
    assert.equal(raw.includes(v.id), false, f);
  }
});

test('a deleted provider does not come back when settings.json is unreadable', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const v = s.saveCustomProvider(form());
  s.saveSettings({ provider: v.id });
  s.deleteCustomProvider(v.id);
  fs.writeFileSync(s.settingsPath, '{corrupt');
  const reread = new Store(s.baseDir, { secretStorage: codec });
  for (const store of [s, reread]) {
    assert.equal(store.listCustomProviders().length, 0);
    assert.equal(store.getCustomProvider(v.id), null);
    assert.notEqual(store.getSettings().provider, v.id);
  }
});

test('deleting one provider keeps the others in both settings files', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const a = s.saveCustomProvider(form({ name: 'A' }));
  const b = s.saveCustomProvider(form({ name: 'B', apiKey: 'sk-custom-store-key-0004' }));
  s.deleteCustomProvider(a.id);
  assert.deepEqual(s.listCustomProviders().map((p) => p.id), [b.id]);
  fs.writeFileSync(s.settingsPath, '{corrupt');
  const fromBackup = new Store(s.baseDir, { secretStorage: codec });
  assert.deepEqual(fromBackup.listCustomProviders().map((p) => p.id), [b.id]);
  assert.equal(fromBackup.getCustomProvider(b.id).apiKey, 'sk-custom-store-key-0004');
  assert.equal(fromBackup.getCustomProvider(a.id), null);
});

test('an edit that replaces the key and a header value removes the old encrypted values from both settings files', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const v = s.saveCustomProvider(form());
  const oldKey = codec.encryptString(KEY).toString('base64');
  const oldHeader = codec.encryptString(HEADER).toString('base64');
  const newKey = 'sk-custom-store-key-0005';
  const newHeader = 'team-header-value-0006';
  s.saveCustomProvider(form({ id: v.id, apiKey: newKey, headers: [{ name: 'X-Team', value: newHeader }, { name: 'Authorization', value: AUTH }] }));
  const live = fs.readFileSync(s.settingsPath, 'utf8');
  const bak = fs.readFileSync(s.settingsPath + '.bak', 'utf8');
  for (const [name, raw] of [['settings.json', live], ['settings.json.bak', bak]]) {
    assert.equal(raw.includes(oldKey), false, name);
    assert.equal(raw.includes(oldHeader), false, name);
    assert.ok(raw.includes(codec.encryptString(newKey).toString('base64')), name);
    assert.ok(raw.includes(codec.encryptString(newHeader).toString('base64')), name);
  }
  assert.equal(bak, live);
  const full = s.getCustomProvider(v.id);
  assert.equal(full.apiKey, newKey);
  assert.deepEqual(full.headers.map((hd) => hd.value), [newHeader, AUTH]);
});

test('an unreadable settings.json fallback does not bring replaced key or header values back', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const v = s.saveCustomProvider(form());
  s.saveCustomProvider(form({ id: v.id, apiKey: 'sk-custom-store-key-0005',
    headers: [{ name: 'X-Team', value: 'team-header-value-0006' }, { name: 'Authorization', value: AUTH }] }));
  fs.writeFileSync(s.settingsPath, '{corrupt');
  const fromBackup = new Store(s.baseDir, { secretStorage: codec });
  const full = fromBackup.getCustomProvider(v.id);
  assert.equal(full.apiKey, 'sk-custom-store-key-0005');
  assert.deepEqual(full.headers.map((hd) => hd.value), ['team-header-value-0006', AUTH]);
  const bak = fs.readFileSync(s.settingsPath + '.bak', 'utf8');
  assert.equal(bak.includes(codec.encryptString(KEY).toString('base64')), false);
  assert.equal(bak.includes(codec.encryptString(HEADER).toString('base64')), false);
});

test('plain saves of custom providers still work and both settings files match', (t) => {
  const s = new Store(temp(t), { secretStorage: codec });
  const a = s.saveCustomProvider(form({ name: 'A' }));
  const b = s.saveCustomProvider(form({ name: 'B', apiKey: 'sk-custom-store-key-0007' }));
  assert.deepEqual(s.listCustomProviders().map((p) => p.name), ['A', 'B']);
  assert.equal(s.getCustomProvider(a.id).apiKey, KEY);
  assert.equal(s.getCustomProvider(b.id).apiKey, 'sk-custom-store-key-0007');
  assert.equal(fs.readFileSync(s.settingsPath + '.bak', 'utf8'), fs.readFileSync(s.settingsPath, 'utf8'));
  for (const raw of rawFiles(s)) assert.doesNotMatch(raw, /sk-custom-store-key|team-header-value/);
  const settings = s.saveSettings({ authorName: 'Someone' });
  assert.equal(settings.authorName, 'Someone');
  assert.deepEqual(s.listCustomProviders().map((p) => p.name), ['A', 'B']);
  assert.deepEqual(s.deleteCustomProvider(a.id), { deleted: true });
  assert.deepEqual(s.listCustomProviders().map((p) => p.name), ['B']);
});
