'use strict';

const transcripts = require('../analyst-transcripts.json');
const interviewQuestion = /\b(?:interview|video|transcript|speaker|what did .{1,60} say)\b/i;
const ignoredTerms = new Set('about across analyst blueprint blueprints customer deep from have interview interviews research said say show stories story technical tell that their there these they this transcript transcripts video videos what when where which with would'.split(' '));
const terms = text => String(text).toLowerCase().match(/[a-z0-9]{4,}/g) || [];
const normalized = text => String(text || '').normalize('NFKC')
  .replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();

const chunks = transcripts.flatMap(document => {
  const turns = [...document.transcript.matchAll(/\[Speaker (\d+)\]\s*\((\d+(?::\d+)+)[^)]+\)\s*([^]*?)(?=\[Speaker \d+\]\s*\(|$)/g)];
  return turns.flatMap(([, speaker, timestamp, content]) => {
    const words = content.trim().split(/\s+/);
    const seconds = timestamp.split(':').reduce((total, part) => total * 60 + Number(part), 0);
    const passage = [];
    for (let start = 0; start < words.length; start += 125) {
      const text = words.slice(start, start + 155).join(' ');
      if (text.length > 35) passage.push({
        ...document, transcript: undefined, timestamp, seconds, speaker, text,
        terms: new Set(terms(text)), normalized: normalized(text),
      });
      if (start + 155 >= words.length) break;
    }
    return passage;
  });
});

function rankInterviewChunks(query, storyIds, perStory) {
  const queryTerms = [...new Set(terms(query).filter(term => !ignoredTerms.has(term)))];
  const minimum = interviewQuestion.test(query) ? 1 : 2;
  const counts = new Map();
  return chunks.filter(chunk => !storyIds || storyIds.has(chunk.storyId))
    .map(chunk => ({ chunk, score: queryTerms.filter(term => chunk.terms.has(term)).length }))
    .filter(({ score }) => score >= minimum)
    .sort((a, b) => b.score - a.score)
    .flatMap(({ chunk }) => {
      const count = counts.get(chunk.storyId) || 0;
      if (count >= perStory) return [];
      counts.set(chunk.storyId, count + 1);
      return [chunk];
    });
}

function interviewUrl(chunk) {
  const url = new URL(chunk.url);
  if (['www.youtube.com', 'youtube.com', 'youtu.be'].includes(url.hostname)) {
    url.searchParams.set('t', String(chunk.seconds));
  }
  return url.href;
}

function addInterviewSources(analyst, storyOrder, sources, passages) {
  const refToStory = new Map(storyOrder.map((id, index) => ['S' + (index + 1), id]));
  const interviewRefs = new Map();
  for (const group of analyst.archetypes) for (const row of group.rows) {
    const quote = normalized(row.quote);
    if (quote.length < 20) continue;
    const chunk = passages.find(p => p.storyId === refToStory.get(row.ref) &&
      quote.split(/\s*(?:…|\.{3})\s*/).every(part => part && p.normalized.includes(part)));
    if (!chunk) continue;
    const url = interviewUrl(chunk);
    const key = chunk.storyId + '|' + url;
    if (!interviewRefs.has(key)) {
      const ref = 'S' + (sources.length + 1);
      const article = sources.find(source => source.id === chunk.storyId);
      sources.push({ ...article, ref, url, sourceType: 'interview', sourceTitle: chunk.title });
      interviewRefs.set(key, ref);
    }
    row.ref = interviewRefs.get(key);
  }
}

module.exports = { rankInterviewChunks, addInterviewSources, interviewQuestion, transcriptCount: transcripts.length };
