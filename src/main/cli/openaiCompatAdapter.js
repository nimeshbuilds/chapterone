'use strict';

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { enforceMinWords } = require('./spawn');
const {
  LIMITS, validateBaseUrl, validateHeaderName, validateHeaderValue, secretValuesOf,
} = require('./customValidation');

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_MODELS_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const TEST_TIMEOUT_MS = 20000;
const REDACTED = '[redacted]';

/** The fixed request used when an endpoint has no model list. No user text. */
function pingRequest(model) {
  return { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false };
}

function isLoopbackAddress(address) {
  const a = String(address || '').toLowerCase();
  if (net.isIPv4(a)) return a.startsWith('127.');
  return a === '::1' || a.startsWith('::ffff:127.');
}

/** DNS lookup for plain-http endpoints: only loopback answers are accepted. */
function loopbackLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    if (!list.length || list.some((entry) => !isLoopbackAddress(entry.address))) {
      const e = new Error(`${hostname} does not resolve to this computer; use https:// for remote endpoints.`);
      e.code = 'ENOTLOOPBACK';
      return callback(e);
    }
    return callback(null, address, family);
  });
}

const DETAIL_LIMIT = 200;
const MIN_PREFIX = 8;

/**
 * Returns a function that masks every configured secret in a piece of text:
 * the value itself, its URL-encoded and JSON-escaped forms, the token part of
 * a "Bearer/Basic/Token <value>" header, and a whitespace-collapsed form.
 * Callers mask the full text first and only then normalize or shorten it.
 */
function makeScrubber(secrets) {
  const variants = new Set();
  const values = [];
  for (const s of secrets) {
    if (typeof s !== 'string' || !s) continue;
    values.push(s);
    const forms = [s];
    const scheme = /^\s*(?:bearer|basic|token)\s+(\S.*)$/i.exec(s);
    if (scheme) forms.push(scheme[1].trim());
    for (const form of forms) {
      for (const f of [form, form.replace(/\s+/g, ' ').trim()]) {
        if (!f) continue;
        variants.add(f);
        variants.add(encodeURIComponent(f));
        variants.add(JSON.stringify(f).slice(1, -1));
      }
    }
  }
  const list = [...variants].filter(Boolean).sort((a, b) => b.length - a.length);
  const scrub = (text) => {
    let out = String(text == null ? '' : text);
    for (const v of list) out = out.split(v).join(REDACTED);
    return out;
  };
  /** Mask, then cut to `limit` chars; a trailing start of a value is masked too. */
  scrub.limit = (text, limit) => {
    let out = scrub(text);
    if (out.length <= limit) return out;
    out = out.slice(0, limit);
    for (const v of values) {
      if (v.length < MIN_PREFIX) continue;
      for (let k = Math.min(v.length - 1, out.length); k >= MIN_PREFIX; k--) {
        if (out.endsWith(v.slice(0, k))) { out = out.slice(0, out.length - k) + REDACTED; break; }
      }
    }
    return out;
  };
  return scrub;
}

/**
 * The provider's own error text: masked on the full raw body, then parsed,
 * masked again, whitespace-normalized, and only then shortened.
 */
function errorDetail(body, scrub = makeScrubber([])) {
  const masked = scrub(body);
  let detail = '';
  try {
    const j = JSON.parse(masked);
    const e = j && j.error;
    detail = typeof e === 'string' ? e : (e && e.message) || (j && j.message) || '';
  } catch (_) { detail = ''; }
  detail = scrub(String(detail)).replace(/\s+/g, ' ').trim();
  return scrub.limit(detail, DETAIL_LIMIT);
}

function describeHttpError(label, status, body, scrub) {
  const detail = errorDetail(body, scrub);
  const suffix = detail ? ` (${detail})` : '';
  if (status === 401 || status === 403) {
    return `${label} rejected the request as unauthorized (HTTP ${status}). Check the API key and headers in Settings.${suffix}`;
  }
  if (status === 404) return `${label} returned not found (HTTP 404). Check the base URL (up to /v1) and the model ID.${suffix}`;
  if (status === 429) return `${label} rate limit reached (HTTP 429).${suffix}`;
  if (status >= 500) return `${label} server error (HTTP ${status}).${suffix}`;
  return `${label} request failed (HTTP ${status}).${suffix}`;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

/**
 * Adapter for a user-configured OpenAI-compatible endpoint
 * (POST {baseUrl}/chat/completions). It is only ever used on its own: a
 * custom provider never joins the automatic fallback chain.
 */
class OpenAICompatAdapter {
  constructor(provider = {}) {
    this.id = provider.id;
    this.label = provider.name || 'Custom provider';
    this.model = provider.model || '';
    this.baseUrl = provider.baseUrl || '';
    this.apiKey = provider.apiKey || '';
    this.headers = Array.isArray(provider.headers) ? provider.headers : [];
    this.isCustom = true;
    this._scrub = makeScrubber(secretValuesOf(provider));
  }

  async detect() {
    return this.baseUrl && this.model ? { found: true, version: 'Custom endpoint' } : { found: false };
  }

  async checkAuth() {
    const r = await this.testConnection();
    return { ok: r.ok, detail: r.detail };
  }

  /** Is `model` listed by the endpoint's model list? null when there is no list. */
  async verifyModel(model) {
    try {
      const ids = await this._listModels();
      if (!ids) return { valid: null, detail: 'This endpoint does not publish a model list.' };
      return ids.includes(model)
        ? { valid: true, detail: 'Listed by this endpoint' }
        : { valid: false, detail: 'Not listed by this endpoint.' };
    } catch (err) {
      return { valid: null, detail: this._clean(err).message };
    }
  }

  /**
   * Test connection: GET {base}/models, else a fixed one-token request.
   * Takes no prompt input, so no manuscript text is ever sent.
   */
  async testConnection() {
    try {
      let ids = null;
      try { ids = await this._listModels(); } catch (err) { if (err && err.name === 'AbortError') throw err; }
      if (ids) {
        const listed = ids.includes(this.model);
        return { ok: true, via: 'models', modelListed: listed,
          detail: listed
            ? `Connected. ${ids.length} models listed, including ${this.model}.`
            : `Connected. ${ids.length} models listed, but "${this.model}" is not one of them. Check the model ID.` };
      }
      await this._call('POST', '/chat/completions', Buffer.from(JSON.stringify(pingRequest(this.model))),
        { timeoutMs: TEST_TIMEOUT_MS });
      return { ok: true, via: 'ping', detail: 'Connected. The endpoint answered a one-token test request.' };
    } catch (err) {
      return { ok: false, detail: this._clean(err).message };
    }
  }

  async complete(prompt, opts = {}) {
    try {
      const messages = [];
      if (opts.system) messages.push({ role: 'system', content: String(opts.system) });
      messages.push({ role: 'user', content: String(prompt) });
      // opts.research is not supported: custom endpoints get no web tools.
      const payload = Buffer.from(JSON.stringify({ model: this.model, messages, stream: true }));
      const r = await this._call('POST', '/chat/completions', payload, {
        signal: opts.signal, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS, onDelta: opts.onStdout,
      });
      let out;
      if (r.streamed) {
        out = r.text;
      } else {
        let j;
        try { j = JSON.parse(r.body); } catch (_) { throw new Error(`${this.label} returned a response that is not OpenAI-compatible JSON.`); }
        out = contentText(j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
        if (out && opts.onStdout) opts.onStdout(out);
      }
      out = String(out || '').trim();
      if (!out) throw new Error(`${this.label} returned no text.`);
      enforceMinWords(out, opts);
      return out;
    } catch (err) {
      throw this._clean(err);
    }
  }

  async _listModels() {
    const r = await this._call('GET', '/models', null, { timeoutMs: TEST_TIMEOUT_MS, maxBytes: MAX_MODELS_BYTES });
    let j;
    try { j = JSON.parse(r.body); } catch (_) { return null; }
    const list = Array.isArray(j) ? j : j && Array.isArray(j.data) ? j.data : null;
    if (!list) return null;
    return list.map((m) => (typeof m === 'string' ? m : m && m.id)).filter((m) => typeof m === 'string');
  }

  /** Error with every configured secret masked; keeps cancellation recognizable. */
  _clean(err) {
    const e = new Error(this._scrub.limit((err && err.message) || String(err), 600));
    if (err && err.name === 'AbortError') e.name = 'AbortError';
    if (err && typeof err.code === 'string') e.code = err.code;
    return e;
  }

  _requestHeaders(payload) {
    if (this.headers.length > LIMITS.headers) throw new Error(`Up to ${LIMITS.headers} custom headers are allowed.`);
    const custom = this.headers.map((hd) => [validateHeaderName(hd.name), validateHeaderValue(hd.value)]);
    const out = { Accept: 'application/json, text/event-stream', 'User-Agent': 'ChapterOne' };
    if (payload) {
      out['Content-Type'] = 'application/json';
      out['Content-Length'] = payload.length;
    }
    const userAuth = custom.some(([name]) => name.toLowerCase() === 'authorization');
    if (this.apiKey && !userAuth) out.Authorization = `Bearer ${this.apiKey}`;
    for (const [name, value] of custom) out[name] = value;
    return out;
  }

  /** One HTTP exchange. Never follows redirects; caps size and total time. */
  _call(method, suffix, payload, opts = {}) {
    const base = validateBaseUrl(this.baseUrl);
    if (!this.model) throw new Error('Set a model ID for this provider in Settings.');
    const url = new URL(base + suffix);
    const headers = this._requestHeaders(payload);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const maxBytes = opts.maxBytes || MAX_RESPONSE_BYTES;
    const label = this.label;
    const scrub = this._scrub;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };
      const req = transport.request({
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: url.pathname,
        method,
        headers,
        agent: false,
        signal: opts.signal,
        lookup: isHttps ? undefined : loopbackLookup,
      }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          return finish(reject, new Error(`${label} redirected the request (HTTP ${status}). Enter the final base URL in Settings.`));
        }
        const ok = status >= 200 && status < 300;
        const streamed = ok && /text\/event-stream/i.test(String(res.headers['content-type'] || ''));
        const cap = ok ? maxBytes : MAX_ERROR_BYTES;
        res.setEncoding('utf8');
        let size = 0;
        let body = '';
        let pending = '';
        let text = '';
        let streamError = '';
        const readLine = (line) => {
          if (!line.startsWith('data:')) return;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') return;
          let j;
          try { j = JSON.parse(data); } catch (_) { return; }
          if (j && j.error) { streamError = errorDetail(data, scrub) || 'stream error'; return; }
          const choice = j && Array.isArray(j.choices) ? j.choices[0] : null;
          const delta = choice ? contentText((choice.delta && choice.delta.content) || (choice.message && choice.message.content)) : '';
          if (delta) { text += delta; if (opts.onDelta) opts.onDelta(delta); }
        };
        res.on('data', (chunk) => {
          if (settled) return;
          size += Buffer.byteLength(chunk);
          if (size > cap) {
            if (ok) {
              req.destroy();
              return finish(reject, new Error(`${label} response exceeded the ${Math.round(cap / 1048576)} MB limit.`));
            }
            return; // keep only the start of an error body
          }
          if (!streamed) { body += chunk; return; }
          pending += chunk;
          let nl;
          while ((nl = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, nl).trim();
            pending = pending.slice(nl + 1);
            readLine(line);
          }
        });
        res.on('error', (e) => finish(reject, e));
        res.on('close', () => {
          if (!res.complete) finish(reject, new Error(`${label} connection lost mid-response (network). Retrying is safe.`));
        });
        res.on('end', () => {
          if (!ok) return finish(reject, new Error(describeHttpError(label, status, body, scrub)));
          if (streamed) {
            readLine(pending.trim());
            if (streamError && !text) return finish(reject, new Error(`${label} reported an error: ${streamError}`));
            return finish(resolve, { status, streamed: true, text });
          }
          return finish(resolve, { status, streamed: false, body });
        });
      });
      req.on('error', (e) => finish(reject, e));
      timer = setTimeout(() => req.destroy(new Error(`${label} request timed out`)), opts.timeoutMs || DEFAULT_TIMEOUT_MS);
      req.end(payload || undefined);
    });
  }
}

module.exports = { OpenAICompatAdapter, pingRequest, makeScrubber, describeHttpError, isLoopbackAddress, loopbackLookup };
