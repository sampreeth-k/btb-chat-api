/**
 * lib/listing.js — deterministic "list / count / compare" detectors
 *
 * Relevance retrieval returns a handful of stories (top_k, then a 70% relative
 * cut-off), which is wrong for questions whose answer is a complete list:
 *   "Show me healthcare stories", "Which customers use IBM Maximo?",
 *   "How many customer stories do you have?", "Compare Migrato and Novacomp".
 * These detectors resolve such questions from story metadata in code, so the
 * list is complete and the counts are exact. Each returns null when the question
 * is anything else, so normal retrieval still handles it.
 *
 * Pure functions: the story list is passed in, nothing here reads server state.
 */

'use strict';

const { namedCompanyStoryIds } = require('./conversation');

const isRollup = s => (s.story_type || '').toLowerCase().trim() === 'rollup / insight';

/** Groups stories by customer so a customer with two stories counts once. */
function groupByCompany(stories) {
  const groups = new Map();
  for (const s of stories) {
    const k = (s.company || '').toLowerCase().trim();
    if (!groups.has(k)) groups.set(k, { company: s.company, stories: [] });
    groups.get(k).stories.push(s);
  }
  return [...groups.values()];
}

/** Same customer under two spellings, e.g. "Avid Solutions / GovPulse.io" and "Avid Solutions". */
const customerKey = s => String(s.company || '').split(/\s*[/(]/)[0].toLowerCase().trim();

const asText = v => (Array.isArray(v) ? v.join(' ') : String(v || ''));
const globalRe = re => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');

/* ── Category filters ─────────────────────────────────────────────────────── */
// `query` finds the phrase in the question; `field` tests the story's metadata.
// Industry tags are free text ("Government / Public Safety", "Legal Tech"), so
// each category lists every spelling used in the library.

const INDUSTRIES = [
  { label: 'insurance', query: /\binsurance\b/i, field: /insurance/i },
  { label: 'financial services', query: /\bfinancial services\b|\bfinance\b|\bbanking\b|\bbanks\b|\bfintech\b/i,
    field: /financial|banking|fintech|insurance/i },
  { label: 'healthcare', query: /\bhealth\s?care\b|\bmedical\b|\bclinical\b/i, field: /health/i },
  { label: 'transportation and logistics', query: /\btransport(?:ation)?\b|\blogistics\b|\bfleet\b|\baviation\b|\bairlines?\b|\bautomotive\b/i,
    field: /transport|logistics|aviation|automotive/i },
  { label: 'legal technology', query: /\blegal(?:\s+tech(?:nology)?)?\b|\blaw\s+firms?\b/i, field: /legal/i },
  { label: 'government and public sector', query: /\bgovernment(?:\s+(?:and|&)\s+public\s+sector)?\b|\bpublic\s+sector\b|\bpublic\s+safety\b/i,
    field: /government|public/i },
  { label: 'education', query: /\beducation(?:al)?\b|\bschools?\b|\buniversit(?:y|ies)\b/i, field: /education/i },
  { label: 'retail', query: /\bretail(?:ers?)?\b/i, field: /retail/i },
  { label: 'hospitality and travel', query: /\bhospitality\b|\btravel\b|\bhotels?\b|\btourism\b/i, field: /hospitality|travel/i },
  { label: 'sports and entertainment', query: /\bsports?\b|\bentertainment\b/i, field: /\bsports?\b|entertainment/i },
  { label: 'manufacturing', query: /\bmanufacturing\b/i, field: /manufacturing|industrial/i },
  { label: 'agriculture', query: /\bagricultur(?:e|al)\b|\bagtech\b/i, field: /agricult/i },
  { label: 'real estate', query: /\breal estate\b|\bproptech\b|\bhousing\b/i, field: /real estate|proptech|housing/i },
  { label: 'energy and utilities', query: /\benergy\b|\butilities\b/i, field: /energy|utilities/i },
  { label: 'human resources', query: /\bhuman resources\b|\bhr\b|\brecruit(?:ing|ment)\b/i, field: /human resources/i },
];

const REGIONS = [
  { label: 'APAC', query: /\bapac\b|\basia[- ]pacific\b/i },
  { label: 'EMEA', query: /\bemea\b|\beurope(?:an)?\b/i },
  { label: 'AMER', query: /\bamer\b|\bamericas?\b|\bnorth america\b/i },
];

// Themes are matched on themes + tags + title (not the long free-text fields,
// which mention almost every topic in passing).
const THEMES = [
  { label: 'agentic AI', query: /\bagentic(?:\s+ai)?\b|\bai\s+agents?\b|\bagents\b/i, field: /agentic|ai agents?|\bagents?\b/i },
  { label: 'real-time data streaming', query: /\breal[- ]time\s+(?:data\s+)?streaming\b|\bdata\s+streaming\b|\bevent\s+streaming\b|\bstreaming\b/i,
    field: /stream|kafka|confluent/i },
  { label: 'modernization', query: /\b(?:mainframe|application|app|code|legacy)\s+moderni[sz]ation\b|\bmoderni[sz]ation\b|\bmainframe\b/i,
    field: /mainframe|application moderni|legacy moderni|code moderni|java moderni|api moderni|websphere/i },
];

// Only meaningful when combined with another filter ("EMEA stories about AI").
const AI_QUERY = /\b(?:generative\s+ai|artificial intelligence|ai)\b/i;
const AI_FIELD = /\bai\b|artificial intelligence/i;

// Words that may remain once every filter phrase is removed. Anything else
// ("for IT support", "reduce legacy middleware costs") means the question has a
// specific angle, so it goes through relevance retrieval instead.
const FILLER = new Set(['which','what','are','is','the','stories','story','customers','customer','companies','company',
  'show','me','list','all','every','of','in','or','and','that','with','how','many','there','do','does','you','we',
  'have','has','any','case','studies','study','a','an','by','for','about','on','using','use','uses','used','examples',
  'example','from','our','your','tell','give','some','more','ibm','cloud','sector','sectors','operations',
  'operational','industry','industries','region','regions','based','working','their','they','to','can','i','see','find','get',
  'involve','involves','involving','involved','include','includes','including','feature','features','featuring',
  'mention','mentions','built','powered','run','running','runs','leverage','leverages','leveraging']);

const industryText = s => asText(s.industry);
const themeText = s => asText(s.themes) + ' ' + asText(s.tags) + ' ' + (s.title || '');

function storyHaystack(s) {
  return [s.title, s.description, s.primaryProduct, s.primaryIBMProduct, asText(s.products), asText(s.tags),
    asText(s.searchAliases), asText(s.precisionSearchTerms), s.searchText || ''].join(' ');
}

/* ── Product filters ──────────────────────────────────────────────────────── */
// Matched against product-bearing fields only (not the long searchText, where a
// product is often just mentioned in passing).
const PRODUCTS = [
  { label: 'IBM Maximo', query: /\bmaximo\b/i },
  { label: 'HashiCorp Terraform', query: /\bterraform\b|\bhashicorp\b/i },
  { label: 'Confluent', query: /\bconfluent\b/i },
  { label: 'IBM Planning Analytics', query: /\bplanning analytics\b/i },
  { label: 'WebSphere Liberty', query: /\bwebsphere(?:\s+liberty)?\b|\bopen liberty\b|\bliberty\b/i, field: /websphere|liberty/i },
  { label: 'IBM Concert', query: /\bconcert\b/i },
  { label: 'IBM Instana', query: /\binstana\b/i },
  { label: 'IBM Cognos Analytics', query: /\bcognos\b/i },
  { label: 'IBM Db2', query: /\bdb2\b/i },
  { label: 'IBM MQ', query: /\bibm mq\b/i, field: /\bmq\b/i },
  { label: 'Red Hat OpenShift', query: /\bopenshift\b/i },
  { label: 'IBM Guardium', query: /\bguardium\b/i },
  { label: 'IBM Granite', query: /\bgranite\b/i },
  { label: 'IBM watsonx Orchestrate', query: /\bwatsonx\s+orchestrate\b|\borchestrate\b/i, field: /orchestrate/i },
  { label: 'IBM watsonx.ai', query: /\bwatsonx\.ai\b/i },
  { label: 'IBM watsonx.data', query: /\bwatsonx\.data\b/i },
  { label: 'IBM watsonx.governance', query: /\bwatsonx\.governance\b/i },
  { label: 'IBM API Connect', query: /\bapi\s+connect\b/i },
  { label: 'IBM OpenPages', query: /\bopenpages\b/i },
  { label: 'IBM webMethods', query: /\bwebmethods\b/i },
  { label: 'IBM Cloud Code Engine', query: /\b(?:ibm\s+)?(?:cloud\s+)?code\s*engine\b/i, field: /code\s*engine/i },
  { label: 'IBM Bob', query: /\bibm\s+bob\b|\bbob\b/i, field: /\bbob\b/i },
];

function productText(s) {
  return [s.title, s.primaryProduct, s.primaryIBMProduct, asText(s.products), asText(s.otherIBMProducts),
    asText(s.tags), asText(s.searchAliases), asText(s.technologies)].join(' ');
}

/** Matches a filter's phrase in the question and returns the question with it removed. */
function strip(rest, re) {
  const g = globalRe(re);
  return g.test(rest) ? { hit: true, rest: rest.replace(globalRe(re), ' ') } : { hit: false, rest };
}

function parseFilters(query) {
  let rest = ' ' + String(query || '').toLowerCase().replace(/[?.!,;:"“”]/g, ' ').replace(/\bwatsonx\s+orchestrate\b/g, 'watsonx orchestrate') + ' ';
  const f = { products: [], themes: [], industries: [], regions: [], ai: false };
  // watsonx.ai / watsonx.data are removed with their dot intact, so strip products first.
  for (const p of PRODUCTS) {
    // "?." was removed above, so allow the dot to survive for product names only.
    const q = String(query || '').toLowerCase().replace(/[?!,;:"“”]/g, ' ') + ' ';
    if (p.query.test(q)) { f.products.push(p); }
  }
  // Rebuild `rest` keeping dots inside product names, then strip every matched phrase.
  rest = ' ' + String(query || '').toLowerCase().replace(/[?!,;:"“”]/g, ' ') + ' ';
  for (const p of f.products) rest = rest.replace(globalRe(p.query), ' ');
  rest = rest.replace(/[.]/g, ' ');
  for (const t of THEMES) { const r = strip(rest, t.query); if (r.hit) { f.themes.push(t); rest = r.rest; } }
  for (const i of INDUSTRIES) { const r = strip(rest, i.query); if (r.hit) { f.industries.push(i); rest = r.rest; } }
  for (const g of REGIONS) { const r = strip(rest, g.query); if (r.hit) { f.regions.push(g); rest = r.rest; } }
  const ai = strip(rest, AI_QUERY);
  if (ai.hit) { f.ai = true; rest = ai.rest; }
  f.rest = rest.split(/\s+/).filter(Boolean);
  f.count = f.products.length + f.themes.length + f.industries.length + f.regions.length;
  return f;
}

const NOUN_RE = /\b(?:stories|story|customers?|companies|company|case studies|examples?|use cases?|industr(?:y|ies)|sectors?|verticals?)\b/i;

/**
 * "Show me healthcare stories", "Which customers use IBM Maximo?", "EMEA customer
 * stories about AI". Filters combine with AND across kinds (industry, region,
 * theme, product) and OR within a kind. Returns
 * { productKey, subject, criteria, stories, companies } or null.
 */
function detectCategoryListingQuery(query, stories) {
  if (!NOUN_RE.test(query)) return null;
  const f = parseFilters(query);
  if (!f.count) return null;
  if (f.rest.some(w => !FILLER.has(w))) return null;
  // A question that names a customer is about that customer, not a category.
  if (namedCompanyStoryIds(query, stories).size) return null;

  const matches = stories.filter(s => {
    if (isRollup(s)) return false;
    if (f.products.length && !f.products.some(p => (p.field || p.query).test(productText(s)))) return false;
    if (f.themes.length && !f.themes.some(t => t.field.test(themeText(s)))) return false;
    if (f.industries.length && !f.industries.some(i => i.field.test(industryText(s)))) return false;
    if (f.regions.length && !f.regions.some(g => (s.region || '').toUpperCase() === g.label)) return false;
    if (f.ai && !AI_FIELD.test(themeText(s) + ' ' + industryText(s))) return false;
    return true;
  });
  if (!matches.length) return null;

  const criteria = [
    ...f.regions.map(g => g.label), ...f.industries.map(i => i.label), ...f.themes.map(t => t.label),
    ...(f.ai ? ['AI'] : []), ...f.products.map(p => p.label),
  ];
  const sorted = matches.slice().sort((a, b) => customerKey(a).localeCompare(customerKey(b)));
  return { productKey: criteria.join(' + '), subject: criteria.join(' and '), criteria,
    stories: sorted, companies: groupByCompany(sorted) };
}

/** First sentence of the story's outcome, trimmed to a readable one-line headline. */
function headline(s, max) {
  const text = String(s.businessOutcome || s.description || s.title || '').replace(/\s+/g, ' ').trim();
  const first = (text.match(/^.*?[.!?](?=\s|$)/) || [text])[0];
  if (first.length <= max) return first.replace(/[.]$/, '') + '.';
  // Too long: stop at the last clause boundary so the line reads as a complete thought.
  const window = first.slice(0, max);
  const boundary = Math.max(window.lastIndexOf(','), window.lastIndexOf(';'), window.lastIndexOf(' — '));
  let cut = boundary >= 60 ? window.slice(0, boundary) : window.replace(/\s+\S*$/, '');
  // Never end on a dangling connector ("... and", "... with the").
  cut = cut.replace(/(?:[,;:\s]+|\s+(?:and|or|but|to|with|the|a|an|of|in|on|for|by|from|as|at|that|than)\b)+$/i, '');
  return cut + '.';
}

/**
 * Deterministic answer for a category listing: the count sentence and one line per
 * customer, built from the same list that is returned as sources, so nothing can
 * be dropped or truncated by a model. `cite(id)` produces the CIT token.
 */
function formatListingAnswer(match, cite) {
  const storyN = match.stories.length;
  const companyN = match.companies.length;
  const noun = storyN === 1 ? 'customer story' : 'customer stories';
  const head = `There ${storyN === 1 ? 'is' : 'are'} ${storyN} ${noun} matching ${match.subject}` +
    (storyN === companyN ? ':' : `, from ${companyN} customers:`);
  const lines = match.companies.map(g => {
    const tokens = g.stories.map(s => `[${cite(s.id)}]`).join('');
    return `${tokens} ${g.company} — ${headline(g.stories[0], 230)}`;
  });
  return [head, ...lines].join('\n');
}

/**
 * "How many customer stories do you have in total?" — exact library totals from
 * the data. Fires only for an unfiltered, library-wide count.
 */
const COUNT_FILLER = new Set([...FILLER, 'total', 'overall', 'altogether', 'library', 'currently', 'published',
  'available', 'so', 'far', 'at', 'now', 'right', 'this', 'collection', 'number']);

function detectCountQuery(query, stories) {
  if (!/\bhow many\b/i.test(query) || !NOUN_RE.test(query)) return null;
  const f = parseFilters(query);
  if (f.count || f.ai) return null;
  if (f.rest.some(w => !COUNT_FILLER.has(w))) return null;
  if (namedCompanyStoryIds(query, stories).size) return null;
  const customer = stories.filter(s => !isRollup(s));
  const rollups = stories.length - customer.length;
  const customers = new Set(customer.map(customerKey)).size;
  return { total: stories.length, customerStories: customer.length, rollups, customers };
}

function formatCountAnswer(c) {
  return `The library has ${c.total} stories in total: ${c.customerStories} customer stories from ${c.customers} customers, ` +
    `plus ${c.rollups} insight articles that cover several customers or IBM products.`;
}

/**
 * "Compare Migrato and Novacomp" — when the question names two or more customers
 * and asks for a comparison, every story of every named customer is returned, so
 * no customer is dropped. Returns an array of stories or null.
 */
function detectNamedComparison(query, stories, limit = 8) {
  if (!/\b(compare|comparison|versus|vs\.?|both|difference|differences|differ|contrast|similarities)\b/i.test(query)) return null;
  const ids = namedCompanyStoryIds(query, stories);
  const picked = stories.filter(s => ids.has(s.id));
  if (new Set(picked.map(customerKey)).size < 2) return null;
  picked.sort((a, b) => customerKey(a).localeCompare(customerKey(b)) ||
    String(b.date || b.publishDate || '').localeCompare(String(a.date || a.publishDate || '')));
  return picked.slice(0, limit);
}

module.exports = {
  detectCategoryListingQuery, formatListingAnswer, detectCountQuery, formatCountAnswer, detectNamedComparison,
  groupByCompany, customerKey,
};


