'use strict';
const assert = require('assert');
const R = require('../lib/research');
const C = require('../lib/chat-bob');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

/* ── synthetic data ───────────────────────────────────────────────────────── */

const blocks = {
  'S01-P01': 'Acme faced slow manual refunds, and every refund above 500 dollars waited for a human approver.',
  'S01-P02': 'Acme built an agent with watsonx Orchestrate that drafts each refund for a human approver to sign off.',
  'S01-P03': 'Refund handling time fell by 40 percent after the agent went live.',
  'S02-P01': 'Birch struggled with a backlog of invoices and needed faster matching.',
  'S02-P02': 'Birch deployed an invoice agent that routes every action through a review queue.',
  'S03-P01': 'Cedar built a claims assistant on watsonx Orchestrate and reviewers can override the agent.',
  'S03-P02': 'Cedar cut claim triage from 3 days to 1 day.',
};
const mk = (sid, company, extra) => Object.assign({
  sid, storyId: 'story-' + sid, company, title: company, url: `https://www.ibm.com/new/blog/${sid.toLowerCase()}`,
  date: '2026-01-01', roundup: false, nonAI: false, products: ['watsonx Orchestrate'],
  problem: 'manual review', solution: `${company} adds a human approval step.`, findings: [], claims: [], unsupported: [],
}, extra);
const raw = () => ({
  schema: 1, blocks: Object.assign({}, blocks),
  stories: [mk('S01', 'Acme', { findings: [{ cat: 'human_control', pid: 'S01-P02', quote: 'drafts each refund for a human approver', note: 'draft' }] }),
    mk('S02', 'Birch', { findings: [{ cat: 'human_control', pid: 'S02-P02', quote: 'review queue', note: 'queue' }] }),
    mk('S03', 'Cedar', { findings: [{ cat: 'human_control', pid: 'S03-P01', quote: 'reviewers can override the agent', note: 'override' }] })],
});
const stories = [
  { id: 'story-S01', company: 'Acme', industry: ['Retail'], region: 'EMEA', country: 'UK', date: '2026-02-03', articleUrl: 'https://ibm.example/acme', products: ['watsonx Orchestrate', 'watsonx.ai'] },
  { id: 'story-S02', company: 'Birch', industry: ['Finance', 'Banking'], region: 'NA', country: 'US', date: '2026-01-05', articleUrl: 'https://ibm.example/birch', products: ['Bob'] },
  { id: 'story-S03', company: 'Cedar', industry: ['Insurance'], region: 'APAC', country: 'JP', date: '2026-03-09', articleUrl: 'https://ibm.example/cedar', products: [] },
];
const data = () => R.prepareData(raw());

// Stub llm. Parses "[pid] Company: text" evidence lines. For table calls it answers one cell per
// requested column using the first evidence line of each story; "mutate" can corrupt the result.
function stub(mutate) {
  const calls = [];
  const fn = async (messages) => {
    const user = messages[messages.length - 1].content;
    calls.push(messages);
    const lines = [...user.matchAll(/^\[(S\d{2}-P\d{2})\] ([^:]+): (.*)$/gm)].map(m => ({ pid: m[1], company: m[2], text: m[3] }));
    if (/Story ids, in order:/.test(user)) {
      const sids = /Story ids, in order: ([^\n]+)/.exec(user)[1].split(', ');
      const ncol = (/Columns, in order: ([^\n]+)/.exec(user)[1].match(/\d+\. /g) || []).length;
      const rows = sids.map(sid => {
        const l = lines.find(x => x.pid.startsWith(sid + '-'));
        const quote = l ? l.text.split(/\s+/).slice(0, 6).join(' ') : '';
        const cells = Array.from({ length: ncol }, () => l ? { text: `${l.company} reports it`, pid: l.pid, quote } : null);
        return { sid, cells };
      });
      return JSON.stringify(mutate ? mutate({ rows }, lines) : { rows });
    }
    const l = lines[0];
    const sn = { text: `${l.company} did this`, pids: [l.pid], quote: l.text.split(/\s+/).slice(0, 6).join(' ') };
    return JSON.stringify(mutate ? mutate({ sentences: [sn] }, lines) : { sentences: [sn] });
  };
  fn.calls = calls;
  return fn;
}
const svc = (llm, extra) => C.createChatService(Object.assign({ data: data(), llm, stories }, extra));

/* ── column parsing ───────────────────────────────────────────────────────── */

test('parseColumns: "columns: A, B and C"', () => {
  assert.deepStrictEqual(C.parseColumns('make a table with columns: Company, Problem and Outcome').columns, ['Company', 'Problem', 'Outcome']);
});
test('parseColumns: pipe header', () => {
  assert.deepStrictEqual(C.parseColumns('table | Company | Industry | Results |').columns, ['Company', 'Industry', 'Results']);
});
test('parseColumns: no columns returns null', () => {
  assert.strictEqual(C.parseColumns('show me a table of agents'), null);
});
test('parseColumns caps at 8 columns', () => {
  assert.strictEqual(C.parseColumns('columns: a1, b2, c3, d4, e5, f6, g7, h8, i9, j10').columns.length, 8);
});
test('parseTableEdit: add and remove', () => {
  assert.deepStrictEqual(C.parseTableEdit('add a column for Risks'), { add: ['Risks'], drop: [] });
  assert.deepStrictEqual(C.parseTableEdit('remove the Industry column'), { add: [], drop: ['Industry'] });
  assert.strictEqual(C.parseTableEdit('what products did Acme use'), null);
});
test('metaKind maps known columns', () => {
  assert.strictEqual(C.metaKind('Industry'), 'industry');
  assert.strictEqual(C.metaKind('IBM products'), 'products');
  assert.strictEqual(C.metaKind('Outcome'), null);
});
test('isFollowUp', () => {
  assert.strictEqual(C.isFollowUp('and for them?'), true);
  assert.strictEqual(C.isFollowUp('which customers used watsonx Orchestrate in finance operations'), false);
});

/* ── tables ───────────────────────────────────────────────────────────────── */

test('table: meta columns come from stories.json without the model', async () => {
  const llm = stub();
  const out = await svc(llm).answer({ query: 'table of Acme and Birch with columns: Company, Industry, Region, Products' });
  assert.strictEqual(llm.calls.length, 0);
  assert.deepStrictEqual(out.table.columns, ['Company', 'Industry', 'Region', 'Products']);
  assert.strictEqual(out.table.rows[1].cells[1].text, 'Finance / Banking');
  assert.strictEqual(out.table.rows[0].cells[3].text, 'watsonx Orchestrate, watsonx.ai');
  assert.strictEqual(out.answer_mode, 'bob_grounded');
});
test('table: an industry word filters on the stories.json industry label', async () => {
  const out = await svc(stub()).answer({ query: 'table of banking customers with company, region' });
  assert.deepStrictEqual(out.table.rows.map(r => r.company), ['Birch']);
});
test('table: a region word filters on the stories.json region', async () => {
  const out = await svc(stub()).answer({ query: 'table of insurance in APAC with company, country' });
  assert.deepStrictEqual(out.table.rows.map(r => r.company), ['Cedar']);
  assert.deepStrictEqual(out.table.columns, ['company', 'country']);
});
test('table: industry and region with no match says so and never calls the model', async () => {
  const llm = stub();
  const out = await svc(llm).answer({ query: 'table of retail in APAC with company, problem' });
  assert.strictEqual(llm.calls.length, 0);
  assert.strictEqual(out.table, undefined);
  assert.strictEqual(out.answer_mode, 'bob_no_evidence');
});
test('parseColumns: a closing "with a, b and c" list is read as columns', () => {
  assert.deepStrictEqual(C.parseColumns('table of insurers with company, region and outcome').columns, ['company', 'region', 'outcome']);
});

test('table: Company column is added when missing', async () => {
  const out = await svc(stub()).answer({ query: 'table of Acme with columns: Region' });
  assert.deepStrictEqual(out.table.columns, ['Company', 'Region']);
});
test('table: model cells are verified and kept', async () => {
  const out = await svc(stub()).answer({ query: 'table of Acme and Birch with columns: Company, Problem' });
  const c = out.table.rows[0].cells[1];
  assert.strictEqual(c.kind, 'fact');
  assert(c.quote.length > 0);
  assert(out.table.markdown.includes('[S1]'));
  assert.strictEqual(out.verification.kept, 2);
});
test('table: unverified cell becomes Not stated', async () => {
  const llm = stub((j) => { j.rows[0].cells[0].quote = 'a quote that is not in the article'; return j; });
  const out = await svc(llm).answer({ query: 'table of Acme and Birch with columns: Company, Problem' });
  assert.strictEqual(out.table.rows[0].cells[1].text, 'Not stated');
  assert.strictEqual(out.table.rows[1].cells[1].kind, 'fact');
});
test('table: cell citing another story is rejected', async () => {
  const llm = stub((j) => { j.rows[0].cells[0].pid = 'S02-P01'; return j; });
  const out = await svc(llm).answer({ query: 'table of Acme and Birch with columns: Company, Problem' });
  assert.strictEqual(out.table.rows[0].cells[1].text, 'Not stated');
  assert.strictEqual(out.verification.reasons.wrong_story, 1);
});
test('table: invented number is rejected', async () => {
  const llm = stub((j) => { j.rows[0].cells[0].text = 'Acme cut cost by 77 percent'; return j; });
  const out = await svc(llm).answer({ query: 'table of Acme and Birch with columns: Company, Problem' });
  assert.strictEqual(out.table.rows[0].cells[1].text, 'Not stated');
});
test('table: null cell becomes Not stated', async () => {
  const llm = stub((j) => { j.rows[1].cells[0] = null; return j; });
  const out = await svc(llm).answer({ query: 'table of Acme and Birch with columns: Company, Problem' });
  assert.strictEqual(out.table.rows[1].cells[1].text, 'Not stated');
});
test('table: unparseable model output returns null (route reports an error)', async () => {
  const out = await svc(async () => 'not json').answer({ query: 'table of Acme with columns: Company, Problem' });
  assert.strictEqual(out, null);
});
test('table: model error returns null', async () => {
  const out = await svc(async () => { throw new Error('down'); }).answer({ query: 'table of Acme with columns: Company, Problem' });
  assert.strictEqual(out, null);
});
test('table: default columns are announced', async () => {
  const out = await svc(stub()).answer({ query: 'give me a table of Acme' });
  assert.strictEqual(out.table.defaulted, true);
  assert(/did not name columns/.test(out.answer));
});
test('table: tableSpec body field sets the columns', async () => {
  const out = await svc(stub()).answer({ query: 'Acme and Cedar please', tableSpec: { columns: ['Company', 'Risks'] } });
  assert.deepStrictEqual(out.table.columns, ['Company', 'Risks']);
  assert.strictEqual(out.table.rows.length, 2);
});
test('table: history_note round-trips so a later column can be added', async () => {
  const s = svc(stub());
  const first = await s.answer({ query: 'table of Acme and Birch with columns: Company, Industry' });
  assert(/^\[Table: columns=Company \| Industry; stories=Acme, Birch\]/.test(first.history_note));
  const history = [{ role: 'user', content: 'table of Acme and Birch with columns: Company, Industry' }, { role: 'assistant', content: first.history_note }];
  const second = await s.answer({ query: 'add a column for Problem', history });
  assert.deepStrictEqual(second.table.columns, ['Company', 'Industry', 'Problem']);
  assert.deepStrictEqual(second.table.rows.map(r => r.company), ['Acme', 'Birch']);
});
test('table: remove a column on a previous table', async () => {
  const s = svc(stub());
  const history = [{ role: 'assistant', content: '[Table: columns=Company | Industry | Region; stories=Acme, Cedar] 2 stories tabulated.' }];
  const out = await s.answer({ query: 'remove the Industry column', history });
  assert.deepStrictEqual(out.table.columns, ['Company', 'Region']);
  assert.strictEqual(out.table.rows.length, 2);
});
test('table: more than 15 stories is truncated and says so', async () => {
  const d = data();
  const many = [];
  for (let i = 10; i < 30; i++) {
    const sid = 'S' + i;
    d.stories.push(mk(sid, 'Firm' + String.fromCharCode(97 + (i % 26)) + i, { _tokens: ['agent'] }));
    many.push(sid);
  }
  const out = await C.createChatService({ data: d, llm: stub(), stories }).answer({ query: 'table of agent stories with columns: Company, Region' });
  assert.strictEqual(out.table.rows.length, 15);
  assert.strictEqual(out.table.truncated, true);
});

/* ── questions and multi-turn ─────────────────────────────────────────────── */

test('qa: verified sentence gets a citation and a source', async () => {
  const out = await svc(stub()).answer({ query: 'How did Acme handle refunds?' });
  assert.strictEqual(out.answer_mode, 'bob_grounded');
  assert(/\[S1\]/.test(out.answer));
  assert.strictEqual(out.sources[0].company, 'Acme');
  assert.strictEqual(out.sources[0].url, 'https://ibm.example/acme');
});
test('qa: unverifiable output is reported, never shown', async () => {
  const llm = stub((j) => { j.sentences[0].quote = 'invented words not in any article'; return j; });
  const out = await svc(llm).answer({ query: 'How did Acme handle refunds?' });
  assert.strictEqual(out.answer_mode, 'bob_unverified');
  assert(!/Acme did this/.test(out.answer));
});
test('qa: no matching story gives a no-evidence answer without calling the model', async () => {
  const llm = stub();
  const out = await svc(llm).answer({ query: 'zzzz qqqq' });
  assert.strictEqual(out.answer_mode, 'bob_no_evidence');
  assert.strictEqual(llm.calls.length, 0);
});
test('qa: model error returns null', async () => {
  assert.strictEqual(await svc(async () => { throw new Error('down'); }).answer({ query: 'How did Acme handle refunds?' }), null);
});
test('multi-turn: a pronoun follow-up keeps the company from the previous turn', async () => {
  const llm = stub();
  const history = [
    { role: 'user', content: 'How did Birch handle invoices?' },
    { role: 'assistant', content: 'Birch routes every action through a review queue.' },
  ];
  const out = await svc(llm).answer({ query: 'and what were their results?', history });
  assert.strictEqual(out.sources[0].company, 'Birch');
  assert(/Conversation so far/.test(llm.calls[0][1].content));
});
test('multi-turn: a new named company overrides the history', async () => {
  const history = [{ role: 'user', content: 'How did Birch handle invoices?' }, { role: 'assistant', content: 'Birch routes actions.' }];
  const out = await svc(stub()).answer({ query: 'What about Cedar?', history });
  assert.strictEqual(out.sources[0].company, 'Cedar');
});
test('multi-turn: "which of these" after a table is scoped to the tabulated stories', async () => {
  const history = [{ role: 'assistant', content: '[Table: columns=Company | Industry; stories=Acme, Birch] 2 stories tabulated.' }];
  const out = await svc(stub()).answer({ query: 'Which of these handled refunds?', history });
  const names = out.sources.map(s => s.company);
  assert(names.length && names.every(n => n === 'Acme' || n === 'Birch'));
});
test('qa: bullet requests render one bullet per sentence', async () => {
  const out = await svc(stub()).answer({ query: 'List how Acme handled refunds in bullets' });
  assert(/^- /.test(out.answer));
});
test('history_note for answers drops the citation tags', async () => {
  const out = await svc(stub()).answer({ query: 'How did Acme handle refunds?' });
  assert(!/\[S\d+\]/.test(out.history_note));
});

/* ── admission ────────────────────────────────────────────────────────────── */

test('admit: per-IP hourly limit', () => {
  let t = 0;
  const s = svc(stub(), { perIpPerHour: 2, now: () => t });
  assert.strictEqual(s.admit('1.1.1.1'), null);
  assert.strictEqual(s.admit('1.1.1.1'), null);
  assert.strictEqual(s.admit('1.1.1.1').status, 429);
  assert.strictEqual(s.admit('2.2.2.2'), null);
  t += 3600001;
  assert.strictEqual(s.admit('1.1.1.1'), null);
});
test('admit: daily cap resets the next day', () => {
  let t = Date.parse('2026-05-01T10:00:00Z');
  const s = svc(stub(), { dailyMax: 2, perIpPerHour: 99, now: () => t });
  assert.strictEqual(s.admit('a'), null);
  assert.strictEqual(s.admit('b'), null);
  assert.strictEqual(s.admit('c').status, 503);
  t += 86400000;
  assert.strictEqual(s.admit('c'), null);
});
test('admit: concurrency cap', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const slow = async () => { await gate; return JSON.stringify({ sentences: [] }); };
  const s = svc(slow, { maxConcurrent: 1 });
  const p = s.answer({ query: 'How did Acme handle refunds?' });
  assert.strictEqual(s.admit('x').status, 503);
  release(); await p;
  assert.strictEqual(s.admit('x'), null);
});

/* ── run ──────────────────────────────────────────────────────────────────── */

(async () => {
  console.log('chat-bob');
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
  }
  console.log(`${passed}/${tests.length} passed`);
})();
