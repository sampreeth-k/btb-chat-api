'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { runDeepAnalyst, renderDeepText, legacyFields, validQuote, parseJsonObject, numbersSupported } = require('../lib/analyst-deep');

const PASSAGE_A = 'An orchestrator agent routes questions to specialist agents built in watsonx Orchestrate. "The orchestrator decides which agent handles the request," said the CTO.';
const PASSAGE_B = 'Claims Connection Group uses Orchestrate to call an external retrieval engine, and a claims adjuster approves every draft.';

test('validQuote keeps only text that appears in the passage', () => {
  assert.strictEqual(validQuote('The orchestrator decides which agent handles the request', PASSAGE_A), 'The orchestrator decides which agent handles the request');
  assert.strictEqual(validQuote('The orchestrator decides which agent handles the request, always', PASSAGE_A), '');
  assert.strictEqual(validQuote('', PASSAGE_A), '');
  assert.strictEqual(validQuote('short', PASSAGE_A), '');
});

test('validQuote accepts an ellipsis only when each part is present', () => {
  assert.ok(validQuote('An orchestrator agent routes questions ... built in watsonx Orchestrate', PASSAGE_A));
  assert.strictEqual(validQuote('An orchestrator agent routes questions ... never in the text at all', PASSAGE_A), '');
});

test('parseJsonObject tolerates prose around the object and rejects junk', () => {
  assert.deepStrictEqual(parseJsonObject('Here: {"a":1} done'), { a: 1 });
  assert.strictEqual(parseJsonObject('no json'), null);
  assert.strictEqual(parseJsonObject('{bad'), null);
});

test('numbersSupported rejects a number absent from the evidence', () => {
  assert.ok(numbersSupported('cut 20% of cost', 'cost fell 20% in 2026'));
  assert.ok(!numbersSupported('cut 35% of cost', 'cost fell 20% in 2026'));
});

function fakeLlm(extractReplies, synthReply) {
  return async (messages) => {
    const sys = messages[0].content;
    if (sys.startsWith('You extract')) {
      const user = messages[1].content;
      const key = Object.keys(extractReplies).find(k => user.includes('Customer: ' + k));
      const r = extractReplies[key];
      if (r instanceof Error) throw r;
      return r;
    }
    if (synthReply instanceof Error) throw synthReply;
    return synthReply;
  };
}

const ITEMS = [
  { storyId: 1, company: 'Alpha', title: 'Alpha story', published: 'Feb 6, 2026', passage: PASSAGE_A },
  { storyId: 2, company: 'Beta', title: 'Beta story', published: 'Mar 1, 2026', passage: PASSAGE_B },
  { storyId: 3, company: 'Gamma', title: 'Gamma story', published: 'Mar 2, 2026', passage: 'Unrelated text.' },
];

const EXTRACT = {
  Alpha: JSON.stringify({ relevant: true, label: 'Reported', design: 'Orchestrator over specialist agents.', quote: 'The orchestrator decides which agent handles the request', approval: '' }),
  Beta: JSON.stringify({ relevant: true, label: 'Reported', design: 'Orchestrate calls an external retrieval engine.', quote: 'made up words that are not in the passage', approval: 'a claims adjuster approves every draft' }),
  Gamma: JSON.stringify({ relevant: false, label: 'Reported', design: '', quote: '', approval: '' }),
};

test('runDeepAnalyst builds rows from validated data and drops irrelevant stories', async () => {
  const synth = JSON.stringify({
    overview: 'Alpha and Beta differ in where logic runs.',
    archetypes: [{ title: 'Orchestrator over agents', label: 'Reported', rows: [1] }, { title: 'External engine', label: 'Inferred', rows: [2] }],
    differences: [{ dimension: 'Human approval gate', text: 'Beta has a claims adjuster approve drafts.' }, { dimension: 'Bad', text: 'Saved 99% of cost.' }],
    trend: ['Both are reported designs.'], gaps: 'No cost data.',
  });
  const out = await runDeepAnalyst({ question: 'q', items: ITEMS, llm: fakeLlm(EXTRACT, synth), libraryTotal: 68, libraryUseCases: 63, capped: false });
  const a = out.analyst;
  assert.strictEqual(a.version, 2);
  assert.strictEqual(a.archetypes.length, 2);
  assert.strictEqual(a.archetypes[0].rows[0].customer, 'Alpha');
  assert.strictEqual(a.archetypes[0].rows[0].quote, 'The orchestrator decides which agent handles the request');
  assert.strictEqual(a.archetypes[1].rows[0].quote, '', 'a quote not found in the passage is dropped');
  assert.deepStrictEqual(out.storyOrder, [1, 2]);
  assert.strictEqual(a.differences.length, 1, 'a sentence with an unsupported number is dropped');
  assert.match(a.lead, /^2 use-case articles/);
  assert.match(a.lead, /68 articles, 63 of them use cases/);
  assert.ok(a.caveats.some(c => /1 retrieved article did not describe this directly/.test(c)));
  assert.ok(!a.caveats.some(c => /More articles may match/.test(c)));
});

test('runDeepAnalyst puts rows the model forgot into a catch-all group', async () => {
  const synth = JSON.stringify({ archetypes: [{ title: 'Only one', label: 'Inferred', rows: [1] }] });
  const out = await runDeepAnalyst({ question: 'q', items: ITEMS, llm: fakeLlm(EXTRACT, synth), libraryTotal: 68, libraryUseCases: 63 });
  const names = out.analyst.archetypes.map(g => g.rows.map(r => r.customer));
  assert.deepStrictEqual(names, [['Alpha'], ['Beta']]);
});

test('runDeepAnalyst still answers when synthesis fails', async () => {
  const out = await runDeepAnalyst({ question: 'q', items: ITEMS, llm: fakeLlm(EXTRACT, new Error('boom')), libraryTotal: 68, libraryUseCases: 63, capped: true });
  assert.strictEqual(out.analyst.archetypes.length, 1);
  assert.strictEqual(out.analyst.archetypes[0].rows.length, 2);
  assert.match(out.analyst.lead, /^At least 2/);
  assert.ok(out.analyst.caveats.some(c => /More articles may match/.test(c)));
});

test('runDeepAnalyst returns null when nothing is relevant and throws when the model is down', async () => {
  const none = Object.fromEntries(Object.keys(EXTRACT).map(k => [k, JSON.stringify({ relevant: false })]));
  assert.strictEqual(await runDeepAnalyst({ question: 'q', items: ITEMS, llm: fakeLlm(none, '{}'), libraryTotal: 68, libraryUseCases: 63 }), null);
  const down = Object.fromEntries(Object.keys(EXTRACT).map(k => [k, new Error('down')]));
  await assert.rejects(runDeepAnalyst({ question: 'q', items: ITEMS, llm: fakeLlm(down, '{}'), libraryTotal: 68, libraryUseCases: 63 }), /extraction failed/);
});

test('renderDeepText and legacyFields cover every row', async () => {
  const synth = JSON.stringify({ archetypes: [{ title: 'G', label: 'Reported', rows: [1, 2] }] });
  const { analyst } = await runDeepAnalyst({ question: 'q', items: ITEMS, llm: fakeLlm(EXTRACT, synth), libraryTotal: 68, libraryUseCases: 63 });
  const text = renderDeepText(analyst);
  assert.match(text, /^Short answer:/);
  assert.match(text, /A\. G \(Reported\)/);
  assert.match(text, /- Alpha \(Feb 6, 2026\)/);
  assert.match(text, /Caveats:/);
  const legacy = legacyFields(analyst);
  assert.strictEqual(legacy.findings.length, 2);
  assert.strictEqual(legacy.patterns.length, 1);
});
