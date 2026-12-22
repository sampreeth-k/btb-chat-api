'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../lib/research');
const { createResearchService } = require('../lib/research-jobs');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

/* ── synthetic data ───────────────────────────────────────────────────────── */

const blocks = {
  'S01-P01': 'Acme requires a human approver to sign off before any refund above 500 dollars is issued.',
  'S02-P01': 'Birch routes every agent action through a human review queue before it runs.',
  'S03-P01': 'Cedar added a human approval step after the pilot, and reviewers can override the agent.',
  'S03-P02': 'Cedar reports that handling time fell by 40 percent in the first quarter.',
  'S05-P01': 'A roundup says many customers use human approval for agents.',
  'S06-P01': 'Maximo teams approve work orders with a human planner before dispatch.',
};
const mk = (sid, company, extra) => Object.assign({
  sid, storyId: sid, company, title: company, url: `https://www.ibm.com/new/blog/${sid.toLowerCase()}`,
  date: '2026-01-01', roundup: false, nonAI: false, products: ['watsonx Orchestrate'],
  problem: 'manual review', solution: `${company} adds a human approval step.`,
  findings: [], claims: [], unsupported: [],
}, extra);
const raw = () => ({
  schema: 1, generatedBy: 'test', blocks: Object.assign({}, blocks),
  stories: [
    mk('S01', 'Acme', { findings: [{ cat: 'human_control', pid: 'S01-P01', quote: 'requires a human approver to sign off', note: 'human approval before refunds' }] }),
    mk('S02', 'Birch', { findings: [{ cat: 'human_control', pid: 'S02-P01', quote: 'human review queue before it runs', note: 'review queue' }] }),
    mk('S03', 'Cedar', {
      findings: [{ cat: 'human_control', pid: 'S03-P01', quote: 'human approval step after the pilot', note: 'approval after pilot' }],
      claims: [{ pid: 'S03-P02', quote: 'handling time fell by 40 percent', metric: 'handling time', claim_type: 'asserted', baseline_stated: false, note: '' }],
      unsupported: ['No baseline is stated for the handling time claim.'],
    }),
    mk('S05', 'Roundup Co', { roundup: true, findings: [{ cat: 'human_control', pid: 'S05-P01', quote: 'many customers use human approval', note: 'roundup' }] }),
    mk('S06', 'Maximo Works', { nonAI: true, findings: [{ cat: 'human_control', pid: 'S06-P01', quote: 'approve work orders with a human planner', note: 'planner' }] }),
  ],
});
const data = () => R.prepareData(raw());
const Q = 'human approval patterns for agents';

// Stub writer: cites the first evidence line it is offered, unless a mutation is requested.
function stubLlm(mutate) {
  return async (messages) => {
    const user = messages[messages.length - 1].content;
    const lines = [...user.matchAll(/^\[(S\d{2}-P\d{2}(?:\.\d+)?)\] ([^:]+): "([^"]*)"/gm)];
    assert(lines.length, 'stub saw no evidence lines');
    const [, pid, company, quote] = lines[0];
    let sn = { text: `${company} uses a human step before action.`, pids: [pid], quote };
    if (mutate) sn = mutate(sn, lines) || sn;
    return JSON.stringify({ sentences: [sn] });
  };
}
const runWith = (mutate, d) => R.runResearch(Q, d || data(), stubLlm(mutate));

/* ── verification ─────────────────────────────────────────────────────────── */

test('verbatim sentence with offered pid passes', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Acme requires a human approver.', pids: ['S01-P01'], quote: 'requires a human approver to sign off' }, new Set(['S01-P01']), d);
  assert.strictEqual(why, null);
});
test('fabricated quote is dropped', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Acme does a thing.', pids: ['S01-P01'], quote: 'requires two human approvers' }, new Set(['S01-P01']), d);
  assert.strictEqual(why, 'quote_not_verbatim');
});
test('pid that was not offered is dropped', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Birch does a thing.', pids: ['S02-P01'], quote: 'human review queue' }, new Set(['S01-P01']), d);
  assert.strictEqual(why, 'pid_not_offered');
});
test('number missing from the cited block is dropped', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Cedar cut handling time by 55 percent.', pids: ['S03-P02'], quote: 'handling time fell by 40 percent' }, new Set(['S03-P02']), d);
  assert.strictEqual(why, 'number_not_in_source');
});
test('number present in the cited block passes', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Cedar reports handling time fell by 40 percent.', pids: ['S03-P02'], quote: 'handling time fell by 40 percent' }, new Set(['S03-P02']), d);
  assert.strictEqual(why, null);
});
test('"measured" without a measured claim is dropped', () => {
  const d = data();
  const allowed = new Set(['S03-P02']); allowed.measured = new Set();
  const why = R.verifySentence({ text: 'Cedar measured a 40 percent fall.', pids: ['S03-P02'], quote: 'handling time fell by 40 percent' }, allowed, d);
  assert.strictEqual(why, 'measured_without_baseline');
});
test('plain Q&A: "measured" is allowed only when the cited paragraph says so', () => {
  const d = data();
  d.blocks['S03-P03'] = 'Cedar internal measurements show handling time fell by 40 percent.';
  const ok = R.verifySentence({ text: 'Cedar internal measurements show a 40 percent fall, per the article.', pids: ['S03-P03'], quote: 'internal measurements show handling time fell by 40 percent' }, new Set(['S03-P03']), d);
  assert.strictEqual(ok, null);
  const said = R.verifySentence({ text: 'Cedar measured a 40 percent fall.', pids: ['S03-P03'], quote: 'internal measurements show handling time fell by 40 percent' }, new Set(['S03-P03']), d);
  assert.strictEqual(said, null);
  const bad = R.verifySentence({ text: 'Cedar measured a 40 percent fall.', pids: ['S03-P02'], quote: 'handling time fell by 40 percent' }, new Set(['S03-P02']), d);
  assert.strictEqual(bad, 'measured_without_baseline');
});
test('quote over 30 words is dropped', () => {
  const d = data();
  const long = Array(31).fill('word').join(' ');
  const why = R.verifySentence({ text: 'Acme.', pids: ['S01-P01'], quote: long }, new Set(['S01-P01']), d);
  assert.strictEqual(why, 'quote_length');
});
test('sentence with the held term is dropped', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Crush Bank uses approval.', pids: ['S01-P01'], quote: 'human approver' }, new Set(['S01-P01']), d);
  assert.strictEqual(why, 'legal_hold');
});
test('a company named in the sentence but not cited is dropped', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Birch requires a human approver.', pids: ['S01-P01'], quote: 'requires a human approver' }, new Set(['S01-P01']), d);
  assert.strictEqual(why, 'company_not_cited');
});
test('a product named in the sentence but not in the cited paragraph is dropped', () => {
  const d = data();
  const why = R.verifySentence({ text: 'Acme uses watsonx Orchestrate for sign off.', pids: ['S01-P01'], quote: 'requires a human approver' }, new Set(['S01-P01']), d);
  assert.strictEqual(why, 'product_not_in_source');
});
test('a pattern sentence must cite two stories', () => {
  const d = data();
  const allowed = new Set(['S01-P01', 'S02-P01']);
  const one = R.verifySentence({ text: 'Acme requires a human approver.', pids: ['S01-P01'], quote: 'requires a human approver' }, allowed, d, { multi: true });
  assert.strictEqual(one, 'single_story');
  const two = R.verifySentence({ text: 'Acme and Birch both put a human before action.', pids: ['S01-P01', 'S02-P01'], quote: 'requires a human approver' }, allowed, d, { multi: true });
  assert.strictEqual(two, null);
});
test('an over-long sentence and "which allows" commentary are dropped', () => {
  const d = data();
  const allowed = new Set(['S01-P01']);
  const long = 'Acme requires a human approver ' + Array(60).fill('again').join(' ') + '.';
  assert.strictEqual(R.verifySentence({ text: long, pids: ['S01-P01'], quote: 'requires a human approver' }, allowed, d), 'too_long');
  assert.strictEqual(R.verifySentence({ text: 'Acme requires a human approver, which allows safe refunds.', pids: ['S01-P01'], quote: 'requires a human approver' }, allowed, d), 'commentary');
});
test('a results section is planned only when the question asks about results', () => {
  const sel = R.retrieve(Q, data(), 10);
  assert(!R.planSections('human approval patterns for agents', sel).some(p => p.cat === 'outcomes'));
});

test('parseSentences tolerates prose around the JSON and rejects junk', () => {
  assert.strictEqual(R.parseSentences('here: {"sentences":[{"text":"a"}]} done').length, 1);
  assert.strictEqual(R.parseSentences('no json'), null);
  assert.strictEqual(R.parseSentences('{"other":1}'), null);
});

/* ── data preparation and retrieval ───────────────────────────────────────── */

test('prepareData drops a stored quote that is not in its block', () => {
  const r = raw();
  r.stories[0].findings.push({ cat: 'human_control', pid: 'S01-P01', quote: 'invented text', note: 'x' });
  const d = R.prepareData(r);
  assert.strictEqual(d.stories[0].findings.length, 1);
  assert(d.dropped >= 1);
});
test('prepareData removes any story that mentions the held term', () => {
  const r = raw();
  r.stories[1].solution = 'Crush Bank used it';
  const d = R.prepareData(r);
  assert(!d.stories.some(s => s.sid === 'S02'));
});
test('retrieval excludes roundups and non-AI stories', () => {
  const sids = R.retrieve(Q, data(), 10).map(x => x.story.sid);
  assert(sids.includes('S01'));
  assert(!sids.includes('S05'), 'roundup returned');
  assert(!sids.includes('S06'), 'non-AI story returned');
});
test('non-AI story is retrievable when the question names Maximo', () => {
  const sids = R.retrieve('Maximo human planner approval', data(), 10).map(x => x.story.sid);
  assert(sids.includes('S06'));
});
test('a pattern needs at least two stories to get a section', () => {
  const sel = R.retrieve(Q, data(), 10);
  const plan = R.planSections(Q, sel);
  assert(plan.some(p => p.cat === 'human_control'));
  assert(!plan.some(p => p.cat === 'outcomes'), 'single-story outcomes became a section');
});

/* ── report assembly ──────────────────────────────────────────────────────── */

test('report matches the frontend contract', async () => {
  const rep = await runWith();
  assert.strictEqual(rep.mode, 'evidence-writer');
  assert.strictEqual(rep.narrative.status, 'written');
  assert(rep.narrative.sections.length >= 1);
  const ids = new Set(rep.sections.flatMap(s => s.cases.map(c => c.id)));
  const refs = [rep.narrative.overview, rep.narrative.answer, ...rep.narrative.sections]
    .filter(Boolean).flatMap(n => n.references.map(r => r.caseId));
  assert(refs.length);
  for (const id of refs) assert(ids.has(id), 'caseId without a case: ' + id);
  for (const c of rep.sections.flatMap(s => s.cases)) {
    assert(/^https:\/\/(www\.)?ibm\.com\//.test(c.source.url), c.source.url);
    for (const k of ['story', 'status', 'beneficiaries', 'finding']) assert.strictEqual(typeof c[k], 'string');
    for (const k of ['metrics', 'excerpts', 'proof']) assert(Array.isArray(c[k]));
  }
  assert.strictEqual(rep.verification.passRate, 1);
});
test('report never cites a roundup or non-AI story', async () => {
  const rep = await runWith();
  const ids = rep.sections.flatMap(s => s.cases.map(c => c.id));
  assert(!ids.includes('S05') && !ids.includes('S06'));
});
test('em dashes in model output are removed', async () => {
  const rep = await runWith(sn => ({ ...sn, text: sn.text.replace('uses', '\u2014 uses') }));
  assert(!JSON.stringify(rep).includes('\u2014'));
});
test('a fabricated quote from the model is dropped and counted', async () => {
  const rep = await runWith(sn => ({ ...sn, quote: 'this was never written' }));
  assert.strictEqual(rep.narrative.status, 'unavailable');
  assert(rep.verification.reasons.quote_not_verbatim >= 1);
  assert.strictEqual(rep.verification.passRate, 0);
});
test('a pid outside the offered evidence is dropped', async () => {
  const rep = await runWith(sn => ({ ...sn, pids: ['S06-P01'] }));
  assert.strictEqual(rep.narrative.status, 'unavailable');
  assert(rep.verification.reasons.pid_not_offered >= 1);
});
test('the held term from the model never reaches the output', async () => {
  const rep = await runWith(sn => ({ ...sn, text: 'CrushBank uses approval.' }));
  assert(!R.HOLD.test(JSON.stringify(rep)));
});
test('LLM errors and unparseable output give an unavailable report, not a throw', async () => {
  const boom = await R.runResearch(Q, data(), async () => { throw new Error('upstream'); });
  assert.strictEqual(boom.narrative.status, 'unavailable');
  assert(boom.verification.llmErrors >= 1);
  const junk = await R.runResearch(Q, data(), async () => 'not json');
  assert.strictEqual(junk.narrative.status, 'unavailable');
  assert(junk.verification.unparseable >= 1);
});
test('the number of LLM calls is capped', async () => {
  let calls = 0;
  await R.runResearch(Q, data(), async (m, o) => { calls++; return stubLlm()(m, o); });
  assert(calls <= 10);
});
test('too few matching stories gives an unavailable report', async () => {
  const rep = await R.runResearch('zzzz qqqq', data(), stubLlm());
  assert.strictEqual(rep.narrative.status, 'unavailable');
});

/* ── job service ──────────────────────────────────────────────────────────── */

const wait = async (svc, id) => {
  for (let i = 0; i < 200; i++) {
    const v = svc.get(id);
    if (v.status !== 'running') return v;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('job did not finish');
};

test('access codes are checked', () => {
  const svc = createResearchService({ data: data(), llm: stubLlm(), codes: ['abc123'] });
  assert(svc.authorized('abc123'));
  assert(!svc.authorized('abc124'));
  assert(!svc.authorized('abc'));
  assert(!svc.authorized(''));
  assert(!svc.authorized(undefined));
  assert(!createResearchService({ data: data(), llm: stubLlm(), codes: [] }).authorized('abc123'));
});
test('open mode needs no code and enforces the daily cap', () => {
  let t = Date.UTC(2026, 0, 1, 12);
  const svc = createResearchService({ data: data(), llm: () => new Promise(() => {}), open: true, dailyMax: 2, maxConcurrent: 10, now: () => t });
  assert(svc.authorized(undefined));
  assert(svc.start(Q).job); assert(svc.start(Q).job);
  const over = svc.start(Q);
  assert.strictEqual(over.status, 503);
  assert(/daily limit/.test(over.error));
  t += 24 * 3600 * 1000;
  assert(svc.start(Q).job);
});
test('per-IP hourly limit applies and expires', () => {
  let t = 0;
  const svc = createResearchService({ data: data(), llm: stubLlm(), codes: ['k'], perIpPerHour: 2, now: () => t });
  assert(!svc.limited('1.1.1.1')); assert(!svc.limited('1.1.1.1'));
  assert(svc.limited('1.1.1.1'));
  assert(!svc.limited('2.2.2.2'));
  t = 3600001;
  assert(!svc.limited('1.1.1.1'));
});
test('a job runs to complete and returns the report', async () => {
  const svc = createResearchService({ data: data(), llm: stubLlm(), codes: ['k'] });
  const { job } = svc.start(Q);
  assert(/^[0-9a-f-]{36}$/.test(job.id));
  const v = await wait(svc, job.id);
  assert.strictEqual(v.status, 'complete');
  assert.strictEqual(v.report.narrative.status, 'written');
  assert.strictEqual(v.error, null);
});
test('a running job exposes progress and no report', () => {
  const svc = createResearchService({ data: data(), llm: () => new Promise(() => {}), codes: ['k'] });
  const { job } = svc.start(Q);
  const v = svc.view(job);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.report, null);
  assert(['reviewing', 'writing', 'synthesizing'].includes(v.progress.phase));
});
test('a job that crashes ends as failed with a generic message', async () => {
  const svc = createResearchService({ data: { stories: [{ sid: 'S01' }], blocks: {} }, llm: stubLlm(), codes: ['k'] });
  const { job } = svc.start(Q);
  const v = await wait(svc, job.id);
  assert.strictEqual(v.status, 'failed');
  assert.strictEqual(v.report, null);
  assert(!/TypeError|undefined|iterable/.test(v.error), v.error);
});
test('concurrency cap returns 503', () => {
  const svc = createResearchService({ data: data(), llm: () => new Promise(() => {}), codes: ['k'], maxConcurrent: 1 });
  assert(svc.start(Q).job);
  const second = svc.start(Q);
  assert.strictEqual(second.status, 503);
});
test('unknown job id returns null and finished jobs expire', async () => {
  let t = 0;
  const svc = createResearchService({ data: data(), llm: stubLlm(), codes: ['k'], ttlMs: 1000, now: () => t });
  assert.strictEqual(svc.get('00000000-0000-0000-0000-000000000000'), null);
  const { job } = svc.start(Q);
  await wait(svc, job.id);
  t = 5000;
  assert.strictEqual(svc.get(job.id), null);
});

/* ── real exported data ───────────────────────────────────────────────────── */

const REAL = path.join(__dirname, '..', 'research', 'research-data.json');
if (fs.existsSync(REAL)) {
  test('real data: 69 stories, no held term, roundups excluded from retrieval', () => {
    const d = R.loadData(REAL);
    assert.strictEqual(d.stories.length, 69);
    assert(!R.HOLD.test(JSON.stringify(d.stories)));
    assert(!R.HOLD.test(JSON.stringify(d.blocks)));
    const sids = R.retrieve(Q, d, 10).map(x => x.story.sid);
    assert(sids.length >= 2);
    for (const bad of ['S15', 'S22', 'S24', 'S26', 'S29', 'S66']) assert(!sids.includes(bad), bad);
  });
  test('real data: end to end with an echo writer gives a clean report', async () => {
    const d = R.loadData(REAL);
    const rep = await R.runResearch(Q, d, stubLlm());
    assert.strictEqual(rep.narrative.status, 'written');
    assert(!R.HOLD.test(JSON.stringify(rep)));
    assert(!JSON.stringify(rep).includes('\u2014'));
    assert.strictEqual(rep.verification.passRate, 1);
    const ids = new Set(rep.sections.flatMap(s => s.cases.map(c => c.id)));
    for (const n of [rep.narrative.overview, rep.narrative.answer, ...rep.narrative.sections].filter(Boolean)) {
      for (const r of n.references) assert(ids.has(r.caseId), r.caseId);
    }
  });
}

/* ── run ──────────────────────────────────────────────────────────────────── */

(async () => {
  console.log('research');
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
  }
  console.log(`${passed}/${tests.length} passed`);
})();
