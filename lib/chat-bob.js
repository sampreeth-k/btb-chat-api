'use strict';
/**
 * "Ask Blueprints" chat on Bob: grounded answers, user-defined tables, multi-turn.
 *
 * Retrieval is lexical (no embeddings), over the same verified article blocks Deep Research uses.
 * The model only ever sees evidence lines. Every sentence and every table cell it proposes must
 * carry a block id and a quote that is verbatim in that block, or it is dropped (verifySentence).
 * Facts such as industry, region, products and date come from stories.json, not from the model.
 *
 * Conversation is stateless: the caller sends bounded history, and nothing is stored here.
 */
const crypto = require('crypto');
const R = require('./research');
const { isDiagramPid, DIAGRAM_RE } = require('./diagrams');
const { isInterviewPid, INTERVIEW_RE } = require('./interviews');
const { UPLOAD_SID } = require('./upload');
const Compliments = require('./compliments');
const Report = require('./chat-report');
const Listing = require('./listing');
const Catalog = require('./catalog');
const Clips = require('./clips');
const { tokens, squash, words, noEmDash, endSentence, verifySentence } = R;

const MAX_TABLE_ROWS = 15;
const TABLE_BATCH = 5;
const MAX_COLS = 8;
const QA_STORIES = 6;
// Questions that compare several examples, or name several companies, get more stories and blocks.
const QA_WIDE_STORIES = 22;
const QA_WIDE_BLOCKS = 46;
const WIDE_RE = /\b(compare|comparison|across|recurring|patterns?|examples?|at least|each|every|several|distinct)\b/i;
const DEFAULT_COLUMNS = ['Company', 'Industry', 'Problem', 'Solution', 'IBM products', 'Outcome'];

const META_COLUMNS = [
  [/^(company|customer|client|name|story|organi[sz]ation)$/, 'company'],
  [/^(industry|industries|sector)$/, 'industry'],
  [/^(region|geography|geo)$/, 'region'],
  [/^country$/, 'country'],
  [/^(ibm )?(products?|technolog(y|ies)|tools?)( used)?$/, 'products'],
  [/^(date|published|publication date)$/, 'date'],
  [/^(link|url|article|source|article link)$/, 'url'],
];

// Words a column title implies, so a column called "Outcome" also finds paragraphs about results.
const SYNONYMS = [
  [/problem|challenge|pain|issue|before/, ['challenge', 'problem', 'struggled', 'manual', 'slow', 'bottleneck', 'needed', 'faced']],
  [/solution|approach|how/, ['built', 'implemented', 'used', 'deployed', 'solution', 'approach', 'using']],
  [/outcome|result|impact|benefit|value|roi/, ['reduced', 'improved', 'saved', 'faster', 'increased', 'results', 'percent', 'hours', 'time']],
  [/architect|design|integrat|stack/, ['architecture', 'agent', 'agents', 'integration', 'api', 'pipeline', 'deployed', 'orchestrate', 'model']],
  [/risk|governance|security|control|compliance|human/, ['governance', 'security', 'approval', 'human', 'review', 'audit', 'compliance', 'control']],
  [/timeline|duration|speed|time/, ['weeks', 'months', 'days', 'hours', 'minutes']],
];

const QA_SYSTEM = [
  'You answer questions from IBM sellers about IBM "Beyond the Blueprints" customer stories, using only the evidence lines you are given.',
  'Return JSON only, in this shape: {"sentences":[{"text":"...","pids":["S00-P00"],"quote":"..."}]}.',
  'Each evidence line is [block id] Company: source paragraph.',
  'Rules:',
  '- Answer the question directly in the first sentence. Then add as much supporting detail as the question needs, with no limit on length or number of sentences. Plain, concrete, no hype, no em dashes.',
  '- Say how, not only what: name the mechanism, component, IBM product, integration or control the paragraph describes.',
  '- A sentence may compare companies only if it cites a block from each. Otherwise one company and one claim per sentence.',
  '- Name an IBM product only if a cited paragraph names it. Every number must appear in a cited paragraph.',
  '- Cite one or more block ids copied from the evidence lines. The block id is the citation; do not write "as stated in".',
  '- "quote" must be copied word for word from one cited paragraph, 30 words at most.',
  '- Say "reported" rather than "measured", unless the cited paragraph itself says "measured".',
  '- Use the conversation only to understand what the user is referring to. It is not evidence.',
  '- An evidence line that starts with "Architecture diagram:" is a transcription of the article\'s architecture image. When you rely on it, say "the architecture diagram shows" or similar, and quote its labels exactly.',
  '- An evidence line that starts with "Video interview transcript" is what a person said on camera in the customer\'s video interview (Speaker 1 is usually the customer, Speaker 2 the host). When you rely on it, say "in the video interview" and attribute the statement to the speaker, not to the article. Quote the spoken words exactly.',
  '- An evidence line that starts with "Voice of customer clip" is a curated customer quote with the speaker, role, timestamp range and a link that starts the video at that moment. When you use one, name the speaker and role, give the timestamp range, and write the link exactly as it appears after "Link:". Quote the spoken words exactly. If the clip praises a wider workflow and does not clearly credit one product, say so. When the question asks for clips from several different customers, give one clip per customer and cover every customer that has a clip in the evidence.',
  '- When the question asks you to compare or give several examples, cover each distinct company the evidence supports, one short paragraph each, and say for each whether a figure is a reported result, a target, an estimate, a model-confidence figure or only a design rationale. Say when the evidence leaves a detail unstated.',
  '- When the user asks whether a claim is safe to repeat, answer yes or no first, then write a separate sentence that begins "Safe to say:" and that the cited paragraphs fully support, citing every paragraph it relies on (reuse their own words and numbers, for example "up to three million tickets a month, with service-level targets as short as 30 minutes" if the paragraphs say so, and leave out any product or company name that is not in a paragraph you cite, for example write "the facilities provider" rather than naming a product the cited paragraph does not name), then explain what each number in the claim refers to (volume, target, result or estimate).',
  '- A question you suggest for a seller to ask may cite the paragraph that motivates it; quote from that paragraph.',
  '- If the evidence does not answer the question, say so in one sentence and cite the nearest block. Never fill gaps.',
  '- Follow any format the user asks for (for example "in three bullets") by choosing how many sentences to write; each sentence is one bullet.',
].join('\n');

const UPLOAD_SYSTEM = [
  'You answer questions about a document the user uploaded, using only the evidence lines you are given. The document may be a report, a plan, a slide deck, or a description of an image.',
  'Return JSON only, in this shape: {"sentences":[{"text":"...","pids":["U00-P00"],"quote":"..."}]}.',
  'Each evidence line is [block id] Your upload: paragraph from the document.',
  'Rules:',
  '- Answer the question directly in the first sentence. Then add as much supporting detail as the question needs, with no limit on length or number of sentences. Plain, concrete, no hype, no em dashes.',
  '- One claim per sentence. Every number must appear in a cited paragraph. Name a product or company only if a cited paragraph names it.',
  '- Cite one or more block ids copied from the evidence lines. The block id is the citation; do not write "as stated in".',
  '- "quote" must be copied word for word from one cited paragraph, 30 words at most.',
  '- Use the conversation only to understand what the user is referring to. It is not evidence.',
  '- The document is the only source. Do not bring in outside knowledge and do not compare it with other documents.',
  '- If the document does not answer the question, say so in one sentence and cite the nearest block. Never fill gaps.',
  '- Follow any format the user asks for (for example "in three bullets") by choosing how many sentences to write; each sentence is one bullet.',
].join('\n');

const TABLE_SYSTEM = [
  'You fill a table for IBM sellers from IBM "Beyond the Blueprints" customer stories, using only the evidence lines you are given.',
  'Return JSON only: {"rows":[{"sid":"S00","cells":[{"text":"...","pid":"S00-P03","quote":"..."},null]}]}.',
  'Rules:',
  '- One row per story id listed, in the same order. "cells" has exactly one entry per requested column, in the same order.',
  '- A cell states, in 25 words or fewer, what the cited evidence says for that column. Give one pid copied from that story\'s own evidence lines and a quote copied word for word from that paragraph, 30 words at most.',
  '- If the evidence does not say, use null. Never infer, never fill gaps.',
  '- Every number in a cell must appear in the cited paragraph. Name an IBM product only if the cited paragraph names it. No em dashes.',
].join('\n');

/* ── small helpers ────────────────────────────────────────────────────────── */

// Question words that name an industry differently from stories.json.
const INDUSTRY_ALIASES = [
  [/\b(bank|banks|banking|financ\w*|fintech|lender|lending)\b/, /bank|financ|fintech/],
  [/\b(insur\w*)\b/, /insur/],
  [/\b(health\w*|hospital\w*|medical|clinic\w*|patient\w*)\b/, /health/],
  [/\b(government|public sector|public safety|municipal)\b/, /government|public/],
  [/\b(school\w*|universit\w*|educat\w*|college\w*)\b/, /educat/],
  [/\b(retail\w*|ecommerce|e commerce)\b/, /retail|consumer/],
  [/\b(legal|law|lawyer\w*)\b/, /legal/],
  [/\b(logistic\w*|shipping|freight|transport\w*)\b/, /logistic|transport/],
  [/\b(real estate|property|housing)\b/, /real estate|proptech|housing/],
];

// Region words in a question, mapped to the stories.json region value.
const REGION_WORDS = [
  [/\bemea\b|\beurope\w*\b/, 'EMEA'],
  [/\bapac\b|\basia\b/, 'APAC'],
  [/\bamer\b|\bamericas\b|\bnorth america\w*\b|\blatin america\b/, 'AMER'],
];


function isoDate(d) {
  const t = Date.parse(String(d || ''));
  return Number.isNaN(t) ? String(d || '') : new Date(t).toISOString().slice(0, 10);
}

function esc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function parseJson(text, key) {
  const s = String(text || '');
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { const j = JSON.parse(s.slice(a, b + 1)); return Array.isArray(j[key]) ? j[key] : null; } catch (_) { return null; }
}

function buildIndex(data) {
  const bySid = {}; const df = {}; let N = 0;
  for (const [pid, text] of Object.entries(data.blocks)) {
    if (!data.blockOwner[pid]) continue;     // dropped stories (legal hold) are never offered
    const tf = {};
    for (const t of tokens(text)) tf[t] = (tf[t] || 0) + 1;
    for (const t of Object.keys(tf)) df[t] = (df[t] || 0) + 1;
    N++;
    (bySid[pid.slice(0, 3)] = bySid[pid.slice(0, 3)] || []).push({ pid, text, tf });
  }
  return { bySid, df, N };
}

const OUTCOME_RE = /\b(results?|outcomes?|metrics?|improv\w*|estimat\w*|measur\w*|impact|savings?|reduc\w*|gains?)\b|%/i;

// Words a question implies, so "team size" also finds paragraphs about developers and engineers.
const EXPAND = [
  [/team size|staffing|headcount|how many (people|developers|engineers)/i, ['developers', 'engineers', 'people', 'team', 'senior']],
  [/timeline|estimate|original|initially|actual/i, ['months', 'weeks', 'estimate', 'estimated', 'initially', 'originally', 'planned']],
  [/cost|predictab|budget|licen[cs]|subscription|spend/i, ['cost', 'costs', 'token', 'tokens', 'budget', 'licensing', 'subscription', 'pricing', 'monthly', 'predictable']],
  [/human|hand(s|ed)? (a decision )?back|reviewer|approve|override|sign[- ]?off/i, ['human', 'review', 'reviewer', 'approve', 'approval', 'override', 'final', 'decision', 'expert', 'experts', 'oversight']],
  [/accura|reliab|hallucinat|trustworth|valid(ate|ation)|ground/i, ['grounded', 'grounding', 'retrieval', 'validation', 'verify', 'verified', 'references', 'accuracy', 'deterministic', 'guardrails', 'expert',
    'tool', 'tools', 'cross-check', 'inventory', 'uncertain', 'skips', 'labelers', 'pseudocode', 'static', 'hallucination', 'hallucinations',
    'human-in-the-loop', 'deterministic']],
  [/ticket|\bsla\b|resolved/i, ['tickets', 'sla', 'minutes', 'monthly', 'million', 'service-level']],
  [/\btest(s|ing|ed)?\b|validat/i, ['tests', 'testing', 'coverage', 'scans', 'review', 'unit', 'integration', 'sonarqube', 'semgrep']],
];

function expandTerms(query) {
  const base = tokens(query);
  let t = base;
  const added = new Set();
  for (const [re, extra] of EXPAND) if (re.test(query)) { t = t.concat(extra); extra.forEach(x => added.add(x)); }
  const out = [...new Set(t)];
  // Terms the question only implies are specific to the topic, so they count double when ranking across all stories.
  out.implied = new Set([...added].filter(x => !base.includes(x)));
  return out;
}

function topBlocks(index, sid, terms, n) {
  const list = index.bySid[sid] || [];
  const scored = list.map(b => {
    let s = 0;
    for (const t of terms) if (b.tf[t]) s += (1 + Math.log(b.tf[t])) * Math.log(1 + index.N / index.df[t]);
    return { b, s };
  }).filter(x => x.s > 0).sort((x, y) => y.s - x.s);
  const out = scored.slice(0, n).map(x => x.b);
  return out.length ? out : list.slice(0, Math.min(n, 2));
}

function clip(text, n) { return String(text).split(/\s+/).slice(0, n).join(' '); }

function evidenceLines(blocks, data) {
  return blocks.map(b => {
    const sid = b.pid.slice(0, 3);
    const st = data.stories.find(s => s.sid === sid);
    // A clip block ends with its link, so it is never cut short.
    return `[${b.pid}] ${st ? st.company : sid}: ${/^Voice of customer clip/.test(b.text) ? b.text : clip(b.text, 150)}`;
  }).join('\n');
}

// "Helilopter" should find "Helilopter Enterprises": a trailing legal or generic word is optional.
const NAME_TAIL_RE = /\s+(enterprises|inc|llc|ltd|corp|corporation|company|solutions)\.?$/;

function companiesIn(text, data) {
  const t = squash(text);
  const has = nm => nm.length >= 4 && new RegExp('\\b' + esc(nm) + '\\b').test(t);
  return data.stories.filter(s => {
    if (s.roundup) return false;
    const nm = squash(s.company);
    return has(nm) || has(nm.replace(NAME_TAIL_RE, ''));
  });
}

function historyBlock(history) {
  if (!history.length) return '';
  return 'Conversation so far (only for understanding what the user refers to; not evidence):\n'
    + history.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n') + '\n\n';
}

const PRONOUN_RE = /\b(it|its|they|them|their|those|these|that|this|both|each|the same|former|latter|also|too|another|more|else)\b/i;
const NEW_TOPIC_RE = /\b(which|what other|any other|other (customers|companies|stories)|across|all (the )?(stories|customers|companies))\b/i;

function isFollowUp(query) {
  const n = tokens(query).length;
  if (NEW_TOPIC_RE.test(query)) return false;
  return n <= 2 || (PRONOUN_RE.test(query) && n <= 6);
}

/* ── table request parsing ────────────────────────────────────────────────── */

function cleanColumn(c) {
  return String(c || '').replace(/^[\s"'`(\[]+|[\s"'`)\].,:;]+$/g, '')
    .replace(/\s+for (each|every|all)\b.*$/i, '').replace(/^(and|&)\s+/i, '').trim();
}

function splitColumns(list) {
  const seen = new Set(); const out = [];
  for (const raw of String(list).split(/\s*(?:\||,|;|\/|\s&\s|\s+and\s+)\s*/i)) {
    const c = cleanColumn(raw);
    if (!c || c.length > 40 || /^(etc|others?)$/i.test(c) || seen.has(c.toLowerCase())) continue;
    seen.add(c.toLowerCase()); out.push(c);
  }
  return out.slice(0, MAX_COLS);
}

// Returns { columns, span } or null. Handles "columns: A, B and C", "with columns A, B", and "| A | B |".
function parseColumns(query) {
  const pipe = /\|\s*([^|\n]+(?:\|[^|\n]+)+)\|?/.exec(query);
  if (pipe) return { columns: splitColumns(pipe[0].replace(/^\|/, '')), span: pipe[0] };
  const m = /\bcolumns?\b\s*(?:are|should be|being|named|called|of|include|including|:|-)*\s*:?\s*([^\n.;?]+)/i.exec(query);
  if (m) {
    const cols = splitColumns(m[1]);
    if (cols.length) return { columns: cols, span: m[0] };
  }
  // "table of X with company, region and outcome": a closing list of two or more short items.
  const tail = /\b(?:with|showing|including|containing)\s+([^.;?\n]+)$/i.exec(query.trim());
  if (tail) {
    const cols = splitColumns(tail[1]);
    if (cols.length >= 2 && cols.every(c => c.split(/\s+/).length <= 4)) return { columns: cols, span: tail[0] };
  }
  return null;
}

function parseTableEdit(query) {
  const add = []; const drop = [];
  let m = /\b(?:add|include|also show|plus)\b[^.?;]*?\bcolumns?\b\s*(?:for|called|named|on|with|:)?\s*([^.?;]+)/i.exec(query);
  if (m) add.push(...splitColumns(m[1]));
  else if ((m = /\badd\s+(?:an?\s+|the\s+)?(.+?)\s+column\b/i.exec(query))) add.push(...splitColumns(m[1]));
  if ((m = /\b(?:remove|drop|delete|without)\s+(?:the\s+)?(.+?)\s+columns?\b/i.exec(query))
    || (m = /\b(?:remove|drop|delete)\s+(?:the\s+)?columns?\s+([^.?;]+)/i.exec(query))) drop.push(...splitColumns(m[1]));
  return add.length || drop.length ? { add, drop } : null;
}

function prevTableFrom(history, data) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i].role === 'assistant' && /\[Table: columns=([^;\]]*?); stories=([^\]]*?)\]/.exec(history[i].content);
    if (m) return { columns: m[1].split('|').map(s => s.trim()).filter(Boolean), stories: companiesIn(m[2], data) };
  }
  return null;
}

function metaKind(col) {
  const c = col.toLowerCase().trim();
  for (const [re, kind] of META_COLUMNS) if (re.test(c)) return kind;
  return null;
}

/* ── service ──────────────────────────────────────────────────────────────── */

function createChatService(opts) {
  const {
    data, llm,
    stories = [],
    engine = 'bob',
    clips = [],
    dailyMax = 0,
    perIpPerHour = 40,
    maxConcurrent = 3,
    now = () => Date.now(),
  } = opts;

  const index = buildIndex(data);
  // Tables are filled from article text only, so a table cell never rests on a spoken remark.
  const articleIndex = { N: index.N, df: index.df, bySid: Object.fromEntries(Object.entries(index.bySid).map(([sid, l]) => [sid, l.filter(b => !isInterviewPid(b.pid))])) };
  const interviews = data.interviews || {};
  const clipList = clips;
  const clipPidById = new Map(Object.entries(data.clipPids || {}).map(([pid, id]) => [id, pid]));
  const byStoryId = new Map(stories.map(s => [s.id, s]));
  const hits = new Map();
  let day = ''; let dayCount = 0; let inflight = 0;
  const mode = engine === 'bob' ? 'bob_grounded' : 'watsonx_grounded';
  const reporter = Report.createReportBuilder({ data, llm, articleIndex, meta, sourceFor, mode, stories });

  // Returns null when the request may proceed, else { status, error }.
  function admit(ip) {
    const t = now();
    const list = (hits.get(ip) || []).filter(x => t - x < 3600000);
    if (list.length >= perIpPerHour) { hits.set(ip, list); return { status: 429, error: 'Too many questions from this address. Please try again later.' }; }
    if (inflight >= maxConcurrent) return { status: 503, error: 'The assistant is busy. Please try again in a moment.' };
    if (dailyMax > 0) {
      const today = new Date(t).toISOString().slice(0, 10);
      if (today !== day) { day = today; dayCount = 0; }
      if (dayCount >= dailyMax) return { status: 503, error: 'The assistant has reached its daily limit. Please try again tomorrow.' };
      dayCount++;
    }
    list.push(t); hits.set(ip, list);
    return null;
  }

  function meta(story) {
    const full = byStoryId.get(story.storyId) || {};
    return {
      url: full.articleUrl || story.url,
      industry: Array.isArray(full.industry) ? full.industry : (full.industry ? [full.industry] : []),
      region: full.region || '',
      country: full.country || '',
      products: full.products || story.products || [],
      date: full.date || story.date || '',
    };
  }

  // Lexical retrieval, narrowed by any industry or region the question names.
  // Those words are filters, because stories.json labels them more reliably than the article text does.
  function find(query, limit) {
    const lower = String(query).toLowerCase();
    const wantIndustry = INDUSTRY_ALIASES.filter(([ask]) => ask.test(lower)).map(([, label]) => label);
    const wantRegion = REGION_WORDS.filter(([ask]) => ask.test(lower)).map(([, label]) => label);
    const lexical = R.retrieve(query, data, 1000);
    if (!wantIndustry.length && !wantRegion.length) return lexical.slice(0, limit);
    const score = new Map(lexical.map(x => [x.story.sid, x.score]));
    const wantNonAI = /maximo|non-ai|not ai/i.test(query);
    const pool = data.stories.filter(s => !s.roundup && (!s.nonAI || wantNonAI)).filter(s => {
      const m = meta(s);
      if (wantIndustry.length && !wantIndustry.some(re => re.test(m.industry.join(' ').toLowerCase()))) return false;
      if (wantRegion.length && !wantRegion.includes(String(m.region).toUpperCase())) return false;
      return true;
    });
    const out = pool
      .map(s => ({ story: s, score: score.get(s.sid) || 0 }))
      .sort((a, b) => b.score - a.score || String(isoDate(meta(b.story).date)).localeCompare(isoDate(meta(a.story).date)))
      .slice(0, limit);
    out.filtered = true;
    return out;
  }

  function sourceFor(story, ref, diagram, clips) {
    const m = meta(story);
    const src = { id: story.storyId, ref, company: story.company, industry: m.industry, region: m.region, url: m.url };
    if (diagram) {
      const img = (byStoryId.get(story.storyId) || {}).architectureImage;
      src.diagram = true;
      if (img) src.diagram_url = img;
    }
    if (clips && clips.length) src.interviews = clips.map(pid => ({ url: interviews[pid].url, timestamp: interviews[pid].timestamp, title: interviews[pid].title }));
    return src;
  }

  function metaCell(story, kind, ref) {
    const m = meta(story);
    let v;
    if (kind === 'company') v = story.company;
    else if (kind === 'industry') v = m.industry.join(' / ');
    else if (kind === 'region') v = m.region;
    else if (kind === 'country') v = m.country;
    else if (kind === 'products') v = (m.products || []).join(', ');
    else if (kind === 'date') v = String(m.date || '').slice(0, 10);
    else if (kind === 'url') return { text: m.url || 'Not stated', href: m.url || '', ref };
    return { text: v || 'Not stated', ref };
  }

  /* ── tables ───────────────────────────────────────────────────────────── */

  function tableRequest(query, tableSpec, prev) {
    if (tableSpec && Array.isArray(tableSpec.columns)) {
      const cols = splitColumns(tableSpec.columns.join('|'));
      if (cols.length) return { columns: cols, defaulted: false, edit: false, query };
    }
    const edit = parseTableEdit(query);
    if (prev && edit) {
      let cols = prev.columns.filter(c => !edit.drop.some(d => d.toLowerCase() === c.toLowerCase()));
      for (const a of edit.add) if (!cols.some(c => c.toLowerCase() === a.toLowerCase())) cols.push(a);
      cols = cols.slice(0, MAX_COLS);
      if (cols.length) return { columns: cols, defaulted: false, edit: true, query };
    }
    const asked = /\b(table|tabulate|tabular|matrix|spreadsheet|grid|side[- ]by[- ]side)\b/i.test(query) || /\bcolumns?\b/i.test(query);
    if (!asked) return null;
    const parsed = parseColumns(query);
    if (parsed && parsed.columns.length) return { columns: parsed.columns, defaulted: false, edit: false, query, span: parsed.span };
    return { columns: prev ? prev.columns : DEFAULT_COLUMNS, defaulted: !prev, edit: false, query };
  }

  function tableScope(req, history, prev) {
    const named = companiesIn(req.query, data);
    if (named.length) return { list: named.slice(0, MAX_TABLE_ROWS), total: named.length };
    if (prev && prev.stories.length && (req.edit || isFollowUp(req.query))) return { list: prev.stories.slice(0, MAX_TABLE_ROWS), total: prev.stories.length };
    // Remove the table wording and the column names so they do not steer retrieval.
    let q = req.query.replace(req.span || '', ' ');
    for (const c of req.columns) q = q.replace(new RegExp('\\b' + esc(c) + '\\b', 'ig'), ' ');
    q = q.replace(/\b(table|tabulate|columns?|show|make|build|create|give|me|with|of|all|every|stories|story|customers?|customer stories)\b/ig, ' ');
    const found = tokens(q).length ? find(q, 60) : [];
    if (found.length) return { list: found.slice(0, MAX_TABLE_ROWS).map(x => x.story), total: found.length };
    if (found.filtered) return { list: [], total: 0, none: true };
    const recent = data.stories.filter(s => !s.roundup)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return { list: recent.slice(0, MAX_TABLE_ROWS), total: recent.length, recent: true };
  }

  function verifyCell(cell, sid, allowed) {
    if (cell == null) return null;
    if (typeof cell !== 'object') return 'shape';
    if (typeof cell.pid !== 'string' || !cell.pid.startsWith(sid + '-')) return 'wrong_story';
    return verifySentence({ text: cell.text, pids: [cell.pid], quote: cell.quote }, allowed, data);
  }

  async function fillBatch(req, batch, llmCols, tally) {
    const terms = {};
    const blocks = {};
    for (const st of batch) {
      const picked = new Map();
      llmCols.forEach(col => {
        let t = tokens(col);
        for (const [re, extra] of SYNONYMS) if (re.test(col.toLowerCase())) t = t.concat(extra);
        t = [...new Set(t.concat(tokens(req.query).filter(x => !req.columns.some(c => tokens(c).includes(x)))))];
        for (const b of topBlocks(articleIndex, st.sid, t, 2)) picked.set(b.pid, b);
      });
      blocks[st.sid] = [...picked.values()].slice(0, 6);
    }
    const lines = batch.map(st => evidenceLines(blocks[st.sid], data)).join('\n');
    const msg = [
      { role: 'system', content: TABLE_SYSTEM },
      { role: 'user', content: `Request: ${req.query}\nColumns, in order: ${llmCols.map((c, i) => `${i + 1}. ${c}`).join('; ')}\nStory ids, in order: ${batch.map(s => s.sid).join(', ')}\nEvidence:\n${lines}` },
    ];
    let rows;
    try { rows = parseJson(await llm(msg, { max_new_tokens: 1800, temperature: 0.1, timeout: 120000 }), 'rows'); }
    catch (e) { tally.llmErrors++; return null; }
    if (!rows) { tally.unparseable++; return null; }
    const out = {};
    for (const st of batch) {
      const allowed = new Set(blocks[st.sid].map(b => b.pid));
      const row = rows.find(r => r && r.sid === st.sid);
      out[st.sid] = llmCols.map((col, i) => {
        const cell = row && Array.isArray(row.cells) ? row.cells[i] : null;
        if (cell == null) return null;
        tally.proposed++;
        const why = verifyCell(cell, st.sid, allowed);
        if (why) { tally.reasons[why] = (tally.reasons[why] || 0) + 1; return null; }
        tally.kept++;
        return { text: endSentence(noEmDash(cell.text.trim())).replace(/\.$/, ''), quote: cell.quote };
      });
    }
    return out;
  }

  function markdown(table) {
    const cell = c => String(c.text).replace(/\|/g, '/').replace(/\s+/g, ' ') + (c.ref && c.kind === 'fact' ? ` [${c.ref}]` : '');
    const head = '| ' + table.columns.join(' | ') + ' |\n| ' + table.columns.map(() => '---').join(' | ') + ' |\n';
    return head + table.rows.map(r => '| ' + r.cells.map(cell).join(' | ') + ' |').join('\n');
  }

  async function buildTable(req, history, prev) {
    const scope = tableScope(req, history, prev);
    const list = scope.list;
    if (scope.none) {
      return {
        answer: 'No stories match that industry and region combination, so there is nothing to tabulate. Try a broader filter, or drop the region.',
        sources: [], proof_clips: [], answer_mode: 'bob_no_evidence', retrieval_mode: 'lexical', story_count: 0, history_note: '',
      };
    }
    // A company column is always present so every row is identifiable.
    let columns = req.columns.slice();
    if (!columns.some(c => metaKind(c) === 'company')) columns = ['Company'].concat(columns).slice(0, MAX_COLS);
    const kinds = columns.map(metaKind);
    const llmCols = columns.filter((c, i) => !kinds[i]);
    const tally = { proposed: 0, kept: 0, reasons: {}, llmErrors: 0, unparseable: 0, calls: 0 };

    const filled = {};
    let failedBatches = 0;
    if (llmCols.length) {
      const batches = [];
      for (let i = 0; i < list.length; i += TABLE_BATCH) batches.push(list.slice(i, i + TABLE_BATCH));
      tally.calls = batches.length;
      const results = await Promise.all(batches.map(b => fillBatch(req, b, llmCols, tally)));
      results.forEach(r => { if (r) Object.assign(filled, r); else failedBatches++; });
      if (failedBatches === batches.length) return null;
    }

    const rows = list.map((st, i) => {
      const ref = `S${i + 1}`;
      let k = 0;
      const cells = columns.map((c, ci) => {
        if (kinds[ci]) return metaCell(st, kinds[ci], ref);
        const got = filled[st.sid];
        if (!got) return { text: 'Not checked', ref, missing: true };
        const v = got[k++];
        return v ? { text: v.text, quote: v.quote, ref, kind: 'fact' } : { text: 'Not stated', ref };
      });
      return { ref, company: st.company, cells };
    });
    const table = { columns, rows, defaulted: req.defaulted, total: scope.total, truncated: scope.total > list.length };
    table.markdown = markdown(table);
    const note = [`Table of ${rows.length} ${rows.length === 1 ? 'story' : 'stories'}. Each filled cell is backed by a verbatim quote from the article; "Not stated" means the article does not say.`];
    if (req.defaulted) note.push(`You did not name columns, so I used: ${columns.join(', ')}.`);
    if (scope.recent) note.push('No topic was given, so these are the most recent stories.');
    if (table.truncated) note.push(`Showing ${rows.length} of ${scope.total} matching stories. Name a company or narrow the topic to see others.`);
    if (failedBatches) note.push('Some rows could not be checked and are marked "Not checked".');
    return {
      answer: note.join(' '),
      table,
      sources: list.map((st, i) => sourceFor(st, `S${i + 1}`)),
      proof_clips: [],
      answer_mode: mode,
      retrieval_mode: 'lexical',
      story_count: rows.length,
      history_note: `[Table: columns=${columns.join(' | ')}; stories=${list.map(s => s.company).join(', ')}] ${rows.length} stories tabulated.`.slice(0, 780),
      verification: { proposed: tally.proposed, kept: tally.kept, reasons: tally.reasons },
    };
  }

  /* ── questions ────────────────────────────────────────────────────────── */

  const TABLE_REF_RE = /\b(these|those|them|the table|above|each of|of the (?:rows|companies|customers|stories))\b/i;

  function qaScope(query, history) {
    const named = companiesIn(query, data);
    if (named.length) return { stories: named.slice(0, QA_STORIES), focus: named.length <= 2, named: true };
    // "Which of these ..." after a table refers to the tabulated stories, not the whole corpus.
    const prevTable = TABLE_REF_RE.test(query) ? prevTableFrom(history, data) : null;
    if (prevTable && prevTable.stories.length) {
      const ranked = find(query, 60).map(x => x.story).filter(s => prevTable.stories.includes(s));
      const pick = (ranked.length ? ranked : prevTable.stories).slice(0, QA_STORIES);
      return { stories: pick, focus: false, text: query, fromTable: true };
    }
    const lastUser = [...history].reverse().find(m => m.role === 'user');
    if (history.length && isFollowUp(query)) {
      const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');
      for (const m of [lastAssistant, lastUser]) {
        const prior = m ? companiesIn(m.content, data) : [];
        if (prior.length && prior.length <= QA_STORIES) return { stories: prior, focus: prior.length <= 2, carried: true };
      }
    }
    // A short follow-up with no named company borrows the previous question's topic words.
    const text = history.length && isFollowUp(query) && lastUser ? `${lastUser.content} ${query}` : query;
    // A question about what customers said on camera, across customers, starts from the curated clips.
    if (clipList.length && Clips.isClipQuestion(query)) {
      const products = Catalog.parseFilters(query, stories).products;
      const pids = Clips.selectClips(query, clipList, { products, limit: 14, perCustomer: 2 })
        .map(c => clipPidById.get(c.id)).filter(Boolean);
      if (pids.length) {
        const sids = [...new Set(pids.map(p => p.slice(0, 3)))];
        return { stories: sids.map(sid => data.stories.find(s => s.sid === sid)), focus: false, text, clipPids: pids, video: true };
      }
    }
    // "Say when a source ..." is an instruction, not a question about interviews, so verbs of speech do not count here.
    if (INTERVIEW_RE.test(query.replace(/\b(?:said|say|says|told|tells?|mentioned|described) /gi, ' '))) {
      const withVideo = s => (index.bySid[s.sid] || []).some(b => isInterviewPid(b.pid));
      const ranked = find(text, 1000).map(x => x.story).filter(withVideo);
      const rest = data.stories.filter(s => !s.roundup && withVideo(s) && !ranked.includes(s));
      return { stories: ranked.concat(rest).slice(0, QA_STORIES), focus: false, text, video: true };
    }
    const wide = WIDE_RE.test(query) || query.length > 160;
    const found = find(text, wide ? QA_WIDE_STORIES : QA_STORIES);
    // No industry or region named and a broad question: rank the paragraphs themselves, so one
    // story cannot crowd out the others and every relevant story contributes its best paragraphs.
    if (wide && !found.filtered) return { stories: [], focus: false, text, global: true };
    return { stories: found.map(x => x.story), focus: false, text };
  }

  // Best paragraphs across every story, at most two per story, from at most QA_WIDE_STORIES + 2 stories.
  function globalBlocks(terms, withDiagrams) {
    const rows = [];
    for (const [sid, list] of Object.entries(articleIndex.bySid)) {
      const st = data.stories.find(s => s.sid === sid);
      if (!st || st.roundup || (st.nonAI && !terms.includes('maximo'))) continue;
      for (const b of list) {
        if (!withDiagrams && isDiagramPid(b.pid)) continue;
        let s = 0;
        for (const t of terms) if (b.tf[t]) s += (terms.implied && terms.implied.has(t) ? 2 : 1) * (1 + Math.log(b.tf[t])) * Math.log(1 + articleIndex.N / articleIndex.df[t]);
        if (s > 0) rows.push({ b, sid, s });
      }
    }
    rows.sort((a, b) => b.s - a.s);
    const per = {}; const out = [];
    for (const r of rows) {
      if ((per[r.sid] || 0) >= 2) continue;
      if (!per[r.sid] && Object.keys(per).length >= QA_WIDE_STORIES + 2) continue;
      per[r.sid] = (per[r.sid] || 0) + 1;
      out.push(r.b);
      if (out.length >= QA_WIDE_BLOCKS) break;
    }
    return out;
  }

  // Joins verified sentences into paragraphs (or bullets) and numbers the cited stories S1, S2 ...
  function renderAnswer(kept, query) {
    const refOf = {}; const order = [];
    for (const sn of kept) for (const p of sn.pids) {
      const sid = p.slice(0, 3);
      if (!refOf[sid]) { refOf[sid] = `S${order.length + 1}`; order.push(sid); }
    }
    const lines = kept.map(sn => {
      const sids = [...new Set(sn.pids.map(p => p.slice(0, 3)))];
      return sn.text + ' ' + sids.map(s => `[${refOf[s]}]`).join('');
    });
    const bullets = /\b(bullet|bulleted|list)\b/i.test(query);
    let answer;
    if (bullets) answer = lines.map(l => '- ' + l).join('\n');
    else {
      const paras = [];
      for (let i = 0; i < lines.length; i += 3) paras.push(lines.slice(i, i + 3).join(' '));
      answer = paras.join('\n\n');
    }
    return { answer, refOf, order };
  }

  async function buildAnswer(query, history) {
    const scope = qaScope(query, history);
    const terms = expandTerms(scope.text || query);
    const globalPicks = scope.global ? globalBlocks(terms, DIAGRAM_RE.test(query)) : [];
    const stories = scope.global
      ? [...new Set(globalPicks.map(b => b.pid.slice(0, 3)))].map(sid => data.stories.find(s => s.sid === sid))
      : scope.stories;
    if (!stories.length) {
      return {
        answer: 'I can answer questions about the IBM Beyond the Blueprints customer stories, for example which customers used a given product, how a company built its solution, or what results were reported. I did not find stories matching that question. Try naming a company, product or topic.',
        sources: [], proof_clips: [], answer_mode: 'bob_no_evidence', retrieval_mode: 'lexical', story_count: 0,
        history_note: '',
      };
    }
    // Named companies share the block budget; one or two get ten blocks each.
    const per = scope.focus ? 10 : scope.named ? Math.max(4, Math.floor(24 / stories.length)) : (stories.length > 3 ? 3 : 4);
    const wantSpoken = scope.video || (scope.named && (INTERVIEW_RE.test(query) || Clips.isClipQuestion(query)));
    const blocks = globalPicks.slice();
    const blockByPid = new Map();
    for (const list of Object.values(index.bySid)) for (const b of list) blockByPid.set(b.pid, b);
    for (const pid of scope.clipPids || []) if (blockByPid.has(pid)) blocks.push(blockByPid.get(pid));
    for (const st of scope.global ? [] : stories) {
      blocks.push(...topBlocks(wantSpoken ? articleIndex : index, st.sid, terms, scope.video ? 2 : wantSpoken ? 3 : per));
      // A question about interviews also gets that story's clips and best-matching interview passages.
      if (wantSpoken && !scope.clipPids) {
        const spokenAll = (index.bySid[st.sid] || []).filter(b => isInterviewPid(b.pid));
        const clipBlocks = spokenAll.filter(b => Clips.isClipPid(data, b.pid));
        const subset = list => ({ N: index.N, df: index.df, bySid: { [st.sid]: list } });
        blocks.push(...topBlocks(subset(clipBlocks), st.sid, terms, scope.focus ? 6 : 3));
        blocks.push(...topBlocks(subset(spokenAll.filter(b => !Clips.isClipPid(data, b.pid))), st.sid, terms, scope.focus ? 4 : 3));
      }
      // A question about reported results, figures or estimates also gets the paragraphs behind that story's verified claims.
      if ((OUTCOME_RE.test(query) || /\d/.test(query)) && scope.named && stories.length <= 4) {
        const have = new Set(blocks.map(b => b.pid));
        const rs = data.stories.find(s => s.sid === st.sid);
        const claimPids = new Set(((rs && rs.claims) || []).map(c => c.pid));
        let n = 0;
        for (const b of index.bySid[st.sid] || []) if (claimPids.has(b.pid) && !have.has(b.pid) && n++ < 5) blocks.push(b);
      }
      // A question about architecture or components also gets that story's diagram transcription.
      if (DIAGRAM_RE.test(query)) {
        const have = new Set(blocks.map(b => b.pid));
        const diag = (index.bySid[st.sid] || []).filter(b => isDiagramPid(b.pid) && !have.has(b.pid));
        blocks.push(...diag.slice(0, scope.focus ? 3 : 1));
      }
    }
    const evidence = [...new Map(blocks.map(b => [b.pid, b])).values()];
    const allowed = new Set(evidence.map(b => b.pid));
    const msg = [
      { role: 'system', content: QA_SYSTEM },
      { role: 'user', content: `${historyBlock(history)}Question: ${query}\nEvidence:\n${evidenceLines(evidence, data)}` },
    ];
    let sentences;
    try { sentences = parseJson(await llm(msg, { max_new_tokens: 2400, temperature: 0.2, timeout: 120000 }), 'sentences'); }
    catch (e) { return null; }
    const tally = { proposed: 0, kept: 0, reasons: {} };
    const kept = [];
    for (const sn of (sentences || [])) {
      tally.proposed++;
      const why = verifySentence(sn, allowed, data, { noWordLimit: true });
      if (why) { tally.reasons[why] = (tally.reasons[why] || 0) + 1; continue; }
      tally.kept++;
      kept.push({ text: endSentence(noEmDash(sn.text.trim())).replace(/\s*\[[A-Za-z]*\d[\d-]*\]/g, ''), pids: sn.pids });
    }
    if (!kept.length) {
      return {
        answer: 'I found related stories but could not produce a statement I could verify against the articles. Try rephrasing, or name a company or product.',
        sources: stories.map((st, i) => sourceFor(st, `S${i + 1}`)), proof_clips: [],
        answer_mode: 'bob_unverified', retrieval_mode: 'lexical', story_count: stories.length,
        history_note: '', verification: tally,
      };
    }
    const { answer, refOf, order } = renderAnswer(kept, query);
    const diagSids = new Set();
    for (const sn of kept) for (const p of sn.pids) if (isDiagramPid(p)) diagSids.add(p.slice(0, 3));
    const clipsBy = {};
    for (const sn of kept) for (const p of sn.pids) if (isInterviewPid(p) && interviews[p]) {
      const l = (clipsBy[p.slice(0, 3)] = clipsBy[p.slice(0, 3)] || []);
      if (!l.includes(p) && l.length < 3) l.push(p);
    }
    const sources = order.map(sid => sourceFor(data.stories.find(s => s.sid === sid), refOf[sid], diagSids.has(sid), clipsBy[sid]));
    return {
      answer, sources, proof_clips: [], answer_mode: mode, retrieval_mode: 'lexical', story_count: sources.length,
      history_note: answer.replace(/\s*\[S\d+\]/g, '').slice(0, 780),
      verification: tally,
    };
  }

  /* ── questions about an uploaded document ─────────────────────────────── */

  // Answers only from the uploaded blocks. The shared data and index are never touched.
  async function buildUploadAnswer(query, history, upload) {
    const udata = {
      blocks: upload.blocks,
      blockOwner: Object.fromEntries(Object.keys(upload.blocks).map(p => [p, UPLOAD_SID])),
      stories: [{ sid: UPLOAD_SID, company: 'Your upload', storyId: null, roundup: false }],
      productTerms: data.productTerms || [],
    };
    if (!upload.index) upload.index = buildIndex(udata);
    const all = upload.index.bySid[UPLOAD_SID] || [];
    const lastUser = [...history].reverse().find(m => m.role === 'user');
    const text = history.length && isFollowUp(query) && lastUser ? `${lastUser.content} ${query}` : query;
    let blocks;
    if (all.length <= 10) blocks = all;
    else {
      // The opening blocks usually carry the title and summary, so they always go in.
      const seen = new Set(); blocks = [];
      for (const b of all.slice(0, 2).concat(topBlocks(upload.index, UPLOAD_SID, [...new Set(tokens(text))], 8))) {
        if (!seen.has(b.pid)) { seen.add(b.pid); blocks.push(b); }
      }
    }
    const allowed = new Set(blocks.map(b => b.pid));
    const msg = [
      { role: 'system', content: UPLOAD_SYSTEM },
      { role: 'user', content: `${historyBlock(history)}Question: ${query}\nDocument name: ${upload.name}\nEvidence:\n${evidenceLines(blocks, udata)}` },
    ];
    let sentences;
    try { sentences = parseJson(await llm(msg, { max_new_tokens: 1400, temperature: 0.2, timeout: 120000 }), 'sentences'); }
    catch (e) { return null; }
    const tally = { proposed: 0, kept: 0, reasons: {} };
    const kept = [];
    for (const sn of (sentences || [])) {
      tally.proposed++;
      const why = verifySentence(sn, allowed, udata, { noWordLimit: true });
      if (why) { tally.reasons[why] = (tally.reasons[why] || 0) + 1; continue; }
      tally.kept++;
      kept.push({ text: endSentence(noEmDash(sn.text.trim())).replace(/\s*\[[A-Za-z]*\d[\d-]*\]/g, ''), pids: sn.pids });
    }
    const source = { ref: 'S1', company: 'Your upload', name: upload.name, upload: true };
    if (!kept.length) {
      return {
        answer: 'I could not produce a statement I could verify against your document. Try rephrasing, or ask about something the document states directly.',
        sources: [source], proof_clips: [], answer_mode: 'bob_unverified', retrieval_mode: 'lexical', story_count: 0,
        history_note: '', verification: tally, upload: { name: upload.name },
      };
    }
    const { answer } = renderAnswer(kept, query);
    return {
      answer, sources: [source], proof_clips: [], answer_mode: mode, retrieval_mode: 'lexical', story_count: 0,
      history_note: answer.replace(/\s*\[S\d+\]/g, '').slice(0, 780),
      verification: tally, upload: { name: upload.name },
    };
  }

  /* ── catalog questions: exact counts, overlaps and lists from stories.json ──── */

  function catalogSource(s, i) {
    return { id: s.id, ref: `S${i + 1}`, company: s.company, industry: Array.isArray(s.industry) ? s.industry : (s.industry ? [s.industry] : []), region: s.region || '', url: Catalog.urlOf(s) };
  }

  function catalogReply(text, used, extra) {
    return Object.assign({
      answer: text, sources: used.map(catalogSource), proof_clips: [], answer_mode: mode, retrieval_mode: 'catalog',
      story_count: used.length, history_note: text.replace(/\s+/g, ' ').slice(0, 780), verification: { kept: 0, proposed: 0 },
    }, extra || {});
  }

  // "Of those customers, which have a video interview ..." right after a catalog question: the same filters
  // apply, and each customer's clips come from the Voice of customer index.
  const FOLLOW_CLIP_RE = /\b(?:those|these|same|them)\b[^?]*\b(?:interviews?|videos?|clips?)\b|\b(?:interviews?|videos?|clips?)\b[^?]*\b(?:those|these|same)\b/i;
  function followUpClips(query, history) {
    if (!history.length || !clipList.length || !FOLLOW_CLIP_RE.test(query)) return null;
    let spec = null;
    for (let i = history.length - 1; i >= 0 && !spec; i--) {
      if (history[i].role === 'user') { const s = Catalog.detectCatalogQuery(history[i].content, stories); if (s && s.kind !== 'video') spec = s; }
    }
    if (!spec) return null;
    const set = Catalog.storiesFor(spec, stories);
    if (!set.length) return null;
    const want = new Set((spec.products || []).map(p => p.toLowerCase()));
    const found = []; const missing = [];
    for (const s of set) {
      let cs = Clips.clipsFor(clipList, s);
      if (want.size) cs = cs.filter(c => c.products.some(p => want.has(String(p).toLowerCase())));
      cs = cs.sort((a, b) => b.score - a.score).slice(0, 3).sort((a, b) => a.start - b.start);
      if (cs.length) found.push({ s, cs }); else missing.push(s);
    }
    const filters = [spec.regions.join(' or '), ...(spec.products || []), ...(spec.industries || [])].filter(Boolean).join(', ');
    const lines = [`### ${found.length} of the ${set.length} customers (${filters}) have a matching video interview clip`, ''];
    lines.push(`The same filters as the previous question apply, so these are the ${set.length} stories: ${set.map(s => s.company).join(', ')}.`);
    for (const { s, cs } of found) {
      lines.push('', `#### ${s.company}`);
      for (const c of cs) {
        lines.push(`- ${Clips.describe(c)}, ${c.range}: ${c.url}`);
        lines.push(`  - Adds beyond the article: ${String(c.outcome || c.theme).replace(/[.\s]+$/, '')}.`);
        lines.push(`  - Quote: "${c.quote}"`);
      }
    }
    lines.push('', `#### Could not verify a matching interview (${missing.length})`);
    if (missing.length) lines.push(`I could not verify a matching interview in the clip index for: ${missing.map(s => s.company).join(', ')}.`);
    else lines.push('Every customer in the set has a matching clip.');
    const used = found.map(f => f.s).concat(missing);
    const text = lines.join('\n');
    const out = catalogReply(text, used);
    found.forEach((f, i) => { out.sources[i].interviews = f.cs.map(c => ({ url: c.url, timestamp: c.range, title: c.theme })); });
    return out;
  }

  // Returns the response body, or null when the model could not be reached at all.
  // When an upload is attached, the question is about that document and nothing else.
  async function answerQuestion({ query, history = [], tableSpec, upload } = {}) {
    inflight++;
    try {
      if (upload) return await buildUploadAnswer(query, history, upload);
      const follow = followUpClips(query, history);
      if (follow) return follow;
      const spec = Catalog.detectCatalogQuery(query, stories);
      if (spec) { const a = Catalog.answerCatalog(spec, stories); return catalogReply(a.text, a.used); }
      // Library-wide count requests are resolved deterministically from stories metadata.
      const countMatch = Listing.detectCountQuery(query, stories);
      if (countMatch) {
        return {
          answer: Listing.formatCountAnswer(countMatch),
          sources: [],
          mode: 'library_count',
          history_note: Listing.formatCountAnswer(countMatch),
          verification: { kept: 0, proposed: 0 }
        };
      }
      // Positive-statement tables are served from curated data, not by the model.
      if (Compliments.isComplimentsRequest(query)) return Compliments.build(query, tableSpec, mode);
      // Questions that ask for analysis across all the stories get a full report.
      if (Report.isReportRequest(query)) { const out = await reporter.build(query); if (out) return out; }
      const prev = prevTableFrom(history, data);
      const req = tableRequest(query, tableSpec, prev);
      return req ? await buildTable(req, history, prev) : await buildAnswer(query, history);
    } finally { inflight--; }
  }

  // A report takes several model calls, longer than a web request may stay open, so the server runs
  // it as a job and the page polls for the result. Jobs live in memory and expire after a TTL.
  const reportJobs = new Map();
  const REPORT_TTL_MS = 30 * 60 * 1000;
  function sweepReports() {
    const t = now();
    for (const [id, j] of reportJobs) if (t - j.createdAt > REPORT_TTL_MS) reportJobs.delete(id);
  }
  function startReport({ query }) {
    sweepReports();
    const job = { id: crypto.randomUUID(), status: 'running', createdAt: now(), result: null, error: null };
    reportJobs.set(job.id, job);
    inflight++;
    reporter.build(query)
      .then(out => { if (out) { job.result = out; job.status = 'complete'; } else { job.status = 'failed'; job.error = 'The report could not be produced. Please try again.'; } })
      .catch(() => { job.status = 'failed'; job.error = 'The report could not be produced. Please try again.'; })
      .finally(() => { inflight--; });
    return { id: job.id, status: job.status };
  }
  function getReport(id) {
    sweepReports();
    const j = reportJobs.get(id);
    if (!j) return null;
    return { id: j.id, status: j.status, result: j.status === 'complete' ? j.result : null, error: j.error };
  }

  return { admit, answer: answerQuestion, parseColumns, parseTableEdit, isReport: Report.isReportRequest, startReport, getReport };
}

module.exports = { createChatService, parseColumns, parseTableEdit, splitColumns, metaKind, isFollowUp };
