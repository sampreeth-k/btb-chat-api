'use strict';
const assert = require('assert');
const {
  detectCategoryListingQuery, formatListingAnswer,
  detectCountQuery, formatCountAnswer, detectNamedComparison,
} = require('../lib/listing');
const { makeCitKey, resolveCitations, ensureCitation } = require('../lib/citations');
const { scoreStory, retrieveHybrid } = require('../server.js');
const STORIES = require('../stories.json');

let passed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

const companies = m => new Set(m.stories.map(s => s.company));
const list = q => detectCategoryListingQuery(q, STORIES);

console.log('listing');

test('Maximo list contains Mitie and Tucson Electric Power', () => {
  const c = companies(list('Which customers use IBM Maximo?'));
  assert(c.has('Mitie') && c.has('Tucson Electric Power'));
});

test('Terraform list contains Athena Intelligence and US Open / USTA', () => {
  const m = list('Which customers use HashiCorp Terraform?');
  const names = [...companies(m)].join(' | ');
  assert(/Athena/i.test(names), names);
  assert(/US Open|USTA/i.test(names), names);
});
test('"Which stories involve Confluent?" lists the Confluent stories', () => {
  const m = list('Which stories involve Confluent?');
  assert(m, 'expected a listing match');
  const c = companies(m);
  ['Hemut', 'InfiniteWatch', 'Busie', 'Airy', 'Focal Systems', 'Thunai', 'SupPlant'].forEach(n => assert(c.has(n), 'missing ' + n));
});

test('"Which customer stories feature IBM Bob, and what industries are they in?" lists Bob stories', () => {
  const m = list('Which customer stories feature IBM Bob, and what industries are they in?');
  assert(m, 'expected a listing match for Bob');
  const c = companies(m);
  ['TrilliCom', 'Blue Pearl', 'XDEV Software', 'TechMind', 'Migrato', 'Novadoc', 'Novacomp', 'Avid Solutions'].forEach(n => {
    assert(c.has(n), 'missing Bob customer: ' + n);
  });
});



test('industry lists return every matching story, not a top-5 slice', () => {
  const fin = list('Show me financial services customer stories');
  const health = list('Show me healthcare customer stories');
  assert(fin.stories.length > 5, 'financial services: ' + fin.stories.length);
  assert(health.stories.length >= 4);
  for (const n of ['Changi', 'MyLua', 'ViClinic']) {
    assert([...companies(health)].some(c => c.includes(n)), n + ' missing');
  }
});

test('region list returns all APAC stories', () => {
  const m = list('Show me all APAC customer stories');
  const apac = STORIES.filter(s => s.region === 'APAC' && s.story_type !== 'rollup / insight');
  assert(m.stories.length >= apac.length - 1, `${m.stories.length} vs ${apac.length}`);
  assert(m.stories.every(s => s.region === 'APAC'));
});

test('financial services + Orchestrate combines filters and excludes Spark Compass', () => {
  const m = list('Which financial services customers use watsonx Orchestrate?');
  assert(m, 'expected a listing');
  const c = [...companies(m)];
  assert(!c.includes('Spark Compass'), c.join(', '));
  assert(c.length >= 2);
});

test('questions with a specific angle fall through to retrieval', () => {
  assert.strictEqual(list('What did Mitie achieve with IBM Maximo?'), null);
  assert.strictEqual(list('Healthcare stories in Singapore'), null);
  assert.strictEqual(list('How did customers reduce legacy middleware costs?'), null);
  assert.strictEqual(list('Which customers use watsonx Orchestrate for IT support or help desk?'), null);
});

test('listing answer cites every story once and resolves to sources', () => {
  const m = list('Which customers use IBM Maximo?');
  const answer = formatListingAnswer(m, makeCitKey);
  const res = resolveCitations(answer, m.stories);
  assert(!/\[CIT:/.test(res.answer));
  for (let i = 1; i <= m.stories.length; i++) assert(res.answer.includes(`[S${i}]`), 'missing S' + i);
});

test('count question answers 72 stories: 67 customer + 5 rollups', () => {
  const c = detectCountQuery('How many customer stories do you have in total?', STORIES);
  assert.strictEqual(c.total, 72);
  assert.strictEqual(c.customerStories, 67);
  assert.strictEqual(c.rollups, 5);
  assert(/72/.test(formatCountAnswer(c)));
});

test('count detection ignores filtered and unrelated questions', () => {
  assert.strictEqual(detectCountQuery('How many healthcare stories do you have?', STORIES), null);
  assert.strictEqual(detectCountQuery('What did Mitie achieve with IBM Maximo?', STORIES), null);
});

test('"Compare Migrato and Novacomp" returns both Migrato stories and Novacomp', () => {
  const ids = (detectNamedComparison('Compare Migrato and Novacomp', STORIES) || []).map(s => s.id);
  assert.deepStrictEqual(ids.sort((a, b) => a - b), [19, 40, 43]);
});

test('single-company questions are not treated as comparisons', () => {
  assert.strictEqual(detectNamedComparison('Tell me about Novacomp', STORIES), null);
});

test('ensureCitation adds [S1] after the sentence naming the first company', () => {
  const out = ensureCitation('Intro line. Acme cut costs by 3.5x in 2 weeks. More.', [{ company: 'Acme' }]);
  assert.strictEqual(out, 'Intro line. Acme cut costs by 3.5x in 2 weeks [S1]. More.');
});

test('ensureCitation leaves cited answers and empty source lists alone', () => {
  assert.strictEqual(ensureCitation('Done [S2].', [{ company: 'Acme' }]), 'Done [S2].');
  assert.strictEqual(ensureCitation('No sources.', []), 'No sources.');
  assert.strictEqual(ensureCitation('No end', [{ company: 'Acme' }]), 'No end [S1]');
});

test('Fogel Law Group outranks other stories for the hours-to-minutes document review question', () => {
  const terms = 'which story shows document review going from hours to minutes'
    .split(/\s+/).filter(t => t.length > 1);
  const fogel = STORIES.find(s => s.id === 45);
  const best = STORIES.map(s => ({ s, score: scoreStory(s, terms) })).sort((a, b) => b.score - a.score)[0];
  assert.strictEqual(best.s.id, fogel.id, `top was ${best.s.company}`);
});

test('retrieval returns Fogel Law Group first for that question', async () => {
  const r = await retrieveHybrid('Which story shows document review going from hours to minutes?', 5);
  assert.strictEqual(r.stories[0].id, 45, r.stories.map(s => s.company).join(', '));
});
test('a strong keyword match survives a vector leg that prefers another story', async () => {
  const corpus = require('../corpus.json');
  const chunks = Array.isArray(corpus) ? corpus : corpus.chunks;
  const other = STORIES.find(s => /Claims Connection/i.test(s.company));
  const decoy = chunks.find(c => c.storyId === other.id);
  retrieveHybrid.embedOverride = async () => decoy.embedding;   // vector leg points at the wrong story
  try {
    const r = await retrieveHybrid('Which story shows document review going from hours to minutes?', 5);
    assert(r.stories.slice(0, 2).some(s => s.id === 45), r.stories.map(s => s.company).join(', '));
  } finally { delete retrieveHybrid.embedOverride; }
});



test('a named use case (help desk) only returns stories that mention it', async () => {
  const r = await retrieveHybrid('Which customers use watsonx Orchestrate for IT support or help desk?', 5);
  const names = r.stories.map(s => s.company);
  assert(names.includes('UNACEM') && names.includes('Thunai'), names.join(', '));
  assert(!names.includes('Spark Compass') && !names.includes('Knockri'), names.join(', '));
  assert(!names.some(n => /crushbank/i.test(n)), names.join(', '));
});

test('recency / proof-clip boosts do not pull unrelated stories into results', async () => {
  const r = await retrieveHybrid('Which customers use HashiCorp Terraform for infrastructure automation?', 5);
  const names = r.stories.map(s => s.company);
  assert(!names.includes('Spark Compass'), names.join(', '));
});

(async () => {
  for (const { name, fn } of queue) {
    try { await fn(); passed++; console.log('  ok  ' + name); }
    catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; }
  }
  console.log(`\n${passed} listing tests passed`);
})();
