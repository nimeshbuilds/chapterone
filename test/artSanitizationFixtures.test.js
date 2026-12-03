'use strict';
// AI-art sanitization fixtures: CDATA-wrapped markup must not appear in
// rendered output, and SVG animation elements must not change link targets
// or introduce javascript: URLs. Permitted markup must still render.
const { test } = require('node:test');
const assert = require('node:assert');
const { sanitizeHtml, sanitizeSvg } = require('../src/main/book/aiArt');

test('AI-art sanitization fixture: CDATA-wrapped markup does not appear in rendered output', () => {
  const normal = '<div class="art"><p>Hello <em>world</em></p>'
    + '<svg viewBox="0 0 4 4"><rect width="4" height="4" fill="#39f"/></svg></div>';
  const normalOut = sanitizeHtml(normal);
  assert.match(normalOut, /Hello <em>world<\/em>/);
  assert.match(normalOut, /fill="#39f"/);
  assert.match(normalOut, /<svg/);

  // Synthetic CDATA wrapper around a discarded region. The distinctive
  // inner paragraph must not survive into the sanitized HTML.
  const wrapped = '<div><p>Hello</p><![CDATA[ x > <noscript>]]><p>WRAPPED_BLOCK</p></noscript>'
    + '<svg viewBox="0 0 4 4"><rect width="4" height="4"/></svg></div>';
  const clean = sanitizeHtml(wrapped);
  assert.ok(clean);
  assert.doesNotMatch(clean, /WRAPPED_BLOCK/);
  assert.doesNotMatch(clean, /<!\[CDATA\[/i);
  assert.match(clean, /<p>Hello<\/p>/);
  assert.match(clean, /<svg/);
  assert.match(clean, /<rect/);
});

// Regression guard: ChapterOne's art allowlist already drops animation
// elements (including namespace-prefixed names) on 20732d60, so this
// fixture passes before the library pin. It locks that behaviour so a
// later allowlist or library change cannot reintroduce animation
// elements or javascript: URLs into sanitized art.
test('AI-art sanitization fixture: SVG animation elements do not change rendered link targets', () => {
  const dirty = '<svg viewBox="0 0 10 10"><a href="#safe">'
    + '<svg:animate attributeName="href" values="#safe;javascript:alert(1)" dur=".01s" fill="freeze"/>'
    + '<svg:set attributeName="href" to="javascript:alert(1)"/>'
    + '<text>Click</text></a><rect width="5" height="5"/></svg>';
  for (const clean of [sanitizeHtml(dirty), sanitizeSvg(dirty)]) {
    assert.ok(clean);
    assert.doesNotMatch(clean, /javascript:/i);
    assert.doesNotMatch(clean, /<animate/i);
    assert.doesNotMatch(clean, /<set[\s>/]/i);
    assert.doesNotMatch(clean, /svg:animate|svg:set/i);
    assert.match(clean, /<text>Click<\/text>/);
    assert.match(clean, /<rect width="5" height="5"/);
  }
});
