'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planQuestion, checkKind, countKinds, kindSentence, clipLink, fixSpeechNames, matchesTerms, verifyRows, makeFieldExtractSystem } = require('../lib/analyst-plan');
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
  assert.deepStrictEqual(c, { measured: 1, projected: 1, design: 1, other: 0, total: 3 });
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
