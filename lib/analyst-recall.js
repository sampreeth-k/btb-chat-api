'use strict';
// Recall helpers for the deep analyst. They work from the topic terms the question plan produced, so they apply
// to any question: no theme is built in.

// Number of distinct terms (stems) that occur in the text.
function termHits(text, terms) {
  const t = String(text || '').toLowerCase();
  let n = 0;
  for (const s of terms || []) if (s && t.includes(s)) n++;
  return n;
}

// Stories that are not in `have` but whose own chunks talk about the topic. A chunk counts when it contains at
// least two distinct terms (one, if the plan has fewer than three). Returns story ids, best first.
function recallStoryIds(corpus, terms, have, limit) {
  if (!terms || !terms.length) return [];
  const need = terms.length >= 3 ? 2 : 1;
  const score = new Map();
  for (const c of corpus) {
    if (have.has(c.storyId)) continue;
    const h = termHits(c.text, terms);
    if (h >= need) score.set(c.storyId, (score.get(c.storyId) || 0) + h);
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(e => e[0]);
}

// The best chunks of one story for the question: retrieval score plus a bonus per topic term, so a chunk that
// states the point wins over one that only sits near it. Returned in article order. `scores` maps chunk -> score.
function pickChunks(storyChunks, scores, terms, n) {
  const ranked = storyChunks.map(c => ({ c, s: (scores.get(c) || 0) + 0.15 * termHits(c.text, terms) }))
    .sort((a, b) => b.s - a.s).slice(0, n);
  return ranked.map(x => x.c).sort((a, b) => (a.chunkIndex || 0) - (b.chunkIndex || 0));
}

// Video clips carried by transcript chunks (chunks that have a videoId), for linking quotes to a moment.
function clipsOf(chunks) {
  return chunks.filter(c => c.videoId).map(c => ({
    text: c.text, videoId: c.videoId, startSec: c.startSec, marks: c.marks,
  }));
}

module.exports = { termHits, recallStoryIds, pickChunks, clipsOf };
