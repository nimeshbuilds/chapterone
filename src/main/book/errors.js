'use strict';

/**
 * Classify a CLI/engine failure so the app can react: pause & offer resume
 * when a subscription lapses, surface auth problems, etc.
 * @param {string} message
 * @returns {'subscription'|'auth'|'rate_limit'|'network'|'cancelled'|'unknown'}
 */
function classifyError(message) {
  const m = String(message || '').toLowerCase();
  if (/cancel|abort/.test(m)) return 'cancelled';
  if (/(credit|quota|insufficient|billing|payment required|subscription|plan limit|usage limit|out of (credit|usage)|upgrade)/.test(m)) {
    return 'subscription';
  }
  if (/(unauthor|authenticat|not logged in|please run .*login|invalid api key|invalid_api_key|forbidden|401|403|expired|invalid token|no credentials)/.test(m)) {
    return 'auth';
  }
  if (/(rate limit|rate_limit|429|overloaded|too many requests)/.test(m)) {
    return 'rate_limit';
  }
  if (/(timed out|timeout|etimedout|enotfound|econnreset|econnrefused|socket hang up|network|getaddrinfo|dns|internal error|internal server|service unavailable|bad gateway|gateway timeout|\b50[0234]\b|try again)/.test(m)) {
    return 'network'; // includes transient server errors — retryable
  }
  return 'unknown';
}

/** A paused book can be resumed for these failure kinds. */
function isResumable(kind) {
  return ['subscription', 'auth', 'rate_limit', 'network', 'unknown'].includes(kind);
}

/** Should a provider failure trigger automatic fallback to the next engine?
 * Everything except an explicit user cancellation is worth trying elsewhere. */
function shouldFallback(kind) {
  return kind !== 'cancelled';
}

/**
 * Human-friendly explanation + suggested action. `provider` ({ id, label })
 * is the engine that was writing, so the advice fits it: a CLI sign-in, a
 * Gemini API key, or a custom endpoint's key and headers.
 */
function describe(kind, provider) {
  const id = provider && provider.id ? String(provider.id) : '';
  const label = (provider && provider.label) || '';
  const isCustom = id.startsWith('custom:');
  const isGemini = id === 'gemini';
  switch (kind) {
    case 'subscription':
      if (isCustom || isGemini) {
        return `${isCustom ? (label || 'The custom endpoint') : 'The Gemini API'} reports that this key has no credit or quota left. Your book is saved — check the account behind the key, then hit Continue.`;
      }
      return 'Your AI subscription appears to be out of credit or inactive. Your book is saved — reactivate your plan and hit Continue.';
    case 'auth':
      if (isCustom) return `${label || 'The custom endpoint'} rejected the API key or headers. Your book is saved — check them in Settings → Custom providers, then hit Continue.`;
      if (isGemini) return 'The Gemini API key was rejected. Your book is saved — check the key in Settings, then hit Continue.';
      if (id) return `${label || 'The CLI'} is not signed in (or the session expired). Sign back into your subscription, then hit Continue.`;
      return 'The CLI is not signed in (or the session expired). Sign back into your subscription, then hit Continue.';
    case 'rate_limit':
      return 'The provider is rate-limiting requests right now. Your progress is saved — wait a moment and hit Continue.';
    case 'network':
      return 'A network problem interrupted writing. Your progress is saved — check your connection and hit Continue.';
    case 'cancelled':
      return 'Generation was cancelled. You can continue from where it stopped.';
    default:
      return 'Writing was interrupted, but your progress is saved. You can continue from where it stopped.';
  }
}

module.exports = { classifyError, isResumable, shouldFallback, describe };
