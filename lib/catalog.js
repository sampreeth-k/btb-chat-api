'use strict';
/**
 * Catalog questions for "Ask Blueprints" on Bob: counts, overlaps and lists over the Story Explorer
 * metadata in stories.json (region, industry tags, product tags, primary product, story video).
 *
 * These answers are exact set arithmetic, so they are computed here and never written by the model.
 * Customer stories and rollup (insight) entries are kept apart: rollups are excluded unless the
 * question asks for them. Pure functions: the story list is passed in.
 */

const isRollup = s => /rollup/i.test(String(s.story_type || ''));
const norm = s => String(s || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const asList = v => (Array.isArray(v) ? v : v ? [v] : []);
// "Avid Solutions / GovPulse.io" and "Avid Solutions" are one customer.
const customerKey = s => String(s.company || '').split(/\s*[/(]/)[0].toLowerCase().trim();
const urlOf = s => s.articleUrl || s.url || s.storyUrl || '';

const REGION_ORDER = ['AMER', 'APAC', 'EMEA', 'Multi-region'];
const REGION_WORDS = [
  [/\bamer\b|\bamericas?\b/, 'AMER'],
  [/\bapac\b/, 'APAC'],
  [/\bemea\b/, 'EMEA'],
  [/\bmulti[- ]region\b/, 'Multi-region'],
];
// Short aliases that would match ordinary words ("cloud costs") are not offered.
const GENERIC_ALIAS = new Set(['cloud', 'power', 'consulting', 'integration', 'verify', 'hybrid cloud', 'ai services', 'arc', 'code engine']);

function vocab(stories, pick, aliases) {
  const seen = new Map();
  for (const s of stories) for (const t of asList(pick(s))) if (typeof t === 'string' && t.trim()) seen.set(norm(t), t.trim());
  const out = [];
  for (const [key, tag] of seen) {
    const names = new Set([key]);
    if (aliases) { const a = key.replace(/^ibm\s+/, ''); if (a.length >= 3 && !GENERIC_ALIAS.has(a)) names.add(a); }
    out.push({ tag, key, names: [...names].sort((a, b) => b.length - a.length) });
  }
  // Longest names first, so "IBM watsonx Orchestrate" is consumed before "IBM watsonx".
  return out.sort((a, b) => b.names[0].length - a.names[0].length);
}

// Finds each vocabulary tag named in the question, consuming the matched text.
function takeTags(text, list) {
  const found = [];
  let rest = text;
  for (const v of list) {
    for (const name of v.names) {
      const re = new RegExp('(?<![\\w.])' + esc(name) + '(?![\\w-])(?!\\.\\w)', 'i');
      const m = re.exec(rest);
      if (m) { found.push({ tag: v.tag, at: m.index }); rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length); break; }
    }
  }
  return { found: found.sort((a, b) => a.at - b.at).map(f => f.tag), rest };
}

function parseFilters(query, stories) {
  let text = ' ' + norm(query).replace(/[?!,;:"“”]/g, ' ') + ' ';
  const products = takeTags(text, vocab(stories, s => s.products, true));
  text = products.rest;
  const industries = takeTags(text, vocab(stories, s => s.industry, false));
  text = industries.rest;
  const regions = REGION_WORDS.filter(([re]) => re.test(text)).map(([, r]) => r);
  return { products: products.found, industries: industries.found, regions };
}

const hasTag = (s, field, tag) => asList(s[field]).some(t => norm(t) === norm(tag));

function sortStories(list) {
  return list.slice().sort((a, b) => customerKey(a).localeCompare(customerKey(b)) || String(a.title).localeCompare(String(b.title)));
}

function regionOf(s) { return s.region || 'Not stated'; }
function regionRank(r) { const i = REGION_ORDER.indexOf(r); return i < 0 ? REGION_ORDER.length : i; }

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const bullet = s => `- ${s.title}: ${urlOf(s)}`;
const sentenceList = names => (names.length <= 1 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);

/* ── detection ────────────────────────────────────────────────────────────── */

const VIDEO_INVENTORY_RE = /\bhow many\b[^?]*\b(?:playable|story)\s+videos?\b|\bhow many\b[^?]*\bvideo[- ]bearing\b|\bhow many\b[^?]*\b(?:entries|cards|stories)\b[^?]*\b(?:have|with)\b[^?]*\bvideos?\b/i;
const TAGGED_RE = /\btag(?:s|ged)?\b/i;
const GROUP_REGION_RE = /\b(?:in|by|per|for|across)\s+(?:each|every)\s+(?:catalog\s+)?region\b|\bby\s+(?:catalog\s+)?region\b|\bper\s+region\b/i;
const OR_RE = /\b(?:either|any of)\b|\bor\b/i;
const INCLUDE_ROLLUPS_RE = /\b(?:include|including|with)\s+(?:the\s+)?(?:rollups?|insight)/i;

/**
 * Returns { kind, ...filters } or null. kind is 'video', 'overlap' (two or more industry tags) or
 * 'tagged' (product tags, optionally with a region or industry).
 */
function detectCatalogQuery(query, stories) {
  const q = String(query || '');
  if (VIDEO_INVENTORY_RE.test(q)) return { kind: 'video' };
  if (!TAGGED_RE.test(q)) return null;
  const f = parseFilters(q, stories);
  if (!f.products.length && f.industries.length < 2) return null;
  const orMode = f.products.length > 1 && OR_RE.test(q) && !/\bboth\b/i.test(q);
  if (f.industries.length >= 2) return { kind: 'overlap', industries: f.industries, regions: f.regions, products: f.products };
  return {
    kind: 'tagged', products: f.products, industries: f.industries, regions: f.regions, any: orMode,
    byRegion: GROUP_REGION_RE.test(q), includeRollups: INCLUDE_ROLLUPS_RE.test(q),
    primary: /\bprimary\b/i.test(q),
  };
}

// Stories matching region, product and industry filters. `scope` is the customer-story pool.
function matching(spec, pool) {
  return pool.filter(s => {
    if (spec.regions && spec.regions.length && !spec.regions.includes(regionOf(s))) return false;
    if (spec.products && spec.products.length) {
      const test = p => hasTag(s, 'products', p);
      if (!(spec.any ? spec.products.some(test) : spec.products.every(test))) return false;
    }
    if (spec.industries && spec.industries.length && !spec.industries.every(i => hasTag(s, 'industry', i))) return false;
    return true;
  });
}

/* ── answers ──────────────────────────────────────────────────────────────── */

function productAnswer(spec, stories) {
  const customers = stories.filter(s => !isRollup(s));
  const rollups = stories.filter(isRollup);
  const pool = spec.includeRollups ? stories : customers;
  const hits = sortStories(matching(spec, pool));
  const rolled = spec.includeRollups ? [] : sortStories(matching(spec, rollups));
  const distinct = new Set(hits.map(customerKey)).size;
  const tagText = spec.products.length > 1
    ? (spec.any ? 'the ' + spec.products.join(' or ') : 'both ' + sentenceList(spec.products)) + ' tags'
    : 'the ' + spec.products[0] + ' tag';
  const where = spec.regions.length ? spec.regions.join(' or ') + ' ' : '';
  const noun = spec.includeRollups ? 'stories' : 'customer stories';
  const lines = [];
  if (!hits.length) {
    lines.push(`### No ${where}${noun} carry ${tagText}`);
    if (rolled.length) lines.push('', `${plural(rolled.length, 'rollup', 'rollups')} with that tag ${rolled.length === 1 ? 'is' : 'are'} outside the requested scope.`);
    return { text: lines.join('\n'), used: [], count: 0 };
  }
  lines.push(`### ${hits.length} ${where}${hits.length === 1 ? noun.replace(/stories$/, 'story') : noun} carry ${tagText}, from ${plural(distinct, 'distinct customer', 'distinct customers')}`);
  const notes = [];
  // A customer with several stories counts once as a customer but once per story as a story.
  const multi = [];
  const byCustomer = new Map();
  for (const s of hits) { const k = customerKey(s); (byCustomer.get(k) || byCustomer.set(k, []).get(k)).push(s); }
  for (const list of byCustomer.values()) if (list.length > 1) {
    const regs = [...new Set(list.map(regionOf))];
    multi.push(`${list[0].company} has ${list.length} separate stories` + (regs.length > 1 ? ` in different catalog regions (${regs.join(' and ')})` : ''));
  }
  if (multi.length) notes.push(multi.join('. ') + `, so ${multi.length === 1 ? 'it counts' : 'they count'} once as a customer and once per story as a story.`);
  if (rolled.length) notes.push(`${plural(rolled.length, 'rollup', 'rollups')} with this tag ${rolled.length === 1 ? 'is' : 'are'} outside the requested scope: ${rolled.map(r => r.title).join('; ')}.`);
  if (notes.length) lines.push('', notes.join(' '));

  if (spec.byRegion) {
    const regs = [...new Set(hits.map(regionOf))].sort((a, b) => regionRank(a) - regionRank(b));
    for (const r of regs) {
      const g = hits.filter(s => regionOf(s) === r);
      lines.push('', `#### ${r} (${plural(g.length, 'story', 'stories')})`, ...g.map(bullet));
    }
  } else if (spec.products.length > 1 || spec.primary) {
    const primaryCount = {};
    for (const s of hits) primaryCount[s.primaryProduct] = (primaryCount[s.primaryProduct] || 0) + 1;
    const mine = spec.products.map(p => `${p} on ${primaryCount[p] || 0} of the ${hits.length}`);
    lines.push('', `Catalog primary product: ${sentenceList(mine)}` + (Object.keys(primaryCount).some(p => !spec.products.includes(p))
      ? `; other primary products: ${Object.entries(primaryCount).filter(([p]) => !spec.products.includes(p)).map(([p, n]) => `${p} on ${n}`).join(', ')}` : '') + '.');
    lines.push('', '| Customer | Catalog primary product | Story | Link |', '| --- | --- | --- | --- |');
    for (const s of hits) lines.push(`| ${s.company} | ${s.primaryProduct || 'Not stated'} | ${String(s.title).replace(/\|/g, '/')} | ${urlOf(s)} |`);
  } else {
    lines.push('', ...hits.map(bullet));
  }
  return { text: lines.join('\n'), used: hits, count: hits.length };
}

function overlapAnswer(spec, stories) {
  const pool = stories.filter(s => !isRollup(s));
  const base = matching({ regions: spec.regions, products: spec.products, any: false }, pool);
  const sets = spec.industries.map(tag => base.filter(s => hasTag(s, 'industry', tag)));
  const ids = l => new Set(l.map(s => s.id));
  const both = sortStories(sets.reduce((acc, l) => acc.filter(s => ids(l).has(s.id))));
  const union = sortStories(base.filter(s => spec.industries.some(t => hasTag(s, 'industry', t))));
  const lines = [];
  const counts = spec.industries.map((t, i) => `${t} ${sets[i].length}`);
  lines.push(`### ${counts.join(', ')}, both ${both.length}, either ${union.length}`);
  const sum = sets.map(l => l.length).join(' + ');
  lines.push('', `The deduplicated total is ${sum} − ${both.length} = ${union.length} customer stories` +
    (spec.industries.length === 2
      ? `: ${sets[0].length - both.length} ${spec.industries[0]} only, ${sets[1].length - both.length} ${spec.industries[1]} only, and ${both.length} with both exact industry tags.`
      : '.') +
    ' Rollup (insight) entries are excluded, and each story is counted once.');
  lines.push('', `#### Tagged with both ${sentenceList(spec.industries)} (${both.length})`, ...both.map(bullet));
  if (spec.industries.length === 2) {
    for (let i = 0; i < 2; i++) {
      const only = sets[i].filter(s => !ids(both).has(s.id));
      lines.push('', `#### ${spec.industries[i]} only (${only.length})`, ...only.map(bullet));
    }
  }
  const used = sortStories(union);
  // Overlap stories are listed first so their [S#] order matches the answer.
  return { text: lines.join('\n'), used: both.concat(used.filter(s => !ids(both).has(s.id))), count: union.length };
}

function videoAnswer(stories) {
  const withVideo = stories.filter(s => s.hasVideo || s.videoUrl);
  const customers = sortStories(withVideo.filter(s => !isRollup(s)));
  const rollups = sortStories(withVideo.filter(isRollup));
  const lines = [`### ${withVideo.length} Story Explorer entries have a playable story video: ${customers.length} customer stories and ${rollups.length} rollup or insight entries`,
    '', 'Each catalog entry is counted once, from the story-card video links. The featured banner video and the separate Voice of customer clips are outside this total.',
    '', `#### Video-bearing rollups (${rollups.length})`, '', '| Rollup | Story | Video |', '| --- | --- | --- |'];
  for (const s of rollups) lines.push(`| ${String(s.title).replace(/\|/g, '/')} | ${urlOf(s)} | ${s.videoUrl} |`);
  lines.push('', `#### Customer stories with a video (${customers.length})`, ...customers.map(s => `- ${s.company}: ${s.videoUrl}`));
  return { text: lines.join('\n'), used: rollups.concat(customers), count: withVideo.length };
}

// Returns { text, used: [stories in source order], count } for a detectCatalogQuery() result.
function answerCatalog(spec, stories) {
  if (spec.kind === 'video') return videoAnswer(stories);
  if (spec.kind === 'overlap') return overlapAnswer(spec, stories);
  return productAnswer(spec, stories);
}

// Customer stories a catalog question refers to, for a follow-up such as "of those customers ...".
function storiesFor(spec, stories) {
  if (!spec || spec.kind === 'video') return [];
  const pool = stories.filter(s => !isRollup(s));
  if (spec.kind === 'overlap') return sortStories(matching({ regions: spec.regions, products: spec.products, any: false, industries: [] }, pool)
    .filter(s => spec.industries.every(t => hasTag(s, 'industry', t))));
  return sortStories(matching(spec, pool));
}

module.exports = { detectCatalogQuery, answerCatalog, storiesFor, parseFilters, customerKey, isRollup, urlOf };
