'use strict';
const assert = require('assert');
const R = require('../lib/research');
const C = require('../lib/chat-bob');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

/* â”€â”€ synthetic data â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */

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

/* â”€â”€ column parsing â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */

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

/* â”€â”€ tables â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */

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

/* â”€â”€ questions and multi-turn â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */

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
test('qa: library count returns exact totals deterministically without model call', async () => {
  const llm = stub();
  const out = await svc(llm).answer({ query: 'How many customer stories do you have in total?' });
  assert.strictEqual(out.mode, 'library_count');
  assert(/3 stories in total/i.test(out.answer));
  assert.strictEqual(llm.calls.length, 0);
});

/* â”€â”€ admission â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */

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

/* â”€â”€ architecture diagrams â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */

const D = require('../lib/diagrams');
const diagText = 'TRANSCRIPTION\n\nTitle: Acme refund flow\n\nBox 1: Refund Agent\n- Drafts the refund\n\nBox 2: Approval Queue\n- Human approver signs off';
const withDiagram = () => {
  const d = data();
  const out = D.addDiagrams(d, { 1: { id: 'story-S01', ok: true, url: 'x', text: diagText } });
  return { d, out };
};

test('diagrams: transcription becomes S##-D blocks owned by the story', () => {
  const { d, out } = withDiagram();
  assert(out.added >= 1);
  assert.strictEqual(d.blockOwner['S01-D00'], 'S01');
  assert(/^Architecture diagram: /.test(d.blocks['S01-D00']));
  assert(!/TRANSCRIPTION/.test(d.blocks['S01-D00']));
});
test('diagrams: unknown story ids and failed descriptions are skipped', () => {
  const d = data();
  const out = D.addDiagrams(d, { 1: { id: 'nope', ok: true, text: 'x y z' }, 2: { id: 'story-S01', ok: false, text: 'bad' } });
  assert.strictEqual(out.added, 0);
});
test('diagrams: an architecture question offers the diagram block and flags the source', async () => {
  const { d } = withDiagram();
  const llm = async (messages) => {
    const user = messages[messages.length - 1].content;
    assert(/\[S01-D00\] Acme: Architecture diagram:/.test(user));
    return JSON.stringify({ sentences: [{ text: 'The architecture diagram shows an Approval Queue where a human approver signs off.', pids: ['S01-D00'], quote: 'Approval Queue - Human approver signs off' }] });
  };
  const out = await C.createChatService({ data: d, llm, stories: [Object.assign({}, stories[0], { architectureImage: 'https://img.example/a.png' })] })
    .answer({ query: 'What does the Acme architecture diagram show?' });
  assert.strictEqual(out.answer_mode, 'bob_grounded');
  assert.strictEqual(out.sources[0].diagram, true);
  assert.strictEqual(out.sources[0].diagram_url, 'https://img.example/a.png');
});
test('diagrams: a non-architecture question does not offer diagram blocks', async () => {
  const { d } = withDiagram();
  const llm = async (messages) => {
    assert(!/-D\d\d\]/.test(messages[messages.length - 1].content));
    return JSON.stringify({ sentences: [] });
  };
  await C.createChatService({ data: d, llm, stories }).answer({ query: 'How much did Acme cut handling time?' });
});
test('diagrams: a sentence with a label not on the diagram is rejected', async () => {
  const { d } = withDiagram();
  const llm = async () => JSON.stringify({ sentences: [{ text: 'The architecture diagram shows a Vault.', pids: ['S01-D00'], quote: 'Vault' }] });
  const out = await C.createChatService({ data: d, llm, stories }).answer({ query: 'What does the Acme architecture diagram show?' });
  assert.strictEqual(out.answer_mode, 'bob_unverified');
});

/* â”€â”€ run â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */
/* ── uploads ─────────────────────────────────────────────────────────────── */

const { createUploadStore } = require('../lib/upload');
const makeUpload = (blocksObj) => ({ id: 'u1', name: 'plan.pptx', kind: 'document', sid: 'U00', blocks: blocksObj, at: 0, index: null });
const UBLOCKS = {
  'U00-P00': 'Slide 1: Project Zephyr Roadmap',
  'U00-P01': 'Slide 2: Budget is 4.2 million dollars. Launch date is March 9 2027. Sponsor: Dana Whitfield.',
};
// Stub for upload prompts: cites the first evidence line it is shown, or whatever "pick" says.
function uploadStub(pick) {
  const calls = [];
  const fn = async (messages) => {
    const user = messages[messages.length - 1].content;
    calls.push(messages);
    const lines = [...user.matchAll(/^\[(U00-P\d{2})\] Your upload: (.*)$/gm)].map(m => ({ pid: m[1], text: m[2] }));
    const l = pick ? pick(lines) : lines[0];
    return JSON.stringify({ sentences: [{ text: l.text.split(/\s+/).slice(0, 20).join(' '), pids: [l.pid], quote: l.text.split(/\s+/).slice(0, 6).join(' ') }] });
  };
  fn.calls = calls;
  return fn;
}

test('upload: answers only from the document, with a no-link upload source', async () => {
  const llm = uploadStub(ls => ls.find(x => /Budget/.test(x.text)));
  const out = await svc(llm).answer({ query: 'What is the budget?', upload: makeUpload(UBLOCKS) });
  assert.strictEqual(out.answer_mode, 'bob_grounded');
  assert(/Budget is 4\.2 million dollars/.test(out.answer));
  assert.deepStrictEqual(out.sources, [{ ref: 'S1', company: 'Your upload', name: 'plan.pptx', upload: true }]);
  assert.deepStrictEqual(out.upload, { name: 'plan.pptx' });
  const prompt = llm.calls[0][1].content;
  assert(/Document name: plan\.pptx/.test(prompt));
  assert(!/Acme|Birch|Cedar/.test(prompt));            // no Blueprints evidence leaks into an upload question
  assert(/Zephyr Roadmap/.test(prompt));
});

test('upload: a sentence quoting text that is not in the document is dropped', async () => {
  const llm = async () => JSON.stringify({ sentences: [{ text: 'The budget is 9 million dollars.', pids: ['U00-P01'], quote: 'The budget is 9 million dollars' }] });
  const out = await svc(llm).answer({ query: 'budget?', upload: makeUpload(UBLOCKS) });
  assert.strictEqual(out.answer_mode, 'bob_unverified');
  assert.strictEqual(out.verification.reasons.quote_not_verbatim, 1);
  assert(!/9 million/.test(out.answer));
});

test('upload: a number that is not in the document is dropped', async () => {
  const llm = async () => JSON.stringify({ sentences: [{ text: 'The budget is 5 million dollars.', pids: ['U00-P01'], quote: 'Budget is 4.2 million dollars' }] });
  const out = await svc(llm).answer({ query: 'budget?', upload: makeUpload(UBLOCKS) });
  assert.strictEqual(out.verification.reasons.number_not_in_source, 1);
});

test('upload: a block id from the shared articles is rejected', async () => {
  const llm = async () => JSON.stringify({ sentences: [{ text: 'Acme built an agent.', pids: ['S01-P02'], quote: 'Acme built an agent' }] });
  const out = await svc(llm).answer({ query: 'what did Acme build?', upload: makeUpload(UBLOCKS) });
  assert.strictEqual(out.answer_mode, 'bob_unverified');
  assert.strictEqual(out.verification.reasons.pid_not_offered, 1);
});

test('upload: the shared data and index are not changed, and nothing leaks between requests', async () => {
  const d = data();
  const before = JSON.stringify({ b: d.blocks, o: d.blockOwner, s: d.stories.map(x => x.sid) });
  const s = C.createChatService({ data: d, llm: uploadStub(), stories });
  const up = makeUpload(UBLOCKS);
  await s.answer({ query: 'what is this?', upload: up });
  assert.strictEqual(JSON.stringify({ b: d.blocks, o: d.blockOwner, s: d.stories.map(x => x.sid) }), before);
  assert(up.index && up.index.bySid.U00.length === 2);       // the index is cached on the upload, not shared
  const out = await C.createChatService({ data: d, llm: stub(), stories }).answer({ query: 'Which customers used watsonx Orchestrate?' });
  assert(out.sources.length > 0 && !out.sources.some(x => x.upload));
});

test('upload: a long document sends the opening blocks plus the best matches, not everything', async () => {
  const many = {};
  for (let i = 0; i < 40; i++) many[`U00-P${String(i).padStart(2, '0')}`] = i === 33 ? 'The migration cutover happens on a Saturday night in October.' : `Filler paragraph number ${i} about unrelated office matters.`;
  const llm = uploadStub(ls => ls.find(x => /cutover/.test(x.text)) || ls[0]);
  const out = await svc(llm).answer({ query: 'When does the migration cutover happen?', upload: makeUpload(many) });
  const lines = llm.calls[0][1].content.match(/^\[U00-P\d\d\]/gm);
  assert(lines.length <= 10 && lines.length >= 2);
  assert(lines.includes('[U00-P00]') && lines.includes('[U00-P33]'));
  assert(/cutover/.test(out.answer));
});

test('upload: a short follow-up carries the earlier question topic', async () => {
  const many = {};
  for (let i = 0; i < 30; i++) many[`U00-P${String(i).padStart(2, '0')}`] = i === 20 ? 'The sponsor of the programme is Dana Whitfield.' : `Filler paragraph ${i} about unrelated office matters.`;
  const llm = uploadStub(ls => ls.find(x => /sponsor/.test(x.text)) || ls[0]);
  const history = [{ role: 'user', content: 'Who is the sponsor?' }, { role: 'assistant', content: 'The sponsor is somebody.' }];
  await svc(llm).answer({ query: 'and their role?', history, upload: makeUpload(many) });
  assert(/sponsor of the programme/.test(llm.calls[0][1].content));
});

test('upload: a model failure gives null, like the other paths', async () => {
  const out = await svc(async () => { throw new Error('down'); }).answer({ query: 'budget?', upload: makeUpload(UBLOCKS) });
  assert.strictEqual(out, null);
});

test('upload: end to end with the store', async () => {
  const fs = require('fs'); const path = require('path');
  const store = createUploadStore({});
  const r = await store.add({ name: 'small.pptx', buf: fs.readFileSync(path.join(__dirname, 'fixtures', 'small.pptx')) });
  const llm = uploadStub(ls => ls.find(x => /Budget/.test(x.text)) || ls[0]);
  const out = await svc(llm).answer({ query: 'What is the budget?', upload: store.get(r.upload_id) });
  assert.strictEqual(out.answer_mode, 'bob_grounded');
  assert(/4\.2 million/.test(out.answer));
});

/* ── video interviews ────────────────────────────────────────────────────── */

const V = require('../lib/interviews');
const transcript = '[Speaker 2] (0:00:03 - 0:00:20)\nWelcome to client stories, tell us about the refund agent.\n\n[Speaker 1] (0:01:05 - 0:01:40)\nOur approvers used to wait two days, and now the agent drafts every refund so the human approver only signs off.\n\n';
const interview = [{ storyId: 'story-S01', title: 'Acme interview', url: 'https://www.youtube.com/watch?v=abc', transcript }];
const withInterview = () => { const d = data(); const out = V.addInterviews(d, interview); return { d, out }; };

test('interviews: a transcript becomes S##-I blocks with a timestamped link', () => {
  const { d, out } = withInterview();
  assert.strictEqual(out.added, 2);
  assert.strictEqual(d.blockOwner['S01-I01'], 'S01');
  assert(/^Video interview transcript, Speaker 1, 1:05: Our approvers/.test(d.blocks['S01-I01']));
  assert.strictEqual(d.interviews['S01-I01'].url, 'https://www.youtube.com/watch?v=abc&t=65');
  assert.strictEqual(d.interviews['S01-I01'].timestamp, '1:05');
});
test('interviews: an interview for a story the data does not hold is skipped and reported', () => {
  const d = data();
  const out = V.addInterviews(d, [{ storyId: 'nope', title: 't', url: 'https://x.example', transcript }]);
  assert.strictEqual(out.added, 0);
  assert.deepStrictEqual(out.skipped, ['nope']);
});
test('interviews: a non-YouTube link is kept as is', () => {
  assert.strictEqual(V.interviewUrl('https://www.ibm.com/new/blog/x', 65), 'https://www.ibm.com/new/blog/x');
});
test('interviews: an interview question offers spoken passages and the source carries the video link', async () => {
  const { d } = withInterview();
  const llm = async (messages) => {
    const user = messages[messages.length - 1].content;
    assert(/\[S01-I01\] Acme: Video interview transcript, Speaker 1, 1:05:/.test(user));
    return JSON.stringify({ sentences: [{ text: 'In the video interview, the Acme speaker said the agent drafts every refund.', pids: ['S01-I01'], quote: 'the agent drafts every refund' }] });
  };
  const out = await C.createChatService({ data: d, llm, stories }).answer({ query: 'What did Acme say in the video interview about refunds?' });
  assert.strictEqual(out.answer_mode, 'bob_grounded');
  assert.strictEqual(out.sources[0].interviews[0].url, 'https://www.youtube.com/watch?v=abc&t=65');
  assert.strictEqual(out.sources[0].interviews[0].timestamp, '1:05');
});
test('interviews: a question across customers still reaches stories with an interview', async () => {
  const { d } = withInterview();
  const llm = async (messages) => {
    assert(/-I0\d\]/.test(messages[messages.length - 1].content));
    return JSON.stringify({ sentences: [] });
  };
  await C.createChatService({ data: d, llm, stories }).answer({ query: 'What did customers say in their video interviews?' });
});
test('interviews: a sentence quoting words that were not spoken is rejected', async () => {
  const { d } = withInterview();
  const llm = async () => JSON.stringify({ sentences: [{ text: 'In the video interview the speaker praised the dashboard.', pids: ['S01-I01'], quote: 'the dashboard is wonderful' }] });
  const out = await C.createChatService({ data: d, llm, stories }).answer({ query: 'What did Acme say in the video interview?' });
  assert.strictEqual(out.answer_mode, 'bob_unverified');
});
test('interviews: tables are filled from article text only', async () => {
  const { d } = withInterview();
  const seen = [];
  const llm = async (messages) => { seen.push(messages[messages.length - 1].content); return JSON.stringify({ rows: [] }); };
  await C.createChatService({ data: d, llm, stories }).answer({ query: 'Make a table of customers with columns: Company, Problem', tableSpec: undefined });
  assert(seen.length && seen.every(u => !/-I\d\d\]/.test(u)));
});




/* positive statements mode */

const POS_Q = "Create a table of positive statements toward IBM or its products, e.g. Airy 'game-changer'. Columns, in order: text of the compliment, name of the author, their organization, recipient of the compliment (product or individual), Ranking (a score of 1 to 5, where 5 is most positive), any notes or explanation.";
test('positive: the full six-column wording yields six columns in order, with no model call', async () => {
  const llm = stub();
  const out = await svc(llm).answer({ query: POS_Q });
  assert.strictEqual(llm.calls.length, 0);
  assert.deepStrictEqual(out.table.columns, ['Text of the compliment', 'Author', 'Organization', 'Recipient (product or individual)', 'Ranking (1-5)', 'Notes / explanation']);
  assert(out.table.rows.every(r => r.cells.length === 6));
  assert.strictEqual(out.answer_mode, 'bob_grounded');
});
test('positive: an example in the request does not narrow the table', async () => {
  const out = await svc(stub()).answer({ query: POS_Q });
  assert(out.table.total > 20);
  assert(new Set(out.table.rows.map(r => r.company)).size > 5);
});
test('positive: a multi-line request that names Airy as an example still returns every customer', async () => {
  const q = "I'm looking for postive statements toward IBM or it's products.  The Airy \"game-changer\" is a good example.  Create a table with the following columns\r\n\r\ntext of the compliment,\r\nthe name of the author and their organization,\r\nthe recipient of the compliment (product or individual)\r\nRanking (a score of 1 to 5 where 5 is the most positive score possible)\r\nany notes or explanation";
  const out = await svc(stub()).answer({ query: q });
  assert(out.table.total > 20);
  assert(new Set(out.table.rows.map(r => r.company)).size > 5);
  assert.deepStrictEqual(out.table.columns.slice(0, 2), ['Text of the compliment', 'Author']);
  assert(out.table.columns.includes('Ranking (1-5)') && out.table.columns.includes('Notes / explanation'));
  assert(!out.table.columns.includes('Source'));
});
test('positive: rankings are 1 to 5 and sorted highest first', async () => {
  const out = await svc(stub()).answer({ query: POS_Q });
  const r = out.table.rows.map(x => Number(x.cells[4].text));
  assert(r.every(n => n >= 1 && n <= 5));
  assert.deepStrictEqual(r, r.slice().sort((a, b) => b - a));
});
test('positive: several rows can come from one customer', async () => {
  const out = await svc(stub()).answer({ query: 'table of positive statements about Baypoint Advisors' });
  assert(out.table.rows.length > 1);
  assert(out.table.rows.every(r => r.company === 'Baypoint Advisors'));
});
test('positive: an unnamed speaker is shown as not named, never invented', async () => {
  const out = await svc(stub()).answer({ query: 'table of positive statements about Mitie' });
  assert(out.table.rows.length >= 1);
  assert(out.table.rows.some(r => /^Not named/.test(r.cells[1].text)));
});
test('positive: a product filter works', async () => {
  const out = await svc(stub()).answer({ query: 'list the compliments for Maximo as a table' });
  assert(out.table.rows.length >= 1);
  assert(out.table.rows.every(r => /maximo/i.test(r.cells[3].text)));
});
test('positive: fewer than two recognised columns falls back to all seven', async () => {
  const out = await svc(stub()).answer({ query: 'positive statements table', tableSpec: { columns: ['text'] } });
  assert.strictEqual(out.table.columns.length, 7);
});
test('positive: the source column links to the video or article', async () => {
  const out = await svc(stub()).answer({ query: 'positive statements table with columns: compliment, organization, source' });
  assert.deepStrictEqual(out.table.columns, ['Text of the compliment', 'Organization', 'Source']);
  assert(out.table.rows.every(r => /^https:\/\//.test(r.cells[2].href)));
});
test('positive: ordinary tables still go through the normal path', async () => {
  const out = await svc(stub()).answer({ query: 'table of Acme and Birch with columns: Company, Industry' });
  assert.deepStrictEqual(out.table.columns, ['Company', 'Industry']);
  assert.strictEqual(out.table.plain, undefined);
});
test('positive: "top 5" limits the rows', async () => {
  const out = await svc(stub()).answer({ query: 'top 5 positive statements table' });
  assert.strictEqual(out.table.rows.length, 5);
  assert.strictEqual(out.table.truncated, true);
});
test('positive: the curated library includes the clip library rows', async () => {
  const rows = require('../lib/compliments.js').ROWS;
  assert(rows.length >= 64);
  assert(rows.every(r => r.ranking >= 1 && r.ranking <= 5));
  assert(rows.every(r => /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]+&t=\d+s$/.test(r.link) || /^https:\/\//.test(r.link)));
  assert.strictEqual(new Set(rows.map(r => r.text)).size, rows.length);
  assert(rows.some(r => r.org === 'Knockri' && /bolted on/.test(r.text)));
});

(async () => {
  console.log('chat-bob');
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
  }
  console.log(`${passed}/${tests.length} passed`);
})();
