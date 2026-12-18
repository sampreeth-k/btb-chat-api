'use strict';
/**
 * "Positive statements" mode for Ask Blueprints.
 *
 * Rows come from lib/compliments-data.json: customer remarks from the video interviews (verbatim) and a few
 * article passages (the blog's own wording), each with an editorial ranking and a note. Nothing is generated at
 * request time, so no model is called and no text can be invented. This mode exists because the normal table
 * path fills one verified cell per story, which cannot express a ranking, a note, or several rows per story.
 */
const ROWS = require('./compliments-data.json');

const HEADERS = {
  text: 'Text of the compliment',
  author: 'Author',
  org: 'Organization',
  recipient: 'Recipient (product or individual)',
  ranking: 'Ranking (1-5)',
  notes: 'Notes / explanation',
  source: 'Source',
};
const DEFAULT_FIELDS = ['text', 'author', 'org', 'recipient', 'ranking', 'notes', 'source'];
// Order matters: "recipient of the compliment" must not be read as the text column.
const FIELD_RES = [
  ['ranking', /\b(rank\w*|scor\w*|ratings?|positivity)\b/],
  ['notes', /\b(notes?|explanations?|comments?|reasons?|rationale)\b/],
  ['source', /\b(sources?|links?|urls?|video|timestamps?)\b/],
  ['org', /\b(organi[sz]ations?|company|companies|customers?|employers?)\b/],
  ['recipient', /\b(recipients?|products?|individuals?|directed|target)\b/],
  ['author', /\b(authors?|speakers?|names?|persons?|who)\b/],
  ['text', /\b(text|quotes?|statements?|compliments?|praise|wording|verbatim)\b/],
];

const POSITIVE_RE = /\b(positive (statements?|comments?|quotes?|feedback|remarks?|things)|compliments?|praise|praising|endorsements?|kind words|glowing|testimonials?|game[- ]changer)\b/i;
const TABLE_RE = /\b(table|tabulate|tabular|columns?|spreadsheet|matrix|grid|list|rank(ed|ing)?)\b/i;

function isComplimentsRequest(query) {
  const q = String(query || '');
  return POSITIVE_RE.test(q) && TABLE_RE.test(q);
}

function fieldOf(col) {
  const c = String(col).toLowerCase();
  for (const [f, re] of FIELD_RES) if (re.test(c)) return f;
  return null;
}

function fieldsFrom(list) {
  const out = [];
  for (const raw of list) {
    const f = fieldOf(raw);
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

// Reads the requested columns, in order. Parentheses are dropped first, because a ranking description such as
// "(a score of 1 to 5, where 5 is most positive)" would otherwise be split into bogus columns.
// Fewer than two recognised columns means the wording was not a column list, so the default set is used.
function parseFields(query, tableSpec) {
  let fields = [];
  if (tableSpec && Array.isArray(tableSpec.columns)) fields = fieldsFrom(tableSpec.columns.map(String));
  else {
    const q = String(query || '').replace(/\([^)]*\)/g, ' ');
    const m = /\bcolumns?\b(?:\s|are|should be|being|named|called|of|include|including|in order|,|:|-)*([^?]+)/i.exec(q);
    let list = m ? m[1] : null;
    if (!list && q.includes(':')) list = q.slice(q.lastIndexOf(':') + 1);
    if (list) fields = fieldsFrom(list.split(/\s*(?:,|;|\||\/|\n|\s&\s|\s+and\s+)\s*/i));
  }
  return fields.length >= 2 ? fields : DEFAULT_FIELDS.slice();
}

function esc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function has(q, key) { return new RegExp('(^|[^a-z0-9])' + esc(key) + '([^a-z0-9]|$)').test(q); }

function keysOf(row) {
  const org = row.org.toLowerCase().split(/[()/]/).map(s => s.trim()).filter(s => s.length >= 3);
  const rec = row.recipient.toLowerCase();
  const recKeys = [rec];
  if (rec.startsWith('ibm ')) recKeys.push(rec.slice(4));
  return { org, rec: recKeys.filter(s => s.length >= 3) };
}

// A named customer or product narrows the rows. Naming none keeps every row.
function select(query) {
  // An example such as "e.g. Airy calling it a game-changer" illustrates the request; it does not narrow it.
  const q = String(query || '').replace(/\b(?:for example|for instance|such as)\b[^.;:\n]*|\be\.g\.?[^.;:\n]*|[^.\n]*\bexamples?\b[^.\n]*/gi, ' ')
    .toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const named = new Set();
  const hit = ROWS.map(r => {
    const k = keysOf(r);
    const keys = k.org.concat(k.rec).filter(x => has(q, x));
    keys.forEach(x => named.add(x));
    return keys.length > 0;
  });
  return named.size ? { rows: ROWS.filter((r, i) => hit[i]), named: [...named] } : { rows: ROWS.slice(), named: [] };
}

function limitFor(query) {
  const top = /\btop (\d{1,2})\b/i.exec(query);
  if (top) return Math.max(1, Math.min(60, Number(top[1])));
  return /\b(all|every|complete|full|entire)\b/i.test(query) ? 60 : 30;
}

function cellFor(field, r) {
  if (field === 'source') return { text: r.source, href: r.link };
  return { text: String(r[field]) };
}

function markdown(columns, rows) {
  const cell = c => String(c.text).replace(/\|/g, '/').replace(/\s+/g, ' ');
  return '| ' + columns.join(' | ') + ' |\n| ' + columns.map(() => '---').join(' | ') + ' |\n'
    + rows.map(r => '| ' + r.cells.map(cell).join(' | ') + ' |').join('\n');
}

function build(query, tableSpec, mode) {
  const fields = parseFields(query, tableSpec);
  const { rows: matched, named } = select(query);
  if (!matched.length) {
    return {
      answer: 'I have no recorded positive statements for that customer or product. Try a different name, or drop the filter to see all of them.',
      sources: [], proof_clips: [], answer_mode: 'bob_no_evidence', retrieval_mode: 'curated', story_count: 0, history_note: '',
    };
  }
  const sorted = matched.map((r, i) => ({ r, i })).sort((a, b) => b.r.ranking - a.r.ranking || a.i - b.i).map(x => x.r);
  const picked = sorted.slice(0, limitFor(query));
  const columns = fields.map(f => HEADERS[f]);
  const rows = picked.map((r, i) => ({ ref: 'P' + (i + 1), company: r.org, cells: fields.map(f => cellFor(f, r)) }));
  const table = { columns, rows, defaulted: false, plain: true, total: matched.length, truncated: matched.length > picked.length };
  table.markdown = markdown(columns, rows);
  const orgs = [...new Set(picked.map(r => r.org))];
  const note = [
    `Table of ${rows.length} positive ${rows.length === 1 ? 'statement' : 'statements'} from ${orgs.length} ${orgs.length === 1 ? 'customer' : 'customers'}, highest ranking first.`,
    'Video-interview text is as spoken, trimmed where "…" appears; rows sourced from an article use the blog\'s own wording, as the Notes say.',
    'Rankings are an editorial 1 to 5 rubric, not a measured score: 5 is a superlative or explicit endorsement, 4 is clearly positive about value or capability, 3 is a positive outcome stated as fact.',
    'Authors shown as "Not named" were not identified in the source.',
  ];
  if (named.length) note.push(`Filtered to: ${[...new Set(matched.map(r => r.org))].join(', ')}.`);
  if (table.truncated) note.push(`Showing ${rows.length} of ${matched.length}. Ask for "all" to see more.`);
  return {
    answer: note.join(' '),
    table,
    sources: [],
    proof_clips: [],
    answer_mode: mode,
    retrieval_mode: 'curated',
    story_count: orgs.length,
    history_note: `[Positive statements table: ${rows.length} rows across ${orgs.length} customers; columns=${columns.join(' | ')}]`.slice(0, 780),
  };
}

module.exports = { isComplimentsRequest, parseFields, build, ROWS };
