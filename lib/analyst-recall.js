'use strict';
// Recall helpers for the deep analyst. They work from the topic terms the question plan produced, so they apply
// to any question: no theme is built in.

// A plan term is a word ("observe", "resolve", "scaling"). Matching it as written misses the other forms of the word
// ("observability", "resolved", "scale"), so a short ending is cut first. The stem is kept at four letters or more.
function stemOf(term) {
  const t = String(term || '').toLowerCase().trim();
  const s = t.replace(/(ing|ed|es|ly|e|s)$/, '');
  return s.length >= 4 ? s : t;
}

// Number of distinct terms (stems) that occur in the text.
function termHits(text, terms) {
  const t = String(text || '').toLowerCase();
  let n = 0;
  for (const s of terms || []) if (s && t.includes(stemOf(s))) n++;
  return n;
}

// Stories that are not in `have` but whose own chunks talk about the topic. A chunk counts when it contains at
// least two distinct terms (one, if the plan has fewer than three). When that finds fewer than `floor` stories, a
// second pass accepts a chunk with one term. opts.figures adds a bonus to a chunk that also has a number, for
// questions about measured results. Returns story ids, best first.
function recallStoryIds(corpus, terms, have, limit, opts) {
  if (!terms || !terms.length) return [];
  const o = opts || {};
  const floor = Math.min(limit, o.floor == null ? 8 : o.floor);
  const run = (need, skip) => {
    const score = new Map();
    for (const c of corpus) {
      if (have.has(c.storyId) || skip.has(c.storyId)) continue;
      const h = termHits(c.text, terms);
      if (h >= need) score.set(c.storyId, (score.get(c.storyId) || 0) + h + (o.figures && /\d/.test(c.text) ? 1 : 0));
    }
    return [...score.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
  };
  const need = terms.length >= 3 ? 2 : 1;
  let ids = run(need, new Set());
  if (ids.length < floor && need > 1) ids = ids.concat(run(1, new Set(ids)).slice(0, floor - ids.length));
  return ids.slice(0, limit);
}

// Stories that never use any topic term in any chunk say nothing about the question, so reading them wastes a model
// call. Returns the stories (from `ids`) with at least one term hit in at least one chunk.
function withTermHits(corpus, ids, terms) {
  if (!terms || !terms.length) return ids.slice();
  const hit = new Set();
  for (const c of corpus) if (termHits(c.text, terms) > 0) hit.add(c.storyId);
  return ids.filter(id => hit.has(id));
}

// The best chunks of one story for the question: retrieval score plus a bonus per topic term, so a chunk that
// states the point wins over one that only sits near it. Returned in article order. `scores` maps chunk -> score.
function pickChunks(storyChunks, scores, terms, n, opts) {
  const fig = opts && opts.figures;
  const ranked = storyChunks.map(c => ({ c, s: (scores.get(c) || 0) + 0.15 * termHits(c.text, terms) + (fig && termHits(c.text, terms) && /\d/.test(c.text) ? 0.1 : 0) }))
    .sort((a, b) => b.s - a.s).slice(0, n);
  return ranked.map(x => x.c).sort((a, b) => (a.chunkIndex || 0) - (b.chunkIndex || 0));
}

// Video clips carried by transcript chunks (chunks that have a videoId), for linking quotes to a moment.
function clipsOf(chunks) {
  return chunks.filter(c => c.videoId).map(c => ({
    text: c.text, videoId: c.videoId, startSec: c.startSec, marks: c.marks,
  }));
}

// A row whose model quote failed validation still has a passage. Pick the passage sentence that best matches the
// topic terms and the finding's words, copied word for word, so the row carries a quote that cannot be invented.
function fallbackQuote(passage, terms, finding) {
  const words = new Set(String(finding || '').toLowerCase().match(/[a-z]{5,}/g) || []);
  const sentences = String(passage || '').split(/(?<=[.!?])\s+(?=[A-Z"\u201C])/).map(s => s.trim());
  let best = null, bestScore = 0;
  for (const s of sentences) {
    if (s.length < 40 || s.length > 320 || s.startsWith('[')) continue;
    const low = s.toLowerCase();
    const overlap = [...words].filter(w => low.includes(w)).length;
    const sc = termHits(s, terms) * 2 + overlap;
    if (termHits(s, terms) > 0 && sc > bestScore) { best = s; bestScore = sc; }
  }
  return best && bestScore >= 4 ? best : '';
}

module.exports = { stemOf, termHits, recallStoryIds, withTermHits, pickChunks, clipsOf, fallbackQuote };
