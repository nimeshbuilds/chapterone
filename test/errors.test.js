'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { classifyError, isResumable, describe } = require('../src/main/book/errors');

test('classifies subscription/credit failures', () => {
  assert.strictEqual(classifyError('You have insufficient credit to continue'), 'subscription');
  assert.strictEqual(classifyError('Usage limit reached for your plan'), 'subscription');
});

test('classifies auth failures', () => {
  assert.strictEqual(classifyError('Error: not logged in, please run claude login'), 'auth');
  assert.strictEqual(classifyError('401 Unauthorized'), 'auth');
});

test('classifies rate limits and network', () => {
  assert.strictEqual(classifyError('429 too many requests'), 'rate_limit');
  assert.strictEqual(classifyError('getaddrinfo ENOTFOUND api'), 'network');
});

test('cancellation and unknown', () => {
  assert.strictEqual(classifyError('Generation cancelled'), 'cancelled');
  assert.strictEqual(classifyError('weird kaboom'), 'unknown');
});

test('resumability + descriptions', () => {
  assert.strictEqual(isResumable('subscription'), true);
  assert.strictEqual(isResumable('network'), true);
  assert.strictEqual(isResumable('cancelled'), false);
  assert.match(describe('subscription'), /reactivate|inactive|credit/i);
});

test('the sign-in message names the provider that was writing', () => {
  assert.match(describe('auth', { id: 'claude', label: 'Claude Code CLI' }), /^Claude Code CLI is not signed in/);
  assert.match(describe('auth', { id: 'codex', label: 'Codex CLI' }), /^Codex CLI is not signed in/);
  assert.match(describe('auth', { id: 'grok', label: 'Grok CLI' }), /^Grok CLI is not signed in/);
  const gemini = describe('auth', { id: 'gemini', label: 'Gemini API' });
  assert.match(gemini, /Gemini API key was rejected/);
  assert.doesNotMatch(gemini, /CLI|signed in/);
  const custom = describe('auth', { id: 'custom:123e4567-e89b-42d3-a456-426614174000', label: 'My gateway' });
  assert.match(custom, /^My gateway rejected the API key or headers/);
  assert.match(custom, /Custom providers/);
  assert.doesNotMatch(custom, /CLI|signed in/);
  // Without a provider the original wording is kept.
  assert.match(describe('auth'), /^The CLI is not signed in/);
});

test('the out-of-credit message does not mention a subscription for API-key providers', () => {
  for (const provider of [{ id: 'gemini', label: 'Gemini API' }, { id: 'custom:123e4567-e89b-42d3-a456-426614174000', label: 'My gateway' }]) {
    const text = describe('subscription', provider);
    assert.match(text, /no credit or quota left/);
    assert.doesNotMatch(text, /subscription|plan/i);
  }
  assert.match(describe('subscription', { id: 'claude', label: 'Claude Code CLI' }), /subscription/);
});
