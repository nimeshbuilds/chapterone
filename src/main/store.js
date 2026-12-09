'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { classifyBook } = require('./book/classify');
const { MODEL_PRESETS, PROVIDER_IDS } = require('./cli/models');
const { isCustomId, normalizeCustomProvider, redactCustomProvider } = require('./cli/customValidation');
const { DEFAULT_IMAGE_MODEL } = require('./book/nanoBanana');
const revisions = require('./book/revisions');

const MAX_CUSTOM_PROVIDERS = 50;

const SECRET_PATHS = [
  ['geminiApiKey'], ['images', 'geminiApiKey'], ['audio', 'elevenApiKey'],
  ['kindle', 'smtp', 'pass'],
];

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Names (never values) safe to print: short, printable, and few. */
function printableNames(names) {
  const shown = names.slice(0, 20).map((n) => String(n).replace(/[^A-Za-z0-9_.:-]/g, '?').slice(0, 60));
  return shown.join(', ') + (names.length > shown.length ? `, and ${names.length - shown.length} more` : '');
}

/**
 * Keep only the settings keys the app defines. `shape` is the default
 * settings (plus legacy keys); a key outside it is dropped and its path is
 * added to `dropped`. Presence flags such as `audio.elevenApiKeySet` and
 * `customProviders` are removed without being reported.
 */
function allowedSettings(update, shape, dropped, prefix = '') {
  const out = {};
  for (const key of Object.keys(update)) {
    const known = Object.prototype.hasOwnProperty.call(shape, key);
    const isFlag = key.endsWith('Set') && Object.prototype.hasOwnProperty.call(shape, key.slice(0, -3));
    if (!known) {
      if (isFlag || (prefix === '' && key === 'customProviders')) continue;
      dropped.push(prefix + key);
      continue;
    }
    const value = update[key];
    if (isPlainObject(shape[key])) {
      if (isPlainObject(value)) out[key] = allowedSettings(value, shape[key], dropped, `${prefix}${key}.`);
      else dropped.push(prefix + key);
    } else if (isPlainObject(value) || Array.isArray(value) !== Array.isArray(shape[key])) {
      if (value === null) out[key] = value; // an explicit null is allowed on any leaf
      else dropped.push(prefix + key);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Where a saved mail password is used: host, port, TLS mode and username, read
 * the same way the mail transport reads them.
 */
function smtpDestination(smtp) {
  const s = isPlainObject(smtp) ? smtp : {};
  const port = Number(s.port) || 587;
  return JSON.stringify([String(s.host == null ? '' : s.host).toLowerCase(), port,
    s.secure != null ? !!s.secure : port === 465, String(s.user == null ? '' : s.user)]);
}

const getPath = (obj, keys) => keys.reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), obj);
function deletePath(obj, keys) {
  const parent = keys.slice(0, -1).reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), obj);
  if (parent && typeof parent === 'object') delete parent[keys[keys.length - 1]];
}
function setPath(obj, keys, value) {
  const parent = keys.slice(0, -1).reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), obj);
  if (parent && typeof parent === 'object') parent[keys[keys.length - 1]] = value;
}

/**
 * Tiny JSON-file persistence for settings and the book library.
 * Avoids native/ESM dependencies so it works everywhere Electron does.
 */
class Store {
  constructor(baseDir, { secretStorage, logger } = {}) {
    this.secretStorage = secretStorage;
    this.logger = logger || console;
    this.baseDir = baseDir;
    this.booksDir = path.join(baseDir, 'books');
    this.exportsDir = path.join(baseDir, 'exports');
    this.imagesDir = path.join(baseDir, 'images');
    this.audioDir = path.join(baseDir, 'audio');
    this.settingsPath = path.join(baseDir, 'settings.json');
    fs.mkdirSync(this.booksDir, { recursive: true });
    fs.mkdirSync(this.exportsDir, { recursive: true });
    fs.mkdirSync(this.imagesDir, { recursive: true });
    fs.mkdirSync(this.audioDir, { recursive: true });
  }

  /**
   * Write JSON atomically: serialize, write + fsync a temp file in the same
   * directory, then rename over the target (atomic on the same filesystem on
   * both macOS and Windows). A crash or power loss mid-write can therefore
   * never truncate a book or settings.json — saveBook runs after EVERY chapter
   * of a multi-hour generation, so this window used to be wide open.
   */
  _writeJsonAtomic(finalPath, obj) {
    const tmp = `${finalPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const data = JSON.stringify(obj, null, 2);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, finalPath);
    } catch (err) {
      if (fd != null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  // ---- settings ----

  defaultSettings() {
    return {
      provider: 'claude', // primary: 'claude' | 'codex' | 'gemini'
      chain: ['claude'], // ordered automated fallback chain
      claudeCommand: 'claude',
      claudeModel: '', // empty => CLI default
      codexCommand: 'codex',
      codexModel: '',
      geminiCommand: 'gemini',
      geminiModel: MODEL_PRESETS.gemini.default,
      grokCommand: 'grok',
      grokModel: MODEL_PRESETS.grok.default,
      forceSubscription: true, // strip API-key env vars; use subscription login
      authorName: '', // if set, books are authored under this name (no invented pen name)
      research: true, // ground content with web search by default
      size: 'medium', // small | medium | large
      imageMode: 'off', // 'off' | 'ai' (CLI-designed SVG art) | 'stock' (Openverse)
      illustrate: false, // legacy flag (mapped to imageMode='stock')
      polish: true, // agentic editor pass for bestseller-grade prose
      // Gemini API key shared by optional image generation and Gemini writing.
      images: {
        provider: 'nano',
        geminiApiKey: '',
        model: DEFAULT_IMAGE_MODEL,
      },
      // ElevenLabs audiobook narration (opt-in, audio-only API key — separate
      // from the CLI subscription and the image key; never used for text).
      audio: {
        elevenApiKey: '',
        model: 'eleven_multilingual_v2',
        voiceId: '',      // default narrator
        voiceIdKids: '',  // narrator used for kids books
      },
      pdfEmailTo: '', // remembered recipient for "Email as PDF"
      kindle: {
        method: 'mail', // 'mail' = hand off to the Mail app (no setup) | 'smtp' = auto-send
        toAddress: '', // <name>@kindle.com
        fromAddress: '',
        smtp: { host: '', port: 587, secure: false, user: '', pass: '' },
        preferredFormat: 'epub', // epub | pdf
      },
    };
  }

  getSettings() {
    // Settings hold the user's API keys and SMTP credentials — never let a
    // corrupt file silently reset them. Try the live file, then the .bak.
    let failure;
    for (const p of [this.settingsPath, this.settingsPath + '.bak']) {
      try {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        // Custom providers stay in the main process; see getCustomProvider().
        if (raw && typeof raw === 'object') delete raw.customProviders;
        const s = deepMerge(this.defaultSettings(), this._secrets(raw, false));
        // Stock photos retired (a small CC pool, rarely relevant for book scenes).
        // Fall back to the always-relevant, free AI vector art instead.
        if (s.imageMode === 'stock') s.imageMode = 'ai';
        if (s.illustrate) s.illustrate = false;
        return s;
      } catch (error) { if (error.code !== 'ENOENT') failure = error; }
    }
    if (failure) throw new Error(`Could not read saved settings. Your files have been preserved: ${failure.message}`);
    return this.defaultSettings();
  }

  /**
   * Settings for the window. Saved keys and passwords are never included: each
   * is replaced by '' and gets a presence flag next to it (`geminiApiKeySet`,
   * `images.geminiApiKeySet`, `audio.elevenApiKeySet`, `kindle.smtp.passSet`).
   */
  redactSettings(settings) {
    const out = structuredClone(settings);
    for (const keys of SECRET_PATHS) {
      const isSet = typeof getPath(out, keys) === 'string' && !!getPath(out, keys);
      setPath(out, keys, '');
      setPath(out, [...keys.slice(0, -1), `${keys[keys.length - 1]}Set`], isSet);
    }
    return out;
  }

  getRendererSettings() { return this.redactSettings(this.getSettings()); }

  saveSettings(partial) {
    const previous = this.getSettings();
    const storedCustom = this._storedCustomProviders();
    // Only settings keys the app defines are accepted; anything else is ignored,
    // and only the names of ignored keys are logged. Custom providers are only
    // written through saveCustomProvider().
    const dropped = [];
    const update = isPlainObject(partial)
      ? allowedSettings(partial, { ...this.defaultSettings(), geminiApiKey: '' }, dropped) : {};
    if (dropped.length) this.logger.warn(`[settings] ignored unknown setting keys: ${printableNames(dropped)}`);
    if (typeof update.provider === 'string' && update.provider.startsWith('custom:')
      && !storedCustom.some((p) => p.id === update.provider)) {
      throw new Error('That custom provider no longer exists. Choose a provider in Settings.');
    }
    // Saved keys and passwords: a blank, missing or undefined value keeps the
    // saved one, a non-empty string replaces it, and an explicit null clears it.
    const cleared = [];
    let keysChanged = false;
    for (const keys of SECRET_PATHS) {
      const value = getPath(update, keys);
      if (value === undefined) { deletePath(update, keys); continue; }
      if (value === null) { cleared.push(keys); deletePath(update, keys); if (getPath(previous, keys)) keysChanged = true; }
      else if (typeof value !== 'string' || !value.trim()) deletePath(update, keys);
      else if (value !== getPath(previous, keys)) keysChanged = true;
    }
    const merged = deepMerge(previous, update);
    for (const keys of cleared) setPath(merged, keys, '');
    // A saved mail password belongs to the server and account it was saved for:
    // changing the host, port, TLS mode or username without typing a new
    // password removes it, so it is never sent to a different server.
    const pass = ['kindle', 'smtp', 'pass'];
    if (getPath(merged, pass) && typeof getPath(update, pass) !== 'string'
      && smtpDestination(getPath(previous, ['kindle', 'smtp'])) !== smtpDestination(getPath(merged, ['kindle', 'smtp']))) {
      setPath(merged, pass, '');
      keysChanged = true;
    }
    // The automatic fallback chain only ever holds built-in providers.
    if (Array.isArray(merged.chain)) merged.chain = merged.chain.filter((id) => PROVIDER_IDS.includes(id));
    const encoded = this._secrets(merged, true);
    // Back up decoded, validated settings: never copy a corrupt primary over a
    // good fallback, and never retain a legacy plaintext credential backup.
    // When a saved key or password is replaced or removed, the backup is written
    // to match, so the old value does not stay in it.
    const backup = keysChanged ? structuredClone(encoded) : this._secrets(previous, true);
    if (storedCustom.length) {
      encoded.customProviders = storedCustom;
      backup.customProviders = storedCustom;
    }
    this._writeJsonAtomic(this.settingsPath + '.bak', backup);
    this._writeJsonAtomic(this.settingsPath, encoded);
    return merged;
  }

  /**
   * Settings plus the decrypted custom provider (the selected one, or
   * `providerId`), for building engines inside the main process.
   */
  getEngineSettings(providerId) {
    const settings = this.getSettings();
    const target = providerId || settings.provider;
    if (isCustomId(target)) {
      const provider = this.getCustomProvider(target);
      settings.customProviders = provider ? [provider] : [];
    }
    return settings;
  }

  // ---- custom OpenAI-compatible providers ----

  /** Stored (encrypted) custom providers from the first readable settings file. */
  _storedCustomProviders() {
    for (const p of [this.settingsPath, this.settingsPath + '.bak']) {
      let raw;
      try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { continue; }
      const list = raw && Array.isArray(raw.customProviders) ? raw.customProviders : [];
      return list.filter((x) => x && isCustomId(x.id));
    }
    return [];
  }

  /** Custom provider secrets are never written without OS-backed encryption. */
  _customCodec() {
    const codec = this.secretStorage;
    if (!codec || !codec.isEncryptionAvailable()
      || codec.getSelectedStorageBackend?.() === 'basic_text') {
      throw new Error('Secure credential storage is unavailable. Unlock the OS credential store before saving a custom provider.');
    }
    return codec;
  }

  _encryptCustom(provider) {
    const codec = this._customCodec();
    const enc = (v) => (v ? { encrypted: codec.encryptString(v).toString('base64') } : '');
    return { ...provider, apiKey: enc(provider.apiKey),
      headers: provider.headers.map((hd) => ({ name: hd.name, value: enc(hd.value) })) };
  }

  _decryptCustom(stored) {
    const dec = (v) => {
      if (v && typeof v === 'object' && v.encrypted) {
        if (!this.secretStorage?.isEncryptionAvailable()) throw new Error('Unlock the OS credential store to read saved keys.');
        return this.secretStorage.decryptString(Buffer.from(v.encrypted, 'base64'));
      }
      return typeof v === 'string' ? v : '';
    };
    return { id: stored.id, name: String(stored.name || ''), baseUrl: String(stored.baseUrl || ''),
      model: String(stored.model || ''), apiKey: dec(stored.apiKey),
      headers: (Array.isArray(stored.headers) ? stored.headers : [])
        .filter((hd) => hd && typeof hd.name === 'string')
        .map((hd) => ({ name: hd.name, value: dec(hd.value) })) };
  }

  /** Redacted list for the renderer: no API key or header values. */
  listCustomProviders() {
    return this._storedCustomProviders().map(redactCustomProvider);
  }

  /** Decrypted provider for use inside the main process only. */
  getCustomProvider(id) {
    if (!isCustomId(id)) return null;
    const stored = this._storedCustomProviders().find((p) => p.id === id);
    return stored ? this._decryptCustom(stored) : null;
  }

  /** Validate, encrypt and save a provider; returns the redacted view. */
  saveCustomProvider(input) {
    const stored = this._storedCustomProviders();
    const id = input && typeof input === 'object' ? input.id : null;
    const existingStored = id ? stored.find((p) => p.id === id) : null;
    const existing = existingStored ? this._decryptCustom(existingStored) : null;
    const provider = normalizeCustomProvider(input, existing, () => 'custom:' + crypto.randomUUID());
    const encoded = this._encryptCustom(provider);
    const next = existingStored ? stored.map((p) => (p.id === provider.id ? encoded : p)) : [...stored, encoded];
    if (next.length > MAX_CUSTOM_PROVIDERS) throw new Error(`Up to ${MAX_CUSTOM_PROVIDERS} custom providers can be saved.`);
    // Saving or editing also writes settings.json.bak to match settings.json,
    // so a replaced key or header value does not stay in the backup.
    this._writeCustomProviders(next, {}, { replaceBackup: true });
    return redactCustomProvider(provider);
  }

  deleteCustomProvider(id) {
    if (!isCustomId(id)) throw new Error('Invalid provider id.');
    const stored = this._storedCustomProviders();
    const next = stored.filter((p) => p.id !== id);
    if (next.length === stored.length) return { deleted: false };
    const settings = this.getSettings();
    const patch = settings.provider === id
      ? { provider: (settings.chain || []).find((p) => PROVIDER_IDS.includes(p)) || 'claude' }
      : {};
    // settings.json.bak is rewritten with the post-delete settings too, so a
    // later fallback read of the backup cannot bring the provider back.
    this._writeCustomProviders(next, patch, { replaceBackup: true });
    return { deleted: true };
  }

  _writeCustomProviders(list, patch = {}, { replaceBackup = false } = {}) {
    const previous = this.getSettings();
    const storedCustom = this._storedCustomProviders();
    const encoded = this._secrets(deepMerge(previous, patch), true);
    if (list.length) encoded.customProviders = list;
    const backup = replaceBackup ? structuredClone(encoded) : this._secrets(previous, true);
    if (!replaceBackup && storedCustom.length) backup.customProviders = storedCustom;
    this._writeJsonAtomic(this.settingsPath + '.bak', backup);
    this._writeJsonAtomic(this.settingsPath, encoded);
  }

  /** Saved built-in credentials (decrypted), for masking text before it leaves the main process. */
  savedSecretValues() {
    try {
      const settings = this.getSettings();
      return SECRET_PATHS.map((keys) => keys.reduce((v, k) => v && v[k], settings))
        .filter((v) => typeof v === 'string' && v);
    } catch (_) { return []; }
  }

  _secrets(settings, encrypt) {
    const result = structuredClone(settings);
    for (const keys of SECRET_PATHS) {
      const parent = keys.slice(0, -1).reduce((v, k) => v && v[k], result);
      const key = keys[keys.length - 1];
      if (!parent || !parent[key]) continue;
      const value = parent[key];
      if (!encrypt && typeof value === 'object' && value.encrypted) {
        if (!this.secretStorage?.isEncryptionAvailable()) throw new Error('Unlock the OS credential store to read saved keys.');
        parent[key] = this.secretStorage.decryptString(Buffer.from(value.encrypted, 'base64'));
      } else if (encrypt && typeof value === 'string') {
        // Never fall back to plaintext: without secure storage, saving a key fails.
        if (!this.secretStorage || !this.secretStorage.isEncryptionAvailable()
          || this.secretStorage.getSelectedStorageBackend?.() === 'basic_text') {
          throw new Error('Secure credential storage is unavailable. Unlock the OS credential store before saving keys.');
        }
        parent[key] = { encrypted: this.secretStorage.encryptString(value).toString('base64') };
      }
    }
    return result;
  }

  /** Upgrade existing plaintext credentials in both files without changing values. */
  migrateSecrets() {
    if (!this.secretStorage) return;
    for (const file of [this.settingsPath, this.settingsPath + '.bak']) {
      if (!fs.existsSync(file)) continue;
      let settings;
      try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (_) { continue; } // getSettings can recover from the other file
      this._writeJsonAtomic(file, this._secrets(this._secrets(settings, false), true));
    }
  }

  // ---- books ----

  bookPath(id) {
    // ids are UUIDs we minted; reject anything else so a compromised renderer
    // can't traverse paths (e.g. id = "../../settings") via the IPC surface.
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw new Error('Invalid book id');
    return path.join(this.booksDir, `${id}.json`);
  }

  saveBook(book) {
    book.updatedAt = new Date().toISOString();
    this._writeJsonAtomic(this.bookPath(book.id), book);
    return book;
  }

  getBook(id) {
    return JSON.parse(fs.readFileSync(this.bookPath(id), 'utf8'));
  }

  updateChapter(id, index, content) {
    const book = this.getBook(id);
    const changed = revisions.updateChapterContent(book, index, content);
    if (changed) this.saveBook(book);
    return { id, index, words: revisions.chapterAt(book, index).words, changed };
  }

  /** Commit new prose and its previous version in the same atomic book write. */
  saveRewrittenChapter(book, index, previous) {
    const changed = revisions.recordChapterRevision(book, index, previous, 'ai-rewrite');
    if (changed) {
      revisions.chapterAt(book, index).words = (book.chapters[index].content.match(/\S+/g) || []).length;
      revisions.recountBook(book);
      this.saveBook(book);
    }
    return { id: book.id, index, words: revisions.chapterAt(book, index).words, changed };
  }

  getChapterRevisions(id, index) {
    return revisions.listChapterRevisions(this.getBook(id), index);
  }

  getChapterRevision(id, index, revisionId) {
    return revisions.getChapterRevision(this.getBook(id), index, revisionId);
  }

  restoreChapterRevision(id, index, revisionId) {
    const book = this.getBook(id);
    const changed = revisions.restoreChapterRevision(book, index, revisionId);
    if (changed) this.saveBook(book);
    return { id, index, words: revisions.chapterAt(book, index).words, changed };
  }

  deleteBook(id) {
    fs.rmSync(this.bookPath(id), { force: true });
    for (const dir of [this.imagesDir, this.audioDir]) {
      fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    }
  }

  /**
   * On startup, recover books that aren't really finished:
   *  - status 'generating' → the writing job died when the app closed.
   *  - status 'complete' but a chapter is a near-empty stub (e.g. the CLI hit a
   *    usage limit and returned only a heading) or chapters are missing.
   * Flip them to 'paused' so the UI offers "Continue" and never claims a
   * half-written book is complete.
   */
  reconcileInterrupted() {
    // A short manual edit (including intentionally clearing a chapter) is not
    // a failed model response. Preserve it and its history across restarts;
    // Manuscript check can flag missing prose without destroying user work.
    const generatedStub = (chapter) => chapter && !Object.hasOwn(chapter, 'revisions')
      && (chapter.words || 0) < 15 && (chapter.content || '').length < 200;
    let files;
    try { files = fs.readdirSync(this.booksDir).filter((f) => f.endsWith('.json')); } catch (_) { return; }
    for (const f of files) {
      try {
        const p = path.join(this.booksDir, f);
        const b = JSON.parse(fs.readFileSync(p, 'utf8'));
        let reason = null;
        if (b.status === 'generating') {
          reason = { kind: 'interrupted', detail: 'Writing was interrupted. Click Continue to finish the book.' };
        } else if (b.status === 'complete') {
          const chs = (b.chapters || []).filter(Boolean);
          const planned = (b.outline || []).length;
          const stub = chs.find(generatedStub);
          if (stub) reason = { kind: 'short-chapter', detail: `Chapter ${stub.number} came back almost empty — click Continue to rewrite it.` };
          else if (planned && chs.length < planned) reason = { kind: 'incomplete', detail: `Only ${chs.length} of ${planned} chapters were written. Click Continue to finish.` };
        }
        if (reason) {
          // Drop trailing stub chapters so resume rewrites them from that point.
          if (Array.isArray(b.chapters)) {
            while (b.chapters.length && generatedStub(b.chapters[b.chapters.length - 1])) {
              b.chapters.pop();
            }
          }
          b.status = 'paused';
          b.pausedReason = { ...reason, message: reason.detail, resumable: true, at: new Date().toISOString() };
          b.words = (b.chapters || []).reduce((n, c) => n + ((c && c.words) || 0), 0);
          b.updatedAt = new Date().toISOString();
          this._writeJsonAtomic(p, b);
        }
      } catch (_) { /* skip corrupt */ }
    }
  }

  /**
   * Wipe EVERY local artifact this app created: all books, all generated images
   * and AI art, all cached/exported audio, all exports, and settings.json (which
   * holds the user's API keys and Kindle/SMTP config). The empty data folders are
   * recreated so the app keeps working as if freshly installed. This does NOT
   * touch anything outside this app's data dir — e.g. cloned voices that live on
   * ElevenLabs' servers, CLI sign-ins, or files the user exported elsewhere.
   * @returns {{books:number, images:number, audio:number, exports:number, settings:boolean}}
   */
  clearAllData() {
    const countFiles = (dir) => { try { return fs.readdirSync(dir).length; } catch (_) { return 0; } };
    const summary = {
      books: countFiles(this.booksDir),
      images: countFiles(this.imagesDir),
      audio: countFiles(this.audioDir),
      exports: countFiles(this.exportsDir),
      settings: fs.existsSync(this.settingsPath),
    };
    for (const dir of [this.booksDir, this.imagesDir, this.audioDir, this.exportsDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    }
    for (const name of fs.readdirSync(this.baseDir)) {
      if (name === 'settings.json' || name === 'settings.json.bak'
        || /^settings\.json\..*\.tmp$/.test(name)) {
        fs.rmSync(path.join(this.baseDir, name), { force: true });
      }
    }
    return summary;
  }

  listBooks() {
    let files;
    try {
      files = fs.readdirSync(this.booksDir).filter((f) => f.endsWith('.json'));
    } catch (_) {
      return [];
    }
    const books = [];
    for (const f of files) {
      try {
        const b = JSON.parse(fs.readFileSync(path.join(this.booksDir, f), 'utf8'));
        books.push({
          id: b.id,
          title: b.title,
          subtitle: b.subtitle,
          author: b.author,
          genre: b.genre,
          status: b.status,
          pausedReason: b.pausedReason || null,
          words: b.words || (b.chapters || []).filter(Boolean).reduce((n, c) => n + (c.words || 0), 0),
          chapters: (b.chapters || []).filter(Boolean).length,
          plannedChapters: (b.outline || []).length,
          cover: coverDataUri(b),
          classification: classifyBook(b), // industry-standard audience/format label
          createdAt: b.createdAt,
          updatedAt: b.updatedAt,
        });
      } catch (_) {
        /* skip corrupt */
      }
    }
    books.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return books;
  }
}

/** Cover as a data URI for library cards: rasterized PNG if present, else SVG. */
function coverDataUri(b) {
  try {
    if (b.coverPng && fs.existsSync(b.coverPng)) {
      return 'data:image/png;base64,' + fs.readFileSync(b.coverPng).toString('base64');
    }
  } catch (_) { /* fall through */ }
  if (b.coverSvg) return 'data:image/svg+xml;base64,' + Buffer.from(b.coverSvg, 'utf8').toString('base64');
  return null;
}

function deepMerge(base, override) {
  if (Array.isArray(override)) return override.slice();
  if (override && typeof override === 'object') {
    const out = { ...base };
    for (const k of Object.keys(override)) {
      if (['__proto__', 'prototype', 'constructor'].includes(k)) continue;
      if (
        override[k] &&
        typeof override[k] === 'object' &&
        !Array.isArray(override[k]) &&
        base &&
        typeof base[k] === 'object'
      ) {
        out[k] = deepMerge(base[k], override[k]);
      } else {
        out[k] = override[k];
      }
    }
    return out;
  }
  return override === undefined ? base : override;
}

module.exports = { Store, deepMerge };
