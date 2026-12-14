'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { runDeepAnalyst, renderDeepText, legacyFields, validQuote, parseJsonObject, numbersSupported, isIndustryQuestion, sectorOf } = require('../lib/analyst-deep');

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
  Alpha: JSON.stringify({ relevant: true, label: 'Reported', finding: 'Orchestrator over specialist agents.', quote: 'The orchestrator decides which agent handles the request' }),
  Beta: JSON.stringify({ relevant: true, label: 'Reported', finding: 'Orchestrate calls an external retrieval engine.', quote: 'made up words that are not in the passage' }),
  Gamma: JSON.stringify({ relevant: false, label: 'Reported', finding: '', quote: '' }),
};

test('the default analyst prompts are neutral: no product, architecture or approval framing', async () => {
  const seen = [];
  const llm = async (messages) => {
    seen.push(messages[0].content);
    return messages[0].content.startsWith('You extract') ? EXTRACT.Alpha : '{}';
  };
  await runDeepAnalyst({ question: 'How do customers keep cloud costs predictable?', items: ITEMS.slice(0, 2), llm, libraryTotal: 68, libraryUseCases: 63 });
  assert.ok(seen.some(s => s.startsWith('You extract')) && seen.some(s => !s.startsWith('You extract')), 'both extraction and synthesis prompts are checked');
  for (const s of seen) assert.ok(!/orchestrat|ARCHITECTURE|routed|approval|supervisor/i.test(s), 'prompt must not steer toward a product or architecture');
});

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

test('industry questions group by sector from the article tags, largest first', async () => {
  const items = [
    { storyId: 1, company: 'Alpha', title: 'A', published: 'Feb 6, 2026', passage: PASSAGE_A, industry: ['Artificial Intelligence', 'Healthcare'] },
    { storyId: 2, company: 'Beta', title: 'B', published: 'Mar 1, 2026', passage: PASSAGE_B, industry: 'Financial Services' },
    { storyId: 3, company: 'Delta', title: 'D', published: 'Mar 3, 2026', passage: PASSAGE_B, industry: ['Insurance'] },
  ];
  const ex = Object.assign({}, EXTRACT, { Delta: EXTRACT.Beta });
  const synth = JSON.stringify({
    overview: 'Financial services leads.',
    sectors: [{ sector: 'Financial services and insurance', common: 'Beta and Delta use a human approval step.' }, { sector: 'Not a sector', common: 'x' }],
    across: 'Alpha and Beta both route work to specialist agents.', trend: [], gaps: 'No adoption rates.',
  });
  const q = 'Which industries show the most agentic AI adoption?';
  const out = await runDeepAnalyst({ question: q, items, llm: fakeLlm(ex, synth), libraryTotal: 68, libraryUseCases: 63, capped: false });
  const a = out.analyst;
  assert.deepStrictEqual(a.archetypes.map(g => g.title), ['Financial services and insurance (2 articles)', 'Healthcare (1 article)']);
  assert.deepStrictEqual(a.archetypes[0].rows.map(r => r.customer), ['Beta', 'Delta']);
  assert.match(a.lead, /They span 2 sectors; the largest are Financial services and insurance \(2\), Healthcare \(1\)\./);
  assert.strictEqual(a.differencesTitle, 'What the stories have in common');
  assert.deepStrictEqual(a.differences.map(d => d.dimension), ['Financial services and insurance', 'Across sectors']);
  assert.ok(a.caveats.some(c => /placed in one sector/.test(c)));
});

test('isIndustryQuestion and sectorOf', () => {
  assert.ok(isIndustryQuestion('Which industries show the most agentic AI adoption?'));
  assert.ok(isIndustryQuestion('Compare adoption by industry'));
  assert.ok(!isIndustryQuestion('How do healthcare industry customers use Orchestrate?'));
  assert.ok(!isIndustryQuestion('How are customers using watsonx Orchestrate?'));
  assert.strictEqual(sectorOf(['Artificial Intelligence', 'Healthcare']), 'Healthcare');
  assert.strictEqual(sectorOf('Legal Tech'), 'Legal');
  assert.strictEqual(sectorOf(['Data & AI']), 'Technology and IT services');
  assert.strictEqual(sectorOf(undefined), 'Technology and IT services');
});


// ── Accuracy / practice path ─────────────────────────────────────────────────
const { isAccuracyQuestion } = require('../lib/analyst-deep');

test('isAccuracyQuestion needs both an accuracy word and an AI word', () => {
  assert.ok(isAccuracyQuestion('How do customers assure accurate results from GenAI apps?'));
  assert.ok(isAccuracyQuestion('How do customers stop LLM hallucinations?'));
  assert.ok(!isAccuracyQuestion('How are customers using watsonx Orchestrate?'));
  assert.ok(!isAccuracyQuestion('How accurate is the invoice report?'));
  assert.ok(!isAccuracyQuestion(''));
});

const PRACTICE_ITEMS = [
  { storyId: 1, company: 'Alpha', title: 'Alpha story', published: '2026-02-06', passage: 'Answers are grounded in approved policy documents and cite the source. Every draft is reviewed by a claims adjuster before it is sent.' },
  { storyId: 2, company: 'Beta', title: 'Beta story', published: '2026-03-01', passage: 'A reviewer approves each output. Accuracy reached 97% in testing.' },
  { storyId: 3, company: 'Gamma', title: 'Gamma story', published: '2026-03-02', passage: 'Gamma cut costs.' },
];
const PRACTICE_EXTRACT = {
  Alpha: JSON.stringify({ points: [
    { theme: 'grounding', label: 'Reported', text: 'Answers are grounded in approved policy documents with citations.', quote: 'grounded in approved policy documents and cite the source' },
    { theme: 'human', label: 'Reported', text: 'A claims adjuster reviews every draft.', quote: 'made up words that are not in the passage' },
    { theme: 'bogus', label: 'Reported', text: 'Invalid theme.', quote: '' },
    { theme: 'grounding', label: 'Reported', text: 'Duplicate theme is ignored.', quote: '' },
  ] }),
  Beta: JSON.stringify({ points: [
    { theme: 'human', label: 'Reported', text: 'A reviewer approves each output.', quote: 'A reviewer approves each output' },
    { theme: 'audit', label: 'Reported', text: 'Accuracy reached 99% in testing.', quote: '' },
  ] }),
  Gamma: JSON.stringify({ points: [] }),
};

test('runDeepAnalyst routes accuracy questions to practices and validates each point', async () => {
  const out = await runDeepAnalyst({
    question: 'How do customers assure accurate results from GenAI apps?', items: PRACTICE_ITEMS,
    llm: fakeLlm(PRACTICE_EXTRACT), libraryTotal: 70, libraryUseCases: 65, capped: false,
  });
  const a = out.analyst;
  assert.strictEqual(a.version, 2);
  assert.deepStrictEqual(a.archetypes.map(g => g.title), [
    'Make human review a structural step, not an afterthought (2 articles)',
    'Ground answers in approved sources and show the citation (1 article)',
  ]);
  const human = a.archetypes[0].rows;
  assert.deepStrictEqual(human.map(r => r.customer), ['Alpha', 'Beta']);
  assert.strictEqual(human[0].quote, '');                       // invented quote dropped
  assert.strictEqual(human[1].quote, 'A reviewer approves each output');
  assert.strictEqual(human[0].date, 'Feb 6, 2026');
  assert.ok(!a.archetypes.some(g => /Log, trace/.test(g.title))); // 99% is not in the passage
  assert.deepStrictEqual(out.storyOrder, [1, 2]);
  assert.deepStrictEqual(a.differences, []);
  assert.ok(a.caveats.some(c => /customer stories published by IBM/.test(c)));
  assert.ok(a.caveats.some(c => /1 retrieved article did not describe/.test(c)));
  assert.match(a.lead, /^2 articles in the library/);
  assert.match(renderDeepText(a), /Make human review a structural step/);
});

test('runDeepAnalyst practice path returns null when no story describes a practice', async () => {
  const out = await runDeepAnalyst({
    question: 'How do customers assure accurate results from GenAI apps?', items: [PRACTICE_ITEMS[2]],
    llm: fakeLlm(PRACTICE_EXTRACT), libraryTotal: 70, libraryUseCases: 65, capped: false,
  });
  assert.strictEqual(out, null);
});

test('non-accuracy questions still use the architecture path', async () => {
  const out = await runDeepAnalyst({ question: 'How are customers using Orchestrate?', items: ITEMS.slice(0, 1),
    llm: fakeLlm(EXTRACT, ''), libraryTotal: 68, libraryUseCases: 63, capped: false });
  assert.strictEqual(out.analyst.archetypes[0].rows[0].customer, 'Alpha');
});

// ── Technical-quality path ───────────────────────────────────────────────────
const { isQualityQuestion, pickLens } = require('../lib/analyst-deep');
const Q2 = 'What technical patterns emerge across the Beyond the Blueprints customer stories beyond accuracy, particularly in reliability, scalability, affordability, and efficiency?';

test('isQualityQuestion needs two quality words and wins over the accuracy lens', () => {
  assert.ok(isQualityQuestion(Q2));
  assert.ok(isQualityQuestion('How do customers keep cost down while scaling?'));
  assert.ok(!isQualityQuestion('How do customers assure accurate results from GenAI apps?'));
  assert.ok(!isQualityQuestion('How are customers using watsonx Orchestrate?'));
  assert.strictEqual(pickLens(Q2).id, 'quality');
  assert.strictEqual(pickLens('How do customers assure accurate results from GenAI apps?').id, 'practice');
  assert.strictEqual(pickLens('How are customers using watsonx Orchestrate?'), null);
});

const QUALITY_ITEMS = [
  { storyId: 1, company: 'Alpha', title: 'Alpha story', published: '2026-02-06', passage: 'The platform runs on Kubernetes with Horizontal Pod Autoscaling to stay reliable under variable traffic. Events stream through Kafka rather than nightly batches.' },
  { storyId: 2, company: 'Beta', title: 'Beta story', published: '2026-03-01', passage: 'Beta enriches each transaction in under five milliseconds.' },
  { storyId: 3, company: 'Gamma', title: 'Gamma story', published: '2026-03-02', passage: 'Gamma held a press event.' },
];
const QUALITY_EXTRACT = {
  Alpha: JSON.stringify({ points: [
    { theme: 'streams', label: 'Reported', text: 'Events stream through Kafka rather than nightly batches.', quote: 'Events stream through Kafka rather than nightly batches' },
    { theme: 'reliability', label: 'Reported', text: 'Kubernetes with Horizontal Pod Autoscaling keeps the platform reliable under variable traffic.', quote: 'Horizontal Pod Autoscaling to stay reliable under variable traffic' },
    { theme: 'grounding', label: 'Reported', text: 'Not a quality theme.', quote: '' },
  ] }),
  Beta: JSON.stringify({ points: [{ theme: 'efficiency', label: 'Reported', text: 'Each transaction is enriched in under 5 milliseconds, 99% faster than before.', quote: '' },
    { theme: 'efficiency', label: 'Reported', text: 'Each transaction is enriched in under five milliseconds.', quote: 'enriches each transaction in under five milliseconds' }] }),
  Gamma: JSON.stringify({ points: [] }),
};

test('technical-quality questions are grouped by quality in fixed order, not by architecture', async () => {
  const out = await runDeepAnalyst({ question: Q2, items: QUALITY_ITEMS, llm: fakeLlm(QUALITY_EXTRACT), libraryTotal: 70, libraryUseCases: 65, capped: false });
  const a = out.analyst;
  assert.deepStrictEqual(a.archetypes.map(g => g.title.split(':')[0].replace(/ \(\d+ articles?\)$/, '')),
    ['Reliability', 'Efficiency', 'Events and streams as the default way to move context']);
  assert.ok(a.archetypes.every(g => !/grounding/i.test(g.title)));
  const eff = a.archetypes.find(g => /^Efficiency/.test(g.title));
  assert.strictEqual(eff.rows.length, 1);
  assert.match(eff.rows[0].design, /five milliseconds/, 'the point with an unsupported number is dropped');
  assert.match(a.lead, /^2 articles in the library describe the technical patterns behind reliability/);
  assert.ok(a.caveats.some(c => /did not describe a technical pattern/.test(c)));
  assert.ok(a.caveats.some(c => /Evidence is thin for/.test(c)));
  assert.deepStrictEqual(a.differences, []);
  assert.deepStrictEqual(out.storyOrder, [1, 2]);
});

test('profile mode reads an article section by section and counts articles, not rows', async () => {
  const { splitSections, storyFieldsText } = require('../lib/analyst-deep');
  const texts = ['a'.repeat(1600), 'b'.repeat(1600), 'c'.repeat(1600), 'd'.repeat(1600), 'e'.repeat(1600), 'f'.repeat(1600)];
  const secs = splitSections(texts);
  assert.ok(secs.length >= 2 && secs.length <= 6);
  assert.strictEqual(secs.join('').replace(/\s/g, '').length, 9600);
  assert.ok(/Business challenge: X/.test(storyFieldsText({ businessChallenge: 'X', outcomes: ['o1', 'o2'] })));
  const items = [
    { storyId: 9, company: 'Alpha', title: 'Alpha story', published: 'Feb 6, 2026', passage: '[Alpha: Alpha story]\n' + PASSAGE_A },
    { storyId: 9, company: 'Alpha', title: 'Alpha story', published: 'Feb 6, 2026', passage: '[Alpha: Alpha story]\n' + PASSAGE_B },
  ];
  const synth = JSON.stringify({ overview: 'Alpha uses agents.', archetypes: [{ title: 'Design', label: 'Reported', rows: [1, 2] }], differences: [], trend: [], gaps: '' });
  const out = await runDeepAnalyst({ question: 'Tell me about Alpha', items, llm: fakeLlm({ Alpha: EXTRACT.Alpha }, synth), libraryTotal: 70, libraryUseCases: 60, byPractice: false, byIndustry: false, profile: 'Alpha' });
  const a = out.analyst;
  assert.strictEqual(a.archetypes[0].rows.length, 2);
  assert.deepStrictEqual(out.storyOrder, [9]);
  assert.ok(/^Alpha: 2 findings from 1 article/.test(a.lead));
  assert.ok(a.caveats.some(c => /turn Deep research off/i.test(c)));
});
