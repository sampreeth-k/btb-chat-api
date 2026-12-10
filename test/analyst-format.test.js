'use strict';
const assert = require('assert');
const { formatAnalystAnswer, parseAnalystAnswer } = require('../lib/analyst-format');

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

test('parseAnalystAnswer returns structured sections with labels and refs', () => {
  const p = parseAnalystAnswer('Verdict: Yes, several do.\nFindings:\n- [Reported] Acme uses Orchestrate to route claims, [S1]\n- [Inferred] A and B share a pattern [S1] [S2]\nPatterns:\n- [Inferred] Shared routing, [S1], [S2]\nGaps: No ROI figures.');
  assert.strictEqual(p.verdict, 'Yes, several do.');
  assert.deepStrictEqual(p.findings[0], { label: 'Reported', customer: '', text: 'Acme uses Orchestrate to route claims', refs: ['S1'] });
  assert.deepStrictEqual(p.findings[1].refs, ['S1', 'S2']);
  assert.strictEqual(p.findings[1].text, 'A and B share a pattern');
  assert.deepStrictEqual(p.patterns[0], { label: 'Inferred', customer: '', text: 'Shared routing', refs: ['S1', 'S2'] });
  assert.strictEqual(p.gaps, 'No ROI figures.');
});

test('parseAnalystAnswer keeps a "none supported" Patterns note', () => {
  const p = parseAnalystAnswer('Verdict: No.\nFindings:\n- [Reported] A did X [S1]\nPatterns: none supported by the excerpts\nGaps: None.');
  assert.strictEqual(p.patterns.length, 0);
  assert.strictEqual(p.patternsNote, 'none supported by the excerpts');
});

test('customer is taken from the finding text, not from the cited source', () => {
  const p = parseAnalystAnswer('Verdict: Yes.\nFindings:\n- [Reported] Knockri applies the same idea to hiring [S1]\n- [Inferred] Both Spark Compass and Knockri use flows [S2] [S1]\n- [Reported] An unnamed bank cut costs [S3]',
    ['Claims Connection Group', 'Knockri', 'Spark Compass']);
  assert.strictEqual(p.findings[0].customer, 'Knockri');
  assert.strictEqual(p.findings[1].customer, 'Spark Compass');
  assert.strictEqual(p.findings[2].customer, '');
});

test('parseAnalystAnswer returns null for non-analyst replies', () => {
  assert.strictEqual(parseAnalystAnswer("I don't have enough context in the library to answer that."), null);
  assert.strictEqual(parseAnalystAnswer(''), null);
});

test('leaked CITE_AS prompt wording is stripped from a pattern line', () => {
  const r = parseAnalystAnswer('Verdict:\nV.\n\nFindings:\n- [Reported] Acme uses it [S1]\n\nPatterns:\n- [Inferred] Shared by Acme and Beta, with CITE_AS tokens [S1][S2]\n- [Inferred] Common across all customers, with varying CITE_AS tokens [S1]\n\nGaps:\nNone.', ['Acme','Beta']);
  assert.ok(!/CITE_AS/i.test(r.patterns[0].text + r.patterns[1].text));
  assert.strictEqual(r.patterns[0].text, 'Shared by Acme and Beta');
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
