'use strict';
/**
 * Voice of customer clips: the curated, timestamped customer quotes in endorsements.json.
 *
 * Each clip names the speaker, role, timestamp range, verbatim quote and a link that starts the video
 * at that moment. Clips are added to the chat data as interview blocks (S##-I2xx), so the same
 * verbatim-quote check that guards article text also guards what a clip is quoted as saying.
 */
const fs = require('fs');
const path = require('path');
const { tokens } = require('./research');

const CLIPS_PATH = path.join(__dirname, '..', 'endorsements.json');
const CLIP_BASE = 200;     // block numbers S##-I200 and up, clear of transcript passages S##-I00...
const TIME_RE = /\b(minutes?|hours?|days?|weeks?|months?|seconds?|faster|quick(?:er|ly)?|turnaround|real[- ]time|instantly)\b/i;
const CLIP_RE = /\b(voice of customer|clips?|endorse\w*|testimonials?|verbatim|praise\w*)\b/i;
// Words that describe the request, not the clip, so they do not steer matching.
const REQUEST_WORDS = new Set(('find short verbatim customer customers endorsements endorsement three different give speaker timestamped link '
  + 'specific capability benefit praise praises broader workflow attribution unclear flag distinction voice clips across least industries '
  + 'where reports concrete saving turnaround improvement quote exactly got faster return fewer evidence supports than').split(' '));

const key = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function seconds(ts) {
  const first = String(ts || '').split(/[–-]/)[0];
  return first.split(':').reduce((t, p) => t * 60 + Number(p), 0);
}

// The index leaves the speaker blank on older clips; "Speaker 1" is not a name.
function speakerOf(c) {
  if (c.speaker) return c.speaker;
  const t = String(c.transcriptSpeaker || '');
  return /^speaker\s*\d*$/i.test(t) ? '' : t.split(',')[0].trim();
}
function roleOf(c) {
  if (c.role) return String(c.role).trim();
  const t = String(c.transcriptSpeaker || '');
  return /^speaker\s*\d*$/i.test(t) || !t.includes(',') ? '' : t.slice(t.indexOf(',') + 1).trim();
}

function normalize(c) {
  const products = Array.isArray(c.products) && c.products.length ? c.products : (c.product ? [c.product] : []);
  return {
    id: c.id, customer: c.customer, storyMatch: c.storyMatch || c.customer,
    speaker: speakerOf(c), role: roleOf(c),
    range: String(c.timestamp || ''), start: Number.isFinite(c.startSeconds) ? c.startSeconds : seconds(c.timestamp),
    url: c.youtubeUrl || c.videoUrl || c.sourceUrl || '',
    quote: String(c.quoteExcerpt || c.quote || '').replace(/\s+/g, ' ').trim(),
    theme: c.theme || '', outcome: c.businessOutcome || '', products,
    score: Number(c.score) || 0, rating: c.rating || c.strength || '',
  };
}

function loadClips(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file || CLIPS_PATH, 'utf8'));
    return (Array.isArray(raw) ? raw : []).map(normalize).filter(c => c.customer && c.url && c.quote);
  } catch (_) { return []; }
}

// Does this clip belong to the story? Customer names differ slightly ("Bay Point Advisors", "MyLUA Health").
function belongs(clip, story) {
  const names = [clip.customer, clip.storyMatch].map(key).filter(Boolean);
  const co = key(String(story.company || '').split(/\s*[/(]/)[0]);
  if (!co) return false;
  return names.some(n => n === co || (n.length >= 5 && co.length >= 5 && (n.startsWith(co) || co.startsWith(n))));
}

function clipsFor(clips, story) { return clips.filter(c => belongs(c, story)); }

function describe(c) {
  return `${c.speaker || 'Speaker not named in the clip index'}${c.role ? ', ' + c.role : ''}`;
}

// Text of a clip block. The quote, speaker, role, range and link all sit in the block, so a sentence that
// repeats any of them passes the "every number must appear in the cited paragraph" check.
function blockText(c, industry) {
  return `Voice of customer clip, ${describe(c)}, ${c.range}: "${c.quote}" Theme: ${c.theme || 'not stated'}.`
    + (c.outcome ? ` What the clip shows: ${c.outcome}.` : '')
    + (industry ? ` Industry: ${industry}.` : '')
    + (c.products.length ? ` IBM products: ${c.products.join(', ')}.` : '')
    + ` Link: ${c.url}`;
}

// Adds each clip to the data as an interview block of its story. Returns { added, skipped }.
function addClips(data, clips, stories) {
  data.interviews = data.interviews || {};
  const byId = new Map((stories || []).map(s => [s.id, s]));
  const counters = {};
  let added = 0; let skipped = 0;
  data.clipPids = data.clipPids || {};
  for (const c of clips || []) {
    const rs = data.stories.filter(s => !s.roundup).find(s => belongs(c, { company: s.company }));
    if (!rs) { skipped++; continue; }
    const full = byId.get(rs.storyId) || {};
    const n = (counters[rs.sid] = (counters[rs.sid] || 0) + 1) - 1;
    const pid = `${rs.sid}-I${CLIP_BASE + n}`;
    const industry = Array.isArray(full.industry) ? full.industry.join(' / ') : (full.industry || '');
    data.blocks[pid] = blockText(c, industry);
    data.blockOwner[pid] = rs.sid;
    data.interviews[pid] = { seconds: c.start, timestamp: c.range, speaker: c.speaker, role: c.role, url: c.url, title: c.theme, clip: true };
    data.clipPids[pid] = c.id;
    added++;
  }
  return { added, skipped };
}

function isClipPid(data, pid) { return Boolean(data.clipPids && data.clipPids[pid]); }

// Is the question about what customers said on camera?
function isClipQuestion(query) { return CLIP_RE.test(String(query || '')); }

// Clips for an unnamed, cross-customer clip question: product filter, time intent, lexical match, then
// at most `perCustomer` per customer so one customer cannot fill the evidence.
function selectClips(query, clips, opts) {
  const { products = [], limit = 14, perCustomer = 2 } = opts || {};
  const q = tokens(query).filter(t => !REQUEST_WORDS.has(t));
  const wantTime = /\b(time|faster|turnaround|saving|saved|minutes|hours|speed)\b/i.test(query);
  const pool = clips.filter(c => !products.length || products.some(p => c.products.some(x => key(x) === key(p))));
  const scored = pool.map(c => {
    const hay = `${c.theme} ${c.quote} ${c.outcome}`.toLowerCase();
    let s = c.score / 10;
    for (const t of q) if (hay.includes(t)) s += 1;
    if (wantTime && TIME_RE.test(`${c.quote} ${c.outcome}`)) s += 3;
    return { c, s };
  }).sort((a, b) => b.s - a.s);
  const per = {};
  const out = [];
  for (const { c } of scored) {
    const k = key(c.customer);
    if ((per[k] || 0) >= perCustomer) continue;
    per[k] = (per[k] || 0) + 1;
    out.push(c);
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = { loadClips, addClips, isClipPid, clipsFor, belongs, selectClips, isClipQuestion, describe, blockText, CLIP_BASE };
