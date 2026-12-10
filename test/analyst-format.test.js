'use strict';
const assert = require('assert');
const { formatAnalystAnswer } = require('../lib/analyst-format');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('heading with inline bullet is split onto separate lines', () => {
  const out = formatAnalystAnswer('Verdict: Yes.\nFindings: - [Reported] A did X [S1]\n- [Reported] B did Y [S2]');
  assert.strictEqual(out, 'Verdict:\nYes.\n\nFindings:\n- [Reported] A did X [S1]\n- [Reported] B did Y [S2]');
});

test('blank line is inserted before every heading, not after the last bullet', () => {
  const out = formatAnalystAnswer('Verdict: Yes.\nFindings:\n- [Reported] A [S1]\nPatterns:\n- [Inferred] P [S1]\nGaps: None.');
  assert.strictEqual(out, 'Verdict:\nYes.\n\nFindings:\n- [Reported] A [S1]\n\nPatterns:\n- [Inferred] P [S1]\n\nGaps:\nNone.');
});

test('bullets glued to the same line are separated', () => {
  const out = formatAnalystAnswer('Findings:\n- [Reported] A [S1] - [Reported] B [S2]');
  assert.strictEqual(out, 'Findings:\n- [Reported] A [S1]\n- [Reported] B [S2]');
});

test('a hyphen inside a sentence is left alone', () => {
  const out = formatAnalystAnswer('Verdict: Cut from 90 - 45 minutes - roughly half.');
  assert.strictEqual(out, 'Verdict:\nCut from 90 - 45 minutes - roughly half.');
});

test('text without headings is returned unchanged apart from trimming', () => {
  assert.strictEqual(formatAnalystAnswer("  I don't have enough context.  "), "I don't have enough context.");
  assert.strictEqual(formatAnalystAnswer(''), '');
  assert.strictEqual(formatAnalystAnswer(null), '');
});

(() => {
  let passed = 0;
  for (const [name, fn] of tests) {
    try { fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); }
  }
  console.log(`${passed}/${tests.length} passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
