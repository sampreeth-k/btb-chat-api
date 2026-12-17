'use strict';
/**
 * In-memory job service for Deep Research.
 * Jobs live only in this process and expire after a TTL; nothing is written to disk.
 * Access is by access code (X-API-Key), compared in constant time, unless `open` is set.
 * In open mode anyone may start a job, so spend is bounded by perIpPerHour, maxConcurrent
 * and dailyMax (jobs per UTC day, all visitors combined).
 */
const crypto = require('crypto');
const { runResearch } = require('./research');

function createResearchService(opts) {
  const {
    data, llm,
    codes = [],
    open = false,
    dailyMax = 0,
    maxConcurrent = 2,
    perIpPerHour = 6,
    ttlMs = 30 * 60 * 1000,
    maxJobs = 200,
    now = () => Date.now(),
  } = opts;

  const jobs = new Map();
  const hits = new Map();   // ip -> [timestamps]
  let day = '';
  let dayCount = 0;

  function authorized(key) {
    if (open) return true;
    if (!key || !codes.length) return false;
    const k = Buffer.from(String(key));
    let ok = false;
    for (const c of codes) {
      const b = Buffer.from(c);
      if (b.length === k.length && crypto.timingSafeEqual(b, k)) ok = true;
    }
    return ok;
  }

  function sweep() {
    const t = now();
    for (const [id, j] of jobs) if (t - j.createdAt > ttlMs) jobs.delete(id);
  }

  function limited(ip) {
    const t = now();
    const list = (hits.get(ip) || []).filter(x => t - x < 3600000);
    if (list.length >= perIpPerHour) { hits.set(ip, list); return true; }
    list.push(t); hits.set(ip, list);
    return false;
  }

  function running() {
    let n = 0;
    for (const j of jobs.values()) if (j.status === 'running') n++;
    return n;
  }

  // Returns { job } or { error, status }.
  function start(query) {
    sweep();
    if (running() >= maxConcurrent || jobs.size >= maxJobs) {
      return { status: 503, error: 'Research is busy. Please try again in a few minutes.' };
    }
    if (dailyMax > 0) {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (today !== day) { day = today; dayCount = 0; }
      if (dayCount >= dailyMax) {
        return { status: 503, error: 'Deep Research has reached its daily limit. Please try again tomorrow.' };
      }
      dayCount++;
    }
    const job = {
      id: crypto.randomUUID(), status: 'running', createdAt: now(),
      progress: { phase: 'reviewing', scanned: 0, total: data.stories.length },
      report: null, error: null,
    };
    jobs.set(job.id, job);
    runResearch(query, data, llm, p => { job.progress = p; })
      .then(report => { job.report = report; job.status = 'complete'; })
      .catch(() => { job.status = 'failed'; job.error = 'Research could not be completed. Please try again.'; });
    return { job };
  }

  function view(job) {
    return { id: job.id, status: job.status, progress: job.progress, report: job.status === 'complete' ? job.report : null, error: job.error };
  }

  function get(id) {
    sweep();
    const j = jobs.get(id);
    return j ? view(j) : null;
  }

  return { authorized, limited, start, get, view, size: () => jobs.size };
}

module.exports = { createResearchService };
