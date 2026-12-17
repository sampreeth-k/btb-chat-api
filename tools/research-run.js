#!/usr/bin/env node
/**
 * Run one Deep Research question end to end and print the report as text.
 *
 *   WATSONX_API_KEY, WATSONX_PROJECT_ID   required (environment only) unless RESEARCH_LLM=bob
 *   RESEARCH_MODEL                        optional, default meta-llama/llama-3-3-70b-instruct
 *   RESEARCH_LLM=bob                      use Bob Shell instead; needs BOB_API_KEY (environment only)
 *   BOB_MAX_PROCS                         optional, parallel bob processes, default 3
 *
 *   node tools/research-run.js "your question" [--out report.md]
 *
 * With RESEARCH_LLM=bob the per-call usage (Bobcoins, tokens, seconds) is printed to stderr,
 * followed by a total.
 */
'use strict';
const https = require('https');
const fs = require('fs');
const { loadData, runResearch } = require('../lib/research');

const USE_BOB = process.env.RESEARCH_LLM === 'bob';
const KEY = process.env.WATSONX_API_KEY || '';
const PROJECT = process.env.WATSONX_PROJECT_ID || '';
const MODEL = USE_BOB ? 'bob' : (process.env.RESEARCH_MODEL || 'meta-llama/llama-3-3-70b-instruct');
const WX_URL = (process.env.WATSONX_URL || 'https://us-south.ml.cloud.ibm.com').replace(/\/$/, '');
if (USE_BOB) {
  if (!process.env.BOB_API_KEY) { console.error('Set BOB_API_KEY in the environment.'); process.exit(2); }
} else if (!KEY || !PROJECT) { console.error('Set WATSONX_API_KEY and WATSONX_PROJECT_ID in the environment.'); process.exit(2); }

const args = process.argv.slice(2);
const oi = args.indexOf('--out');
const outFile = oi >= 0 ? args[oi + 1] : null;
const question = args.filter((a, i) => i !== oi && i !== oi + 1).join(' ').trim();
if (!question) { console.error('Usage: node tools/research-run.js "question" [--out file.md]'); process.exit(2); }

function post(host, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: host, path, method: 'POST',
      headers: Object.assign({ 'Content-Length': Buffer.byteLength(body) }, headers) }, res => {
      let raw = ''; res.on('data', c => { raw += c; }); res.on('end', () => resolve(raw));
    });
    req.on('error', reject);
    req.setTimeout(120000, () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body); req.end();
  });
}

(async () => {
  let llm;
  const usage = [];
  if (USE_BOB) {
    const { createBobLlm } = require('../lib/bob-llm');
    llm = createBobLlm({
      apiKey: process.env.BOB_API_KEY,
      bin: process.env.BOB_BIN || 'bob',
      teamId: process.env.BOB_TEAM_ID || '',
      maxProcs: Number(process.env.BOB_MAX_PROCS) || 3,
      onUsage: u => { usage.push(u); console.error('[bob] ' + JSON.stringify(u)); },
    });
  } else {
    const iam = JSON.parse(await post('iam.cloud.ibm.com', '/identity/token',
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'grant_type=urn:ibm:params:oauth:grant-type:apikey&apikey=' + encodeURIComponent(KEY))).access_token;
    if (!iam) throw new Error('IAM token request failed');
    const u = new URL(WX_URL + '/ml/v1/text/chat?version=2023-05-29');
    llm = async (messages, o) => {
      const body = JSON.stringify({ model_id: MODEL, messages, project_id: PROJECT,
        parameters: { max_new_tokens: o.max_new_tokens || 400, temperature: o.temperature == null ? 0.3 : o.temperature } });
      const d = JSON.parse(await post(u.hostname, u.pathname + u.search,
        { 'Content-Type': 'application/json', Authorization: 'Bearer ' + iam }, body));
      const t = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
      if (!t) throw new Error('no content');
      return t.trim();
    };
  }

  const t0 = Date.now();
  const rep = await runResearch(question, loadData(), llm);
  const n = rep.narrative;
  const out = [];
  out.push(`# ${question}`, '', `Model ${MODEL}. ${rep.count} stories cited of ${rep.scanned}. ${((Date.now() - t0) / 1000).toFixed(0)} s.`,
    `Checks: ${rep.verification.kept} of ${rep.verification.proposed} sentences kept (${rep.verification.passRate}). Dropped: ${JSON.stringify(rep.verification.reasons)}`, '');
  if (n.status !== 'written') out.push('Report unavailable: ' + (n.reason || 'no sentence passed the checks'));
  else {
    const block = x => { if (x) out.push(`## ${x.title}`, '', x.text, '', 'Sources: ' + [...new Set(x.references.map(r => r.caseId))].join(', '), ''); };
    block(n.overview); block(n.answer); n.sections.forEach(block);
    out.push('## Sources', '');
    const seen = new Set();
    for (const s of rep.sections) for (const c of s.cases) if (!seen.has(c.id)) { seen.add(c.id); out.push(`- ${c.id} ${c.story}: ${c.source.url}`); }
  }
  if (USE_BOB) {
    const coins = usage.reduce((a, u) => a + (Number(u.session_costs) || 0), 0);
    console.error(`[bob] total: ${usage.length} calls, ${coins.toFixed(3)} Bobcoins, ${((Date.now() - t0) / 1000).toFixed(0)} s wall`);
  }
  const text = out.join('\n');
  console.log(text);
  if (outFile) fs.writeFileSync(outFile, text);
})().catch(e => { console.error('Failed: ' + e.message); process.exit(1); });
