'use strict';

/**
 * Validation for user-defined OpenAI-compatible providers. The main process is
 * the source of truth: every value is checked here on save and again before a
 * request is sent. The renderer only mirrors these rules for form feedback.
 */

const CUSTOM_PREFIX = 'custom:';
const CUSTOM_ID_RE = /^custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Header names the app manages itself; users cannot set these (case-insensitive). */
const HEADER_DENYLIST = Object.freeze([
  'host', 'content-length', 'transfer-encoding', 'connection', 'cookie',
  'proxy-authorization', 'te', 'upgrade', 'keep-alive',
]);
const DENIED = new Set(HEADER_DENYLIST);

const LIMITS = Object.freeze({
  headerName: 64, headerValue: 4096, headers: 20,
  name: 80, model: 200, apiKey: 4096, baseUrl: 2048,
});

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Control characters other than horizontal tab (CR, LF, NUL, DEL, ...).
const CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/** Scheme, host and port of a URL (default ports normalized), or null. */
function originOf(url) {
  try { return new URL(url).origin; } catch (_) { return null; }
}

function isCustomId(id) {
  return typeof id === 'string' && CUSTOM_ID_RE.test(id);
}

/**
 * Validate and normalize a base URL entered up to and including the API
 * version segment (for example https://api.example.com/v1).
 * @returns {string} normalized URL without a trailing slash
 */
function validateBaseUrl(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Enter the provider base URL.');
  const raw = input.trim();
  if (raw.length > LIMITS.baseUrl) throw new Error('The base URL is too long.');
  if (CONTROL_RE.test(raw) || /\s/.test(raw)) throw new Error('The base URL cannot contain spaces or control characters.');
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Enter a full URL, for example https://api.example.com/v1'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The base URL must start with https://');
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('Use https:// — plain http:// is only allowed for localhost, 127.0.0.1 or [::1].');
  }
  if (url.username || url.password || raw.includes('@')) throw new Error('Put credentials in the API key field, not in the URL.');
  if (url.search || raw.includes('?')) throw new Error('The base URL cannot include a query string.');
  if (url.hash || raw.includes('#')) throw new Error('The base URL cannot include a fragment.');
  const pathname = url.pathname.replace(/\/+$/, '');
  if (/\/(chat\/completions|completions|models)$/i.test(pathname)) {
    throw new Error('Enter the base URL only, up to /v1 — ChapterOne adds /chat/completions itself.');
  }
  return `${url.protocol}//${url.host}${pathname}`;
}

function validateHeaderName(name) {
  if (typeof name !== 'string' || !name) throw new Error('Header name is required.');
  if (name.length > LIMITS.headerName) throw new Error(`Header names are limited to ${LIMITS.headerName} characters.`);
  if (!TOKEN_RE.test(name)) throw new Error(`"${name.slice(0, 40)}" is not a valid header name.`);
  if (DENIED.has(name.toLowerCase())) throw new Error(`The ${name} header is managed by ChapterOne and cannot be set.`);
  return name;
}

function validateHeaderValue(value) {
  if (typeof value !== 'string') throw new Error('Header value must be text.');
  if (value.length > LIMITS.headerValue) throw new Error(`Header values are limited to ${LIMITS.headerValue} characters.`);
  if (CONTROL_RE.test(value)) throw new Error('Header values cannot contain line breaks or control characters.');
  return value;
}

function cleanText(value, label, max) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) throw new Error(`${label} is required.`);
  if (v.length > max) throw new Error(`${label} is limited to ${max} characters.`);
  if (CONTROL_RE.test(v)) throw new Error(`${label} cannot contain control characters.`);
  return v;
}

/**
 * Validate a provider submitted from the form. Blank secrets (API key or a
 * header value) mean "keep the saved value" when editing an existing provider,
 * but only while the base URL keeps the same scheme, host and port. When that
 * address changes, saved values are not carried over: a blank key is saved as
 * no key and a blank saved header is saved with an empty value.
 * @param {object} input      untrusted form data
 * @param {object} [existing] the saved provider with the same id
 * @param {() => string} [newId]
 */
function normalizeCustomProvider(input, existing = null, newId = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid provider.');
  let id;
  if (input.id != null && input.id !== '') {
    if (!isCustomId(input.id)) throw new Error('Invalid provider id.');
    if (!existing || existing.id !== input.id) throw new Error('That provider no longer exists.');
    id = input.id;
  } else {
    if (typeof newId !== 'function') throw new Error('Invalid provider id.');
    id = newId();
  }
  const name = cleanText(input.name, 'Name', LIMITS.name);
  const baseUrl = validateBaseUrl(input.baseUrl);
  const model = cleanText(input.model, 'Model ID', LIMITS.model);
  if (/\s/.test(model)) throw new Error('Model ID cannot contain spaces.');
  const origin = originOf(baseUrl);
  const kept = existing && origin !== null && originOf(existing.baseUrl) === origin ? existing : null;

  if (input.apiKey != null && typeof input.apiKey !== 'string') throw new Error('API key must be text.');
  let apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (apiKey.length > LIMITS.apiKey) throw new Error(`API keys are limited to ${LIMITS.apiKey} characters.`);
  if (CONTROL_RE.test(apiKey) || /\s/.test(apiKey)) throw new Error('API key cannot contain spaces or control characters.');
  if (!apiKey && input.clearApiKey !== true && kept) apiKey = kept.apiKey || '';

  const rawHeaders = input.headers == null ? [] : input.headers;
  if (!Array.isArray(rawHeaders)) throw new Error('Headers must be a list.');
  if (rawHeaders.length > LIMITS.headers) throw new Error(`Up to ${LIMITS.headers} custom headers are allowed.`);
  const seen = new Set();
  const headers = rawHeaders.map((hd) => {
    if (!hd || typeof hd !== 'object') throw new Error('Invalid header.');
    const hName = validateHeaderName(typeof hd.name === 'string' ? hd.name.trim() : hd.name);
    const key = hName.toLowerCase();
    if (seen.has(key)) throw new Error(`The ${hName} header is listed twice.`);
    seen.add(key);
    let value = hd.value == null ? '' : hd.value;
    validateHeaderValue(value);
    value = value.trim();
    if (!value) {
      const prev = kept && (kept.headers || []).find((x) => x.name.toLowerCase() === key);
      const moved = existing && !kept && (existing.headers || []).some((x) => x.name.toLowerCase() === key);
      // After an address change a saved value is not carried over: the header
      // is kept with an empty value until a new one is entered.
      if (moved) value = '';
      else if (prev && prev.value) value = prev.value;
      else throw new Error(`Enter a value for the ${hName} header.`);
    }
    return { name: hName, value };
  });
  return { id, name, baseUrl, model, apiKey, headers };
}

/** The only shape of a custom provider the renderer ever receives. */
function redactCustomProvider(p) {
  return {
    id: p.id, name: p.name, baseUrl: p.baseUrl, model: p.model,
    hasKey: !!p.apiKey,
    headers: (p.headers || []).map((hd) => ({ name: hd.name, hasValue: !!hd.value })),
  };
}

/** Every secret value of a provider (API key and header values), for masking. */
function secretValuesOf(p) {
  if (!p) return [];
  return [p.apiKey, ...(p.headers || []).map((hd) => hd && hd.value)]
    .filter((v) => typeof v === 'string' && v.length > 0);
}

module.exports = {
  CUSTOM_PREFIX, HEADER_DENYLIST, LIMITS,
  isCustomId, validateBaseUrl, validateHeaderName, validateHeaderValue,
  normalizeCustomProvider, redactCustomProvider, secretValuesOf,
};
