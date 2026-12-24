'use strict';
// Catalog questions (counts, overlaps, lists, video inventory) are computed from stories.json, and the
// follow-up that asks for interviews reuses the previous question's filters.
const assert = require('assert');
const Catalog = require('../lib/catalog');
const Clips = require('../lib/clips');
const research = require('../lib/research');
const { createChatService } = require('../lib/chat-bob');
const raw = require('../stories.json');
const STORIES = Array.isArray(raw) ? raw : raw.stories;

let passed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }
const ask = q => { const spec = Catalog.detectCatalogQuery(q, STORIES); return spec && Catalog.answerCatalog(spec, STORIES); };

console.log('catalog');

const Q1 = 'How many individual customer stories in Story Explorer are tagged IBM Bob in the catalog? Count each story once, exclude rollups, and break the count down by catalog region.';
const Q2 = 'How many individual customer stories are tagged Financial Services, Insurance, or both? Give the count for each tag, the overlap, and the deduplicated total.';
const Q3 = 'Which AMER customer stories are tagged with both IBM watsonx Orchestrate and IBM watsonx.ai? Give the exact count and link each matching story. Exclude rollups.';
const Q4 = 'How many Story Explorer entries have a playable story video? Break the total into individual customer stories and rollup or insight entries. Count each catalog entry once and keep Voice of customer clips out of this total.';

test('Q1: IBM Bob customer stories, rollups excluded, grouped by region', () => {
  const a = ask(Q1);
  assert.strictEqual(a.count, 10);
  assert(/from 9 distinct customers/.test(a.text));
  for (const r of ['AMER (2 stories)', 'APAC (2 stories)', 'EMEA (5 stories)', 'Multi-region (1 story)']) assert(a.text.includes(r), r);
});

test('Q2: Financial Services 11, Insurance 5, both 4, either 12', () => {
  const a = ask(Q2);
  assert(/Financial Services 11, Insurance 5, both 4, either 12/.test(a.text));
  assert(/11 \+ 5 − 4 = 12/.test(a.text));
});

test('Q3: nine AMER stories carry both products, with the catalog primary product', () => {
  const a = ask(Q3);
  assert.strictEqual(a.count, 9);
  assert(/Orchestrate on 5 of the 9/.test(a.text));
});

test('Q4: 24 entries with video, 20 customer stories and 4 rollups', () => {
  const a = ask(Q4);
  assert.strictEqual(a.count, 24);
  assert(/20 customer stories and 4 rollup/.test(a.text));
});

test('a question that is not about tags is left to the model', () => {
  assert.strictEqual(Catalog.detectCatalogQuery('What did Mitie say about ticket resolution?', STORIES), null);
});

test('follow-up asks for interviews of the same stories and lists customers without a clip', async () => {
  const clips = Clips.loadClips();
  const data = research.loadData();
  Clips.addClips(data, clips, STORIES);
  const svc = createChatService({ data, llm: async () => { throw new Error('the model must not be called'); }, stories: STORIES, engine: 'bob', clips });
  const first = await svc.answer({ query: Q3 });
  const out = await svc.answer({
    query: 'Of those customers, which have a video interview that actually describes the workflow from the written story? Keep the same region and product filters.',
    history: [{ role: 'user', content: Q3 }, { role: 'assistant', content: first.history_note }],
  });
  assert.strictEqual(out.retrieval_mode, 'catalog');
  for (const t of ['8:35–8:45', '14:19–14:41', '22:09–22:37', '20:32–21:04']) assert(out.answer.includes(t), t);
  assert(/Could not verify a matching interview \(7\)/.test(out.answer));
  assert(/Grambling State University/.test(out.answer.split('Could not verify')[1]));
});

(async () => {
  for (const { name, fn } of queue) { await fn(); passed++; console.log('  ok  ' + name); }
  console.log(passed + ' passed');
})().catch(e => { console.error(e); process.exit(1); });
