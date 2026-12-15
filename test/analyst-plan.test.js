'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planQuestion, tidyRows, figuresOf, checkKind, countKinds, kindSentence, clipLink, fixSpeechNames, matchesTerms, verifyRows, makeFieldExtractSystem } = require('../lib/analyst-plan');
const { termHits, recallStoryIds, pickChunks, clipsOf } = require('../lib/analyst-recall');
const { runDeepAnalyst, renderDeepText, parseJsonObject } = require('../lib/analyst-deep');

const norm = s => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const PLAN = { fields: [{ id: 'f1', label: 'Buffer', ask: 'what buffers the load' }, { id: 'f2', label: 'Result', ask: 'result under load' }],
  terms: ['queue', 'peak'], shape: 'table', wantsMeasure: true };

test('planQuestion returns fields, terms and shape, and null on junk or failure', async () => {
  const good = JSON.stringify({ fields: [{ label: 'Buffer', ask: 'what buffers the load' }], terms: ['Queue', 'peak!'], shape: 'ranking', wants_measure: true });
  const p = await planQuestion(async () => good, 'q', parseJsonObject);
  assert.deepStrictEqual(p.fields, [{ id: 'f1', label: 'Buffer', ask: 'what buffers the load' }]);
  assert.deepStrictEqual(p.terms, ['queue', 'peak']);
  assert.strictEqual(p.shape, 'ranking');
  assert.strictEqual(p.wantsMeasure, true);
  assert.strictEqual(await planQuestion(async () => 'nope', 'q', parseJsonObject), null);
  assert.strictEqual(await planQuestion(async () => { throw new Error('x'); }, 'q', parseJsonObject), null);
  assert.strictEqual(await planQuestion(async () => '{"fields": []}', 'q', parseJsonObject), null);
});

test('the field extraction prompt starts with "You extract" and lists every field', () => {
  const s = makeFieldExtractSystem(PLAN);
  assert.ok(s.startsWith('You extract'));
  assert.ok(s.includes('f1 (Buffer)') && s.includes('f2 (Result)'));
});

test('countKinds counts each article once, by its strongest evidence', () => {
  const c = countKinds([{ storyId: 1, kind: 'design' }, { storyId: 1, kind: 'measured' }, { storyId: 2, kind: 'design' }, { storyId: 3, kind: 'projected' }]);
  assert.deepStrictEqual(c, { measured: 1, projected: 1, figure: 0, design: 1, other: 0, total: 3 });
  assert.match(kindSentence(c), /Of the 3 articles that match, 1 reports a measured result, 1 states a target or projection, 1 describes the design or practice only\./);
});

test('clipLink points at the moment the quote is spoken and ignores non-video clips', () => {
  const text = 'one two three four five six seven eight nine ten eleven twelve under five milliseconds is our objective for all of it';
  const clips = [{ text, videoId: 'ABC', startSec: 100, marks: [[0, 100], [12, 130]] }];
  const r = clipLink('under five milliseconds is our objective', clips, norm);
  assert.strictEqual(r.url, 'https://www.youtube.com/watch?v=ABC&t=130s');
  assert.strictEqual(r.at, '2:10');
  assert.strictEqual(clipLink('under five milliseconds is our objective', [{ text }], norm), null);
  assert.strictEqual(clipLink('not in the clip at all really', clips, norm), null);
  assert.strictEqual(clipLink('short', clips, norm), null);
});

test('fixSpeechNames repairs a one-letter mishearing and leaves other words alone', () => {
  const r = fixSpeechNames('USDA ran the fan app; DATA stayed', 'USTA Tennis');
  assert.strictEqual(r.text, 'USTA ran the fan app; DATA stayed');
  assert.deepStrictEqual(r.heard, ['USDA']);
  assert.strictEqual(fixSpeechNames('Bud ran it', 'Bud Financial').text, 'Bud ran it');
});

test('matchesTerms uses stems', () => {
  assert.ok(matchesTerms('auto scaling groups', ['scal']));
  assert.ok(!matchesTerms('nothing here', ['scal']));
  assert.ok(matchesTerms('anything', []));
});

test('verifyRows rejects flagged rows, and ignores a checker that rejects most rows', async () => {
  const rows = [1, 2, 3, 4].map(i => ({ design: 'f' + i, quote: 'q' + i }));
  const some = await verifyRows(async () => '{"unsupported":[2]}', 'q', rows, parseJsonObject);
  assert.deepStrictEqual([...some], [1]);
  const most = await verifyRows(async () => '{"unsupported":[1,2,3]}', 'q', rows, parseJsonObject);
  assert.strictEqual(most.size, 0);
  const failed = await verifyRows(async () => { throw new Error('x'); }, 'q', rows, parseJsonObject);
  assert.strictEqual(failed.size, 0);
});

test('recall finds stories the search missed, and picks the chunks that state the point', () => {
  const corpus = [
    { storyId: 1, text: 'queue and peak load handled', chunkIndex: 0 },
    { storyId: 2, text: 'a queue only', chunkIndex: 0 },
    { storyId: 3, text: 'peak queue depth stayed flat', chunkIndex: 0 },
    { storyId: 3, text: 'more peak queue words', chunkIndex: 1 },
  ];
  assert.deepStrictEqual(recallStoryIds(corpus, ['queue', 'peak', 'burst'], new Set([1]), 5), [3]);
  assert.strictEqual(termHits('Queue and PEAK', ['queue', 'peak', 'zzz']), 2);
  const own = corpus.filter(c => c.storyId === 3);
  const scores = new Map([[own[0], 0.2], [own[1], 0.1]]);
  assert.deepStrictEqual(pickChunks(own, scores, ['queue'], 1), [own[0]]);
  assert.deepStrictEqual(clipsOf([{ text: 'a', videoId: 'V', startSec: 3 }, { text: 'b' }]), [{ text: 'a', videoId: 'V', startSec: 3, marks: undefined }]);
});

// ---- planned path of runDeepAnalyst, with a fake model ----
const P1 = 'The queue absorbs peak load. "Peak traffic reached 40,000 requests a minute and latency stayed under 200 ms," said the CTO.';
const P2 = 'Workers read from a queue and scale on their own, which is the design for busy periods.';
const P3 = 'The brand team picked a new logo this year.';
const ITEMS = [
  { storyId: 1, company: 'Alpha', title: 'A', published: 'Feb 6, 2026', passage: P1 },
  { storyId: 2, company: 'Beta', title: 'B', published: 'Mar 1, 2026', passage: P2 },
  { storyId: 3, company: 'Gamma', title: 'C', published: 'Mar 2, 2026', passage: P3 },
];
const REPLY = {
  Alpha: { relevant: true, label: 'Reported', evidence: 'measured', scope: 'one launch day', fields: { f1: 'A queue', f2: '40,000 requests a minute, latency under 200 ms' },
    finding: 'A queue absorbs peak load.', quote: 'Peak traffic reached 40,000 requests a minute and latency stayed under 200 ms' },
  Beta: { relevant: true, label: 'Reported', evidence: 'design', scope: '', fields: { f1: 'A queue', f2: 'not stated' },
    finding: 'Workers read from a queue and scale on their own.', quote: 'Workers read from a queue and scale on their own' },
  Gamma: { relevant: false, label: 'Reported', evidence: 'other', fields: {}, finding: '', quote: '' },
};
function planned(synth) {
  return async (messages) => {
    const sys = messages[0].content;
    if (sys.startsWith('You extract')) {
      const key = Object.keys(REPLY).find(k => messages[1].content.includes('Customer: ' + k));
      return JSON.stringify(REPLY[key]);
    }
    return synth;
  };
}
const SYNTH = JSON.stringify({ overview: 'Both use a queue.', archetypes: [{ title: 'Queue in front of workers', label: 'Reported', rows: [1, 2] }], differences: [], trend: [], gaps: '' });

test('planned path adds measure labels, field text, "not stated", premise counts and clip links', async () => {
  const items = ITEMS.map(i => i.storyId === 1
    ? Object.assign({}, i, { clips: [{ text: P1, videoId: 'VID', startSec: 61 }] }) : i);
  const out = await runDeepAnalyst({ question: 'How do customers absorb peak load?', items, llm: planned(SYNTH), plan: PLAN, byPractice: false,
    libraryTotal: 10, libraryUseCases: 8, capped: false });
  const rows = out.analyst.archetypes[0].rows;
  assert.strictEqual(rows.length, 2);
  assert.match(rows[0].measure, /^Measured result \(applies to: one launch day\)/);
  assert.strictEqual(rows[1].measure, 'Design only');
  assert.deepStrictEqual(rows[1].missing, ['Result']);
  assert.strictEqual(rows[0].clip.url, 'https://www.youtube.com/watch?v=VID&t=61s');
  assert.match(out.analyst.lead, /Of the 2 articles that match, 1 reports a measured result, 1 describes the design or practice only\./);
  const text = renderDeepText(out.analyst);
  assert.match(text, /Not stated/);
  assert.match(text, /youtube\.com\/watch\?v=VID&t=61s/);
});

test('planned path says "None of the N articles" when no row is measured', async () => {
  const none = Object.assign({}, REPLY.Alpha, { evidence: 'design' });
  const llm = async (messages) => {
    if (messages[0].content.startsWith('You extract')) {
      const k = ['Alpha', 'Beta'].find(x => messages[1].content.includes('Customer: ' + x));
      return JSON.stringify(k === 'Alpha' ? none : REPLY.Beta);
    }
    return SYNTH;
  };
  const out = await runDeepAnalyst({ question: 'q?', items: ITEMS.slice(0, 2), llm, plan: PLAN, byPractice: false, libraryTotal: 10, libraryUseCases: 8, capped: false });
  assert.match(out.analyst.lead, /None of the 2 articles state a measured result/);
});

test('planned path drops rows whose text has none of the topic terms, when most rows survive', async () => {
  const off = Object.assign({}, REPLY.Beta, { finding: 'Brand colours were refreshed.', quote: '', fields: { f1: 'not stated', f2: 'not stated' } });
  const llm = async (messages) => {
    if (messages[0].content.startsWith('You extract')) {
      const k = ['Alpha', 'Beta', 'Gamma'].find(x => messages[1].content.includes('Customer: ' + x));
      return JSON.stringify(k === 'Alpha' ? REPLY.Alpha : k === 'Beta' ? REPLY.Beta : Object.assign({}, off, { relevant: true }));
    }
    return SYNTH;
  };
  const out = await runDeepAnalyst({ question: 'q?', items: ITEMS, llm, plan: PLAN, byPractice: false, libraryTotal: 10, libraryUseCases: 8, capped: false });
  const names = out.analyst.archetypes.flatMap(a => a.rows.map(r => r.customer));
  assert.deepStrictEqual(names.sort(), ['Alpha', 'Beta']);
  assert.ok(out.analyst.caveats.some(c => /1 further row was removed/.test(c)));
});

test('checkKind downgrades a "measured" label when there is no figure or the text states a target', () => {
  assert.strictEqual(checkKind('measured', 'Time to hire fell by more than 60%'), 'measured');
  assert.strictEqual(checkKind('measured', "Grambling's first-year ambition is a 17-18% reduction in calls"), 'projected');
  assert.strictEqual(checkKind('measured', 'The platform keeps latency low'), 'design');
  assert.strictEqual(checkKind('design', 'would reach 90%'), 'design');
});

// ---- round 2: question-specific measure test, badge only when asked, clip questions, tidy rows ----
const PLAN_C = Object.assign({}, PLAN, { criterion: 'an observed result under peak load' });
function llmWith(overrides) {
  return async (messages) => {
    if (messages[0].content.startsWith('You extract')) {
      const k = ['Alpha', 'Beta', 'Gamma'].find(x => messages[1].content.includes('Customer: ' + x));
      return JSON.stringify(Object.assign({}, REPLY[k], overrides[k] || {}));
    }
    return SYNTH;
  };
}

test('planQuestion reads the criterion, needs_clip and needs_quote; criterion only counts with wants_measure', async () => {
  const mk = o => async () => JSON.stringify(Object.assign({ fields: [{ label: 'A', ask: 'what' }], terms: ['queue'] }, o));
  const a = await planQuestion(mk({ wants_measure: true, criterion: 'a tested accuracy rate', needs_clip: true, needs_quote: true }), 'q', parseJsonObject);
  assert.deepStrictEqual([a.criterion, a.needsClip, a.needsQuote], ['a tested accuracy rate', true, true]);
  const b = await planQuestion(mk({ wants_measure: false, criterion: 'ignored' }), 'q', parseJsonObject);
  assert.deepStrictEqual([b.criterion, b.needsClip, b.needsQuote], ['', false, false]);
  assert.match(makeFieldExtractSystem(PLAN_C), /"meets": true/);
  assert.doesNotMatch(makeFieldExtractSystem(PLAN), /meets/);
});

test('a figure that does not meet the question\'s test is not counted as measured', async () => {
  const llm = llmWith({ Alpha: { meets: false } });
  const out = await runDeepAnalyst({ question: 'q?', items: ITEMS.slice(0, 2), llm, plan: PLAN_C, byPractice: false, libraryTotal: 10, libraryUseCases: 8, capped: false });
  const rows = out.analyst.archetypes.flatMap(a => a.rows);
  assert.strictEqual(rows.find(r => r.customer === 'Alpha').measure, 'Figure for something else');
  assert.match(out.analyst.lead, /None of the 2 articles state a measured result \(an observed result under peak load\)/);
  const ok = await runDeepAnalyst({ question: 'q?', items: ITEMS.slice(0, 2), llm: llmWith({ Alpha: { meets: true } }), plan: PLAN_C, byPractice: false, libraryTotal: 10, libraryUseCases: 8, capped: false });
  assert.match(ok.analyst.lead, /1 reports a measured result/);
  assert.match(ok.analyst.lead, /"Measured" here means an observed result under peak load\./);
});

test('no measure badge and no premise sentence when the question does not ask about measurement', async () => {
  const plan = Object.assign({}, PLAN, { wantsMeasure: false });
  const out = await runDeepAnalyst({ question: 'q?', items: ITEMS.slice(0, 2), llm: planned(SYNTH), plan, byPractice: false, libraryTotal: 10, libraryUseCases: 8, capped: false });
  assert.ok(out.analyst.archetypes.flatMap(a => a.rows).every(r => r.measure === ''));
  assert.doesNotMatch(out.analyst.lead, /measured result|None of the/);
  assert.doesNotMatch(renderDeepText(out.analyst), /Design only|Measured result/);
});

test('a clip question reports how many articles have a timestamped moment, and drops rows without one', async () => {
  const plan = Object.assign({}, PLAN, { wantsMeasure: false, needsClip: true });
  const clips = id => [{ text: id === 1 ? P1 : 'Workers read from a queue and scale on their own, said the lead.', videoId: 'V' + id, startSec: 5 }];
  const items = [1, 2, 3].map(id => Object.assign({}, ITEMS[0], { storyId: id, company: ['Alpha', 'Beta', 'Gamma'][id - 1], clips: id === 3 ? [] : clips(id) }));
  const gamma = { Gamma: { relevant: true, evidence: 'design', fields: { f1: 'queue', f2: 'not stated' }, finding: 'A queue absorbs peak load at Gamma.', quote: 'Workers read from a queue and scale on their own' } };
  const out = await runDeepAnalyst({ question: 'q?', items, llm: llmWith(gamma), plan, byPractice: false, libraryTotal: 10, libraryUseCases: 8, capped: false });
  const rows = out.analyst.archetypes.flatMap(a => a.rows);
  assert.ok(rows.length >= 2);
  assert.match(out.analyst.lead, /\d of the \d articles? have a quote linked to a timestamped video moment/);
});

test('tidyRows drops repeated figures, "not stated" rows, product pages and quote-less rows, but never below two rows', () => {
  const norm = s => String(s || '').toLowerCase();
  const row = (storyId, customer, design, quote, fields, storyType) => ({ storyId, customer, design, quote, fields, storyType: storyType || 'customer story' });
  const rows = [
    row(1, 'Bud', 'Reached 97% accuracy', 'q1', [{}]),
    row(1, 'Bud', 'Accuracy of 97%', 'q2', [{}]),
    row(2, 'Mitie', 'Cut cost 30%', '', [{}]),
    row(3, 'Zed', 'not stated', '', []),
    row(4, 'IBM Bob', 'Bob helps developers', 'x', [{}], 'rollup / insight'),
    row(5, 'Qux', 'Saved 12 hours', 'q5', [{}]),
  ];
  const t = tidyRows(rows, { needsQuote: true }, norm);
  assert.deepStrictEqual(t.rows.map(r => r.customer), ['Bud', 'Qux']);
  assert.deepStrictEqual(t.dropped, { dup: 1, empty: 1, notCustomer: 1, noQuote: 1, noClip: 0 });
  const two = tidyRows([rows[0], rows[2]], { needsQuote: true }, norm);
  assert.strictEqual(two.rows.length, 2);
  assert.deepStrictEqual(figuresOf('Up 97% and USD 150,000'), ['150000', '97%']);
});
