'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createBobLlm, withFallback, flatten, parseResult, DISABLED_GROUPS } = require('../lib/bob-llm');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// Fake `bob` process. `reply` is stdout text; `code` is the exit code.
function fakeSpawn(reply, opts) {
  const o = Object.assign({ code: 0, hang: false }, opts);
  const calls = [];
  const spawn = (bin, args, sopts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    let stdin = '';
    child.stdin = new PassThrough();
    child.stdin.on('data', d => { stdin += d; });
    child.kill = () => { child.killed = true; };
    calls.push({ bin, args, sopts, get stdin() { return stdin; } });
    child.stdin.on('end', () => {
      if (o.hang) return;
      setImmediate(() => { child.stdout.end(reply); child.emit('close', o.code); });
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}
const ok = (text, extra) => JSON.stringify({ type: 'result', status: 'success', last_message: text,
  stats: Object.assign({ session_costs: 0.02, total_tokens: 900, duration_ms: 1200 }, extra) });
const MSG = [{ role: 'system', content: 'Write sentences.' }, { role: 'user', content: 'Evidence: X' }];

test('flatten keeps system and user text and forbids tools', () => {
  const p = flatten(MSG);
  assert(/Do not use tools/.test(p) && /Write sentences\./.test(p) && /Evidence: X/.test(p));
});
test('parseResult tolerates log lines before the JSON', () => {
  assert.strictEqual(parseResult('warn: x\n' + ok('hi')).last_message, 'hi');
  assert.throws(() => parseResult('not json'));
});
test('returns last_message, locks tools down, hides other secrets, passes the prompt on stdin', async () => {
  process.env.WATSONX_API_KEY = 'secret-wx';
  const spawn = fakeSpawn(ok(' hello '));
  const usage = [];
  const llm = createBobLlm({ apiKey: 'k1', spawn, teamId: 't9', onUsage: u => usage.push(u) });
  assert.strictEqual(await llm(MSG, {}), 'hello');
  const c = spawn.calls[0];
  const a = c.args;
  assert.strictEqual(a[0], 'run');
  assert.strictEqual(a[a.indexOf('--format') + 1], 'json');
  assert.strictEqual(a[a.indexOf('--mode') + 1], 'ask');
  assert.strictEqual(a[a.indexOf('--disable-tool-groups') + 1], DISABLED_GROUPS);
  assert(a.includes('--disable-mcp') && a.includes('--disable-subagents'));
  assert.strictEqual(a[a.indexOf('--team-id') + 1], 't9');
  assert(/Evidence: X/.test(c.stdin));
  assert.strictEqual(c.sopts.env.BOB_API_KEY, 'k1');
  assert(!('WATSONX_API_KEY' in c.sopts.env));
  assert.strictEqual(usage[0].session_costs, 0.02);
});
test('error status, bad exit and empty output reject', async () => {
  const bad = JSON.stringify({ status: 'error', last_message: 'x', stats: {} });
  await assert.rejects(createBobLlm({ apiKey: 'k', spawn: fakeSpawn(bad) })(MSG), /bob: error/);
  await assert.rejects(createBobLlm({ apiKey: 'k', spawn: fakeSpawn('', { code: 2 }) })(MSG), /exit 2/);
  await assert.rejects(createBobLlm({ apiKey: 'k', spawn: fakeSpawn(ok('  ')) })(MSG));
});
test('a hung process is killed after the timeout', async () => {
  const spawn = fakeSpawn('', { hang: true });
  await assert.rejects(createBobLlm({ apiKey: 'k', spawn, timeoutMs: 20 })(MSG), /timeout/);
});
test('concurrency is bounded by maxProcs', async () => {
  let live = 0, peak = 0;
  const base = fakeSpawn(ok('a'));
  const spawn = (...args) => {
    live++; peak = Math.max(peak, live);
    const c = base(...args);
    c.on('close', () => { live--; });
    return c;
  };
  const llm = createBobLlm({ apiKey: 'k', spawn, maxProcs: 2 });
  await Promise.all([1, 2, 3, 4, 5].map(() => llm(MSG)));
  assert(peak <= 2, 'peak ' + peak);
});
test('apiKey is required', () => { assert.throws(() => createBobLlm({}), /apiKey/); });
test('fallback is used on failure and the primary is skipped after repeated failures', async () => {
  let t = 0, primaryCalls = 0;
  const primary = async () => { primaryCalls++; throw new Error('budget'); };
  const llm = withFallback(primary, async () => 'wx', { trip: 2, coolMs: 1000, now: () => t });
  assert.strictEqual(await llm(MSG), 'wx');
  assert.strictEqual(await llm(MSG), 'wx');
  assert.strictEqual(primaryCalls, 2);
  assert.strictEqual(await llm(MSG), 'wx');
  assert.strictEqual(primaryCalls, 2);          // cooling down
  t = 1500;
  await llm(MSG);
  assert.strictEqual(primaryCalls, 3);          // retried after cooldown
});
test('a healthy primary is used and no fallback runs', async () => {
  let fb = 0;
  const llm = withFallback(async () => 'bob', async () => { fb++; return 'wx'; });
  assert.strictEqual(await llm(MSG), 'bob');
  assert.strictEqual(fb, 0);
});
test('opts.files are written into the workspace, raw drops the no-tools prefix, maxTurns overrides', async () => {
  const fs = require('fs'); const path = require('path');
  const seen = {};
  const inner = fakeSpawn(ok('seen'));
  const spawn = (bin, args, sopts) => {
    if (seen.files) return inner(bin, args, sopts);
    seen.files = fs.readdirSync(sopts.cwd);
    seen.bytes = fs.readFileSync(path.join(sopts.cwd, 'image.png')).length;
    return inner(bin, args, sopts);
  };
  const llm = createBobLlm({ apiKey: 'k1', spawn, maxTurns: 2 });
  await llm([{ role: 'user', content: 'Read image.png' }], { files: { 'image.png': Buffer.alloc(7, 1) }, raw: true, maxTurns: 4 });
  assert.deepStrictEqual(seen.files, ['image.png']);
  assert.strictEqual(seen.bytes, 7);
  const c = inner.calls[0];
  assert(!/Do not use tools/.test(c.stdin) && /Read image\.png/.test(c.stdin));
  assert.strictEqual(c.args[c.args.indexOf('--max-turns') + 1], '4');
  await llm(MSG, {});
  assert.strictEqual(inner.calls[1].args[inner.calls[1].args.indexOf('--max-turns') + 1], '2');
  assert(/Do not use tools/.test(inner.calls[1].stdin));
});
test('unsafe upload file names are rejected before anything runs', async () => {
  const spawn = fakeSpawn(ok('x'));
  const llm = createBobLlm({ apiKey: 'k1', spawn });
  for (const bad of ['../evil.png', 'a/b.png', '.hidden', 'a b.png', '']) {
    await assert.rejects(() => llm(MSG, { files: { [bad]: Buffer.alloc(1) } }), /unsafe file name/);
  }
  assert.strictEqual(spawn.calls.length, 0);
});



(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); }
  }
  if (failed) { console.log(failed + ' failed'); process.exit(1); }
  console.log(tests.length + ' passed');
})();
