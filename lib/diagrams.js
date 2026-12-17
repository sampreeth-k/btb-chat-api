'use strict';
// Architecture-diagram evidence for the chat assistant.
// research/diagram-descriptions.json holds a Bob vision transcription of each story's architecture image,
// keyed by story id. They are added to the data as blocks named S##-D00, S##-D01 and so on, so the same
// verbatim-quote check that guards article text also guards what is said about a diagram.

const fs = require('fs');
const path = require('path');

const DIAG_PATH = path.join(__dirname, '..', 'research', 'diagram-descriptions.json');
const CHUNK_WORDS = 120;
const DIAGRAM_RE = /\b(diagram|architecture|architectural|components?|data flow|flows?|layers?|topology|image|picture|figure)\b/i;

function isDiagramPid(pid) { return /-D\d+$/.test(pid); }

// Splits a transcription into blocks of about CHUNK_WORDS words, on blank lines where possible.
function chunk(text) {
  const parts = String(text).replace(/\r/g, '').split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  const out = []; let cur = []; let n = 0;
  for (const p of parts) {
    const w = p.split(/\s+/).length;
    if (cur.length && n + w > CHUNK_WORDS) { out.push(cur.join(' ')); cur = []; n = 0; }
    cur.push(p.replace(/\s*\n\s*/g, ' ')); n += w;
  }
  if (cur.length) out.push(cur.join(' '));
  return out;
}

// Adds diagram blocks to data in place. Returns { added, stories } and skips any story the data does not hold.
function addDiagrams(data, descriptions) {
  const bySid = new Map(data.stories.map(s => [s.storyId, s]));
  let added = 0; const stories = [];
  for (const d of Object.values(descriptions || {})) {
    const st = bySid.get(d.id);
    if (!st || !d.ok || !d.text) continue;
    const cleaned = String(d.text).replace(/^\s*TRANSCRIPTION\s*/i, '');
    chunk(cleaned).forEach((c, i) => {
      const pid = `${st.sid}-D${String(i).padStart(2, '0')}`;
      data.blocks[pid] = `Architecture diagram: ${c}`;
      data.blockOwner[pid] = st.sid;
      added++;
    });
    stories.push(st.sid);
  }
  return { added, stories };
}

function loadDiagrams(data, file) {
  try { return addDiagrams(data, JSON.parse(fs.readFileSync(file || DIAG_PATH, 'utf8'))); }
  catch (_) { return { added: 0, stories: [] }; }
}

module.exports = { addDiagrams, loadDiagrams, isDiagramPid, DIAGRAM_RE, chunk };
