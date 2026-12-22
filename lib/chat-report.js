'use strict';
/**
 * Cross-story analyst reports for "Ask Blueprints" on Bob.
 *
 * A question such as "what technical patterns emerge across the stories beyond accuracy" is not a
 * lookup. It needs coverage of the whole corpus, so the report is built in two layers:
 *
 *   1. Deterministic. Theme counts (N of M articles), the figures table (verbatim claim quotes from the
 *      verified research data), dates, links and the method notes are computed in code, never by the model.
 *   2. Model-written, then verified. For each deep-dive theme the model writes short technical bullets
 *      from evidence lines. Each bullet must cite block ids and carry a verbatim quote, or it is dropped
 *      (verifySentence, the same gate every other answer uses).
 *
 * The first thing in the answer is a short verdict. Everything below it is the report.
 */
const R = require('./research');
const { isDiagramPid } = require('./diagrams');
const { isInterviewPid } = require('./interviews');
const { squash, noEmDash, endSentence, verifySentence } = R;

const MAX_DEEP = 4;           // themes written up in depth
const BULLETS_PER_THEME = 5;
const FIGURES_PER_THEME = 8;
const EVIDENCE_STORIES = 9;   // stories whose best block is shown to the writer, per theme
const POOL = 2;               // parallel model calls (the Bob runner allows two processes)

// Theme definitions. `re` decides whether an article discusses the theme; `terms` is published in the
// Method section so the counts can be reproduced. Counts are keyword counts, so they are directional.
const THEMES = [
  { id: 'reliability', label: 'Reliability and availability', ask: /reliab|availab|uptime|resilien|fault|failover|downtime|dependab/i,
    terms: 'reliability, availability, uptime, resilience, fault tolerance, failover, downtime, 99.x%',
    re: /\b(reliab\w*|availability|uptime|resilien\w*|fault[- ]toleran\w*|failover|downtime|high availability|redundan\w*|disaster recovery)\b|\b99\.\d+/gi,
    fig: /availab|uptime|reliab|downtime|latency|resilien|error rate|failure|\bms\b|millisecond|99\.\d/i },
  { id: 'scalability', label: 'Scalability', ask: /scal|volume|throughput|elastic|growth|peak/i,
    terms: 'scale, scalable, scalability, elastic, autoscaling, throughput, peak load, millions of',
    re: /\b(scal(e|es|ed|ing|able|ability)|elastic\w*|autoscal\w*|throughput|peak (load|demand|volume)s?|millions? of|billions? of)\b/gi,
    fig: /scal|volume|million|billion|per (month|day|second|hour|year)|tickets|transactions|requests|concurrent|throughput|users/i },
  { id: 'cost', label: 'Affordability and cost', ask: /afford|cost|cheap|budget|saving|spend|price|econom|roi/i,
    terms: 'cost, affordable, cheap, budget, savings, ROI, TCO, pricing, token cost, low-cost',
    re: /\b(cost\w*|affordab\w*|cheap\w*|budget\w*|savings?|roi|tco|pricing|low[- ]cost|token (cost|usage|spend))\b/gi,
    fig: /cost|saving|\$|£|€|budget|price|roi|tco|licen[cs]e|spend|afford/i },
  { id: 'efficiency', label: 'Efficiency and speed', ask: /efficien|speed|fast|time|latency|productiv|turnaround|performance/i,
    terms: 'efficient, efficiency, faster, turnaround, cycle time, productivity, latency, minutes/hours saved, MTTD/MTTR',
    re: /\b(efficien\w*|faster|turnaround|cycle time|productiv\w*|streamlin\w*|latency|mttd|mttr|time to (resolution|value|market))\b/gi,
    fig: /hours?|minutes?|days?|weeks?|months?|years?|faster|reduc|time|cycle|turnaround|productiv|mttd|mttr/i },
  { id: 'integration', label: 'Integration, APIs and streaming', ask: /integrat|api|stream|connector|event/i,
    terms: 'API, integration, streaming, Kafka, connector, event-driven, MCP, webhook',
    re: /\b(apis?|integrat\w*|streaming|kafka|connectors?|event[- ]driven|mcp|webhooks?)\b/gi },
  { id: 'governance', label: 'Security and governance', ask: /secur|governan|complian|audit|guardrail|privacy|regulat/i,
    terms: 'governance, compliance, security, audit, guardrails, GDPR, PII, access control, regulated, encryption',
    re: /\b(governance|compliance|security|audit\w*|guardrails?|gdpr|pii|access control\w*|regulat\w*|encrypt\w*)\b/gi },
  { id: 'agentic', label: 'Agentic design', ask: /agent|orchestrat|multi-agent/i,
    terms: 'agent, agents, agentic, multi-agent',
    re: /\b(agents?|agentic|multi-agent)\b/gi },
  { id: 'observability', label: 'Observability and monitoring', ask: /observab|monitor|telemetry|trac(e|ing)|logging/i,
    terms: 'observability, monitoring, telemetry, tracing, dashboards, logging, traceability, Instana',
    re: /\b(observab\w*|monitor\w*|telemetry|tracing|dashboards?|logging|traceab\w*|instana)\b/gi },
  { id: 'hybrid', label: 'Hybrid and deployment flexibility', ask: /hybrid|on-?prem|cloud|sovereign|deploy/i,
    terms: 'hybrid, on-premises, multicloud, private cloud, air-gapped, sovereign',
    re: /\b(hybrid|on[- ]prem\w*|multi[- ]?cloud|private cloud|air[- ]gapped|sovereign\w*)\b/gi },
  { id: 'modernisation', label: 'Incremental modernisation', ask: /moderni|incremental|phased|legacy|migrat/i,
    terms: 'modernise/modernize, incremental, phased, pilot, legacy, proof of concept, gradual',
    re: /\b(moderni[sz]\w*|incremental\w*|phased|pilot|legacy|proof of concept|gradual\w*)\b/gi },
  { id: 'data', label: 'Data foundation', ask: /data (found|qual|platform|layer)|foundation|lakehouse|context/i,
    terms: 'data foundation, data quality, lakehouse, watsonx.data, vector store, unified data, data silos',
    re: /\b(data (foundation|quality|lakehouse|fabric|catalog|platform)|lakehouse|watsonx\.data|vector (database|store)s?|unified data|single source of truth|data silos?)\b/gi },
  { id: 'human', label: 'Human oversight', ask: /human|oversight|approval|in the loop/i,
    terms: 'human in the loop, human review, oversight, approval, escalation',
    re: /\b(human[- ]in[- ]the[- ]loop|human (review|oversight|approval)|oversight|approvals?|escalat\w*)\b/gi },
  { id: 'rightsizing', label: 'Model right-sizing', ask: /model (size|choice|select)|small model|right-?siz|slm|granite/i,
    terms: 'small language model, SLM, Granite, right-sizing, distillation, fine-tuning, model routing',
    re: /\b(small(er)? (language )?models?|slm|granite|right[- ]siz\w*|distill\w*|fine[- ]tun\w*|model routing)\b/gi },
];
const THEME_BY_ID = Object.fromEntries(THEMES.map(t => [t.id, t]));
// Cost words are the most specific, efficiency words the broadest, so claims are placed in that order.
const FIGURE_ORDER = ['cost', 'reliability', 'scalability', 'efficiency'];
const DEFAULT_DEEP = ['reliability', 'scalability', 'cost', 'efficiency'];

const THEME_SYSTEM = [
  'You write one section of a technical research report for IBM sellers, using only the evidence lines you are given.',
  'Return JSON only, in this shape: {"sentences":[{"text":"...","pids":["S00-P00"],"quote":"..."}]}.',
  'Each evidence line is [block id] Company: source paragraph.',
  'Rules:',
  '- Write 3 to 5 sentences, each on a different technical mechanism, component, integration, control or architecture choice that the theme depends on. Say HOW, not only what.',
  '- Start every sentence with the company name. One company and one claim per sentence, unless a sentence compares companies and cites a block from each.',
  '- Name an IBM product only if a cited paragraph names it. Every number must appear in a cited paragraph. Do not write counts of articles.',
  '- Prefer concrete detail (named components, volumes, latencies, hosting, routing, caching, model sizes) over general statements. Plain, no hype, no em dashes.',
  '- Cite one or more block ids copied from the evidence lines. The block id is the citation.',
  '- "quote" must be copied word for word from one cited paragraph, 30 words at most.',
  '- Never fill gaps. If the evidence does not support the theme, return {"sentences":[]}.',
].join('\n');

const IMPLICATIONS_SYSTEM = [
  'You write the implications section of a technical research report for IBM sellers, using only the evidence lines you are given.',
  'Return JSON only, in this shape: {"sentences":[{"text":"...","pids":["S00-P00"],"quote":"..."}]}.',
  'Each evidence line is [block id] Company: source paragraph.',
  'Rules:',
  '- Write 3 or 4 sentences. Each tells a seller what to do or ask in a customer conversation, grounded in one named customer story, for example "Lead with Bud\'s routing design when a prospect asks how to control inference cost."',
  '- Start with the company name or with a verb. Name an IBM product only if a cited paragraph names it. Every number must appear in a cited paragraph. No em dashes.',
  '- Cite block ids copied from the evidence lines. "quote" must be copied word for word from one cited paragraph, 30 words at most.',
  '- Never fill gaps. If nothing is supported, return {"sentences":[]}.',
].join('\n');

/* ── routing ──────────────────────────────────────────────────────────────── */

const SUBJECT_RE = /\b(customer stor\w+|blueprints?|stories|customers|articles|case studies|use cases|deployments|corpus)\b/i;
const PATTERN_RE = /\b(patterns?|trends?|themes?|commonalit\w+|landscape|synthesis|synthesi[sz]e|beyond accuracy|technical analysis|compare|comparison|what do (they|the stories|customers) have in common)\b/i;
const REPORT_RE = /\b(report|analy[sz]e|analysis|deep dive|overview of)\b/i;
const ACROSS_RE = /\b(across|among|between|in common|overall|all (the )?(stories|customers|articles))\b/i;

// True for questions that ask for analysis across the whole set of stories.
// Table requests, single-company questions and ordinary look-ups stay on the normal paths.
function isReportRequest(query) {
  const q = String(query || '');
  if (!q.trim() || /\bcolumns?\b|\|/.test(q) || /\b(table|tabulate|spreadsheet)\b/i.test(q)) return false;
  if (!SUBJECT_RE.test(q)) return false;
  if (/\bbeyond accuracy\b|\btechnical (patterns?|analysis)\b/i.test(q)) return true;
  if (PATTERN_RE.test(q) && ACROSS_RE.test(q)) return true;
  if (REPORT_RE.test(q) && ACROSS_RE.test(q)) return true;
  return false;
}

// Themes the question points at, in the order they are named; falls back to the usual four.
function pickDeep(query, counts) {
  const q = String(query || '');
  const asked = THEMES.filter(t => t.ask.test(q)).map(t => t.id);
  const ordered = DEFAULT_DEEP.filter(id => asked.includes(id)).concat(asked.filter(id => !DEFAULT_DEEP.includes(id)));
  if (ordered.length >= 2) return ordered.slice(0, MAX_DEEP);
  if (/beyond accuracy|technical|pattern|trend/i.test(q) || !ordered.length) {
    const rest = DEFAULT_DEEP.filter(id => !ordered.includes(id));
    return ordered.concat(rest).slice(0, MAX_DEEP);
  }
  const extra = Object.keys(counts).filter(id => !ordered.includes(id) && id !== 'integration')
    .sort((a, b) => counts[b].n - counts[a].n);
  return ordered.concat(extra).slice(0, MAX_DEEP);
}

/* ── small helpers ────────────────────────────────────────────────────────── */

function isoDate(d) {
  const t = Date.parse(String(d || ''));
  return Number.isNaN(t) ? String(d || '') : new Date(t).toISOString().slice(0, 10);
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function niceDate(d) {
  const iso = isoDate(d);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${parseInt(m[3], 10)} ${MONTHS[parseInt(m[2], 10) - 1]} ${m[1]}` : iso;
}
function cell(s) { return String(s == null ? '' : s).replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ').trim(); }
function mdTable(columns, rows) {
  const out = ['| ' + columns.join(' | ') + ' |', '| ' + columns.map(() => '---').join(' | ') + ' |'];
  for (const r of rows) out.push('| ' + r.map(cell).join(' | ') + ' |');
  return out.join('\n');
}
function clip(text, n) { return String(text).split(/\s+/).slice(0, n).join(' '); }
function countMatches(text, re) { const m = String(text).match(re); return m ? m.length : 0; }
function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

const BASIS_RANK = { measured: 0, scale: 1, attributed: 2, asserted: 3, projected: 4 };
function basisOf(type) { return type === 'projected' ? 'Expected' : 'Reported'; }

// Runs tasks with at most `limit` in flight.
async function pool(tasks, limit) {
  const out = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) { const i = next++; out[i] = await tasks[i](); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out;
}

/* ── service ──────────────────────────────────────────────────────────────── */

function createReportBuilder({ data, llm, articleIndex, meta, sourceFor, mode, stories = [] }) {
  // Stories the report covers: real articles, not roundups or non-AI pieces.
  const eligible = data.stories.filter(s => !s.roundup && !s.nonAI);
  const excluded = { roundups: data.stories.filter(s => s.roundup).length, nonAI: data.stories.filter(s => !s.roundup && s.nonAI).length };
  const articleBlocks = sid => (articleIndex.bySid[sid] || []).filter(b => !isDiagramPid(b.pid) && !isInterviewPid(b.pid));

  // Per theme: which stories mention it, and each story's best block for it.
  function scan() {
    const result = {};
    for (const th of THEMES) {
      const hit = [];
      for (const st of eligible) {
        let best = null; let total = 0;
        for (const b of articleBlocks(st.sid)) {
          const n = countMatches(b.text, th.re);
          if (!n) continue;
          total += n;
          const score = n + (/\d/.test(b.text) ? 0.5 : 0);
          if (!best || score > best.score) best = { b, score };
        }
        if (best) hit.push({ story: st, best: best.b, score: best.score, total });
      }
      result[th.id] = { n: hit.length, hit };
    }
    return result;
  }

  // Verbatim figures from the verified claims, each placed under one theme.
  // A claim is matched on its metric tag first, and on its quote only when it has no tag, so that
  // company-size and headline numbers do not land under a theme just because a word happens to match.
  const NOT_A_FIGURE = /\b(company|hospital|organi[sz]ation|customer base) size\b|\bDMV scale\b|agencies contributing|lines of code|homes supported|users and homes|headline|\bsize$|\bviews\b|\bshare of\b|training data|data points/i;
  const QUOTE_NEEDS = {
    cost: /[$£€]\s?\d|\b(cost|roi|price|budget|licen[cs]e|spend)\w*/i,
    reliability: /99\.\d|\d\s?(ms|milliseconds?|seconds?)\b|\d\s?%|\d+\s?(failures?|incidents?)|uptime|availability|downtime|latency/i,
    scalability: /\d[\d,.]*\s?(k|m|bn|million|billion|thousand)?\b.*\b(per|a)\s(second|minute|hour|day|month|year)|\d[\d,.]*\s?(million|billion|m|bn|k)\b|\b(tickets|transactions|requests|events|calls|queries|documents|users)\b/i,
  };
  function figuresByTheme(deep) {
    const order = FIGURE_ORDER.filter(id => deep.includes(id)).concat(deep.filter(id => !FIGURE_ORDER.includes(id)));
    const taken = new Set(); const out = {};
    for (const id of order) {
      const th = THEME_BY_ID[id];
      const figRe = new RegExp((th.fig || th.re).source, (th.fig || th.re).flags.replace('g', ''));
      const need = QUOTE_NEEDS[id];
      const rows = [];
      for (const st of eligible) {
        for (const c of st.claims || []) {
          const key = squash(c.quote);
          if (taken.has(key)) continue;
          if (!(/\d/.test(c.quote) || c.claim_type === 'measured')) continue;
          const metric = String(c.metric || '');
          if (NOT_A_FIGURE.test(metric)) continue;
          if (metric ? !figRe.test(metric) : !figRe.test(c.quote)) continue;
          if (need && !need.test(c.quote)) continue;
          rows.push({ story: st, claim: c, rank: (BASIS_RANK[c.claim_type] ?? 5) + (c.baseline_stated ? 0 : 0.5) });
        }
      }
      rows.sort((a, b) => a.rank - b.rank);
      const kept = []; const perStory = {};
      for (const r of rows) {
        if ((perStory[r.story.sid] || 0) >= 2) continue;
        perStory[r.story.sid] = (perStory[r.story.sid] || 0) + 1;
        kept.push(r); taken.add(squash(r.claim.quote));
        if (kept.length >= FIGURES_PER_THEME) break;
      }
      out[id] = kept;
    }
    return out;
  }

  function evidenceFor(themeId, scanned, figures) {
    const picks = new Map();
    for (const f of figures) picks.set(f.claim.pid, articleIndex.bySid[f.story.sid].find(b => b.pid === f.claim.pid));
    const ranked = scanned.hit.slice().sort((a, b) => b.score - a.score);
    for (const h of ranked) {
      if (picks.size >= EVIDENCE_STORIES) break;
      if ([...picks.keys()].some(p => p.slice(0, 3) === h.story.sid)) continue;
      picks.set(h.best.pid, h.best);
    }
    return [...picks.values()].filter(Boolean).slice(0, EVIDENCE_STORIES + 3);
  }

  function lines(blocks) {
    return blocks.map(b => {
      const st = data.stories.find(s => s.sid === b.pid.slice(0, 3));
      return `[${b.pid}] ${st ? st.company : b.pid.slice(0, 3)}: ${clip(b.text, 150)}`;
    }).join('\n');
  }

  async function write(system, user, blocks, tally, cap) {
    const allowed = new Set(blocks.map(b => b.pid));
    let sentences;
    try {
      const raw = await llm([{ role: 'system', content: system }, { role: 'user', content: user }], { max_new_tokens: 1400, temperature: 0.2, timeout: 120000 });
      const a = String(raw || '').indexOf('{'); const z = String(raw || '').lastIndexOf('}');
      const j = a >= 0 && z > a ? JSON.parse(raw.slice(a, z + 1)) : null;
      sentences = j && Array.isArray(j.sentences) ? j.sentences : null;
    } catch (e) { tally.llmErrors++; return []; }
    if (!sentences) { tally.unparseable++; return []; }
    const kept = []; const seen = new Set();
    for (const sn of sentences) {
      tally.proposed++;
      const why = verifySentence(sn, allowed, data, { noWordLimit: true });
      if (why) { tally.reasons[why] = (tally.reasons[why] || 0) + 1; continue; }
      const text = endSentence(noEmDash(sn.text.trim())).replace(/\s*\[[A-Za-z]*\d[\d-]*\]/g, '');
      const key = squash(text);
      if (seen.has(key)) continue;
      seen.add(key); tally.kept++;
      kept.push({ text, pids: sn.pids, quote: sn.quote.trim() });
      if (kept.length >= cap) break;
    }
    return kept;
  }

  // Gap between the published list of stories and the verified research set.
  function coverageGap() {
    const have = new Set(data.stories.map(s => s.storyId));
    return stories.filter(s => !have.has(s.id)).map(s => s.company).filter(Boolean);
  }

  async function build(query) {
    const scanned = scan();
    const deep = pickDeep(query, scanned);
    const figs = figuresByTheme(deep);
    const tally = { proposed: 0, kept: 0, reasons: {}, llmErrors: 0, unparseable: 0 };
    const M = eligible.length;

    // Model calls: one per deep theme, plus the implications. At most POOL run at once.
    const evidence = {}; deep.forEach(id => { evidence[id] = evidenceFor(id, scanned[id], figs[id] || []); });
    const tasks = deep.map(id => () => write(THEME_SYSTEM,
      `Report question: ${query}\nTheme: ${THEME_BY_ID[id].label}\nEvidence:\n${lines(evidence[id])}`, evidence[id], tally, BULLETS_PER_THEME));
    const impBlocks = []; const seenPid = new Set();
    for (const id of deep) for (const b of evidence[id].slice(0, 2)) if (!seenPid.has(b.pid)) { seenPid.add(b.pid); impBlocks.push(b); }
    tasks.push(() => write(IMPLICATIONS_SYSTEM,
      `Report question: ${query}\nThemes covered: ${deep.map(id => THEME_BY_ID[id].label).join(', ')}\nEvidence:\n${lines(impBlocks)}`, impBlocks, tally, 4));
    const done = await pool(tasks, POOL);
    const bullets = {}; deep.forEach((id, i) => { bullets[id] = done[i]; });
    const implications = done[deep.length];

    // Render in document order so [S#] numbers follow first appearance.
    const refOf = {}; const order = [];
    const ref = sid => { if (!refOf[sid]) { refOf[sid] = `S${order.length + 1}`; order.push(sid); } return refOf[sid]; };
    const storyOf = sid => data.stories.find(s => s.sid === sid);
    const refs = pids => [...new Set(pids.map(p => p.slice(0, 3)))].map(s => `[${ref(s)}]`).join('');
    const bold = text => {
      const company = data.stories.map(s => s.company).filter(c => c && text.startsWith(c)).sort((a, b) => b.length - a.length)[0];
      return company ? `**${company}**${text.slice(company.length)}` : text;
    };
    const label = (st) => `${st.company} (${niceDate(meta(st).date)})`;
    const quoteCell = q => `“${q}”`;

    const dates = eligible.map(s => isoDate(meta(s).date)).filter(d => /^\d{4}/.test(d)).sort();
    const range = dates.length ? `${niceDate(dates[0])} to ${niceDate(dates[dates.length - 1])}` : 'dates not stated';
    const gap = coverageGap();
    const sections = [];

    // 1. Short answer first.
    const short = ['**Short answer**', ''];
    const pct = id => Math.round(100 * scanned[id].n / M);
    const byShare = THEMES.slice().sort((a, b) => scanned[b.id].n - scanned[a.id].n);
    const top3 = byShare.slice(0, 3).map(t => `${t.label.split(' and ')[0].split(',')[0].toLowerCase()} (${pct(t.id)}%)`);
    const thin1 = byShare[byShare.length - 1];
    const noFigDeep = deep.filter(id => !(figs[id] || []).length).map(id => THEME_BY_ID[id].label.split(' and ')[0].toLowerCase());
    let verdict = `Across ${M} verified customer stories, ${top3[0]}, ${top3[1]} and ${top3[2]} are the most discussed themes`;
    verdict += `; ${thin1.label.toLowerCase()} is the least (${pct(thin1.id)}%).`;
    if (noFigDeep.length) verdict += ` No article gives a hard figure for ${noFigDeep.join(' or ')}.`;
    short.push(verdict);
    short.push('');
    short.push('Article counts for the themes you asked about (directional keyword counts): ' + deep.map(id => `${THEME_BY_ID[id].label.split(' and ')[0].toLowerCase()} ${scanned[id].n} of ${M}`).join(', ') + '.');
    short.push('');
    for (const id of deep) {
      const th = THEME_BY_ID[id];
      const b = bullets[id][0];
      if (b) short.push(`- **${th.label}:** ${b.text} ${refs(b.pids)}`);
      else if ((figs[id] || [])[0]) {
        const f = figs[id][0];
        short.push(`- **${th.label}:** ${f.story.company} reports ${quoteCell(f.claim.quote)} ${refs([f.claim.pid])}`);
      } else short.push(`- **${th.label}:** no verified detail was found in these articles.`);
    }
    short.push('');
    short.push('Figures are vendor-reported in IBM published articles and were not independently audited. Counts come from keyword matching, so treat them as directional.');
    sections.push(short.join('\n'));

    // 2. Title and headline.
    sections.push(`# Technical patterns across the Beyond the Blueprints customer stories\n\n_Question: ${noEmDash(query).replace(/\s+/g, ' ').slice(0, 300)}_`);

    // 3. Method and caveats.
    const method = ['## Method and caveats', '',
      `- **Corpus:** ${M} verified articles published ${range}. Excluded: ${plural(excluded.roundups, 'roundup', 'roundups')} and ${plural(excluded.nonAI, 'non-AI article', 'non-AI articles')}.`];
    if (gap.length) method.push(`- **Coverage gap:** ${plural(gap.length, 'published story is', 'published stories are')} not yet in the verified research set (${gap.slice(0, 6).join(', ')}${gap.length > 6 ? ', ...' : ''}), so they are not counted below.`);
    method.push('- **Counts:** the number of articles with at least one passage matching the theme terms listed in the overview table. A match shows a topic is discussed, not that it is a strength of the solution.');
    method.push('- **Figures:** quoted word for word from the articles. They are vendor-reported and none was independently audited. "Reported" means the article states it; "Expected" means a projection or target; "Inferred" means a conclusion drawn here from reported facts.');
    if (tally.llmErrors || tally.unparseable) method.push('- **Incomplete:** some model-written bullets could not be produced, so those themes rely on the figures tables alone.');
    method.push(`- **Verification:** ${tally.kept} of ${tally.proposed} model-written statements passed the check that each cites an article passage and quotes it verbatim; the rest were dropped.`);
    sections.push(method.join('\n'));

    // 4. Theme overview.
    const overview = THEMES.slice().sort((a, b) => scanned[b.id].n - scanned[a.id].n);
    sections.push(['## Theme overview', '', mdTable(['Theme', 'Articles', 'Share', 'Terms counted'],
      overview.map(t => [t.label + (deep.includes(t.id) ? ' (deep dive)' : ''), `${scanned[t.id].n} of ${M}`, `${Math.round(100 * scanned[t.id].n / M)}%`, t.terms]))].join('\n'));

    // 5. Deep dives.
    let n = 0;
    for (const id of deep) {
      n++;
      const th = THEME_BY_ID[id];
      const part = [`## ${n}. ${th.label}`, '', `${scanned[id].n} of ${M} articles discuss this theme.`, ''];
      if (bullets[id].length) {
        for (const b of bullets[id]) part.push(`- ${bold(b.text)} ${refs(b.pids)}`);
      } else part.push('- No verified technical detail could be written for this theme from the retrieved passages.');
      const rows = figs[id] || [];
      part.push('');
      if (rows.length) {
        part.push(`**${th.label}: figures reported in the articles**`, '');
        part.push(mdTable(['Customer (date)', 'Figure, verbatim', 'Measure', 'Basis'],
          rows.map(r => [`${label(r.story)} ${refs([r.claim.pid])}`, quoteCell(r.claim.quote), r.claim.metric || '', basisOf(r.claim.claim_type) + (r.claim.baseline_stated ? ', baseline stated' : ''), ])));
      } else part.push(`No article states a numeric figure that fits ${th.label.toLowerCase()}.`);
      sections.push(part.join('\n'));
    }

    // 6. Under-represented themes.
    const thin = THEMES.filter(t => scanned[t.id].n / M < 0.25).sort((a, b) => scanned[a.id].n - scanned[b.id].n);
    const gaps = ['## Under-represented', ''];
    if (thin.length) gaps.push(...thin.map(t => `- **${t.label}:** only ${scanned[t.id].n} of ${M} articles.`));
    else gaps.push('- Every theme above appears in at least a quarter of the articles.');
    const noFig = deep.filter(id => !(figs[id] || []).length);
    for (const id of noFig) gaps.push(`- **${THEME_BY_ID[id].label}:** no article states a numeric figure for it.`);
    sections.push(gaps.join('\n'));

    // 7. Implications, labelled as inferred.
    const imp = ['## Implications for sellers (Inferred)', ''];
    if (implications.length) implications.forEach((b, i) => imp.push(`${i + 1}. ${bold(b.text)} ${refs(b.pids)}`));
    else imp.push('No implication could be tied to a verified passage.');
    sections.push(imp.join('\n'));

    // 8. Quotes behind the model-written bullets.
    const qrows = [];
    for (const id of deep) for (const b of bullets[id]) qrows.push({ b, theme: THEME_BY_ID[id].label, basis: 'Reported' });
    for (const b of implications) qrows.push({ b, theme: 'Implications', basis: 'Inferred' });
    if (qrows.length) {
      sections.push(['## Verbatim quotes behind the technical detail', '', mdTable(['Theme', 'Customer (date)', 'Verbatim quote', 'Basis'],
        qrows.map(({ b, theme, basis }) => {
          const st = storyOf(b.pids[0].slice(0, 3));
          return [theme, `${label(st)} ${refs([b.pids[0]])}`, quoteCell(b.quote), basis];
        }))].join('\n'));
    }

    // 9. Sources.
    const sources = order.map(sid => sourceFor(storyOf(sid), refOf[sid]));
    const foot = ['## Sources', ''];
    for (const sid of order) {
      const st = storyOf(sid); const m = meta(st);
      foot.push(`- [${refOf[sid]}] ${st.company}: ${st.title || ''} (${isoDate(m.date)}) ${m.url || ''}`.trim());
    }
    sections.push(foot.join('\n'));

    const answer = sections.join('\n\n');
    return {
      answer, sources, proof_clips: [], answer_mode: mode, retrieval_mode: 'lexical', story_count: sources.length,
      history_note: short.slice(2, 3).join('').replace(/\s*\[S\d+\]/g, '').slice(0, 780),
      verification: { proposed: tally.proposed, kept: tally.kept, reasons: tally.reasons },
      report: { corpus: M, themes: Object.fromEntries(THEMES.map(t => [t.id, scanned[t.id].n])), deep, gap },
    };
  }

  return { build };
}

module.exports = { createReportBuilder, isReportRequest, pickDeep, THEMES };
