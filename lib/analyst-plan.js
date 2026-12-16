'use strict';
// General-purpose helpers for the deep analyst. None of them knows about a particular question:
//   planQuestion      one model call that turns the question into the sub-answers a complete answer needs,
//                     the words an article must contain to be on topic, and the shape of the answer
//   makeFieldExtractSystem  builds the per-article extraction prompt from that plan
//   countKinds        counts measured / projected / design-only articles in code
//   clipLink          finds the video moment that contains a quote
//   fixSpeechNames    repairs a customer name that a machine transcript misheard
//   verifyRows        one model call that flags rows whose quote does not support the finding
// The model is injected, so everything here is testable without watsonx.

const { stemOf } = require('./analyst-recall');

const SHAPES = ['table', 'ranking', 'sentence', 'compare'];

const PLAN_SYSTEM =
  'You plan how to answer a question about IBM customer stories. Reply with one JSON object and nothing else, in this shape: ' +
  '{"fields": [{"id": "f1", "label": "Short name", "ask": "..."}], "terms": ["..."], "shape": "table", "wants_measure": false, "criterion": "", "needs_clip": false, "needs_quote": false}\n' +
  'fields: two to five sub-answers that a complete answer needs from each story, for example a step, a mechanism, a result, a number together with what it measures, or an outcome. ' +
  'Put first the field that says what this story did on the question\'s topic itself (the main sub-answer); put supporting details after it. Do not make a field that only repeats a word of the question as its answer (for example a field whose value is just the customer name).\n' +
  'If the question has two parts (joined by "and", "versus" or a comma, for example what happened and what blocked or enabled it), make at least one field for each part. ' +
  'label is at most three words. ask is under 14 words and uses the question\'s own terms. Do not make a field for whether a figure is measured, projected or a design, because code works that out. Do not make a field for a timestamp, video or link either, because code adds a link when a quote comes from a video.\n' +
  'terms: five to twelve lower-case words or word stems that a story would use when it is about this question. Include synonyms and the concrete things and outcomes the topic is measured in (a general topic is usually reported through its specific resources, units or effects, not by the topic word itself).\n' +
  'shape: "ranking" if the question asks for a ranking or the strongest examples; "sentence" if it asks for a line a seller could say to a buyer; ' +
  '"compare" if it asks which figures look alike but measure different things; otherwise "table".\n' +
  'wants_measure: true if the question asks which stories report a measured result, a figure or a number as opposed to a plan or a description only; otherwise false.\n' +
  'criterion: only when wants_measure is true, one short sentence saying which kind of result counts for this question, and it must name the question\'s own subject and what is counted (for example "an observed result under peak load", "a tested accuracy rate of the document extraction", "a time saved on the manual task named in the question", "a count or rate of fraud or risk cases found"). A figure about something else, such as hiring speed for a question about fraud, does not count. Otherwise "".\n' +
  'needs_clip: true only if the question asks for a video, a timestamp, an interview or a spoken quote; otherwise false.\n' +
  'needs_quote: true only if the question asks for a quote from each customer; otherwise false.\n' +
  'Use plain ASCII.';

function cleanLabel(s, fallback, max) {
  const t = String(s || '').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim().slice(0, max || 40);
  return t || fallback;
}

// Returns { fields:[{id,label,ask}], terms:[], shape, wantsMeasure } or null when the plan is unusable.
async function planQuestion(llm, question, parseJsonObject) {
  let j = null;
  try {
    const reply = await llm([
      { role: 'system', content: PLAN_SYSTEM },
      { role: 'user', content: `Question: ${question}` },
    ], { max_new_tokens: 520, timeout: 45000, temperature: 0 });
    j = parseJsonObject(reply);
  } catch (_) { return null; }
  if (!j || !Array.isArray(j.fields)) return null;
  const fields = [];
  for (const f of j.fields) {
    if (!f || typeof f.ask !== 'string' || !f.ask.trim()) continue;
    const id = 'f' + (fields.length + 1);
    fields.push({ id, label: cleanLabel(f.label, 'Point ' + (fields.length + 1)), ask: cleanLabel(f.ask, '', 120) });
    if (fields.length >= 5) break;
  }
  if (fields.length < 1) return null;
  const terms = (Array.isArray(j.terms) ? j.terms : [])
    .map(t => String(t || '').toLowerCase().replace(/[^a-z0-9 \-]/g, '').trim())
    .filter(t => t.length >= 3).slice(0, 12);
  const shape = SHAPES.includes(j.shape) ? j.shape : 'table';
  const wantsMeasure = j.wants_measure === true;
  const criterion = wantsMeasure ? cleanLabel(j.criterion, '', 160) : '';
  return { fields, terms, shape, wantsMeasure, criterion, needsClip: j.needs_clip === true, needsQuote: j.needs_quote === true };
}

// Per-article extraction prompt. It must start with "You extract" (the pipeline and its tests route on that).
function makeFieldExtractSystem(plan) {
  const shapeLines = plan.fields.map(f => `"${f.id}": "..."`).join(', ');
  const asks = plan.fields.map(f => `${f.id} (${f.label}): ${f.ask}`).join('\n');
  const meets = plan.wantsMeasure && plan.criterion;
  return 'You extract evidence from ONE IBM customer story excerpt for an analyst. Use ONLY the excerpt. ' +
    'Reply with one JSON object and nothing else, in this shape: ' +
    `{"relevant": true, "label": "Reported", "evidence": "measured", ${plan.wantsMeasure ? '"measures": "...", ' : ''}${meets ? '"meets": true, ' : ''}"scope": "...", "fields": {${shapeLines}}, "finding": "...", "quote": "..."}\n` +
    'relevant: true only if the excerpt directly answers the question or gives evidence for it; otherwise false. ' +
    'If the question names a product, a customer or a technology, the excerpt must mention it by name as part of this customer\'s story, otherwise false. A different product alone does not count.\n' +
    'label: "Reported" if the excerpt states what was done or achieved, "Expected" if it states a goal, plan or expectation.\n' +
    'evidence: "measured" if the excerpt gives a result that was actually observed, "projected" if it gives a target, forecast or expectation, "design" if it describes how something works or is set up without a result, otherwise "other".\n' +
    (plan.wantsMeasure ? 'measures: when the excerpt gives a figure, say in at most 14 words what that figure counts and its unit, using the excerpt\'s words (for example "time to complete the correction, in minutes" or "share of staff who used the tool"). "" if there is no figure.\n' : '') +
    (meets ? `meets: true only if the thing the figure counts (your "measures" answer) is the same thing this test asks about: "${plan.criterion}". A related figure (a time, a count or a rate of something else, such as hiring speed, cost or accuracy of a different task), a target, a baseline (how long it used to take) or a plan is false, even when it sounds positive. Descriptions of design without a figure may be true only when the excerpt states an observed outcome that fits the test.\n` : '') +
    'scope: a short phrase saying what a result applies to (for example one pilot, one workload, the whole company), or "" if there is no result.\n' +
    'fields: answer each item below from the excerpt in at most 30 words, using the excerpt\'s own terms. When you give a number, say what it measures. Write "not stated" if the excerpt does not say.\n' +
    asks + '\n' +
    'finding: one sentence, at most 40 words, that says what this customer specifically did, chose or got. Do not repeat the question\'s wording as the finding. Do not state a number that is not in the excerpt. When the excerpt gives more than one result figure that answers the question, name each one with what it measures (at most three).\n' +
    'quote: one sentence or phrase copied word for word from the excerpt that best supports the answer, or "" if none. Never change, join or shorten the words inside it.\n' +
    'Use plain ASCII. Never use knowledge from outside the excerpt.';
}

const NOT_STATED_RE = /^\s*(not stated|none|n\/a|unknown|not mentioned|not specified)\b/i;

function evidenceKind(v) {
  const s = String(v || '').toLowerCase();
  return s === 'measured' || s === 'projected' || s === 'design' || s === 'figure' ? s : 'other';
}

// Wording of a goal or forecast. "planning" as a noun ("marketing planning") is not a plan, so only "plan(s) to" counts.
const TARGET_RE = /\b(aims?|aimed|ambitions?|goals?|targets?|targeted|expects?|expected|expecting|anticipat\w*|projected|projects|forecast\w*|plans? to|planned to|planning to|planned for|will|(?<!than )would|could|intends?|intended|hopes?|estimated?|might|potential|objective|later phases|designed to|designed for|on track)\b/i;

const NUMBER_WORDS = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|billion|half|double|doubled|triple|tripled|tenfold|a few|several)';
const UNIT_WORDS = '(?:second|minute|hour|day|week|weekend|month|quarter|year|decade|percent|fold|times|x)s?';
// A figure is a digit, or a number word next to a unit of time or size ("nine months", "one quarter", "a weekend").
const FIGURE_RE = new RegExp(`\\d|\\b${NUMBER_WORDS}\\b[\\s-]+(?:${UNIT_WORDS})\\b|\\ba weekend\\b|\\b(?:double|doubled|triple|tripled|halved|twice as)\\b|\\bone[- ](?:half|third|fourth|fifth|tenth|twentieth|hundredth)\\b`, 'i');
// Past-tense wording of something that happened.
const RESULT_RE = /\b(achiev\w*|reduc\w*|cut|saved|saving|improv\w*|complet\w*|deploy\w*|moved|went|increas\w*|decreas\w*|dropp\w*|grew|doubled|tripled|halved|brought|compress\w*|delivered|launched|cleared|processed|handles|handled|runs|ran|became|turned|faster|quicker|gain\w*|rose|fell|helped|result was|resulted)\b/i;

function hasFigure(text) { return FIGURE_RE.test(String(text || '')); }

// The model tends to call every figure "measured" and misses some that are. Code decides from the wording:
// a measured result needs a figure and no goal or forecast wording; a model "design" or "other" row that has a figure
// and past-tense result wording (when the question asks for measured results) is upgraded.
function checkKind(kind, text, upgrade) {
  const t = String(text || '');
  if (kind !== 'measured') {
    if (upgrade && (kind === 'design' || kind === 'other') && hasFigure(t) && RESULT_RE.test(t) && !TARGET_RE.test(t)) return 'measured';
    return kind;
  }
  if (!hasFigure(t)) return 'design';
  if (TARGET_RE.test(t)) return 'projected';
  return 'measured';
}

// Counts rows by evidence kind. Articles are counted once, using their strongest row.
function countKinds(rows) {
  const rank = { measured: 4, projected: 3, figure: 2, design: 1, other: 0 };
  const best = new Map();
  for (const r of rows) {
    const k = r.kind || 'other';
    if (!best.has(r.storyId) || rank[k] > rank[best.get(r.storyId)]) best.set(r.storyId, k);
  }
  const c = { measured: 0, projected: 0, figure: 0, design: 0, other: 0, total: best.size };
  for (const k of best.values()) c[k]++;
  return c;
}

function kindSentence(c) {
  const parts = [`${c.measured} report${c.measured === 1 ? 's' : ''} a measured result`];
  if (c.projected) parts.push(`${c.projected} state${c.projected === 1 ? 's' : ''} a target or projection`);
  if (c.figure) parts.push(`${c.figure} give${c.figure === 1 ? 's' : ''} a figure that measures something else`);
  const rest = c.design + c.other;
  if (rest) parts.push(`${rest} describe${rest === 1 ? 's' : ''} the design or practice only`);
  return `Of the ${c.total} article${c.total === 1 ? '' : 's'} that match, ${parts.join(', ')}.`;
}

function kindText(r) {
  const base = r.kind === 'measured' ? 'Measured result' : r.kind === 'projected' ? 'Target or projection' : r.kind === 'figure' ? 'Figure for something else' : r.kind === 'design' ? 'Design only' : '';
  if (!base) return '';
  return r.kind === 'measured' && r.scope ? `${base} (applies to: ${r.scope})` : base;
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// clips: [{ text, videoId, startSec, marks: [[wordIndex, sec], ...] }]. Returns { url, at } or null.
function clipLink(quote, clips, norm) {
  if (!quote || !Array.isArray(clips)) return null;
  const first = norm(String(quote).split(/\.{3}|\u2026|\[\.\.\.\]/)[0]).replace(/^[\s.,;:]+|[\s.,;:]+$/g, '');
  if (first.length < 12) return null;
  for (const c of clips) {
    if (!c || !c.videoId) continue;
    const nt = norm(c.text);
    const pos = nt.indexOf(first);
    if (pos < 0) continue;
    let sec = Number(c.startSec) || 0;
    if (Array.isArray(c.marks) && c.marks.length) {
      const w = nt.slice(0, pos).split(' ').filter(Boolean).length;
      for (const m of c.marks) { if (m[0] <= w) sec = m[1]; else break; }
    }
    return { url: `https://www.youtube.com/watch?v=${c.videoId}&t=${Math.floor(sec)}s`, at: fmtTime(sec) };
  }
  return null;
}

function editDistance1(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) ? 1 : 2;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return s.slice(i) === l.slice(i + 1) ? 1 : 2;
}

// A machine transcript can mishear a short customer name ("USDA" for USTA). Repair it in generated text only;
// verbatim quotes are never edited. Returns { text, heard } where heard lists the misheard spellings.
function fixSpeechNames(text, customer) {
  const name = String(customer || '').split(/\s+/)[0].replace(/[^A-Za-z0-9]/g, '');
  const heard = [];
  if (name.length < 4 || name.length > 8) return { text, heard };
  const out = String(text || '').replace(/\b[A-Za-z0-9]{4,8}\b/g, w => {
    if (w.toLowerCase() === name.toLowerCase()) return w;
    if (w === w.toUpperCase() && name === name.toUpperCase() && editDistance1(w.toUpperCase(), name.toUpperCase()) === 1) { heard.push(w); return name; }
    return w;
  });
  return { text: out, heard };
}

// A stem match on the plan's terms ("scal" matches "scaling").
function matchesTerms(text, terms) {
  if (!terms || !terms.length) return true;
  const t = String(text || '').toLowerCase();
  return terms.some(s => t.includes(stemOf(s)));
}

const VERIFY_SYSTEM =
  'You check evidence rows for an analyst. Each row has a finding and a verbatim quote from one customer story. ' +
  'Reply with one JSON object and nothing else: {"unsupported": [1, 3]}. ' +
  'List the row numbers whose quote does not support the finding, whose finding does not answer the question, or whose quote only mentions the topic in passing or is about a different thing. Use an empty list if all rows are fine. ' +
  'Judge only from the text given. Use plain ASCII.';

// Returns a Set of 0-based row indexes the checker rejects. Any failure rejects nothing.
async function verifyRows(llm, question, rows, parseJsonObject) {
  const checkable = rows.map((r, i) => ({ r, i })).filter(x => x.r.quote);
  if (checkable.length < 2) return new Set();
  const list = checkable.map(x => `R${x.i + 1} | Finding: ${x.r.design.replace(/\s+/g, ' ')} | Quote: ${x.r.quote}`).join('\n');
  try {
    const reply = await llm([
      { role: 'system', content: VERIFY_SYSTEM },
      { role: 'user', content: `Question: ${question}\n\nRows:\n${list}` },
    ], { max_new_tokens: 200, timeout: 45000, temperature: 0 });
    const j = parseJsonObject(reply);
    const bad = new Set();
    for (const n of (j && Array.isArray(j.unsupported) ? j.unsupported : [])) {
      const i = parseInt(n, 10) - 1;
      if (checkable.some(x => x.i === i)) bad.add(i);
    }
    // Never let the checker erase most of the evidence: if it rejects more than half, ignore it.
    return bad.size * 4 > checkable.length ? new Set() : bad;
  } catch (_) { return new Set(); }
}

const SHAPE_RULES = {
  table: '',
  ranking: '"extra": items ordered strongest evidence first, each {"dimension": "1. Customer name", "text": "why this ranks here, naming the kind of evidence"}. A measured result outranks a plan, a pilot or a design description. Use at most five items.',
  sentence: '"extra": one item {"dimension": "Buyer-ready sentence", "text": "one sentence a seller can say to a buyer, using only facts in the rows and naming the customer"}.',
  compare: '"extra": items {"dimension": "figure and customer", "text": "what the figure measures, and how it differs from a similar-looking figure in another row"}. Include only figures that look alike but measure different things. Use at most four items.',
};

const SHAPE_TITLES = {
  ranking: 'Ranked, strongest evidence first',
  sentence: 'Buyer-ready line',
  compare: 'Figures that look alike but measure different things',
};

// Figures in a text ("97%", "USD 150,000", "3x"), normalised, so two rows that quote the same number can be spotted.
function figuresOf(text) {
  const m = String(text || '').match(/\d[\d,.]*\s*(?:%|x\b|million|billion|k\b)?/gi) || [];
  return [...new Set(m.map(f => f.toLowerCase().replace(/[\s,]/g, '').replace(/\.$/, '')).filter(f => f.length >= 2))].sort();
}

// Removes rows that add no evidence: the same customer's same figure again, a row whose finding says nothing is stated,
// a product page when customer stories are available, a row with no quote when the question wants one, and a row without
// a video moment when the question wants one. A removal that would leave fewer than two rows is not applied.
// rows need: storyId, customer, design, quote, fields, storyType, clip. Returns { rows, dropped: {dup, empty, notCustomer, noQuote, noClip} }.
function tidyRows(rows, plan, norm) {
  const dropped = { dup: 0, empty: 0, notCustomer: 0, noQuote: 0, noClip: 0 };
  let cur = rows.slice();
  const step = (key, keep) => {
    const next = cur.filter(keep);
    if (next.length >= 2 && next.length < cur.length) { dropped[key] += cur.length - next.length; cur = next; }
  };
  step('empty', r => !((r.fields || []).length === 0 && /\bnot stated\b/i.test(r.design || '')) );
  // When most rows answer at least one sub-answer, a row that answers none adds nothing for the question's parts.
  if (plan && plan.fields && plan.fields.length >= 2 && cur.filter(r => (r.fields || []).length).length * 2 >= cur.length) step('empty', r => (r.fields || []).length > 0 || !!(r.quote && plan.terms && plan.terms.length && matchesTerms(r.quote, plan.terms)));
  // The first field is the main sub-answer. When most rows state it, a row that does not adds little to the question.
  if (plan && plan.fields && plan.fields.length >= 2) {
    const main = plan.fields[0].label;
    const states = r => !(r.missing || []).includes(main);
    if (cur.filter(states).length * 2 >= cur.length) step('empty', states);
  }
  const seen = new Set();
  step('dup', r => {
    const figs = figuresOf(`${r.design} ${r.quote}`);
    const key = norm(r.customer) + '|' + (figs.length ? figs.join(',') : norm(r.quote || ''));
    if (!figs.length && !r.quote) return true;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  if (cur.some(r => r.storyType === 'customer story')) step('notCustomer', r => !r.storyType || r.storyType === 'customer story');
  // Quotes are wanted when the question asks for them, and also when most rows have one (the rest add little).
  if (plan && (plan.needsQuote || cur.filter(r => r.quote).length * 10 >= cur.length * 7)) step('noQuote', r => !!r.quote);
  // Rows without a video moment stay (they still answer the question) unless there are plenty with one.
  if (plan && plan.needsClip && cur.filter(r => r.clip).length >= 8) step('noClip', r => !!r.clip);
  return { rows: cur, dropped };
}

module.exports = {
  hasFigure, figuresOf, tidyRows,
  planQuestion, makeFieldExtractSystem, countKinds, kindSentence, kindText, evidenceKind, checkKind, clipLink, fmtTime,
  fixSpeechNames, matchesTerms, verifyRows, NOT_STATED_RE, SHAPE_RULES, SHAPE_TITLES, PLAN_SYSTEM, VERIFY_SYSTEM,
};
