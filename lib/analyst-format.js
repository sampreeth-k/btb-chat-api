'use strict';
// Layout clean-up for detailed analyst answers. The chat UI renders plain text
// (newline becomes a line break), so each section heading must sit on its own
// line, every "- " bullet on its own line, and sections need a blank line between.

const HEADINGS = ['Verdict', 'Findings', 'Patterns', 'Gaps'];
const HEADING_RE = new RegExp('^(' + HEADINGS.join('|') + '):\\s*(.*)$');

function formatAnalystAnswer(text) {
  if (!text) return '';
  // Put a bullet that follows other text on the same line onto its own line.
  const src = String(text).replace(/\r\n?/g, '\n').replace(/([^\n])[ \t]+- (?=\[(?:Reported|Expected|Inferred)\])/g, '$1\n- ');
  const out = [];
  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(HEADING_RE);
    if (m) {
      if (out.length) out.push('');
      out.push(m[1] + ':');
      if (m[2]) out.push(m[2]);
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

module.exports = { formatAnalystAnswer };
