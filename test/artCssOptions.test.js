'use strict';
// Art CSS parse options hardening: style text from generated art is parsed only
// as CSS. Directive-style comments inside it must not make the parser build any
// auxiliary metadata or read other files; normal declarations must be unaffected.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Count constructions before postcss loads, because postcss captures the
// constructor when its modules are first required.
const helper = require('source-map-js');
const Original = helper.SourceMapConsumer;
let constructed = 0;
helper.SourceMapConsumer = function countingCtor(...args) {
  constructed += 1;
  return new Original(...args);
};
const { sanitizeHtml } = require('../src/main/book/aiArt');

const META = Buffer.from(JSON.stringify({ version: 3, sources: ['x.css'], names: [], mappings: 'AAAA' })).toString('base64');
const DIRECTIVE = (target) => `/*# sourceMappingURL=${target} */`;
const art = (css) => `<div class="art"><style>${css}</style><svg viewBox="0 0 4 4"><rect width="4" height="4"/></svg></div>`;
const NORMAL_CSS = '.art{color:#123;background:linear-gradient(red,blue);width:10px}.b{opacity:.5;@import url(x.css)}';
const NORMAL_OUT = '<style>.art{color:#123;background:linear-gradient(red,blue);width:10px}.b{opacity:.5}</style>'
  + '<div class="art"><svg viewBox="0 0 4 4"><rect width="4" height="4"></rect></svg></div>';

test('art CSS sanitization output is unchanged for normal CSS', () => {
  constructed = 0;
  assert.strictEqual(sanitizeHtml(art(NORMAL_CSS)), NORMAL_OUT);
  assert.strictEqual(sanitizeHtml('<div style="color:red;position:absolute;behavior:x">t</div>'),
    '<div style="color:red;position:absolute">t</div>');
  assert.strictEqual(constructed, 0);
});

test('art CSS sanitization fixture: embedded inline directive comment builds no parse metadata', () => {
  constructed = 0;
  const out = sanitizeHtml(art(`${NORMAL_CSS}\n${DIRECTIVE(`data:application/json;base64,${META}`)}`));
  assert.strictEqual(constructed, 0);
  // The comment itself is still dropped and the kept CSS matches the plain case.
  assert.strictEqual(out.replace(/\n/g, ''), NORMAL_OUT);
});

test('art CSS sanitization fixture: embedded file directive comment reads no local file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chapterone-art-css-'));
  try {
    const target = path.join(dir, 'aux.json');
    fs.writeFileSync(target, Buffer.from(META, 'base64'));
    constructed = 0;
    const out = sanitizeHtml(art(`${NORMAL_CSS}\n${DIRECTIVE(target)}`));
    assert.strictEqual(constructed, 0);
    assert.strictEqual(out.replace(/\n/g, ''), NORMAL_OUT);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
