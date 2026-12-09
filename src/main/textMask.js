'use strict';

const REDACTED = '[redacted]';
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


module.exports = { makeScrubber, REDACTED, MIN_PREFIX };
