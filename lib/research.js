'use strict';
/**
 * Deep Research for Ask Blueprints.
 *
 * Stage 1 (offline): per-story dossiers exported to research/research-data.json
 *   (IBM_Projects/btb-corpus/export_research_data.py). Quotes there are already verified.
 * Stage 2 (this file, per question): retrieve relevant stories, plan sections from the
 *   dossier categories, have an injected LLM write each section as cited sentences, then
 *   verify every sentence deterministically and drop any that fail. Output is the report
 *   shape the Ask Blueprints frontend (deep-research.js, research-word.js) already renders.
 *
 * The LLM is a function argument so tests run without network access.
 */
const fs = require('fs');
const path = require('path');

const DATA_PATH = path.join(__dirname, '..', 'research', 'research-data.json');
const HOLD = /crush\s*bank/i;           // legal hold: never emit
const MAX_QUOTE_WORDS = 30;
const MAX_STORIES = 10;
const MAX_SECTIONS = 5;
const MAX_LLM_CALLS = 10;
const PID = /\bS\d{2}-P\d{2}(?:\.\d+)?\b/g;

const CATEGORY_LABEL = {
  human_control: 'Human control and approval',
  deterministic_guardrail: 'Rules and guardrails kept outside the model',
  governance_audit: 'Governance, audit and traceability',
  phased_adoption: 'Phased adoption',
  reuse_cost: 'Reuse and cost control',
  model_choice: 'Model and gateway choices',
  architecture: 'Architecture and orchestration',
  data_context: 'Data and context grounding',
  outcomes: 'Reported outcomes',
};
const CATEGORY_HINT = {
  human_control: /approv|human|review|oversight|in the loop|override/gi,
  deterministic_guardrail: /guardrail|rule|polic|safety|limit|deterministic|allow|outside/gi,
  governance_audit: /audit|governance|complian|lineage|traceab|access control/gi,
  phased_adoption: /pilot|phase|rollout|adopt|stage|start small/gi,
  reuse_cost: /cost|reuse|token|cheap|efficien/gi,
  model_choice: /model|llama|granite|gateway|llm/gi,
  architecture: /architect|orchestrat|integrat|pattern|design|workflow/gi,
  data_context: /\brag\b|retriev|ground|data|schema|context|vector/gi,
  outcomes: /result|outcome|metric|saving|roi|improv|reduc|measur|impact|benefit|%|faster/gi,
};
const STOP = new Set(('the and for with that this from have has are was were what which when how why who does did can '
  + 'use used using into about across their there them they your you our any all more most some such than then also '
  + 'show shows give tell stories story blueprint blueprints customer customers companies company examples example '
  + 'pattern patterns best practice practices').split(/\s+/));

function squash(s) {
  return String(s || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}
function words(s) { return String(s || '').trim().split(/\s+/).filter(Boolean).length; }
function tokens(s) {
  return (String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9.+-]{2,}/g) || []).filter(t => !STOP.has(t));
}
function noEmDash(s) { return String(s || '').replace(/\s*\u2014\s*/g, ', ').replace(/\u2014/g, ', '); }
function endSentence(s) { return String(s || '').replace(/[\s,;:]+$/, '').replace(/([^.!?])$/, '$1.'); }

/* ── data ─────────────────────────────────────────────────────────────────── */

function loadData(file) {
  const raw = JSON.parse(fs.readFileSync(file || DATA_PATH, 'utf8'));
  return prepareData(raw);
}

// Re-verifies every stored quote at load and drops held text, so a bad export cannot reach a report.
function prepareData(raw) {
  const blocks = raw.blocks || {};
  const stories = [];
  let dropped = 0;
  for (const s of raw.stories || []) {
    if (HOLD.test(JSON.stringify(s))) { dropped++; continue; }
    const ok = it => {
      const good = it && blocks[it.pid] && words(it.quote) <= MAX_QUOTE_WORDS
        && squash(blocks[it.pid]).includes(squash(it.quote)) && !HOLD.test(it.quote);
      if (!good) dropped++;
      return good;
    };
    const st = Object.assign({}, s, {
      findings: (s.findings || []).filter(ok),
      claims: (s.claims || []).filter(ok),
    });
    const doc = [st.company, (st.products || []).join(' '), st.problem, st.solution,
      ...st.findings.map(f => f.quote + ' ' + f.note), ...st.claims.map(c => c.metric)].join(' ');
    st._tokens = tokens(doc);
    stories.push(st);
  }
  // Product names from the stories, used to check that a named product is in the cited paragraph.
  const productTerms = new Set();
  for (const s of stories) for (const p of s.products || []) {
    const t = squash(p).replace(/^ibm\s+/, '');
    if (t.length >= 5) productTerms.add(t);
  }
  const blockOwner = {};
  for (const s of stories) for (const pid of Object.keys(blocks)) if (pid.startsWith(s.sid + '-')) blockOwner[pid] = s.sid;
  return { stories, blocks, blockOwner, dropped, productTerms };
}

/* ── retrieve and plan ────────────────────────────────────────────────────── */

function retrieve(query, data, limit) {
  const q = [...new Set(tokens(query))];
  const wantNonAI = /maximo|non-ai|not ai/i.test(query);
  const pool = data.stories.filter(s => !s.roundup && (!s.nonAI || wantNonAI));
  const df = {};
  for (const s of pool) for (const t of new Set(s._tokens)) df[t] = (df[t] || 0) + 1;
  const scored = pool.map(s => {
    const tf = {};
    for (const t of s._tokens) tf[t] = (tf[t] || 0) + 1;
    let score = 0;
    for (const t of q) {
      if (!tf[t]) continue;
      score += (1 + Math.log(tf[t])) * Math.log(1 + pool.length / df[t]);
    }
    if (q.some(t => squash(s.company).includes(t))) score += 3;
    return { story: s, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  // Drop weak tail matches: below a quarter of the best score they are usually one stray word.
  const top = scored.length ? scored[0].score : 0;
  return scored.filter(x => x.score >= top * 0.25).slice(0, limit || MAX_STORIES);
}

function planSections(query, selected) {
  const byCat = {};
  const add = (cat, sid) => { (byCat[cat] = byCat[cat] || new Set()).add(sid); };
  for (const { story } of selected) {
    for (const f of story.findings) if (CATEGORY_LABEL[f.cat]) add(f.cat, story.sid);
    if (story.claims.length) add('outcomes', story.sid);
  }
  // A results section only appears when the question asks about results; otherwise it pulls in product positioning.
  const asksOutcomes = (String(query).match(CATEGORY_HINT.outcomes) || []).length > 0;
  const plan = Object.entries(byCat)
    .filter(([cat, sids]) => sids.size >= 2 && (cat !== 'outcomes' || asksOutcomes))
    .map(([cat, sids]) => {
      const hits = (String(query).match(CATEGORY_HINT[cat]) || []).length;
      return { cat, n: sids.size, hits, rank: sids.size + 2 * Math.min(2, hits) };
    })
    .sort((a, b) => b.rank - a.rank || b.n - a.n);
  // Sections the question points at are the whole plan. Unrelated categories are used only when the question matches none.
  const asked = plan.filter(p => p.hits > 0);
  if (asked.length) return asked.slice(0, MAX_SECTIONS);
  return plan.slice(0, MAX_SECTIONS);
}

// Evidence lines offered to the writer: one or two per story, distinct stories first.
function evidenceFor(cat, selected) {
  const rows = [];
  for (const { story } of selected) {
    const items = cat === 'outcomes'
      ? story.claims.map(c => ({ pid: c.pid, quote: c.quote, note: `${c.metric}; claim type: ${c.claim_type}; baseline stated: ${c.baseline_stated ? 'yes' : 'no'}${c.note ? '; ' + c.note : ''}`, type: c.claim_type }))
      : story.findings.filter(f => f.cat === cat).map(f => ({ pid: f.pid, quote: f.quote, note: f.note }));
    items.slice(0, 3).forEach((it, i) => rows.push(Object.assign({ sid: story.sid, company: story.company, rank: i }, it)));
  }
  rows.sort((a, b) => a.rank - b.rank);
  return rows.slice(0, 15);
}

/* ── write and verify ─────────────────────────────────────────────────────── */

const SYSTEM = [
  'You write sections of a research report for IBM sellers, using only the evidence lines you are given.',
  'Return JSON only, in this shape: {"sentences":[{"text":"...","pids":["S00-P00"],"quote":"..."}]}.',
  'Each evidence line has a short quote, a note, and the full source paragraph. Use the paragraph for technical detail.',
  'Rules:',
  '- Write 3 to 6 sentences. Plain, concrete, no hype, no em dashes.',
  '- Say HOW, not only what: name the mechanism, component, IBM product, integration or control the source paragraph describes, and what it does.',
  '- State each claim once. Do not repeat it in a trailing "with ..." clause, and add a clause only if it adds a new fact from the paragraph.',
  '- Do not add commentary on why something matters (for example "which is a core requirement"). Say only what the paragraph says. One company and one claim per sentence, 40 words at most.',
  '- Stay on the question asked. Skip evidence that does not bear on it.',
  '- Name an IBM product or technology only if the cited paragraph names it.',
  '- Each sentence makes one claim about ONE named company as its subject, for example "Aligne AI routes every agent action through a human approval step." Do not write "customers", "IBM customers" or "<Company> customers", and do not generalise from one company to others.',
  '- Cite one or more pids copied from the evidence lines. Do not write "as reported by" or "as stated in"; the pid is the citation.',
  '- End every sentence with a full stop. Do not run sentences together.',
  '- "quote" must be copied word for word from one cited evidence line, 30 words at most.',
  '- Every number in a sentence must appear in a cited evidence line.',
  '- Use "measured" only when the evidence line says claim type: measured. Say "reported" for asserted or attributed claims and "target" for projected ones.',
  '- Where evidence is missing, write "not stated". Never fill gaps.',
].join('\n');

function evidenceBlock(rows, data) {
  return rows.map(r => {
    const para = String((data && data.blocks[r.pid]) || '').split(/\s+/).slice(0, 110).join(' ');
    return `[${r.pid}] ${r.company}: "${r.quote}" (${r.note})\n    paragraph: ${para}`;
  }).join('\n');
}

function parseSentences(text) {
  const a = String(text || '').indexOf('{'); const b = String(text || '').lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(text.slice(a, b + 1));
    return Array.isArray(j.sentences) ? j.sentences : null;
  } catch (_) { return null; }
}

// Returns null when the sentence passes, else a short reason. Deterministic; no LLM.
function verifySentence(sn, allowed, data, opts) {
  if (!sn || typeof sn.text !== 'string' || !sn.text.trim()) return 'empty';
  const pids = Array.isArray(sn.pids) ? sn.pids : [];
  if (!pids.length) return 'no_citation';
  for (const p of pids) {
    if (!allowed.has(p)) return 'pid_not_offered';
    if (!data.blocks[p]) return 'pid_unknown';
  }
  if (HOLD.test(sn.text) || HOLD.test(sn.quote || '')) return 'legal_hold';
  const q = squash(sn.quote);
  if (!q || words(sn.quote) > MAX_QUOTE_WORDS) return 'quote_length';
  if (!pids.some(p => squash(data.blocks[p]).includes(q))) return 'quote_not_verbatim';
  if (opts && opts.multi && new Set(pids.map(p => p.slice(0, 3))).size < 2) return 'single_story';
  if (!(opts && opts.noWordLimit) && words(sn.text) > (opts && opts.multi ? 70 : 50)) return 'too_long';
  if (/\bwhich (is|allows|enables|ensures|helps|makes)\b/i.test(sn.text) && !(opts && opts.multi)) return 'commentary';
  const cited = squash(pids.map(p => data.blocks[p]).join(' ')).replace(/(\d),(\d)/g, '$1$2');
  const said = squash(sn.text);
  // A company named in the sentence must be one of the cited stories, so a claim is never pinned on the wrong company.
  const citedSids = new Set(pids.map(p => p.slice(0, 3)));
  // Two stories can share a company name (Blue Pearl, Migrato); naming it is fine when either one is cited.
  const citedNames = new Set(data.stories.filter(s => citedSids.has(s.sid)).map(s => squash(s.company)));
  for (const s of data.stories) {
    const nm = squash(s.company);
    if (nm.length >= 4 && !citedSids.has(s.sid) && !citedNames.has(nm) && new RegExp('\\b' + nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(said)) return 'company_not_cited';
  }
  for (const t of data.productTerms || []) if (said.includes(t) && !cited.includes(t)) return 'product_not_in_source';
  const nums = sn.text.replace(/(\d),(\d)/g, '$1$2').match(/\d+(?:\.\d+)?/g) || [];
  for (const n of nums) if (!cited.includes(n)) return 'number_not_in_source';
  // With claim types on offer, "measured" needs a measured claim. Without them (plain Q&A), the cited paragraph itself must say "measur...".
  if (/\bmeasured\b/i.test(sn.text)) {
    const ok = allowed.measured ? pids.some(p => allowed.measured.has(p)) : /measur/i.test(cited);
    if (!ok) return 'measured_without_baseline';
  }
  return null;
}

async function writeSection(llm, query, label, rows, data, tally, opts) {
  const allowed = new Set(rows.map(r => r.pid));
  allowed.measured = new Set(rows.filter(r => r.type === 'measured').map(r => r.pid));
  const msg = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `Question: ${query}\nSection: ${label}\nEvidence:\n${evidenceBlock(rows, data)}` },
  ];
  let sentences = null;
  try { sentences = parseSentences(await llm(msg, { max_new_tokens: 900, temperature: 0.2, timeout: 90000 })); }
  catch (e) { tally.llmErrors++; return []; }
  if (!sentences) { tally.unparseable++; return []; }
  const kept = [];
  for (const sn of sentences.slice(0, 7)) {
    tally.proposed++;
    const why = verifySentence(sn, allowed, data, opts);
    if (why) { tally.reasons[why] = (tally.reasons[why] || 0) + 1; continue; }
    tally.kept++;
    kept.push({ text: endSentence(noEmDash(sn.text.trim())), pids: sn.pids, quote: sn.quote });
  }
  return kept;
}

/* ── report assembly ──────────────────────────────────────────────────────── */

function sidOf(pid) { return pid.slice(0, 3); }
function refs(sentences) {
  return [...new Set(sentences.flatMap(s => s.pids.map(sidOf)))].map(caseId => ({ caseId }));
}

function buildCase(story, cat, quotes) {
  const finds = cat === 'outcomes' ? [] : story.findings.filter(f => f.cat === cat);
  const metricKind = { projected: 'target', scale: 'scale' };
  return {
    id: story.sid,
    story: story.company,
    status: '',
    beneficiaries: '',
    finding: noEmDash(story.solution || ''),
    metrics: cat === 'outcomes'
      ? story.claims.slice(0, 3).map(c => ({ kind: metricKind[c.claim_type] || 'reported', measure: `${c.metric} (${c.claim_type})`, text: c.quote }))
      : [],
    excerpts: (cat === 'outcomes' ? [] : finds.slice(0, 2).map(f => ({ kind: f.cat === 'limitation' ? 'limitation' : 'action', section: CATEGORY_LABEL[cat], text: f.quote })))
      .concat(quotes.map(q => ({ kind: 'action', section: 'Quoted in the report', text: q }))),
    proof: [],
    source: { url: story.url },
  };
}

function notShown(selected) {
  const lines = [];
  for (const { story } of selected) {
    const u = (story.unsupported || []).find(x => x && !HOLD.test(x));
    if (u) lines.push({ sid: story.sid, text: `${story.company}: ${noEmDash(u)}` });
    if (lines.length >= 5) break;
  }
  return lines;
}

async function runResearch(query, data, llm, onProgress) {
  const progress = onProgress || (() => {});
  const tally = { proposed: 0, kept: 0, reasons: {}, llmErrors: 0, unparseable: 0, calls: 0 };
  const counted = async (m, o) => { if (++tally.calls > MAX_LLM_CALLS) throw new Error('call cap'); return llm(m, o); };
  const scanned = data.stories.length;
  const empty = (why) => ({ title: 'Deep Research', question: query, mode: 'evidence-writer', count: 0, scanned,
    narrative: { status: 'unavailable', reason: why }, sections: [], verification: tally });

  progress({ phase: 'reviewing', scanned: 0, total: scanned });
  const selected = retrieve(query, data, MAX_STORIES);
  progress({ phase: 'reviewing', scanned, total: scanned });
  if (selected.length < 2) return empty('fewer than two independent stories matched');
  const plan = planSections(query, selected);
  if (!plan.length) return empty('no pattern appears in two or more stories');

  progress({ phase: 'writing', scanned, total: scanned });
  const written = [];
  const seenText = new Set();
  // Sections do not depend on each other, so they are drafted concurrently (the LLM layer bounds
  // concurrency). Repeats are removed afterwards in plan order, which gives the same result as
  // writing them one by one.
  const drafted = await Promise.all(plan.map(p =>
    writeSection(counted, query, CATEGORY_LABEL[p.cat], evidenceFor(p.cat, selected), data, tally)));
  plan.forEach((p, i) => {
    // A sentence already used in an earlier section is not repeated.
    const sentences = drafted[i].filter(s => !seenText.has(s.text));
    sentences.forEach(s => seenText.add(s.text));
    if (sentences.length) written.push({ cat: p.cat, label: CATEGORY_LABEL[p.cat], sentences, asked: p.hits > 0 });
  });
  progress({ phase: 'synthesizing', scanned, total: scanned });

  // Summary and talking points are written from the kept sentences only, so they inherit the same checks.
  let summary = [];
  let talking = [];
  let patterns = [];
  if (written.length) {
    const rowsFrom = list => {
      const pids = [...new Set(list.flatMap(s => s.pids))];
      // Offer a pid only with a quote that really sits in that pid's block.
      return pids.map(pid => {
        const s = data.stories.find(x => x.sid === sidOf(pid));
        const hit = list.find(x => x.pids.includes(pid) && squash(data.blocks[pid]).includes(squash(x.quote)));
        return hit ? { pid, company: s.company, quote: hit.quote, note: hit.text } : null;
      }).filter(Boolean);
    };
    const askedTech = written.filter(w => w.cat !== 'outcomes' && w.asked);
    const technical = (askedTech.length ? askedTech : written.filter(w => w.cat !== 'outcomes')).flatMap(w => w.sentences);
    const rows = rowsFrom(written.flatMap(w => w.sentences));
    const techRows = technical.length ? rowsFrom(technical) : rows;

    // Patterns: each sentence must cite at least two different stories, so a pattern is never one company.
    // Patterns and the summary do not depend on each other, so they are drafted together.
    const patternsP = new Set(techRows.map(r => sidOf(r.pid))).size >= 2
      ? writeSection(counted, query,
        'Patterns across the stories: 2 to 4 sentences. Every sentence must name at least two companies, say what mechanism they share, and cite one pid from EACH named company (two or more pids from different stories). Use a different mechanism in each sentence. State only what both companies are shown doing.',
        techRows, data, tally, { multi: true })
      : Promise.resolve([]);
    [patterns, summary] = await Promise.all([patternsP,
      writeSection(counted, query, 'Summary: three sentences that answer the question', rows, data, tally)]);
    // Talking points use evidence the summary did not, so the two never repeat each other.
    const used = new Set(summary.flatMap(s => s.pids));
    const fresh = techRows.filter(r => !used.has(r.pid));
    talking = await writeSection(counted, query,
      'Talking points for a seller call: three sentences. Each is a technical proof point about a different company that a seller can say to a prospect, naming the mechanism and what it protects or enables. Do not use company size, ticket volumes or other scale facts.',
      fresh.length >= 2 ? fresh : techRows, data, tally);
    const seen = new Set(summary.map(s => s.text));
    talking = talking.filter(s => !seen.has(s.text));
  }

  const cited = new Set(written.flatMap(w => w.sentences.flatMap(s => s.pids.map(sidOf)))
    .concat(summary.concat(talking, patterns).flatMap(s => s.pids.map(sidOf))));
  const storyBySid = Object.fromEntries(data.stories.map(s => [s.sid, s]));
  const sections = written.map(w => ({
    title: w.label,
    cases: [...new Set(w.sentences.flatMap(s => s.pids.map(sidOf)))].map(sid =>
      buildCase(storyBySid[sid], w.cat, w.sentences.filter(s => s.pids.some(p => sidOf(p) === sid)).map(s => s.quote))),
  }));
  const gaps = notShown(selected.filter(x => cited.has(x.story.sid)));
  if (gaps.length) {
    sections.push({ title: 'What the stories do not show', cases: gaps.map(g => ({
      id: g.sid, story: storyBySid[g.sid].company, status: '', beneficiaries: '', finding: g.text,
      metrics: [], excerpts: [], proof: [], source: { url: storyBySid[g.sid].url } })) });
  }
  const textOf = list => list.map(s => s.text).join(' ');
  const narrative = {
    status: written.length ? 'written' : 'unavailable',
    overview: summary.length ? { title: 'Summary', text: textOf(summary), references: refs(summary) } : null,
    answer: talking.length ? { title: 'Talking points', text: textOf(talking), references: refs(talking) } : null,
    sections: (patterns.length ? [{ title: 'Patterns across the stories', text: textOf(patterns), references: refs(patterns) }] : [])
      .concat(written.map(w => ({ title: w.label, text: textOf(w.sentences), references: refs(w.sentences) }))),
  };
  if (gaps.length) narrative.sections.push({ title: 'What the stories do not show', text: gaps.map(g => g.text).join(' '), references: gaps.map(g => ({ caseId: g.sid })) });
  tally.passRate = tally.proposed ? Number((tally.kept / tally.proposed).toFixed(3)) : null;
  return { title: 'Deep Research', question: query, mode: 'evidence-writer', count: cited.size, scanned, narrative, sections, verification: tally };
}

module.exports = { loadData, prepareData, retrieve, planSections, evidenceFor, verifySentence, parseSentences, runResearch, squash, HOLD, tokens, words, noEmDash, endSentence };
