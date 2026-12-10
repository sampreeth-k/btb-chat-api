'use strict';
// Layout clean-up for detailed analyst answers. The chat UI renders plain text
// (newline becomes a line break), so each section heading must sit on its own
// line, every "- " bullet on its own line, and sections need a blank line between.
// parseAnalystAnswer turns the same text into structured data so the UI can draw
// each section as a table.

const HEADINGS = ['Verdict', 'Findings', 'Patterns', 'Gaps'];
const HEADING_RE = new RegExp('^(' + HEADINGS.join('|') + '):\\s*(.*)$');
const LABEL_RE = /^\[(Reported|Expected|Inferred)\]\s*/;
const CITE_RE = /\[S\d+\]/g;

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

// Remove [S#] tokens and the punctuation they leave behind (", ," or a dangling comma).
function stripCites(s) {
  return s
    .replace(CITE_RE, '')
    .replace(/,?\s*(?:with|and)\s+(?:\w+\s+)?CITE_AS(?:\s+tokens?)?/gi, '')
    .replace(/\bCITE_AS(?:\s+tokens?)?\b/gi, '')
    .replace(/\s+([,.;])/g, '$1')
    .replace(/([,;])(\s*[,;])+/g, '$1')
    .replace(/[,;]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// The customer a finding is about: the known company name that appears earliest in the text
// (longest name wins a tie). A cited source is not enough, one article can cover several customers.
function findCustomer(text, companies) {
  const lower = text.toLowerCase();
  let best = '', bestAt = Infinity;
  for (const c of companies || []) {
    if (!c || c.length < 3) continue;
    const at = lower.indexOf(c.toLowerCase());
    if (at === -1) continue;
    if (at < bestAt || (at === bestAt && c.length > best.length)) { best = c; bestAt = at; }
  }
  return best;
}

function parseBullet(line, companies) {
  let body = line.replace(/^-\s*/, '').trim();
  const lm = body.match(LABEL_RE);
  const label = lm ? lm[1] : '';
  if (lm) body = body.slice(lm[0].length);
  const refs = [];
  for (const t of body.match(CITE_RE) || []) if (!refs.includes(t)) refs.push(t);
  const clean = stripCites(body);
  return { label, customer: findCustomer(clean, companies), text: clean, refs: refs.map(r => r.slice(1, -1)) };
}

// Returns { verdict, findings:[{label,text,refs}], patterns:[...], gaps } or null when the
// answer is not in the four-section format (for example the "not enough context" reply).
function parseAnalystAnswer(text, companies) {
  const formatted = formatAnalystAnswer(text);
  if (!formatted) return null;
  const sections = { Verdict: [], Findings: [], Patterns: [], Gaps: [] };
  let cur = null;
  for (const line of formatted.split('\n')) {
    if (!line) continue;
    const m = line.match(/^(Verdict|Findings|Patterns|Gaps):$/);
    if (m) { cur = m[1]; continue; }
    if (cur) sections[cur].push(line);
  }
  if (!sections.Verdict.length || !sections.Findings.length) return null;
  const bullets = lines => lines.filter(l => /^-\s/.test(l)).map(l => parseBullet(l, companies)).filter(b => b.text);
  const patterns = bullets(sections.Patterns);
  const patternsNone = sections.Patterns.join(' ').replace(CITE_RE, '').trim();
  return {
    verdict: stripCites(sections.Verdict.join(' ')),
    verdictRefs: [...new Set(sections.Verdict.join(' ').match(CITE_RE) || [])].map(r => r.slice(1, -1)),
    findings: bullets(sections.Findings),
    patterns,
    patternsNote: patterns.length ? '' : patternsNone,
    gaps: stripCites(sections.Gaps.join(' ')),
  };
}

module.exports = { formatAnalystAnswer, parseAnalystAnswer };
