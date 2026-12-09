'use strict';

const REDACTED = '[redacted]';
const MIN_PREFIX = 8;
const DETAIL_LIMIT = 200;
// Values shorter than this are masked as whole tokens only, in provider text
// and in error replies to the window.
const SHORT_BELOW = 8;

/**
 * Returns a function that masks configured secrets in a piece of text: the
 * value itself, its URL-encoded and JSON-escaped forms, the token part of a
 * "Bearer/Basic/Token <value>" header, and a whitespace-collapsed form.
 * Callers mask the full text first and only then normalize or shorten it.
 *
 * Values shorter than SHORT_BELOW characters would also match ordinary words
 * and numbers in the app's own messages ("HTTP 401"), so they are handled
 * apart:
 *   scrub(text)               masks every value; short ones only as whole
 *                             tokens. Use it on text the provider supplied
 *                             and on error replies to the window, where a
 *                             short saved value may also hide a matching word.
 *   scrub.wholeMessage(text)  masks long values only. Use it on a message that
 *                             also holds the app's own words, or on raw JSON.
 *   scrub.limit(text, n)      masks like wholeMessage, then cuts to n
 *                             characters and masks a trailing start of a
 *                             long value.
 */
function makeScrubber(secrets) {
  const longVariants = new Set();
  const shortVariants = new Set();
  const values = [];
  for (const s of secrets) {
    if (typeof s !== 'string' || !s) continue;
    if (s.length >= SHORT_BELOW) values.push(s);
    const forms = [s];
    const scheme = /^\s*(?:bearer|basic|token)\s+(\S.*)$/i.exec(s);
    if (scheme) forms.push(scheme[1].trim());
    for (const form of forms) {
      for (const f of [form, form.replace(/\s+/g, ' ').trim()]) {
        if (!f) continue;
        const into = f.length >= SHORT_BELOW ? longVariants : shortVariants;
        into.add(f);
        into.add(encodeURIComponent(f));
        into.add(JSON.stringify(f).slice(1, -1));
      }
    }
  }
  const byLength = (a, b) => b.length - a.length;
  const longList = [...longVariants].filter(Boolean).sort(byLength);
  const shortList = [...shortVariants].filter(Boolean).sort(byLength)
    .map((v) => new RegExp(`(?<![A-Za-z0-9_])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'g'));
  const wholeMessage = (text) => {
    let out = String(text == null ? '' : text);
    for (const v of longList) out = out.split(v).join(REDACTED);
    return out;
  };
  const scrub = (text) => {
    let out = wholeMessage(text);
    for (const re of shortList) out = out.replace(re, REDACTED);
    return out;
  };
  scrub.wholeMessage = wholeMessage;
  /** Mask, then cut to `limit` chars; a trailing start of a value is masked too. */
  scrub.limit = (text, limit) => {
    let out = wholeMessage(text);
    if (out.length <= limit) return out;
    out = out.slice(0, limit);
    for (const v of values) {
      for (let k = Math.min(v.length - 1, out.length); k >= MIN_PREFIX; k--) {
        if (out.endsWith(v.slice(0, k))) { out = out.slice(0, out.length - k) + REDACTED; break; }
      }
    }
    return out;
  };
  return scrub;
}

/**
 * The provider's own error text, ready to show: the full raw body is masked
 * first, then parsed (`pick` reads the message out of the JSON), masked again,
 * whitespace-normalized, and only then shortened. When the body is not JSON,
 * `rawFallback` uses the masked body itself as the text.
 */
function providerDetail(body, scrub, { pick, rawFallback = false, limit = DETAIL_LIMIT } = {}) {
  const masked = scrub.wholeMessage(body == null ? '' : body);
  let detail = '';
  let parsed;
  let isJson = true;
  try { parsed = JSON.parse(masked); } catch (_) { isJson = false; }
  if (isJson) detail = pick ? pick(parsed) : '';
  else if (rawFallback) detail = masked;
  detail = scrub(String(detail == null ? '' : detail)).replace(/\s+/g, ' ').trim();
  return scrub.limit(detail, limit);
}

module.exports = { makeScrubber, providerDetail, REDACTED, MIN_PREFIX, SHORT_BELOW, DETAIL_LIMIT };
