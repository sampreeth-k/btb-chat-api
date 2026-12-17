'use strict';
/**
 * Bob Shell adapter for Deep Research.
 *
 * Exposes the same seam as callWatsonx: llm(messages, opts) -> Promise<string>.
 * Each call runs `bob run --format json` in a throwaway empty workspace with every tool
 * group that could touch the host disabled. Spend is charged to the owner of BOB_API_KEY.
 *
 * Bob is an agent runtime, not a chat-completions endpoint, so each call has process
 * start-up cost. Deep Research is capped at a handful of calls per report, which keeps
 * that acceptable.
 */
const { spawn: nodeSpawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Everything except `read` is off. In `ask` mode with an empty workspace there is nothing to read.
const DISABLED_GROUPS = 'edit,execute,browser,mcp,skill,todo,subagent,mode';

function flatten(messages, raw) {
  const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const rest = messages.filter(m => m.role !== 'system')
    .map(m => (m.role === 'assistant' ? 'ASSISTANT: ' : '') + m.content).join('\n\n');
  // raw: the request itself asks Bob to read a file placed in the workspace (image reading).
  if (raw) return (sys ? `${sys}\n\n` : '') + rest + '\n';
  return 'Answer directly from the text below. Do not use tools, read files, or ask questions.\n\n'
    + (sys ? `INSTRUCTIONS:\n${sys}\n\n` : '') + `REQUEST:\n${rest}\n`;
}

// Only plain file names are written into the workspace; anything else is refused.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// bob prints one JSON object; tolerate stray log lines before it.
function parseResult(stdout) {
  const text = String(stdout || '').trim();
  try { return JSON.parse(text); } catch (e) { /* fall through */ }
  const start = text.lastIndexOf('\n{');
  if (start >= 0) { try { return JSON.parse(text.slice(start + 1)); } catch (e) { /* fall through */ } }
  throw new Error('bob: unparseable output');
}

function createBobLlm(cfg) {
  const {
    apiKey,
    bin = 'bob',
    teamId = '',
    maxCost = 0.5,          // Bobcoins per call
    maxTurns = 2,
    maxProcs = 2,
    timeoutMs = 150000,
    spawn = nodeSpawn,
    onUsage = () => {},
  } = cfg;
  if (!apiKey) throw new Error('bob: apiKey is required');

  let active = 0;
  const waiting = [];
  const acquire = () => new Promise(res => { if (active < maxProcs) { active++; res(); } else waiting.push(res); });
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };

  function runOnce(prompt, dir, turns) {
    const args = ['run', '--format', 'json', '--mode', 'ask',
      '--max-turns', String(turns || maxTurns), '--max-cost', String(maxCost),
      '--disable-mcp', '--disable-subagents', '--disable-tool-groups', DISABLED_GROUPS,
      '--workspace', dir, '--trust', '--accept-license'];
    if (teamId) args.push('--team-id', teamId);
    // Child gets only what it needs. WATSONX_* and other secrets are not forwarded.
    const env = { BOB_API_KEY: apiKey };
    for (const k of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LANG']) {
      if (process.env[k]) env[k] = process.env[k];
    }
    return new Promise((resolve, reject) => {
      let out = '', err = '', done = false;
      const child = spawn(bin, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(reject, new Error('bob: timeout')); }, timeoutMs);
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('error', e => finish(reject, new Error('bob: ' + e.message)));
      child.on('close', code => {
        if (code !== 0 && !out.trim()) return finish(reject, new Error(`bob: exit ${code} ${err.slice(0, 200)}`));
        try { finish(resolve, parseResult(out)); } catch (e) { finish(reject, e); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
  }

  return async function callBob(messages, opts) {
    await acquire();
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btb-bob-'));
      const files = (opts && opts.files) || {};
      for (const [name, buf] of Object.entries(files)) {
        if (!SAFE_NAME.test(name)) throw new Error('bob: unsafe file name');
        fs.writeFileSync(path.join(dir, name), buf);
      }
      const t0 = Date.now();
      const r = await runOnce(flatten(messages, Boolean(opts && opts.raw)), dir, opts && opts.maxTurns);
      const stats = r.stats || {};
      onUsage({ ok: r.status === 'success', session_costs: stats.session_costs,
        total_tokens: stats.total_tokens, duration_ms: stats.duration_ms || Date.now() - t0 });
      if (r.status !== 'success' || typeof r.last_message !== 'string' || !r.last_message.trim()) {
        throw new Error('bob: ' + (r.status || 'no result'));
      }
      return r.last_message.trim();
    } finally {
      if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ } }
      release();
    }
  };
}

// Primary first; on error use the fallback. After `trip` consecutive primary failures the
// primary is skipped for `coolMs`, so an exhausted budget or outage does not add a timeout
// to every call in a report.
function withFallback(primary, fallback, o) {
  const { trip = 3, coolMs = 5 * 60 * 1000, now = () => Date.now(), onFallback = () => {} } = o || {};
  let fails = 0, skipUntil = 0;
  return async function llm(messages, opts) {
    if (now() >= skipUntil) {
      try {
        const out = await primary(messages, opts);
        fails = 0;
        return out;
      } catch (e) {
        onFallback(e);
        if (++fails >= trip) { skipUntil = now() + coolMs; fails = 0; }
      }
    }
    return fallback(messages, opts);
  };
}

module.exports = { createBobLlm, withFallback, flatten, parseResult, DISABLED_GROUPS };
