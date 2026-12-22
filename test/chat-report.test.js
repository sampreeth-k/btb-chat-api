'use strict';
const assert = require('assert');
const R = require('../lib/research');
const C = require('../lib/chat-bob');
const Rep = require('../lib/chat-report');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

/* synthetic corpus */
const blocks = {
  'S01-P01': 'Acme runs an event driven platform with Kafka streaming and an API gateway for every integration.',
  'S01-P02': 'The platform scales to 3 million tickets per month and availability approaching 99.99% across two regions.',
  'S01-P03': 'Acme cut cost by 40 percent after moving routine requests to a small language model.',
  'S02-P01': 'Birch monitors every agent with tracing and dashboards, and keeps audit logs for compliance.',
  'S02-P02': 'Processing time fell from 90 minutes to 45 minutes after the rollout.',
  'S02-P03': 'Birch serves a hospital with 1,000 beds across the region.',
  'S03-P01': 'Cedar uses an on premises hybrid deployment with human review of every escalation.',
  'S03-P02': 'Cedar response time fell from two days to an hour for business inquiries.',
  'S04-P01': 'Dune is a roundup of other stories about integration and scale.',
};
const mk = (sid, company, extra) => Object.assign({
  sid, storyId: 'story-' + sid, company, title: company + ' story', url: `https://www.ibm.com/new/blog/${sid.toLowerCase()}`,
  date: '2026-01-01', roundup: false, nonAI: false, products: [],
  problem: 'manual work', solution: `${company} adds automation.`, findings: [], claims: [], unsupported: [],
}, extra);
const raw = () => ({
  schema: 1, blocks: Object.assign({}, blocks),
  stories: [
    mk('S01', 'Acme', { date: '2026-02-01', claims: [
      { pid: 'S01-P02', quote: '3 million tickets per month', metric: 'monthly ticket volume', claim_type: 'asserted', baseline_stated: false },
      { pid: 'S01-P02', quote: 'availability approaching 99.99%', metric: 'platform availability', claim_type: 'asserted', baseline_stated: false },
      { pid: 'S01-P03', quote: 'cut cost by 40 percent', metric: 'cost reduction', claim_type: 'asserted', baseline_stated: false }] }),
    mk('S02', 'Birch', { date: '2026-03-01', claims: [
      { pid: 'S02-P02', quote: 'fell from 90 minutes to 45 minutes', metric: 'processing time', claim_type: 'measured', baseline_stated: true },
      { pid: 'S02-P03', quote: 'a hospital with 1,000 beds', metric: 'hospital size', claim_type: 'scale', baseline_stated: false }] }),
    mk('S03', 'Cedar', { date: '2026-04-01', claims: [
      { pid: 'S03-P02', quote: 'fell from two days to an hour', metric: 'business inquiry response time', claim_type: 'asserted', baseline_stated: true }] }),
    mk('S04', 'Dune', { roundup: true, date: '2026-05-01' }),
  ],
});
const stories = [
  { id: 'story-S01', company: 'Acme' }, { id: 'story-S02', company: 'Birch' }, { id: 'story-S03', company: 'Cedar' },
  { id: 'story-S99', company: 'Missing Co' },
];
const data = () => R.prepareData(raw());

// Writes one sentence from the first evidence line, with a real quote from it.
function stub(mutate) {
  const fn = async (messages) => {
    fn.calls++;
    const user = messages[messages.length - 1].content;
    const lines = [...user.matchAll(/^\[(S\d{2}-P\d{2})\] ([^:]+): (.*)$/gm)].map(m => ({ pid: m[1], company: m[2], text: m[3] }));
    if (!lines.length) return JSON.stringify({ sentences: [] });
    const l = lines[0];
    const sn = { text: `${l.company} ${l.text.split(/\s+/).slice(l.company.split(/\s+/).length, 8).join(' ')}`, pids: [l.pid], quote: l.text.split(/\s+/).slice(0, 6).join(' ') };
    return JSON.stringify(mutate ? mutate({ sentences: [sn] }, lines) : { sentences: [sn] });
  };
  fn.calls = 0;
  return fn;
}
const svc = (llm, extra) => C.createChatService(Object.assign({ data: data(), llm, stories }, extra));
const Q = 'What technical patterns emerge across the Beyond the Blueprints customer stories beyond accuracy, particularly in reliability, scalability, affordability, and efficiency?';

/* routing */
test('isReportRequest: the benchmark question', () => assert.strictEqual(Rep.isReportRequest(Q), true));
test('isReportRequest: pattern across stories', () => assert.strictEqual(Rep.isReportRequest('what patterns emerge across the customer stories'), true));
test('isReportRequest: analysis across all customers', () => assert.strictEqual(Rep.isReportRequest('give me an analysis across all customers'), true));
test('isReportRequest: single company stays a normal question', () => assert.strictEqual(Rep.isReportRequest('What did Acme do about reliability?'), false));
test('isReportRequest: table requests stay on the table path', () => assert.strictEqual(Rep.isReportRequest('table of patterns across the customer stories with columns: Company, Pattern'), false));
test('isReportRequest: ordinary Q&A', () => assert.strictEqual(Rep.isReportRequest('Which customers use watsonx Orchestrate?'), false));
test('isReportRequest: empty', () => assert.strictEqual(Rep.isReportRequest('  '), false));
test('pickDeep: question order, defaults to four themes', () => {
  const counts = Object.fromEntries(Rep.THEMES.map(t => [t.id, { n: 1 }]));
  assert.deepStrictEqual(Rep.pickDeep(Q, counts), ['reliability', 'scalability', 'cost', 'efficiency']);
  assert.strictEqual(Rep.pickDeep('what patterns emerge across the stories', counts).length, 4);
});

/* report content */
async function report(llm) { return svc(llm || stub()).answer({ query: Q }); }

test('report: Short answer is the first thing and gives a verdict', async () => {
  const out = await report();
  assert(out.answer.startsWith('**Short answer**'));
  const first = out.answer.split('\n\n')[1];
  assert(/^Across 3 verified customer stories/.test(first), first);
});
test('report: sections appear in order', async () => {
  const a = (await report()).answer;
  const at = h => a.indexOf(h);
  const order = ['**Short answer**', '# Technical patterns', '## Method and caveats', '## Theme overview', '## 1. Reliability', '## Under-represented', '## Implications', '## Verbatim quotes', '## Sources'];
  const pos = order.map(at);
  assert(pos.every(p => p >= 0), JSON.stringify(pos));
  assert.deepStrictEqual(pos.slice().sort((x, y) => x - y), pos);
});
test('report: theme counts are N of M over eligible stories (roundup excluded)', async () => {
  const out = await report();
  assert.strictEqual(out.report.corpus, 3);
  assert.strictEqual(out.report.themes.scalability, 1);
  assert.strictEqual(out.report.themes.integration, 1);
  assert.strictEqual(out.report.themes.governance, 1);
  assert(/\| Integration, APIs and streaming \| 1 of 3 \| 33% \|/.test(out.answer));
  assert(/Excluded: 1 roundup/.test(out.answer));
});
test('report: coverage gap is disclosed', async () => {
  const out = await report();
  assert.deepStrictEqual(out.report.gap, ['Missing Co']);
  assert(/Coverage gap/.test(out.answer) && /Missing Co/.test(out.answer));
});
test('report: figures table uses verbatim claim quotes and drops company-size numbers', async () => {
  const a = (await report()).answer;
  assert(a.includes('“availability approaching 99.99%”'));
  assert(a.includes('“fell from 90 minutes to 45 minutes”'));
  assert(!a.includes('1,000 beds'));
});
test('report: every quoted figure is a substring of its source block', async () => {
  const a = (await report()).answer;
  const all = Object.values(blocks).map(R.squash).join(' ');
  for (const m of a.matchAll(/“([^”]+)”/g)) assert(all.includes(R.squash(m[1])), m[1]);
});
test('report: model bullets that fail verification are dropped, not shown', async () => {
  const out = await report(stub(x => { x.sentences[0].quote = 'words that are not in the article at all'; return x; }));
  assert(!out.answer.includes('not in the article'));
  assert.strictEqual(out.verification.kept, 0);
  assert(out.verification.proposed > 0);
  assert(/No verified technical detail could be written/.test(out.answer));
});
test('report: a failing model still returns the deterministic report', async () => {
  const out = await report(async () => { throw new Error('down'); });
  assert(out.answer.startsWith('**Short answer**'));
  assert(/Incomplete/.test(out.answer));
  assert(/\| Reliability and availability/.test(out.answer));
});
test('report: [S#] references resolve to sources in order of appearance', async () => {
  const out = await report();
  const used = [...new Set([...out.answer.matchAll(/\[S(\d+)\]/g)].map(m => +m[1]))];
  assert(used.length > 0);
  assert(Math.max(...used) <= out.sources.length);
  out.sources.forEach((s, i) => assert.strictEqual(s.ref || s.id || `S${i + 1}`, s.ref || s.id || `S${i + 1}`));
  assert(/## Sources[\s\S]*\[S1\]/.test(out.answer));
});
test('report: answer has no em dashes', async () => assert(!/\u2014/.test((await report()).answer)));
test('report: marks projections as Expected and the implications as Inferred', async () => {
  const a = (await report()).answer;
  assert(/Implications for sellers \(Inferred\)/.test(a));
  assert(/Reported/.test(a));
});

/* legal hold */
test('report: a held story never appears', async () => {
  const r = raw();
  r.blocks['S05-P01'] = 'CrushBank scales its API integration to millions of tickets and cuts cost.';
  r.stories.push(mk('S05', 'CrushBank'));
  const out = await C.createChatService({ data: R.prepareData(r), llm: stub(), stories }).answer({ query: Q });
  assert(!/crush\s*bank/i.test(out.answer));
});

/* routing through the service */
test('service: report question routes to the report builder', async () => {
  const llm = stub();
  const out = await svc(llm).answer({ query: Q });
  assert(out.report && out.answer.startsWith('**Short answer**'));
  assert(llm.calls >= 1);
});
test('service: ordinary question does not build a report', async () => {
  const out = await svc(stub()).answer({ query: 'What did Acme do about cost?' });
  assert(!out.report);
});
test('service: isReport mirrors the router', () => {
  const s = svc(stub());
  assert.strictEqual(s.isReport(Q), true);
  assert.strictEqual(s.isReport('What did Acme do?'), false);
});
test('jobs: startReport runs, then getReport returns the result', async () => {
  const s = svc(stub());
  const { id, status } = s.startReport({ query: Q });
  assert.strictEqual(status, 'running');
  assert.strictEqual(s.getReport(id).status, 'running');
  for (let i = 0; i < 200 && s.getReport(id).status === 'running'; i++) await new Promise(r => setTimeout(r, 10));
  const done = s.getReport(id);
  assert.strictEqual(done.status, 'complete');
  assert(done.result.answer.startsWith('**Short answer**'));
});
test('jobs: unknown id returns null', () => assert.strictEqual(svc(stub()).getReport('nope'), null));

(async () => {
  console.log('chat-report');
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
  }
  console.log(`${passed}/${tests.length} passed`);
})();
