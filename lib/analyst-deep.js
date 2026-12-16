'use strict';
// Deep analyst pipeline for the "Detailed analyst" chat mode.
//
//   1. Extract: one small model call per retrieved story (run in parallel). Each returns whether the
//      story is relevant, a design summary, a verbatim quote and an approval note.
//      A quote is kept only if it really appears in the passage text the model was given.
//   2. Synthesize: one model call that groups the extracted rows into archetypes and writes the
//      differences and trend. Rows are referenced by number, so the model cannot invent customers.
//   3. Assemble: table rows, counts and caveats are built here from validated data, not by the model.
//
// The model is injected (llm) so the pipeline is testable without watsonx.

const {
  hasFigure, figuresOf, planQuestion, makeFieldExtractSystem, tidyRows, countKinds, kindSentence, kindText, evidenceKind, checkKind, clipLink,
  fixSpeechNames, matchesTerms, verifyRows, NOT_STATED_RE, SHAPE_RULES, SHAPE_TITLES,
} = require('./analyst-plan');
const { fallbackQuote } = require('./analyst-recall');

// The default path is neutral: it answers the question that was asked from the retrieved excerpts. It does not
// assume a product, an architecture or a theme; the question decides what counts as relevant and how to group.
const EXTRACT_SYSTEM =
  'You extract evidence from ONE IBM customer story excerpt for an analyst. Use ONLY the excerpt. ' +
  'Reply with one JSON object and nothing else, in this shape: ' +
  '{"relevant": true, "label": "Reported", "finding": "...", "quote": "..."}\n' +
  'relevant: true only if the excerpt directly answers the question or gives evidence for it; otherwise false. ' +
  'If the question names a product, a customer or a technology, the excerpt must mention it by name as part of this customer\'s story, otherwise false. A different product alone does not count.\n' +
  'label: "Reported" if the excerpt states what was done or achieved, "Expected" if it states a goal, plan or expectation.\n' +
  'finding: one or two sentences, at most 45 words, stating what the excerpt says that answers the question. Cover only what the question asks about, using the excerpt\'s own terms, and name the products or systems the excerpt mentions when they matter to the answer. Do not state a number that is not in the excerpt.\n' +
  'quote: one sentence or phrase copied word for word from the excerpt that best supports the finding, or "" if none. Never change, join or shorten the words inside it.\n' +
  'Use plain ASCII. Never use knowledge from outside the excerpt.';

const SYNTH_SYSTEM =
  'You are an IBM customer story analyst. You are given numbered rows (R1, R2, ...), each one customer\'s finding taken from an article. Use ONLY these rows. ' +
  'Reply with one JSON object and nothing else, in this shape:\n' +
  '{"overview": "...", "archetypes": [{"title": "...", "label": "Inferred", "rows": [1, 2]}], ' +
  '"differences": [{"dimension": "...", "text": "..."}], "trend": ["..."], "gaps": "..."}\n' +
  'overview: one or two sentences that answer the question directly from the rows. Say what the rows show, not what you expect.\n' +
  'archetypes: one to four groups of rows. A group title must be true of every row in it; if the rows differ, use a broader title. Group by whatever actually separates the answers to THIS question, as the rows show it (for example the kind of result, the method used, or the type of customer), not by a theme you bring from outside. If the rows do not separate into clear groups, use one group. Every row number appears in exactly one group. title names what the rows in the group share, in one line. label is "Reported" if the rows state it directly, otherwise "Inferred".\n' +
  'differences: zero to four items, only for points on which the rows differ and that matter to the question. dimension is a short name. text is one or two sentences that name the customers involved and how they differ. Use an empty list if the rows do not differ in a way that matters.\n' +
  'trend: zero to two cautious sentences describing only what the rows show now, for example how many state results versus goals. Do not predict the future. Mark a goal as expected, not achieved.\n' +
  'gaps: one sentence on what the rows do not show.\n' +
  'Never state a number, date or name that is not in the rows. Use plain ASCII. Do not mention row numbers inside text fields; name customers instead.';

// Industry questions ("which industries ...") group by sector instead of architecture. The sector comes from
// the article's own industry tags, not from the model. Near-duplicate tags are merged; generic technology
// tags (AI, Data & AI, IT Services ...) are skipped when a more specific tag exists.
// Plural ("which industries", "sectors") or an explicit "by / per / across industry". A singular "in the
// healthcare industry" is a filter on one industry, not a comparison, so it does not match.
const INDUSTRY_Q_RE = /\b(industries|sectors|verticals)\b|\b(by|per|across|between)\s+(industry|sector|vertical)\b/i;
function isIndustryQuestion(q) { return INDUSTRY_Q_RE.test(String(q || '')); }

const SECTOR_RULES = [
  ['Financial services and insurance', /financ|bank|insur|fintech|wealth|wagering/i],
  ['Healthcare', /health/i],
  ['Government and public sector', /government|public sector|public safety/i],
  ['Education and training', /education|training|universit/i],
  ['Legal', /legal/i],
  ['Human resources', /human resources|\bhr\b|recruit/i],
  ['Retail, hospitality and travel', /retail|hospitality|travel|e-?commerce/i],
  ['Sports and entertainment', /sport|entertainment|media/i],
  ['Transportation and logistics', /transport|logistic|aviation|airline|automotive|mobility/i],
  ['Manufacturing, energy and industrial', /manufactur|industrial|energy|utilit|agricultur|conglomerate/i],
  ['Real estate, housing and facilities', /real estate|proptech|housing|facilit/i],
];
const SECTOR_FALLBACK = 'Technology and IT services';
// One sector per article: the first tag (in the article's own order) that maps to a sector.
function sectorOf(industry) {
  const tags = (Array.isArray(industry) ? industry : String(industry || '').split(/\s*\/\s*|\s*,\s*/)).map(t => String(t).trim()).filter(Boolean);
  for (const t of tags) for (const [name, re] of SECTOR_RULES) if (re.test(t)) return name;
  return SECTOR_FALLBACK;
}

const SECTOR_SYNTH_SYSTEM =
  'You are an IBM customer story analyst. You are given numbered rows (R1, R2, ...), each one customer\'s finding taken from an article, with its sector. Use ONLY these rows. ' +
  'Reply with one JSON object and nothing else, in this shape:\n' +
  '{"overview": "...", "sectors": [{"sector": "...", "common": "..."}], "across": "...", "trend": ["..."], "gaps": "..."}\n' +
  'overview: one or two sentences saying which sectors have the most articles in these rows and what they have in common.\n' +
  'sectors: one item per sector that has two or more rows. sector is copied exactly from the rows. common is one sentence on what the rows in that sector have in common as it relates to the question, naming the customers.\n' +
  'across: one or two sentences on what is found in several sectors, naming customers from at least two sectors.\n' +
  'trend: zero or one cautious sentence on what the rows show now. Do not predict the future. Mark a goal as expected, not achieved.\n' +
  'gaps: one sentence on what the rows do not show.\n' +
  'Never state a number, date or name that is not in the rows. Use plain ASCII. Do not mention row numbers inside text fields; name customers instead.';

// Accuracy / trust questions ("how do customers assure accurate results from GenAI apps?") are answered by
// practice, not by architecture. The practices are a fixed list, so every row is filed under a known theme
// and the groups are built here from validated rows, not by the model.
const ACCURACY_Q_RE = /\b(accura\w*|hallucinat\w*|trustworth\w*|reliab\w*|trusted|correctness)\b/i;
const AI_Q_RE = /\b(gen\s?ai|genai|generative|ai|llms?|agents?|copilots?|assistants?|models?)\b/i;
// "accuracy gains", "accuracy rates" or "measured ... accuracy" ask for a result, not for the practices that keep AI accurate.
const ACCURACY_RESULT_RE = /\baccuracy\s+(gains?|improvements?|rates?|figures?|numbers?|scores?)\b|\bmeasured\b[^.?]{0,40}\baccura/i;
function isAccuracyQuestion(q) { const s = String(q || ''); return ACCURACY_Q_RE.test(s) && AI_Q_RE.test(s) && !ACCURACY_RESULT_RE.test(s); }

// Words added to the retrieval query so excerpts about these practices are found, whatever the story's own wording.
const ACCURACY_RETRIEVAL_TERMS =
  'grounded answers approved sources citations hallucination human review approval validate deterministic rules guardrails governance audit traceability permissions access control testing trusted data';

const PRACTICES = [
  { id: 'grounding', title: 'Ground answers in approved sources and show the citation',
    def: 'answers come from retrieved or approved content (RAG, grounded generation) and point back to the source' },
  { id: 'deterministic', title: 'Keep deterministic logic around the AI, and use AI only where language adds value',
    def: 'rules, calculations, validation checks, classic machine learning, domain-specific or in-house trained models, or fixed workflows decide the exact result; the LLM only reads, summarises or explains. Also use it when the excerpt reports an accuracy figure or accuracy target for a non-LLM component' },
  { id: 'human', title: 'Make human review a structural step, not an afterthought',
    def: 'ONLY when the excerpt says a named person or role reviews, validates, approves or can override the AI output before it is used or acted on. Not for training models, collaboration or general oversight wording' },
  { id: 'data', title: 'Feed the model fresh, governed, trusted data',
    def: 'data quality, data governance, a trusted data foundation, or current or streaming context supplied to the model to keep answers accurate' },
  { id: 'permissions', title: 'Enforce permissions at retrieval time',
    def: 'role-based access, permissions, security or compliance controls applied when content is retrieved, so answers only come from sources the asker may see' },
  { id: 'audit', title: 'Log, trace and govern every step',
    def: 'logging, tracing, monitoring, observability, AI governance tooling, model versioning or audit trails so an answer can be explained afterwards' },
  { id: 'scope', title: 'Keep agent scope narrow, and test before production',
    def: 'narrow, bounded, specialised or modular agents; evaluation, test coverage, test baselines or testing before production' },
];

function makeExtractSystem(intro, pointsRule, textRule, themes) {
  return 'You extract evidence from ONE IBM customer story excerpt for an analyst. Use ONLY the excerpt. ' + intro + ' ' +
    'Reply with one JSON object and nothing else, in this shape: ' +
    `{"points": [{"theme": "${themes[0].id}", "label": "Reported", "text": "...", "quote": "..."}]}\n` +
    pointsRule + '\n' +
    'theme: exactly one of these ids:\n' +
    themes.map(p => `- ${p.id}: ${p.def}`).join('\n') + '\n' +
    'label: "Reported" if the excerpt states what the customer built or does, "Expected" if it states a goal, plan or expectation.\n' +
    textRule + '\n' +
    'quote: one sentence or phrase copied word for word from the excerpt that supports the text, or "" if none. Never change, join or shorten the words inside it.\n' +
    'Use plain ASCII. Never use knowledge from outside the excerpt.';
}

const EXTRACT_PRACTICE_SYSTEM = makeExtractSystem(
  'The question asks how customers keep the results of GenAI applications accurate and trustworthy.',
  'points: zero to three items. Each is one accuracy or trust practice the excerpt actually describes for this customer. If the excerpt describes none, reply {"points": []}. Do not list generic benefits, product features or cost or speed gains. Choose the most specific theme for each point; a customer may have several points under different themes.',
  'text: one full sentence of 12 to 35 words saying what the customer does and how it supports accurate or trusted results. Do not state a number that is not in the excerpt.',
  PRACTICES);

// Technical-quality questions ("what technical patterns emerge ... in reliability, scalability, affordability and
// efficiency?") are answered by quality, not by agent architecture. Same idea as the practice lens: a fixed
// theme list, one extraction per story, groups built here from validated rows.
const QUALITY_WORDS = [/reliab\w*|resilien\w*|availab\w*|fault/i, /scalab\w*|\bscal(e|es|ed|ing)\b/i, /afford\w*|\bcosts?\b|cheap\w*|\btco\b/i, /efficien\w*|latency|performance|throughput/i];
// Two or more quality words ("reliability, scalability, affordability ...") mark the question.
function isQualityQuestion(q) {
  const s = String(q || '');
  return QUALITY_WORDS.filter(re => re.test(s)).length >= 2;
}

const QUALITY_RETRIEVAL_TERMS =
  'autoscaling Kubernetes OpenShift containers high availability fault tolerant observability monitoring latency real-time streaming Kafka Flink event-driven scalable throughput cost TCO licensing reduce time saved modular hybrid multicloud CDN';

const QUALITIES = [
  { id: 'reliability', title: 'Reliability: autoscaling, fault tolerance, observability and stable interfaces',
    def: 'the excerpt names a mechanism that keeps the system working under load or failure: autoscaling, high availability, fault-tolerant or redundant infrastructure, zero-downtime releases, buffering or durable storage, fallbacks, monitoring or observability that shortens diagnosis, stable data contracts, or a stated uptime or incident figure' },
  { id: 'scalability', title: 'Scalability: containers, workload separation, edge delivery and reuse',
    def: 'the excerpt names how the system handles spikes or growth: containers, Kubernetes or OpenShift, separating workloads by access pattern or latency, CDN or edge delivery, a stated volume of users, events, transactions or records, or reusing one pattern across many deployments or teams' },
  { id: 'affordability', title: 'Affordability: route to the cheapest capable component and place data where it fits',
    def: 'the excerpt names a design choice that lowers cost: routing work to the cheapest component that can do it, small or in-house models instead of large ones, keeping data in place instead of moving it, self-hosting, retiring licence-heavy platforms, or lower licensing cost or total cost of ownership' },
  { id: 'efficiency', title: 'Efficiency: real-time processing and less manual work',
    def: 'the excerpt gives a latency figure (real-time, milliseconds, seconds) or a time, effort or manual-step reduction that comes from a named technical change. A general benefit such as "faster decisions" does not count' },
  { id: 'streams', title: 'Events and streams as the default way to move context',
    def: 'event streams or streaming data (Kafka, Flink, MQTT, Confluent, event-driven design) feed AI or operations instead of nightly batch loads. Use this theme whenever the excerpt describes event streaming, in addition to any other theme that applies' },
  { id: 'modular', title: 'Modular, replaceable components',
    def: 'models, tools or environments can be swapped or reused without a rebuild: modular design, loosely coupled or decoupled services, drag-and-drop flows, hybrid or multicloud portability, repeatable configuration. Use this theme whenever the excerpt describes such swapping or decoupling, in addition to any other theme that applies' },
];

const EXTRACT_QUALITY_SYSTEM = makeExtractSystem(
  'The question asks what technical patterns customers use for reliability, scalability, affordability and efficiency, beyond accuracy.',
  'points: zero to three items. Each is one concrete technical mechanism or measured result the excerpt actually describes for this customer, and the text must name the technology, design choice or figure. If the excerpt describes none, reply {"points": []}. Do not list accuracy practices, business benefits without a technical cause, governance or access-control features, migration projects described only as a project, or product marketing. Choose the most specific theme for each point; a customer may have several points under different themes.',
  'text: one full sentence of 12 to 35 words saying what the customer built or chose and which quality it supports. Include a figure only if it is in the excerpt. If the excerpt gives only a design choice, describe the choice and do not claim a measured result.',
  QUALITIES);

// A lens bundles everything that changes with the question type: how it is detected, how wide to search,
// the fixed themes, the extraction prompt and the wording of the answer.
const PRACTICE_LENS = {
  id: 'practice', themes: PRACTICES, system: EXTRACT_PRACTICE_SYSTEM, detect: isAccuracyQuestion,
  terms: ACCURACY_RETRIEVAL_TERMS, k: 40, relRatio: 0.3, perStory: 3, byFrequency: true,
  subject: 'how customers keep AI results accurate or trusted', noun: 'an accuracy practice',
  overview: top => `Customers combine several controls rather than relying on the model alone. The practices that appear most often are: ${top.join('; ')}.`,
};
const QUALITY_LENS = {
  id: 'quality', themes: QUALITIES, system: EXTRACT_QUALITY_SYSTEM, detect: isQualityQuestion,
  terms: QUALITY_RETRIEVAL_TERMS, k: 50, relRatio: 0.3, perStory: 3, byFrequency: false,
  subject: 'the technical patterns behind reliability, scalability, affordability and efficiency', noun: 'a technical pattern',
  overview: top => `Customers reach these qualities mostly through architecture choices. The patterns with the most articles are: ${top.join('; ')}.`,
};
// Quality is tested first: "reliability" also counts as an accuracy word.
const LENSES = [QUALITY_LENS, PRACTICE_LENS];
function pickLens(question) { return LENSES.find(l => l.detect(question)) || null; }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "2026-05-27" and "Jul 16, 2026" both become "May 27, 2026"; anything unparseable is kept as is.
function fmtDate(s) {
  const t = String(s == null ? '' : s).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (iso) return `${MONTHS[+iso[2] - 1]} ${+iso[3]}, ${iso[1]}`;
  const d = new Date(t);
  return isNaN(d) ? t : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

function norm(s) {
  return String(s == null ? '' : s)
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-').replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

// First balanced-looking JSON object in a model reply, or null.
function parseJsonObject(text) {
  if (!text) return null;
  const s = String(text);
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (_) { return null; }
}

// A quote is accepted only when every part of it (split on "...") appears in the passage text.
function validQuote(quote, passage) {
  let q = String(quote || '').trim().replace(/^["']+|["']+$/g, '');
  if (!q) return '';
  const hay = norm(passage);
  const parts = q.split(/\.{3}|\u2026|\[\.\.\.\]/).map(norm).map(p => p.replace(/^[\s.,;:]+|[\s.,;:]+$/g, '')).filter(Boolean);
  if (!parts.length) return '';
  for (const p of parts) if (p.length < 12 || !hay.includes(p)) return '';
  return q.slice(0, 320);
}

const NUM_RE = /\d[\d,.]*\d|\d/g;
// Numbers in generated prose must also occur in the evidence, otherwise the sentence is dropped.
function numbersSupported(text, evidenceNorm) {
  for (const n of String(text).match(NUM_RE) || []) {
    const t = n.replace(/[,.]+$/, '');
    if (!evidenceNorm.includes(t)) return false;
  }
  return true;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { out[i] = { error: e && e.message ? e.message : String(e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

// Lens path: one call per story returns the points it describes, each filed under a fixed theme.
async function extractPractices(llm, question, item, lens) {
  const user =
    `Question: ${question}\nCustomer: ${item.company}\nArticle title: ${item.title}\nPublished: ${item.published}\n\nExcerpt:\n${item.passage}`;
  const reply = await llm([{ role: 'system', content: lens.system }, { role: 'user', content: user }],
    { max_new_tokens: 420, timeout: 60000, temperature: 0 });
  const j = parseJsonObject(reply);
  if (!j) return { error: 'unparseable extraction' };
  const ids = new Set(lens.themes.map(p => p.id));
  const passageNorm = norm(item.passage);
  const seen = new Set();
  const points = [];
  for (const p of (Array.isArray(j.points) ? j.points : [])) {
    if (!p || !ids.has(p.theme) || seen.has(p.theme)) continue;
    const text = String(p.text || '').replace(/\s+/g, ' ').trim();
    if (!text || !numbersSupported(text, passageNorm)) continue;
    seen.add(p.theme);
    points.push({ theme: p.theme, label: /^expected$/i.test(p.label) ? 'Expected' : 'Reported', text, quote: validQuote(p.quote, item.passage) });
    if (points.length >= 3) break;
  }
  return { points };
}

async function runPracticeAnalyst(opts, lens = PRACTICE_LENS) {
  const { question, items, llm } = opts;
  const extracted = await pool(items, opts.concurrency || 6, it => extractPractices(llm, question, it, lens));
  if (extracted.length && extracted.every(e => !e || e.error)) throw new Error('analyst extraction failed: ' + ((extracted[0] && extracted[0].error) || 'no reply'));

  const byTheme = new Map(lens.themes.map(p => [p.id, []]));
  const storiesUsed = new Set();
  items.forEach((it, i) => {
    const e = extracted[i];
    if (!e || e.error) return;
    for (const p of e.points) {
      byTheme.get(p.theme).push({ it, p });
      storiesUsed.add(it.storyId);
    }
  });
  if (!storiesUsed.size) return null;

  // Practice lens: most frequent first, ties keep the fixed order. Quality lens: always the fixed order.
  const groups = lens.themes.map((pr, order) => ({ pr, order, hits: byTheme.get(pr.id) }))
    .filter(g => g.hits.length)
    .sort((a, b) => (lens.byFrequency ? b.hits.length - a.hits.length : 0) || a.order - b.order);

  const storyOrder = [];
  const refOf = {};
  const archetypes = groups.map(g => ({
    title: `${g.pr.title} (${g.hits.length} article${g.hits.length === 1 ? '' : 's'})`,
    label: g.hits.every(h => h.p.label === 'Expected') ? 'Expected' : 'Reported',
    rows: g.hits.map(({ it, p }) => {
      if (!(it.storyId in refOf)) { storyOrder.push(it.storyId); refOf[it.storyId] = 'S' + storyOrder.length; }
      return { ref: refOf[it.storyId], customer: it.company, title: it.title, date: fmtDate(it.published),
               label: p.label, design: p.text, quote: p.quote, approval: '' };
    }),
  }));

  const n = storiesUsed.size;
  const byCount = groups.slice().sort((a, b) => b.hits.length - a.hits.length || a.order - b.order);
  const top = byCount.slice(0, 3).map(g => `${g.pr.title.charAt(0).toLowerCase()}${g.pr.title.slice(1)} (${g.hits.length})`);
  const overview = groups.length > 1 ? lens.overview(top) : '';
  const lead = `${opts.capped ? 'At least ' : ''}${n} article${n === 1 ? '' : 's'} in the library describe ${lens.subject}` +
    ` (library: ${opts.libraryTotal} articles, ${opts.libraryUseCases} of them use cases). They show ${groups.length} ${lens.id === 'quality' ? 'pattern' : 'practice'}${groups.length === 1 ? '' : 's'}.`;

  const dropped = items.length - n;
  const caveats = [
    'This answer is built from the closest retrieved passages of each article, not the full articles. Details in other parts of an article, such as bulleted lists or tables, may be missing.',
    `The articles are customer stories published by IBM, so they describe ${lens.id === 'quality' ? 'design choices' : 'practices'} and claimed results, not independent measurements. An article can appear under more than one ${lens.id === 'quality' ? 'pattern' : 'practice'}.`,
  ];
  if (lens.id === 'quality') {
    const thin = lens.themes.filter(t => byTheme.get(t.id).length < 3).map(t => t.title.split(':')[0].toLowerCase());
    if (thin.length) caveats.push(`Evidence is thin for ${thin.join(', ')}: fewer than three retrieved articles describe it, so treat it as an indication, not a trend.`);
  }
  if (dropped > 0) caveats.push(`${dropped} retrieved article${dropped === 1 ? '' : 's'} did not describe ${lens.noun} and ${dropped === 1 ? 'was' : 'were'} left out.`);
  if (opts.capped) caveats.push('More articles may match than were examined; the search looks at the closest matches only.');

  const analyst = { version: 2, lead, overview, archetypes, differences: [], trend: [], caveats };
  return { analyst, storyOrder };
}

// Words that say nothing about a sub-answer's content (they appear in every question or article).
const GENERIC_WORDS = new Set(['customer','customers','article','articles','stories','story','their','which','these','those','about','where','there','using','through','across','within','between','during','after','before','other','another','results','result','reported','report','stated','states','state','measured','system','systems','platform','solution','company','teams','users','being','would','could','should','service','services','business','including']);

// plan (optional, from planQuestion) makes the extraction answer one field per sub-answer the question needs.
async function extractStory(llm, question, item, plan) {
  const user =
    `Question: ${question}\nCustomer: ${item.company}\nArticle title: ${item.title}\nPublished: ${item.published}\n\nExcerpt:\n${item.passage}`;
  const reply = await llm([{ role: 'system', content: plan ? makeFieldExtractSystem(plan) : EXTRACT_SYSTEM }, { role: 'user', content: user }],
    { max_new_tokens: plan ? 650 : 380, timeout: 60000, temperature: 0 });
  const j = parseJsonObject(reply);
  if (!j) return { error: 'unparseable extraction' };
  const design = String(j.finding || j.design || '').replace(/\s+/g, ' ').trim();
  const out = {
    relevant: j.relevant === true || String(j.relevant).toLowerCase() === 'true',
    label: /^expected$/i.test(j.label) ? 'Expected' : 'Reported',
    design,
    quote: validQuote(j.quote, item.passage),
    approval: '',
  };
  if (plan) {
    const pn = norm(item.passage);
    const given = j.fields && typeof j.fields === 'object' ? j.fields : {};
    const meetsTest = j.meets === true || String(j.meets).toLowerCase() === 'true';
    // A sub-answer must come from the article: its numbers and most of its content words have to occur in the excerpt,
    // otherwise the model has echoed the question (or invented it) and the answer is treated as not stated.
    const wordsSupported = v => {
      const ws = (norm(v).match(/[a-z]{5,}/g) || []).filter(w => !GENERIC_WORDS.has(w));
      if (!ws.length) return true;
      const hit = ws.filter(w => pn.includes(w.slice(0, Math.max(5, w.length - 2)))).length;
      return hit * 2 >= ws.length;
    };
    // A sub-answer made of the question's own words says nothing about this article.
    const qWords = new Set((norm(question).match(/[a-z]{5,}/g) || []).map(w => w.slice(0, 5)));
    const nq = ` ${norm(question)} `;
    const echoesQuestion = v => { const nv = norm(v).split(' ').filter(Boolean); if (nv.length >= 3 && nq.includes(` ${nv.join(' ')} `)) return true; for (let i = 0; i + 4 <= nv.length; i++) if (nq.includes(` ${nv.slice(i, i + 4).join(' ')} `)) return true; const ws = (norm(v).match(/[a-z]{5,}/g) || []).filter(w => !GENERIC_WORDS.has(w)); return ws.length >= 2 && ws.filter(w => qWords.has(w.slice(0, 5))).length * 4 >= ws.length * 3; };
    out.raw = given;
    out.fields = [];
    out.missing = [];
    for (const f of plan.fields) {
      const v = String(given[f.id] == null ? '' : given[f.id]).replace(/\s+/g, ' ').trim();
      if (!v || NOT_STATED_RE.test(v) || !numbersSupported(v, pn) || !wordsSupported(v) || echoesQuestion(v)) out.missing.push(f.label);
      else out.fields.push({ label: f.label, text: v.slice(0, 240) });
    }
    // A finding with a number that is not in the excerpt is replaced by the quote.
    if (out.design && !numbersSupported(out.design, pn)) out.design = out.quote || out.design.replace(/\d[\d,.]*%?/g, '').replace(/\s+/g, ' ').trim();
    const fieldsText = out.fields.map(f => f.text).join(' ');
    // When the question asks for measured results, code (not the model's label) decides from the wording whether a figure is a result.
    out.kind = checkKind(evidenceKind(j.evidence), `${out.design} ${out.quote}`, plan.wantsMeasure);
    // The figure may sit in a sub-answer rather than the finding ("Result: cut hiring time by 96%").
    if (plan.wantsMeasure && (out.kind === 'design' || out.kind === 'other') && fieldsText) out.kind = checkKind(out.kind, `${out.design} ${out.quote} ${fieldsText}`, true);
    out.measures = String(j.measures || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (plan.wantsMeasure && out.kind === 'measured') {
      // A measured row needs one sentence that carries the figure. When the model's quote has none, take the passage
      // sentence that does (word for word); when the passage has none either, the row is not a measured result.
      if (!hasFigure(out.quote)) {
        const figs = figuresOf(`${out.design} ${fieldsText}`);
        const sent = String(item.passage || '').split(/(?<=[.!?])\s+(?=[A-Z"\u201C])/).map(x => x.trim())
          .find(x => x.length >= 30 && x.length <= 320 && figs.some(f => norm(x).includes(norm(f.replace(/[%x]$/i, '')))) && hasFigure(x));
        if (sent) out.quote = sent; else out.kind = 'design';
      }
      if (out.kind === 'measured' && plan.criterion && !out.measures) out.kind = 'figure';
    }
    // A question that asks about a particular kind of result: a figure only counts when the extraction says it fits that test.
    if (plan.wantsMeasure && plan.criterion && out.kind === 'measured' && !meetsTest) out.kind = 'figure';
    out.scope = String(j.scope || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  }
  return out;
}

// items: [{ storyId, company, title, published, passage }] in retrieval order.
// opts: { question, items, llm, libraryTotal, libraryUseCases, capped, concurrency }
// Returns { analyst, storyOrder } or null when no story turned out to be relevant.
async function runDeepAnalyst(opts) {
  const { question, items, llm } = opts;
  const lens = opts.byPractice === true ? PRACTICE_LENS : (opts.byPractice === undefined ? pickLens(question) : null);
  if (lens) return runPracticeAnalyst(opts, lens);
  const bySector = opts.byIndustry === true || (opts.byIndustry === undefined && isIndustryQuestion(question));
  // The plan (sub-answers, topic terms, answer shape) comes from the caller when it planned the search, otherwise from here.
  // It never applies to the sector grouping or to a single-customer profile.
  let plan = null;
  if (!bySector && !opts.profile && opts.plan !== false) plan = opts.plan || await planQuestion(llm, question, parseJsonObject);
  const extracted = await pool(items, opts.concurrency || 6, it => extractStory(llm, question, it, plan));
  const trace = opts.trace || null;
  if (trace) {
    trace.plan = plan ? { terms: plan.terms, fields: plan.fields.map(f => f.label), wantsMeasure: plan.wantsMeasure, criterion: plan.criterion } : null;
    trace.items = items.map((it, i) => { const e = extracted[i] || {}; return { id: it.storyId, company: it.company, chars: it.passage.length,
      relevant: !!e.relevant, kind: e.kind || '', error: e.error || '', design: (e.design || '').slice(0, 90), raw: e.raw ? JSON.stringify(e.raw).slice(0, 400) : '' }; });
  }
  const unread = extracted.filter(e => !e || e.error).length;
  // Every call failed: the model is unavailable, so let the caller fall back to the single-call path.
  if (extracted.length && extracted.every(e => !e || e.error)) throw new Error('analyst extraction failed: ' + ((extracted[0] && extracted[0].error) || 'no reply'));

  let rows = [];
  const notes = [];
  items.forEach((it, i) => {
    const e = extracted[i];
    if (!e || e.error || !e.relevant || !e.design) return;
    const row = {
      storyId: it.storyId, customer: it.company, title: it.title, date: fmtDate(it.published),
      label: e.label, design: e.design, quote: e.quote, approval: e.approval, passage: it.passage,
      sector: bySector ? sectorOf(it.industry) : '', storyType: String(it.storyType || '').toLowerCase().trim(),
    };
    if (plan) {
      const fixed = fixSpeechNames(e.design, it.company);
      row.design = fixed.text;
      const heard = new Set(fixed.heard.concat(fixSpeechNames(e.quote, it.company).heard));
      for (const h of heard) notes.push(`The transcript spells ${it.company} as "${h}"; it is read here as ${it.company}.`);
      row.kind = e.kind; row.scope = e.scope; row.fields = e.fields; row.missing = e.missing;
      // The model's quote failed validation: use the passage sentence that best matches the topic, copied word for word.
      if (!row.quote) row.quote = fallbackQuote(it.passage, plan.terms, e.design);
      const clip = clipLink(e.quote, it.clips, norm);
      if (clip) row.clip = clip;
    }
    rows.push(row);
  });
  if (!rows.length) return null;

  // Rows that add no evidence (planned path only): repeated figures, "not stated", product pages, no quote or clip when one is asked for.
  let tidyDropped = null;
  if (trace) trace.rows = rows.map(r => ({ c: r.customer, kind: r.kind, quote: (r.quote || '').slice(0, 160), design: r.design.slice(0, 100), nf: (r.fields || []).length, miss: (r.missing || []).join('|') }));
  if (plan) { const t = tidyRows(rows, plan, norm); if (trace) trace.tidyRemoved = rows.filter(r => !t.rows.includes(r)).map(r => r.customer); rows = t.rows; tidyDropped = t.dropped; }

  // Consistency checks (planned path only). Each can only remove rows when it leaves most of the evidence in place.
  let removed = 0;
  if (plan && rows.length >= 3) {
    const onTopic = rows.filter(r => matchesTerms(`${r.design} ${r.quote || ''} ${(r.fields || []).map(f => f.text).join(' ')}`, plan.terms));
    if (onTopic.length * 2 >= rows.length) { if (trace) trace.offTopicRemoved = rows.filter(r => !onTopic.includes(r)).map(r => r.customer); removed += rows.length - onTopic.length; rows = onTopic; }
  }
  if (plan && rows.length >= 4) {
    const bad = await verifyRows(llm, question, rows, parseJsonObject);
    if (trace) trace.verifyRowsIn = rows.length;
    if (bad.size) { if (trace) trace.verifyRemoved = [...bad].map(i => rows[i] && rows[i].customer); removed += bad.size; rows = rows.filter((_, i) => !bad.has(i)); }
  }
  if (!rows.length) return null;

  // Synthesis. A failed or unparseable reply still yields a usable single-group answer.
  let syn = null;
  if (rows.length > 1) {
    const list = rows.map((r, i) =>
      `R${i + 1} | ${bySector ? r.sector + ' | ' : ''}${r.customer} | ${r.title} | ${r.label} | ${r.design}${r.approval ? ` | Approval: ${r.approval}` : ''}` +
      (plan ? ` | Evidence: ${r.kind}${r.scope ? ' (' + r.scope + ')' : ''}${(r.fields || []).map(f => ` | ${f.label}: ${f.text}`).join('')}` : '')).join('\n');
    const shapeRule = plan && SHAPE_RULES[plan.shape] ? ('\nAlso include ' + SHAPE_RULES[plan.shape]) : '';
    try {
      const reply = await llm([
        { role: 'system', content: (bySector ? SECTOR_SYNTH_SYSTEM : SYNTH_SYSTEM) + shapeRule },
        { role: 'user', content: `Question: ${question}\n\nRows:\n${list}` },
      ], { max_new_tokens: 1400, timeout: 90000, temperature: 0.2 });
      syn = parseJsonObject(reply);
    } catch (_) { syn = null; }
  }

  const evidence = norm(rows.map(r => `${r.title} ${r.design} ${r.approval} ${r.date} ${r.passage}`).join(' '));
  const okText = t => typeof t === 'string' && t.trim() && numbersSupported(t, evidence);
  const clean = t => String(t).replace(/\s+/g, ' ').trim();

  // Archetypes: every row exactly once.
  const used = new Set();
  const archetypes = [];
  if (bySector) {
    // Groups come from the article tags, largest first (ties keep first-seen order).
    const groups = new Map();
    rows.forEach((r, i) => { if (!groups.has(r.sector)) groups.set(r.sector, []); groups.get(r.sector).push(i); });
    [...groups.entries()].sort((a, b) => b[1].length - a[1].length).forEach(([sector, idx]) => {
      archetypes.push({ title: `${sector} (${idx.length} article${idx.length === 1 ? '' : 's'})`, label: 'Reported', idx, sector });
    });
  } else {
  for (const g of (syn && Array.isArray(syn.archetypes) ? syn.archetypes : [])) {
    const idx = (Array.isArray(g.rows) ? g.rows : []).map(n => parseInt(n, 10) - 1)
      .filter(i => i >= 0 && i < rows.length && !used.has(i));
    if (!idx.length || !g.title) continue;
    idx.forEach(i => used.add(i));
    archetypes.push({ title: clean(g.title).slice(0, 160), label: /^reported$/i.test(g.label) ? 'Reported' : 'Inferred', idx });
  }
  const rest = rows.map((_, i) => i).filter(i => !used.has(i));
  if (rest.length) archetypes.push({ title: archetypes.length ? 'Other stories' : 'Stories that match the question', label: 'Reported', idx: rest });
  }

  // Source refs follow first appearance across the archetypes.
  const storyOrder = [];
  const refOf = {};
  const outArch = archetypes.map(a => ({
    title: a.title, label: a.label,
    rows: a.idx.map(i => {
      const r = rows[i];
      if (!(r.storyId in refOf)) { storyOrder.push(r.storyId); refOf[r.storyId] = 'S' + storyOrder.length; }
      const out = { ref: refOf[r.storyId], customer: r.customer, title: r.title, date: r.date, label: r.label,
                    design: r.design, quote: r.quote, approval: r.approval };
      if (plan) {
        out.measure = plan.wantsMeasure ? kindText(r) : '';
        out.fields = r.fields || [];
        out.missing = r.missing || [];
        if (r.clip) out.clip = r.clip;
      }
      return out;
    }),
  }));

  let differences;
  if (bySector) {
    const known = new Set(archetypes.map(a => a.sector));
    differences = (syn && Array.isArray(syn.sectors) ? syn.sectors : [])
      .filter(s => s && known.has(s.sector) && okText(s.common)).slice(0, 8)
      .map(s => ({ dimension: clean(s.sector).slice(0, 80), text: clean(s.common) }));
    if (syn && okText(syn.across)) differences.push({ dimension: 'Across sectors', text: clean(syn.across) });
  } else {
    differences = (syn && Array.isArray(syn.differences) ? syn.differences : [])
      .filter(d => d && d.dimension && okText(d.text)).slice(0, 4)
      .map(d => ({ dimension: clean(d.dimension).slice(0, 80), text: clean(d.text) }));
  }
  const trend = (syn && Array.isArray(syn.trend) ? syn.trend : []).filter(okText).slice(0, bySector ? 1 : 2).map(clean);
  const overview = syn && okText(syn.overview) ? clean(syn.overview) : '';

  // Rows can be several sections of one article (profile mode), so articles are counted by id.
  const n = new Set(rows.map(r => r.storyId)).size;
  const dropped = new Set(items.map(it => it.storyId)).size - n;
  let groupNote = outArch.length > 1 ? ` They fall into ${outArch.length} groups.` : '';
  if (bySector) {
    const top = archetypes.slice(0, 3).map(a => `${a.sector} (${a.idx.length})`).join(', ');
    groupNote = ` They span ${outArch.length} sector${outArch.length === 1 ? '' : 's'}; the largest ${archetypes.length > 1 ? 'are' : 'is'} ${top}.`;
  }
  let lead = `${opts.capped ? 'At least ' : ''}${n} use-case article${n === 1 ? '' : 's'} in the library describe this` +
    ` (library: ${opts.libraryTotal} articles, ${opts.libraryUseCases} of them use cases).` + groupNote;
  if (opts.profile) lead = `${opts.profile}: ${rows.length} finding${rows.length === 1 ? '' : 's'} from ${n} article${n === 1 ? '' : 's'}, read section by section.` + groupNote;
  // Counts are computed from the rows, not written by the model. A question that asks for measured results
  // gets the premise test: how many articles report one, and an explicit "none" when that is the case.
  const kinds = plan ? countKinds(rows) : null;
  if (kinds && plan.wantsMeasure) {
    const what = plan.criterion ? `a measured result (${plan.criterion.replace(/[.\s]+$/, '')})` : 'a measured result';
    lead += kinds.measured === 0
      ? ` None of the ${kinds.total} articles state ${what}; they describe the design, a plan, a target or a figure for something else.`
      : ' ' + kindSentence(kinds) + (plan.criterion ? ` "Measured" here means ${plan.criterion.replace(/[.\s]+$/, '')}.` : '');
  }
  if (plan && plan.needsClip) {
    const withClip = new Set(rows.filter(r => r.clip).map(r => r.storyId)).size;
    lead += withClip
      ? ` ${withClip} of the ${n} article${n === 1 ? '' : 's'} have a quote linked to a timestamped video moment.`
      : ' No quote could be matched to a timestamped video moment.';
  }

  const caveats = [
    opts.profile
      ? 'This answer reads every retrieved section of the named customer\'s article, plus its summary fields. It covers one customer, so it shows what that article claims, not how common it is. For a quick answer to a simple question, turn Deep research off.'
      : `This answer is built from retrieved passages (the most relevant passages of each article, up to seven when planned), not full articles. Details in other parts of an article, such as bulleted lists or tables, may be missing.`,
  ];
  if (bySector) caveats.push('Each article is placed in one sector, taken from its own industry tags (similar tags are merged, generic technology tags are used only when nothing more specific exists). Counts cover the articles examined, so they show where the matching stories are, not total adoption.');
  if (unread > 0) caveats.push(`${unread} retrieved article${unread === 1 ? '' : 's'} could not be read (the model service was busy or returned an unusable reply), so this answer may be missing stories. Ask again to retry.`);
  if (dropped > 0) caveats.push(`${dropped} retrieved article${dropped === 1 ? '' : 's'} did not describe this directly and ${dropped === 1 ? 'was' : 'were'} left out.`);
  if (tidyDropped) {
    const td = tidyDropped;
    const bits = [];
    if (td.dup) bits.push(`${td.dup} repeated the same figure`);
    if (td.empty) bits.push(`${td.empty} stated nothing for this question`);
    if (td.notCustomer) bits.push(`${td.notCustomer} ${td.notCustomer === 1 ? 'was a product overview, not a customer story' : 'were product overviews, not customer stories'}`);
    if (td.noQuote) bits.push(`${td.noQuote} had no usable quote`);
    if (td.noClip) bits.push(`${td.noClip} had no video moment to link`);
    if (bits.length) caveats.push(`Rows left out because they added no evidence: ${bits.join('; ')}.`);
  }
  if (removed > 0) caveats.push(`${removed} further row${removed === 1 ? '' : 's'} ${removed === 1 ? 'was' : 'were'} removed because ${removed === 1 ? 'its' : 'their'} quote did not support the finding or did not match the question's key terms.`);
  for (const t of [...new Set(notes)]) caveats.push(t);
  if (opts.capped) caveats.push('More articles may match than were examined; the search looks at the closest matches only.');
  // A model-written gap that says timestamps are missing contradicts the rows when they carry video links.
  const gapsClash = plan && plan.needsClip && rows.some(r => r.clip) && /timestamp|video|clip/i.test(String(syn && syn.gaps));
  if (syn && okText(syn.gaps) && !gapsClash) caveats.push(clean(syn.gaps));

  const analyst = { version: 2, lead, overview, archetypes: outArch, differences, trend, caveats };
  analyst.differencesTitle = bySector ? 'What the stories have in common' : 'How the answers differ';
  if (plan && SHAPE_RULES[plan.shape]) {
    const known = new Set(rows.map(r => norm(r.customer)));
    const items2 = (syn && Array.isArray(syn.extra) ? syn.extra : [])
      .filter(x => x && x.dimension && okText(x.text) && [...known].some(c => norm(x.dimension + ' ' + x.text).includes(c))).slice(0, 5)
      .map(x => ({ dimension: clean(x.dimension).slice(0, 100), text: clean(x.text) }));
    if (items2.length) analyst.extra = { title: SHAPE_TITLES[plan.shape], items: items2 };
  }
  return { analyst, storyOrder };
}

// Plain-text rendering (the chat falls back to this when it cannot draw the structured form).
function renderDeepText(a) {
  const out = [];
  out.push('Short answer:', a.lead + (a.overview ? ' ' + a.overview : ''), '');
  a.archetypes.forEach((g, i) => {
    out.push(`${String.fromCharCode(65 + i)}. ${g.title} (${g.label})`);
    for (const r of g.rows) {
      out.push(`- ${r.customer} (${r.date}): ${r.measure ? r.measure + '. ' : ''}${r.design}${r.quote ? ` "${r.quote}"` : ''}${r.clip ? ` (video ${r.clip.at}: ${r.clip.url})` : ''} [${r.ref}]`);
      for (const f of (r.fields || [])) out.push(`    ${f.label}: ${f.text}`);
      if (r.missing && r.missing.length) out.push(`    Not stated: ${r.missing.join(', ')}`);
    }
    out.push('');
  });
  if (a.extra && a.extra.items.length) {
    out.push(a.extra.title + ':');
    for (const d of a.extra.items) out.push(`- ${d.dimension}: ${d.text}`);
    out.push('');
  }

  if (a.differences.length) {
    out.push((a.differencesTitle || 'How the answers differ') + ':');
    for (const d of a.differences) out.push(`- ${d.dimension}: ${d.text}`);
    out.push('');
  }
  if (a.trend.length) {
    out.push('Trend (Inferred, treat with caution):');
    for (const t of a.trend) out.push(`- ${t}`);
    out.push('');
  }
  out.push('Caveats:');
  for (const c of a.caveats) out.push(`- ${c}`);
  return out.join('\n');
}

// Fields the first analyst layout reads, so a page that has not been updated still draws something.
function legacyFields(a) {
  const refs = r => [r.ref];
  const findings = [];
  for (const g of a.archetypes) for (const r of g.rows) {
    findings.push({ label: r.label, customer: r.customer, text: `${r.design}${r.quote ? ` "${r.quote}"` : ''}`, refs: refs(r) });
  }
  const patterns = a.archetypes.map(g => ({
    label: g.label, customer: '', text: `${g.title}: ${g.rows.map(r => r.customer).join(', ')}`,
    refs: [...new Set(g.rows.map(r => r.ref))],
  }));
  return { verdict: a.lead + (a.overview ? ' ' + a.overview : ''), verdictRefs: [], findings, patterns, patternsNote: '', gaps: a.caveats.join(' ') };
}

// Profile mode (a question about one named customer): split an article's chunk texts into balanced
// sections, so the whole article is read rather than its best two chunks.
function splitSections(texts, maxSections = 6, maxChars = 6000) {
  const all = texts.map(t => String(t || '').trim()).filter(Boolean);
  const total = all.reduce((s, t) => s + t.length, 0);
  if (!total) return [];
  const n = Math.max(1, Math.min(maxSections, Math.ceil(total / 3200)));
  const target = total / n;
  const out = [];
  let cur = '';
  for (const t of all) {
    if (cur && cur.length + t.length / 2 > target && out.length < n - 1) { out.push(cur); cur = ''; }
    cur = cur ? cur + '\n\n' + t : t;
  }
  if (cur) out.push(cur);
  return out.map(s => s.slice(0, maxChars));
}

// The story's own summary fields as one extra section.
function storyFieldsText(s) {
  const list = v => Array.isArray(v) ? v.join('; ') : (v || '');
  return [
    ['Summary', s.executiveSummary || s.description], ['Business challenge', s.businessChallenge],
    ['Business outcome', s.businessOutcome], ['Outcomes', list(s.outcomes)], ['Proof points', list(s.proofPoints)],
    ['Technologies', list(s.technologies)], ['Use cases', list(s.useCases)],
  ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');
}

module.exports = { pool, norm, splitSections, storyFieldsText, runDeepAnalyst, renderDeepText, legacyFields, validQuote, parseJsonObject, numbersSupported, isIndustryQuestion, sectorOf, isAccuracyQuestion, isQualityQuestion, pickLens, ACCURACY_RETRIEVAL_TERMS };
