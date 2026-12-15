'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { relationshipType, relationshipEntries, relationshipReport } = require('../lib/analyst-relationships');
const { reportType, analyzeWithEvidence } = require('../lib/analyst-report-tasks');
const { rankInterviewChunks, addInterviewSources, interviewQuestion, transcriptCount } = require('../lib/analyst-transcripts');
const helpers = require('../lib/analyst-deep');

const STORIES = [{ id: 1, company: 'Acme', publishedDate: '2026-01-01' }, { id: 2, company: 'Beta', publishedDate: '2026-02-01' }];

test('relationshipType and reportType detect the specialised questions only', () => {
  assert.strictEqual(relationshipType('Which stories have a human approval gate before an action?'), 'gate');
  assert.strictEqual(relationshipType('Which customers have completed reuse?'), 'reuse');
  assert.strictEqual(relationshipType('What are the main benefits?'), null);
  assert.strictEqual(reportType('Compare the video interview with the Blueprint article for each customer'), 'comparison');
  assert.strictEqual(reportType('Rank the strongest business outcomes'), 'outcome');
  assert.strictEqual(reportType('What are the main benefits?'), null);
});

test('reuse entries rank completed reuse above plans and skip transcripts', () => {
  const corpus = [
    { storyId: 1, source: 'article', text: 'The agent was reused for the claims team and rolled out to the claims team in March.' },
    { storyId: 2, source: 'article', text: 'Beta plans to roll out the agent. It will be rolled out to billing in future.' },
    { storyId: 2, source: 'transcript', text: 'It was rolled out to billing and then also to the finance team.' },
  ];
  const entries = relationshipEntries('reuse', corpus, STORIES);
  assert.strictEqual(entries[0].story.id, 1);
  assert.ok(entries[0].firm > 0);
  assert.ok(!entries.find(e => e.passage.includes('finance team')));
});

test('relationshipReport takes sentences by number and requires a distinct second use', async () => {
  const passage = 'The pilot served the sales team. The same agent was then rolled out to the claims team.';
  const entries = [{ story: STORIES[0], quote: passage, passage }];
  const llm = async () => JSON.stringify({ supported: true, firstUse: 1, secondUse: 2, reusedComponent: 99, whatChanged: null, observedResult: null });
  const out = await relationshipReport({ type: 'reuse', entries, question: 'q', llm, helpers });
  assert.strictEqual(out.storyOrder[0], 1);
  const rows = out.analyst.archetypes[0].rows;
  assert.match(rows.find(r => r.label === 'Completed second use').quote, /claims team/);
  assert.strictEqual(rows.find(r => r.label === 'What carried over').quote, '');
  const same = async () => JSON.stringify({ supported: true, firstUse: 1, secondUse: 1 });
  assert.strictEqual(await relationshipReport({ type: 'reuse', entries, question: 'q', llm: same, helpers }), null);
  const plan = [{ story: STORIES[1], quote: 'x', passage: 'Beta plans to roll out the agent to billing next year.' }];
  const planned = async () => JSON.stringify({ supported: true, secondUse: 1 });
  assert.strictEqual(await relationshipReport({ type: 'reuse', entries: plan, question: 'q', llm: planned, helpers }), null);
});

test('a gate needs the sentence that names the blocked action', async () => {
  const passage = 'Explicit human approval is required before the refund is issued.';
  const entries = [{ story: STORIES[0], quote: passage, passage }];
  const none = async () => JSON.stringify({ supported: true, trigger: null, blockedAction: null });
  assert.strictEqual(await relationshipReport({ type: 'gate', entries, question: 'q', llm: none, helpers }), null);
  const ok = async () => JSON.stringify({ supported: true, blockedAction: 1 });
  const out = await relationshipReport({ type: 'gate', entries, question: 'q', llm: ok, helpers });
  assert.match(out.analyst.differences[0].text, /before the refund is issued/);
});

test('a roadmap sentence is not accepted as a completed second use', async () => {
  const passage = 'The agent serves claims. The next step in the roadmap is to reuse the agent for safety teams.';
  const entries = [{ story: STORIES[0], quote: passage, passage }];
  const llm = async () => JSON.stringify({ supported: true, firstUse: 1, secondUse: 2 });
  assert.strictEqual(await relationshipReport({ type: 'reuse', entries, question: 'q', llm, helpers }), null);
});

test('gate fields never repeat one sentence and HTML entities are decoded', async () => {
  const passage = 'Nothing runs until a human reviewer approves the C&#43;&#43; plan. The reviewer rejects plans that fail checks.';
  const entries = [{ story: STORIES[0], quote: passage, passage }];
  const llm = async () => JSON.stringify({ supported: true, blockedAction: 1, trigger: 1, reviewer: 1, withhold: 2 });
  const out = await relationshipReport({ type: 'gate', entries, question: 'q', llm, helpers });
  const rows = out.analyst.archetypes[0].rows;
  assert.match(rows.find(r => r.label === 'Action held for approval').quote, /C\+\+ plan/);
  assert.strictEqual(rows.find(r => r.label === 'Trigger').quote, '');
  assert.strictEqual(rows.find(r => r.label === 'Reviewer').quote, '');
  assert.match(rows.find(r => r.label === 'If approval is withheld').quote, /rejects/);
});

test('a comparison needs a timestamped interview chunk containing the interview quote', async () => {
  const interview = 'We kept the queue small because the downstream system cannot keep up with bursts.';
  const article = 'The platform processes claims through a managed workflow service.';
  const chunk = { storyId: 1, url: 'https://www.youtube.com/watch?v=abc', seconds: 90, text: interview };
  const entry = { storyId: 1, company: 'Acme', published: '2026', article, interview, interviewChunks: [chunk] };
  const reply = JSON.stringify({ articleQuote: 'processes claims through a managed workflow service',
    interviewQuote: 'the downstream system cannot keep up with bursts', contribution: 'The interview adds a downstream limit.' });
  let calls = 0;
  const llm = async () => (++calls === 1 ? reply : '{"approved": true}');
  const out = await analyzeWithEvidence({ type: 'comparison', entries: [entry], llm, libraryTotal: 70, question: 'q' }, helpers);
  assert.strictEqual(out.analyst.archetypes[0].rows.length, 2);
  assert.strictEqual(out.analyst.differences[0].interviewStoryId, 1);
  const untimed = { ...entry, interviewChunks: [{ ...chunk, seconds: undefined }] };
  calls = 0;
  assert.strictEqual(await analyzeWithEvidence({ type: 'comparison', entries: [untimed], llm, libraryTotal: 70, question: 'q' }, helpers), null);
});

test('an outcome with only a target is rejected and a measured one is ranked with qualifiers', async () => {
  const article = 'Queue depth was the bottleneck. The team added autoscaling workers. Processing time dropped by 40% for claims in the pilot region.';
  const entry = { storyId: 1, company: 'Acme', published: '2026', article, interview: '', interviewChunks: [] };
  const good = JSON.stringify({ bottleneck: 'Queue depth was the bottleneck', intervention: 'The team added autoscaling workers',
    outcome: 'Processing time dropped by 40%', quote: 'The team added autoscaling workers. Processing time dropped by 40% for claims in the pilot region' });
  const llm = async messages => /Review the original/.test(messages[0].content) ? '{"observed": true, "attribution": true}' : good;
  const out = await analyzeWithEvidence({ type: 'outcome', entries: [entry], llm, libraryTotal: 70, question: 'q' }, helpers);
  assert.match(out.analyst.differences[0].text, /for claims in the pilot region/);
  const target = JSON.stringify({ intervention: 'The team added autoscaling workers', outcome: 'expected to drop by 40%' });
  assert.strictEqual(await analyzeWithEvidence({ type: 'outcome', entries: [entry], llm: async () => target, libraryTotal: 70, question: 'q' }, helpers), null);
});

test('interview chunks carry timestamps and are added as interview sources', () => {
  assert.ok(transcriptCount > 0);
  assert.ok(interviewQuestion.test('what did the interview say'));
  const chunks = rankInterviewChunks('real-time decisions latency', null, 1);
  assert.ok(chunks.length && Number.isFinite(chunks[0].seconds));
  const c = chunks[0];
  const analyst = { archetypes: [{ rows: [{ ref: 'S1', quote: c.text.split(/\s+/).slice(0, 8).join(' ') }] }] };
  const sources = [{ id: c.storyId, ref: 'S1', company: 'X', url: 'https://example.com' }];
  addInterviewSources(analyst, [c.storyId], sources, [c]);
  assert.strictEqual(sources[1].sourceType, 'interview');
  assert.strictEqual(analyst.archetypes[0].rows[0].ref, 'S2');
});
