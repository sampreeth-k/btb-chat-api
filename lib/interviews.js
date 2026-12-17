'use strict';
// Video-interview evidence for the chat assistant.
// analyst-transcripts.json holds the transcript of each customer video interview, keyed by story id.
// They are added to the data as blocks named S##-I00, S##-I01 and so on, so the same verbatim-quote
// check that guards article text also guards what is said about an interview.

const fs = require('fs');
const path = require('path');

const TRANSCRIPT_PATH = path.join(__dirname, '..', 'analyst-transcripts.json');
const CHUNK_WORDS = 120;
const MIN_CHARS = 35;
const INTERVIEW_RE = /\b(interviews?|videos?|transcripts?|speakers?|on camera|watch(?:ed)?|(?:said|say|says|told|tell|tells|mentioned|described) )\b/i;
const TURN_RE = /\[Speaker (\d+)\]\s*\((\d+(?::\d+)+)[^)]*\)\s*([^]*?)(?=\[Speaker \d+\]\s*\(|$)/g;

function isInterviewPid(pid) { return /-I\d+$/.test(pid); }

function toSeconds(ts) { return String(ts).split(':').reduce((t, p) => t * 60 + Number(p), 0); }

function clock(seconds) {
  const h = Math.floor(seconds / 3600); const m = Math.floor((seconds % 3600) / 60); const s = seconds % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0'); const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Deep link to the moment in the video. Only YouTube links accept a start time.
function interviewUrl(url, seconds) {
  try {
    const u = new URL(url);
    if (['www.youtube.com', 'youtube.com', 'youtu.be'].includes(u.hostname)) u.searchParams.set('t', String(seconds));
    return u.href;
  } catch (_) { return url || ''; }
}

// Splits one transcript into passages: each speaker turn is cut into windows of about CHUNK_WORDS words.
function passages(transcript) {
  const out = [];
  for (const [, speaker, timestamp, content] of String(transcript).matchAll(TURN_RE)) {
    const words = content.trim().split(/\s+/);
    const seconds = toSeconds(timestamp);
    for (let i = 0; i < words.length; i += CHUNK_WORDS) {
      const text = words.slice(i, i + CHUNK_WORDS).join(' ');
      if (text.length >= MIN_CHARS) out.push({ speaker, seconds, text });
    }
  }
  return out;
}

// Adds interview blocks to data in place and records where each one sits in the video.
// Returns { added, stories, skipped } and skips any interview whose story the data does not hold.
function addInterviews(data, transcripts) {
  const bySid = new Map(data.stories.map(s => [s.storyId, s]));
  data.interviews = data.interviews || {};
  let added = 0; const stories = []; const skipped = [];
  for (const t of transcripts || []) {
    const st = bySid.get(t.storyId);
    if (!st) { skipped.push(t.storyId); continue; }
    passages(t.transcript).forEach((p, i) => {
      const pid = `${st.sid}-I${String(i).padStart(2, '0')}`;
      data.blocks[pid] = `Video interview transcript, Speaker ${p.speaker}, ${clock(p.seconds)}: ${p.text}`;
      data.blockOwner[pid] = st.sid;
      data.interviews[pid] = { seconds: p.seconds, timestamp: clock(p.seconds), speaker: p.speaker, url: interviewUrl(t.url, p.seconds), title: t.title };
      added++;
    });
    stories.push(st.sid);
  }
  return { added, stories, skipped };
}

function loadInterviews(data, file) {
  try { return addInterviews(data, JSON.parse(fs.readFileSync(file || TRANSCRIPT_PATH, 'utf8'))); }
  catch (_) { return { added: 0, stories: [], skipped: [] }; }
}

module.exports = { addInterviews, loadInterviews, isInterviewPid, INTERVIEW_RE, passages, clock, interviewUrl };
