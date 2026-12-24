/**
 * Beyond the Blueprints — Chat API proxy  [60 stories, corpus 420; conversation context v2 and Blue Pearl recovery]
 *
 * Exposes:
 *   GET  /health        → liveness check
 *   GET  /debug-auth    → tests IAM token exchange and watsonx connectivity (no key revealed)
 *   POST /v1/chat       → retrieval + watsonx.ai synthesis
 *
 * Required env vars:
 *   WATSONX_API_KEY     — IBM Cloud IAM API key (do NOT embed in source)
 *   WATSONX_PROJECT_ID  — watsonx.ai project ID
 *
 * Optional env vars:
 *   PORT                — default 8080
 *   WATSONX_URL         — default https://us-south.ml.cloud.ibm.com
 *   WATSONX_MODEL       — default ibm/granite-3-8b-instruct
 *   ALLOWED_ORIGINS     — comma-separated allowed CORS origins
 *
 * Auth: exchanges the API key for an IAM bearer token (cached, refreshed 5 min before expiry).
 */

'use strict';

const http   = require('http');
const https  = require('https');
const fs     = require('fs');
const path   = require('path');
const url    = require('url');
const { makeCitKey, resolveCitations, ensureCitation } = require('./lib/citations');
const { rankProofPoints } = require('./lib/statistics');
const { detectCategoryListingQuery, formatListingAnswer, detectCountQuery, formatCountAnswer, detectNamedComparison } = require('./lib/listing');
const { detectTopicQuery, formatTopicAnswer, topicStories } = require('./lib/topics');
const { resolveConversationScope, chunkProjectLabel, namedCompanyStoryIds, scopeForProjects, explicitProjectsIn } = require('./lib/conversation');
const { buildClipIndex, pickClip, clipGate } = require('./lib/proofclips');
const { correctKnownMetrics } = require('./lib/metrics');
const { quantityBonus } = require('./lib/quantity');
const { formatAnalystAnswer, parseAnalystAnswer } = require('./lib/analyst-format');
const { runDeepAnalyst, renderDeepText, legacyFields, pickLens, splitSections, storyFieldsText, isIndustryQuestion, parseJsonObject } = require('./lib/analyst-deep');
const { planQuestion } = require('./lib/analyst-plan');
const { recallStoryIds, withTermHits, pickChunks, clipsOf } = require('./lib/analyst-recall');
const analystHelpers = require('./lib/analyst-deep');
const { relationshipType, relationshipEntries, relationshipReport } = require('./lib/analyst-relationships');
const { reportType, analyzeWithEvidence } = require('./lib/analyst-report-tasks');
const { rankInterviewChunks, addInterviewSources, interviewQuestion, transcriptCount } = require('./lib/analyst-transcripts');
const research = require('./lib/research');
const { createResearchService } = require('./lib/research-jobs');
const { createChatService } = require('./lib/chat-bob');
const { loadDiagrams } = require('./lib/diagrams');
const { loadInterviews } = require('./lib/interviews');
const { loadClips, addClips } = require('./lib/clips');
const { createUploadStore, createVision, UploadError, MAX_BYTES: UPLOAD_MAX_BYTES } = require('./lib/upload');
const { createBobLlm, withFallback } = require('./lib/bob-llm');

// Clip for a story, or null when the question is not about that story.
function clipFor(storyId, query, scope) {
  if (!clipGate(query, scope, STORIES)(storyId)) return null;
  return pickClip(CLIPS_BY_STORY, storyId, query, scope);
}

/* ── Config ──────────────────────────────────────────────────────────────── */
const PORT          = parseInt(process.env.PORT || '8080', 10);
const WX_API_KEY    = process.env.WATSONX_API_KEY    || '';
const WX_PROJECT_ID = process.env.WATSONX_PROJECT_ID || '';
const WX_URL        = (process.env.WATSONX_URL || 'https://us-south.ml.cloud.ibm.com').replace(/\/$/, '');
// Default to the current production model. granite-3-8b-instruct was deprecated
// Nov 2025 — if the env var is absent a cold redeploy would regress to a
// deprecated model. Default to llama-3-3-70b-instruct to match the live service.
const WX_MODEL      = process.env.WATSONX_MODEL || 'meta-llama/llama-3-3-70b-instruct';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());
// Git commit SHA — set GIT_COMMIT on the Code Engine app to surface it in /health.
// Optional override; defaults to 'unknown'.
const GIT_COMMIT    = process.env.GIT_COMMIT || 'unknown';

/* ── Abuse-prevention constants ──────────────────────────────────────────── */
// Max request-body size (bytes). Prevents memory exhaustion from oversized payloads.
const MAX_BODY_BYTES  = 8 * 1024;   // 8 KB — well above any legitimate query
// Max query length (characters). Limits token cost and prompt-injection surface.
const MAX_QUERY_CHARS = 500;
const MAX_ANALYST_QUERY_CHARS = 2400;
const ANALYST_REPORT_VERSION = 2;
// Upstream request timeout (ms) — applied to IAM exchange, embedding, and
// watsonx chat. Prevents any outbound call hanging indefinitely.
// 55 s gives llama-3-3-70b-instruct enough runway; Code Engine itself has a
// 60 s ingress timeout so we stay safely within that.
const WX_TIMEOUT_MS   = 55_000;
// In-process rate limit: max requests per IP per fixed one-minute window.
// KNOWN LIMITATIONS (acceptable for single-instance demo; not production-grade):
//   - Fixed window (not sliding): up to 2× burst allowed at window boundary.
//   - In-process only: resets on restart/redeploy, not shared across instances.
//   - Relies on x-forwarded-for header which can be spoofed on unmanaged infra.
//   - _rateCounts map grows unbounded; old entries are only expired on next hit.
// For production scale, use API gateway rate-limiting or a CDN WAF rule.
const RATE_LIMIT_RPM  = 30;
const _rateCounts     = {};         // { ip: { count, windowStart } }

/* ── IAM token cache ─────────────────────────────────────────────────────── */
let _iamToken = null;
let _iamExpiry = 0;

function getIamToken() {
  // Return cached token if it has more than 5 minutes left
  if (_iamToken && Date.now() < _iamExpiry - 300000) {
    return Promise.resolve(_iamToken);
  }
  return new Promise((resolve, reject) => {
    const body = `grant_type=urn%3Aibm%3Aparams%3Aoauth%3Agrant-type%3Aapikey&apikey=${encodeURIComponent(WX_API_KEY)}`;
    const options = {
      hostname: 'iam.cloud.ibm.com',
      path:     '/identity/token',
      method:   'POST',
      headers:  {
        'Content-Type':   'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    };
    const req = https.request(options, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        try {
          const d = JSON.parse(raw);
          if (d.access_token) {
            _iamToken  = d.access_token;
            _iamExpiry = Date.now() + (d.expires_in || 3600) * 1000;
            resolve(_iamToken);
          } else {
            reject(new Error('IAM_ERROR:' + raw.slice(0, 400)));
          }
        } catch (e) {
          reject(new Error('IAM_JSON_PARSE:' + raw.slice(0, 200)));
        }
      });
    });
    req.on('error', e => reject(new Error('IAM_CONNECT:' + e.message)));
    // Timeout on IAM exchange — prevents hung token refresh blocking all requests
    req.setTimeout(WX_TIMEOUT_MS, () => { req.destroy(); reject(new Error('IAM_TIMEOUT')); });
    req.write(body);
    req.end();
  });
}

/* ── Story corpus ─────────────────────────────────────────────────────────── */
// Support both layouts:
//   Flat:        server.js and stories.json in the same directory
//   Code Engine: server.js in backend/, stories.json one level up
const STORIES_PATH = fs.existsSync(path.join(__dirname, 'stories.json'))
  ? path.join(__dirname, 'stories.json')
  : path.join(__dirname, '..', 'stories.json');
let STORIES = [];

try {
  STORIES = JSON.parse(fs.readFileSync(STORIES_PATH, 'utf8'));
} catch (e) {
  console.error('[btb] Could not load stories.json:', e.message);
}

/* ── RAG vector corpus (optional — built by build-corpus.js) ──────────────── */
const CORPUS_PATH = fs.existsSync(path.join(__dirname, 'corpus.json'))
  ? path.join(__dirname, 'corpus.json')
  : null;
let CORPUS = [];   // array of { storyId, company, title, chunkIndex, text, embedding }

if (CORPUS_PATH) {
  try {
    CORPUS = JSON.parse(fs.readFileSync(CORPUS_PATH, 'utf8'));
    console.log(`[btb] RAG corpus loaded: ${CORPUS.length} chunks from full blog text.`);
  } catch (e) {
    console.error('[btb] Could not load corpus.json — falling back to keyword search:', e.message);
  }
} else {
  console.log('[btb] No corpus.json found — using keyword search only.');
}

/* ── Endorsements / proof-clip index (optional) ───────────────────────────── */
// Keyed by story id (not company) so a company's separate stories never share
// one clip. See lib/proofclips.js.
const ENDORSEMENTS_PATH = fs.existsSync(path.join(__dirname, 'endorsements.json'))
  ? path.join(__dirname, 'endorsements.json')
  : fs.existsSync(path.join(__dirname, '..', 'endorsements.json'))
    ? path.join(__dirname, '..', 'endorsements.json')
    : null;

let CLIPS_BY_STORY = new Map();

if (ENDORSEMENTS_PATH) {
  try {
    const raw = JSON.parse(fs.readFileSync(ENDORSEMENTS_PATH, 'utf8'));
    CLIPS_BY_STORY = buildClipIndex(raw, STORIES);
    console.log(`[btb] Endorsements loaded: ${raw.length} clips → ${CLIPS_BY_STORY.size} stories indexed.`);
  } catch (e) {
    console.error('[btb] Could not load endorsements.json:', e.message);
  }
} else {
  console.log('[btb] No endorsements.json found — proof clips will not appear in AI answers.');
}

/* ── Vector helpers ───────────────────────────────────────────────────────── */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot   += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) + 1e-10);
}

async function embedQuery(query) {
  const iamToken = await getIamToken();
  const EMBED_MODEL = process.env.EMBED_MODEL || 'ibm/slate-125m-english-rtrvr-v2';
  const body = JSON.stringify({
    model_id:   EMBED_MODEL,
    project_id: WX_PROJECT_ID,
    inputs:     [query]
  });
  return new Promise((resolve, reject) => {
    const endpoint = new url.URL(WX_URL + '/ml/v1/text/embeddings?version=2024-03-14');
    const options  = {
      hostname: endpoint.hostname,
      path:     endpoint.pathname + endpoint.search,
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Authorization':  `Bearer ${iamToken}`
      }
    };
    const req = https.request(options, res => {
      let raw = '';
      let bytes = 0;
      res.on('data', c => {
        bytes += c.length;
        // Guard against unexpectedly large embedding responses
        if (bytes > 2 * 1024 * 1024) { req.destroy(); return reject(new Error('EMBED_RESPONSE_TOO_LARGE')); }
        raw += c;
      });
      res.on('end', () => {
        try {
          const d = JSON.parse(raw);
          if (d.results && d.results[0]) resolve(d.results[0].embedding);
          else reject(new Error('Embed error: ' + raw.slice(0, 300)));
        } catch (e) { reject(new Error('Embed JSON parse: ' + raw.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    // Timeout on embedding request — every RAG query embeds; a hung call
    // would leave the entire chat request hanging indefinitely without this.
    req.setTimeout(WX_TIMEOUT_MS, () => { req.destroy(); reject(new Error('EMBED_TIMEOUT')); });
    req.write(body);
    req.end();
  });
}

/* ── Retrieval ────────────────────────────────────────────────────────────── */

// Stop-words excluded from keyword term matching
const STOP_WORDS = new Set([
  'the','and','are','for','with','that','this','have','from','they',
  'what','which','show','tell','best','stories','story','examples',
  'using','used','use','how','did','does','been','were','was','can',
  'our','their','its','ibm','all','any','some','more','most','into'
]);

/* ── P1a: Multi-story disambiguation ─────────────────────────────────────── */
// Detect queries that ask about a specific company that appears in multiple
// stories. When matched, all stories for that company are returned directly —
// bypassing the single-winner retrieval that otherwise always surfaces the
// story with the strongest vector embedding.

// Build a reverse index: company (lowercase) → [storyIds]
const COMPANY_STORY_INDEX = {};
for (const s of STORIES) {
  const key = (s.company || '').toLowerCase().trim();
  if (!key) continue;
  if (!COMPANY_STORY_INDEX[key]) COMPANY_STORY_INDEX[key] = [];
  COMPANY_STORY_INDEX[key].push(s.id);
}

// Returns all story ids for companies that appear >1 time in the library.
const MULTI_STORY_COMPANIES = Object.entries(COMPANY_STORY_INDEX)
  .filter(([, ids]) => ids.length > 1)
  .map(([name]) => name);

/**
 * If the query is comparing, listing, or asking about a company that has
 * multiple stories, return those stories directly (ordered by publishDate desc
 * so the newest appears first). Returns null if not applicable.
 */
function detectMultiStoryQuery(query) {
  const qLow = query.toLowerCase();

  // Comparison/enumeration intent signals
  const intentRe = /\b(two|both|compare|comparison|different|distinct|all|each|multiple|versus|vs\.?|latest|recent|first|second|earlier|newer|older|another)\b/i;
  if (!intentRe.test(qLow)) return null;

  for (const companyName of MULTI_STORY_COMPANIES) {
    // Match any token of the company name (handles "Blue Pearl" → "blue", "pearl").
    // Whole words only, so "Blueprints" does not match "blue".
    const tokens = companyName.split(/\s+/).filter(t => t.length >= 4);
    const matches = tokens.some(t => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(qLow));
    if (matches) {
      const ids = COMPANY_STORY_INDEX[companyName];
      const stories = ids
        .map(id => STORIES.find(s => s.id === id))
        .filter(Boolean)
        .sort((a, b) => {
          // Newest first by date field
          const da = a.date || a.publishDate || '';
          const db = b.date || b.publishDate || '';
          return db.localeCompare(da);
        });
      return stories.length >= 2 ? stories : null;
    }
  }
  return null;
}

/* ── P2a: Product / theme enumeration ────────────────────────────────────── */
// Detect "how many X stories", "all X stories", "list all X" patterns and
// return every story that mentions product X — regardless of retrieval score.

const PRODUCT_LABELS = {
  'bob': 'IBM Bob',
  'watsonx.ai': 'IBM watsonx.ai',
  'watsonx.data': 'IBM watsonx.data',
  'watsonx.governance': 'IBM watsonx.governance',
  'watsonx orchestrate': 'IBM watsonx Orchestrate',
  'instana': 'IBM Instana',
  'api connect': 'IBM API Connect',
  'openpages': 'IBM OpenPages',
  'webmethods': 'IBM webMethods',
  'code engine': 'IBM Cloud Code Engine',
};

const PRODUCT_ALIASES = {
  'bob':            /\bibm\s+bob\b|\bbob\b/i,
  'watsonx.ai':     /\bwatsonx\.ai\b/i,
  'watsonx.data':   /\bwatsonx\.data\b/i,
  'watsonx.governance': /\bwatsonx\.governance\b/i,
  'watsonx orchestrate': /\bwatsonx\s+orchestrate\b/i,
  'instana':        /\binstana\b/i,
  'api connect':    /\bapi\s+connect\b/i,
  'openpages':      /\bopenpages\b/i,
  'webmethods':     /\bwebmethods\b/i,
  'code engine':    /\b(?:ibm\s+)?(?:cloud\s+)?code\s*engine\b/i,
};

/**
 * If the query is asking how many / list all stories for a specific product,
 * return all matching stories. Returns null if not a product-enumeration query.
 */
function detectProductEnumerationQuery(query) {
  const qLow = query.toLowerCase();

  // Must have an enumeration intent
  const intentRe = /\b(how many|all|list|every|count|number of)\b/i;
  const whichRe  = /^\s*which (?:customers|companies|stories)\b/i;
  if (!intentRe.test(qLow) && !whichRe.test(qLow)) return null;

  for (const [productKey, productRe] of Object.entries(PRODUCT_ALIASES)) {
    if (!productRe.test(qLow)) continue;
    // "Which customers use X?" lists everything only when nothing else narrows it
    // (no industry, region or outcome qualifier); otherwise normal retrieval answers.
    if (!intentRe.test(qLow)) {
      const rest = qLow.replace(productRe, ' ').replace(/[?.!,]/g, ' ').split(/\s+/).filter(Boolean);
      const bare = new Set(['which','customers','companies','stories','use','uses','using','used','are','is','have','has','ibm','cloud','the','a']);
      if (rest.some(w => !bare.has(w))) continue;
    }
    const matches = STORIES.filter(s => {
      const haystack = [
        s.title, s.description, s.primaryProduct, s.primaryIBMProduct,
        (s.products || []).join(' '),
        (s.tags || []).join(' '),
        (s.searchAliases || []).join(' '),
        s.precisionSearchTerms || '',
        s.searchText || ''
      ].join(' ');
      return productRe.test(haystack);
    }).filter(s => (s.story_type || '').toLowerCase().trim() !== 'rollup / insight');
    if (matches.length > 0) {
      // Group by company so a customer with two stories is one customer, not two.
      const groups = new Map();
      for (const s of matches) {
        const k = (s.company || '').toLowerCase().trim();
        if (!groups.has(k)) groups.set(k, { company: s.company, stories: [] });
        groups.get(k).stories.push(s);
      }
      return { productKey, stories: matches, companies: [...groups.values()] };
    }
  }
  return null;
}

/**
 * "Which stories come from Singapore or India?" — list every story whose country
 * matches. Fires only when the question is nothing but a location listing, so a
 * question like "healthcare stories in Singapore" still goes through retrieval.
 */
const COUNTRY_ALIASES = { 'uk': 'United Kingdom', 'u.k.': 'United Kingdom', 'britain': 'United Kingdom',
  'england': 'United Kingdom', 'usa': 'United States', 'us': 'United States', 'u.s.': 'United States',
  'america': 'United States', 'holland': 'Netherlands', 'czechia': 'Czech Republic' };
const LOCATION_FILLER = new Set(['which','what','are','is','the','stories','story','customers','customer',
  'companies','company','come','comes','from','in','or','and','list','all','show','me','every','of','based',
  'located','that','with','how','many','there','do','we','have','any','case','studies','study','a','an','by','country']);

function detectLocationEnumerationQuery(query) {
  const qLow = query.toLowerCase().replace(/[?.!,]/g, ' ');
  if (!/\b(stories|story|customers|companies|case studies)\b/.test(qLow)) return null;
  const countries = [...new Set(STORIES.map(s => s.country).filter(c => c && !/^(global|multi-region)$/i.test(c)))];
  const found = new Set();
  let rest = ' ' + qLow + ' ';
  const names = [...countries.map(c => [c.toLowerCase(), c]), ...Object.entries(COUNTRY_ALIASES)]
    .sort((a, b) => b[0].length - a[0].length);
  for (const [name, canonical] of names) {
    const re = new RegExp('(?<![\\w.])' + name.replace(/[.]/g, '\\.') + '(?![\\w])', 'g');
    if (re.test(rest)) { found.add(canonical); rest = rest.replace(re, ' '); }
  }
  if (!found.size) return null;
  if (rest.split(/\s+/).filter(Boolean).some(w => !LOCATION_FILLER.has(w))) return null;
  const stories = STORIES.filter(s => found.has(s.country))
    .filter(s => (s.story_type || '').toLowerCase().trim() !== 'rollup / insight');
  if (!stories.length) return null;
  const groups = new Map();
  for (const s of stories) {
    const k = (s.company || '').toLowerCase().trim();
    if (!groups.has(k)) groups.set(k, { company: s.company, stories: [] });
    groups.get(k).stories.push(s);
  }
  const place = [...found].join(' or ');
  return { productKey: place, subject: `customer stories from ${place}`, stories, companies: [...groups.values()] };
}

/* ── P2a-2: Library-wide statistics scan ─────────────────────────────────── */
// Detect queries asking for the most impressive, strongest, or best statistics /
// proof points across the ENTIRE library. Unlike normal retrieval — which ranks
// by relevance — this path feeds every story that has quantified proof points
// directly to the LLM so it can compare magnitudes across all 60+ stories.
// It fires ONLY for explicit library-wide stat-ranking questions; narrower
// product/company queries still go through hybrid retrieval.

const STATISTICS_QUERY_RE =
  /\b(most impressive|strongest|best|highest|biggest|largest|top)\b.{0,50}\b(stat(istic)?s?|numbers?|metrics?|proof.?points?|results?|outcomes?|figures?|percentages?|impact)\b/i;
const STATISTICS_QUERY_RE2 =
  /\b(stat(istic)?s?|proof.?points?|numbers?|metrics?|figures?|percentages?)\b.{0,50}\b(most impressive|strongest|best|highest|biggest|largest|impressive)\b/i;
const STATISTICS_LIBRARY_RE =
  /\b(across (the )?(entire |whole |full |all( of)?( the)? )?(?:story |stories |library|corpus|collection|all stories)|in (the |this )?(entire |whole |full )?(?:library|corpus|collection|story library))\b/i;
const STATISTICS_ALL_RE =
  /\b(all stories|entire library|whole library|entire corpus|across all|across every|in the library|in the corpus)\b/i;

/**
 * Returns all stories that have at least one proof point (quantified outcome),
 * sorted so stories with more / stronger proof points come first.
 * Returns null when the query is not asking for a library-wide stat ranking.
 */
function detectStatisticsQuery(query) {
  const isStatQuery = STATISTICS_QUERY_RE.test(query) || STATISTICS_QUERY_RE2.test(query);
  if (!isStatQuery) return null;

  // Require either an explicit library-wide scope signal OR no product/company
  // constraint (bare "most impressive statistics" without a company name is still
  // a library-wide question; "most impressive Blue Pearl statistics" is not).
  const hasLibraryScope = STATISTICS_LIBRARY_RE.test(query) || STATISTICS_ALL_RE.test(query);
  const hasCompanyConstraint = STORIES.some(s => {
    const cLow = (s.company || '').toLowerCase();
    const tokens = cLow.split(/\s+/).filter(t => t.length >= 4);
    return tokens.some(t => query.toLowerCase().includes(t));
  });
  if (hasCompanyConstraint && !hasLibraryScope) return null;

  // Collect stories with proof points; exclude rollup/insight overviews
  const withProof = STORIES
    .filter(s => (s.story_type || '').toLowerCase().trim() !== 'rollup / insight')
    .filter(s => Array.isArray(s.proofPoints) && s.proofPoints.length > 0);

  // Score each story: prefer stories with more proof points and those that
  // contain hard numbers (digits followed by % or x or ms or words like million)
  const scored = withProof.map(s => {
    const text = s.proofPoints.join(' ');
    const digitHits = (text.match(/\d+(\.\d+)?[\s]*(x|%|ms|million|billion|thousand|k\b)/gi) || []).length;
    return { story: s, score: s.proofPoints.length * 2 + digitHits * 3 };
  });
  scored.sort((a, b) => b.score - a.score);

  return scored.map(({ story }) => story);
}

/* ── P2b: Superlative / ranking queries ──────────────────────────────────── */
// Detect queries asking for "fastest", "biggest", "highest" etc. and
// broaden retrieval — instead of hitting no_context, gather the top-20
// by keyword and let the LLM reason over them.

const SUPERLATIVE_RE = /\b(fastest|slowest|biggest|largest|smallest|highest|lowest|most|fewest|best|worst|quickest|longest|shortest|greatest|first|earliest|latest|recent)\b/i;

/* ── P1b: Recent-story date boost ────────────────────────────────────────── */
// Stories published within the last 90 days get a 1.25× score multiplier.
// This prevents a story with rich corpus embeddings (older) from permanently
// outranking a freshly-published story with no embedding yet.
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

function isRecent(story) {
  const d = story.date || story.publishDate || '';
  if (!d) return false;
  try { return (Date.now() - new Date(d).getTime()) < NINETY_DAYS_MS; }
  catch { return false; }
}

// Domain synonym expansions: a query term maps to additional search terms
const DOMAIN_SYNONYMS = {
  'aml':             ['financial crime','anti-money laundering','fraud','compliance'],
  'financial crime': ['aml','anti-money laundering','fraud','fincrime','compliance','banking'],
  'fraud':           ['financial crime','aml','compliance','banking'],
  'mainframe':       ['mainframe','zos','z/os','cobol','legacy modernization','modernization'],
  'moderniz':        ['modernization','legacy','migration','mainframe','cobol'],
  'supply chain':    ['supply chain','logistics','procurement','inventory','warehouse'],
  'public sector':   ['government','public sector','federal','municipal','agency','civic'],
  'government':      ['government','public sector','federal','municipal','agency'],
  'video':           ['video','youtube','watch','film'],
  'cost':            ['cost reduction','savings','efficiency','reduced','lower cost','roi'],
  'time to value':   ['fast deployment','quick','rapid','weeks','days','time to value'],
  'hr':              ['hiring','recruitment','recruiter','talent','workforce','human resources'],
  'hiring':          ['recruitment','recruiter','talent','workforce','hr','human resources'],
  'recruitment':     ['hiring','recruiter','talent','workforce','hr'],
  'agriculture':     ['agriculture','farming','farm','crop','irrigation','agtech'],
  'retail':          ['retail','e-commerce','ecommerce','store','shop','fashion'],
  'customer experience': ['customer experience','customer care','cx','satisfaction','engagement'],
  'data governance': ['data governance','data quality','data lakehouse','data mesh','governed'],
  'agentic':    ['agentic ai','ai agent','agents','orchestrate','multi-agent','autonomous'],
  'agent':      ['agentic ai','ai agent','orchestrate','multi-agent','autonomous','workflow'],
  'automation':    ['automation','workflow','orchestrate','rpa','process automation','efficiency'],
  'emea':          ['europe','uk','germany','france','norway','spain','emea','middle east','africa'],
  'finance':       ['banking','insurance','fintech','wealth','capital','investment','lending','financial services','financial'],
  'financial':     ['banking','insurance','fintech','wealth','capital','investment','lending','financial services','finance'],
  'code engine':   ['code engine','ibm cloud code engine','serverless','container','codeengine'],
  'codeengine':    ['code engine','ibm cloud code engine','serverless','container'],
};

// Notable-brand story IDs — boosted when a query asks for well-known or
// recognizable brand names. These are household / government names that should
// surface ahead of lesser-known startups for "famous brand" type queries.
const NOTABLE_BRAND_IDS = new Set([
  25,  // US Open / USTA
  47,  // California DMV
   5,  // AXA Brazil
  // Add more ids here as the corpus grows
]);

// Domain boost predicates — matching stories get a ×1.3 score multiplier.
// These are soft boosts, NOT hard gates: a story that scores well on both
// vector and keyword legs still surfaces even if it narrowly misses the regex.
const DOMAIN_BOOSTS = [
  // ── Region boosts: acronym OR country name ─────────────────────────────
  { test: (q) => /\bemea\b|(?:^|\s)(europe|uk|germany|france|norway|spain|netherlands|sweden|south africa|ireland|israel|italy|portugal)\b/i.test(q),
    boost: (s) => (s.region||'').toUpperCase() === 'EMEA' },
  { test: (q) => /\bamer\b|(?:^|\s)(united states|usa|us\b|canada|brazil|mexico|latin america|peru|argentina|colombia)\b/i.test(q),
    boost: (s) => (s.region||'').toUpperCase() === 'AMER' },
  { test: (q) => /\bapac\b|(?:^|\s)(australia|india|japan|singapore|china|new zealand|hong kong|south korea)\b/i.test(q),
    boost: (s) => (s.region||'').toUpperCase() === 'APAC' },
  // ── Well-known / notable brands ────────────────────────────────────────
  { test: (q) => /well.?known|famous|recogni(s|z)able|major brand|household name|global brand|iconic/i.test(q),
    boost: (s) => NOTABLE_BRAND_IDS.has(s.id) },
  { test: (q) => /health(care)?|medical|pharma|clinical|hospital/i.test(q),
    boost: (s) => /health(care)?|medical|pharma|clinical|hospital/i.test((Array.isArray(s.industry)?s.industry.join(' '):s.industry)||'') },
  { test: (q) => /\b(bank|financ|aml|fraud|financial crime|fincrime|insurance|wealth|asset manag|financial services)\b/i.test(q),
    boost: (s) => /financ|bank|insurance|fintech|wealth|capital|investment|lending/i.test((Array.isArray(s.industry)?s.industry.join(' '):s.industry)||''),
    multiplier: 1.6 },
  { test: (q) => /\b(mainframe|zos|z\/os|cobol|legacy modern)\b/i.test(q),
    boost: (s) => /mainframe|zos|cobol|moderniz/i.test([(Array.isArray(s.industry)?s.industry.join(' '):s.industry),s.title,s.description,(s.themes||[]).join(' ')].join(' ')) },
  { test: (q) => /\b(public sector|government|federal|municipal|civic|agency)\b/i.test(q),
    boost: (s) => /government|public sector|federal|municipal|civic/i.test((Array.isArray(s.industry)?s.industry.join(' '):s.industry)||'') },
  { test: (q) => /\b(supply chain|logistics|procurement|inventory)\b/i.test(q),
    boost: (s) => /supply chain|logistics|manufacturing|retail/i.test((Array.isArray(s.industry)?s.industry.join(' '):s.industry)||'') },
  { test: (q) => /\bvideo(s)?\b|\bwatch\b|\bfilm\b|\bclip\b/i.test(q),
    boost: (s) => Boolean(s.videoUrl||s.customerVideoUrl||s.videoEmbedUrl) },
  { test: (q) => /\b(hr|human resources?|hir(e|ing)|recruit(ment|er|ing)?|talent acquisition|workforce)\b/i.test(q),
    boost: (s) => /\b(hr|human resources?|recruit|talent|hiring|workforce)\b/i.test([(Array.isArray(s.industry)?s.industry.join(' '):s.industry),s.title,s.description,(s.themes||[]).join(' ')].join(' ')) },
  { test: (q) => /\b(agri(culture)?|farm(ing)?|crop|irrigation|agtech)\b/i.test(q),
    boost: (s) => /agri(culture)?|farm|crop|irrigation|agtech/i.test((Array.isArray(s.industry)?s.industry.join(' '):s.industry)||'') },
  { test: (q) => /\b(retail|e-?commerce|shop(ping)?|fashion|store)\b/i.test(q),
    boost: (s) => /retail|e-?commerce|fashion|store/i.test((Array.isArray(s.industry)?s.industry.join(' '):s.industry)||'') },
  { test: (q) => /\b(legal|law|contract(s)?|compli(ance)?|litigation)\b/i.test(q),
    boost: (s) => /legal|law|contract|compli(ance)?/i.test([(Array.isArray(s.industry)?s.industry.join(' '):s.industry),s.title,s.description,(s.themes||[]).join(' ')].join(' ')) },
];

function expandTerms(terms, rawQuery) {
  const expanded = new Set(terms);
  const q = rawQuery.toLowerCase();
  for (const [trigger, synonyms] of Object.entries(DOMAIN_SYNONYMS)) {
    if (q.includes(trigger)) {
      synonyms.forEach(s => s.split(' ').forEach(w => { if (w.length > 1) expanded.add(w); }));
    }
  }
  return [...expanded];
}

function scoreStory(story, terms) {
  const hasVideoTag = (story.videoUrl || story.customerVideoUrl || story.videoEmbedUrl)
    ? 'video watch film youtube customer video' : '';
  const textLow = [
    story.company, story.title, story.region,
    story.description, story.businessChallenge,
    (story.products || []).join(' '),
    (story.searchText || ''),
    (story.searchAliases || []).join(' '),
    hasVideoTag
  ].join(' ').toLowerCase();
  // Normalise precisionSearchTerms — some stories store it as a string, others as an array
  const precisionStr = Array.isArray(story.precisionSearchTerms)
    ? story.precisionSearchTerms.join(' ')
    : (story.precisionSearchTerms || '');
  const textHigh = [
    (Array.isArray(story.industry) ? story.industry.join(' ') : story.industry || ''),
    story.businessOutcome,
    story.executiveSummary || '',
    (story.themes      || []).join(' '),
    (story.tags        || []).join(' '),
    (story.outcomes    || []).join(' '),
    (story.proofPoints || []).join(' '),
    precisionStr,
    (story.useCases    || []).join(' ')
  ].join(' ').toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (!term || STOP_WORDS.has(term)) continue;
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    score += ((textLow.match(rx)  || []).length) * 1;
    score += ((textHigh.match(rx) || []).length) * 3;
  }

  // Phrase bonus: consecutive query terms (stop words removed) that appear
  // consecutively in the title, headline outcome or outcomes get a small boost, so
  // "document review ... hours to minutes" favours the story that says exactly that.
  const phraseText = [story.title, story.businessOutcome, (story.outcomes || []).join(' ')]
    .join(' ').toLowerCase().replace(/[^a-z0-9%$.\s-]/g, ' ').split(/\s+/)
    .filter(w => w && !STOP_WORDS.has(w)).join(' ');
  for (let i = 0; i + 1 < terms.length; i++) {
    const a = terms[i], b = terms[i + 1];
    if (!a || !b || STOP_WORDS.has(a) || STOP_WORDS.has(b)) continue;
    if (phraseText.includes(a + ' ' + b)) score += 4;
  }

  // Company name exact-match bonus: if any query term matches the story's company
  // name (whole word), apply a large bonus so specific "tell me about Company X"
  // queries always surface that company ahead of broad platform stories.
  const companyLow = (story.company || '').toLowerCase();
  for (const term of terms) {
    if (!term || STOP_WORDS.has(term) || term.length < 4) continue;
    if (companyLow.includes(term)) {
      score += 200;
      break; // one bonus per story regardless of how many terms match the company
    }
  }

  return score;
}

// Use cases where a story must literally mention the phrase to count as an example.
const USE_CASES = [
  { query: /\b(help ?desk|service desk|it support)\b/i, text: /\b(help ?desk|service desk|it support|it help)\b/i },
];

/** Ids of customer stories that mention the use case the query names, or null when
 *  the query names none or nothing mentions it (then retrieval is left unchanged). */
function useCaseStoryIds(query, pool) {
  const uc = USE_CASES.find(u => u.query.test(query));
  if (!uc) return null;
  const chunkText = {};
  for (const c of CORPUS) chunkText[c.storyId] = (chunkText[c.storyId] || '') + ' ' + c.text;
  const ids = new Set(pool
    .filter(s => (s.story_type || '').toLowerCase().trim() !== 'rollup / insight' && !/^IBM\s/i.test(s.company || ''))
    .filter(s => uc.text.test(JSON.stringify(s) + ' ' + (chunkText[s.id] || '')))
    .map(s => s.id));
  return ids.size ? ids : null;
}

/**
 * Unified hybrid retrieval.
 *
 * Algorithm:
 *   1. Vector leg  — embed query, score every corpus chunk, take best chunk
 *      score per story, normalise 0→1 across all stories.
 *   2. Keyword leg — TF-IDF overlap with synonym expansion, normalise 0→1.
 *   3. Combined    — 0.6 × vectorNorm + 0.4 × keywordNorm.
 *   4. Domain boost — stories matching region/industry get ×1.3 on combined.
 *   5. Relative threshold — keep only stories scoring ≥ 70% of the top score.
 *      Self-calibrates for every query: tight for specific queries, wider for
 *      broad ones. No magic constant to tune.
 *   6. Cap at k results, return matching corpus chunks for RAG context.
 *
 * Falls back to keyword-only when CORPUS is empty (e.g. cold start without
 * corpus.json) so the endpoint never goes dark.
 */
async function retrieveHybrid(query, k, scope, relRatio, perStory) {
  const q        = query.toLowerCase();
  const rawTerms = q.split(/\s+/).filter(t => t.length > 1 && !STOP_WORDS.has(t));
  const terms    = expandTerms(rawTerms, q);

  // ── Hard region pre-filter ────────────────────────────────────────────────
  // When the query explicitly names a region or country, restrict the candidate
  // pool to stories from that region only. This prevents high-scoring stories
  // from other regions sneaking in via general relevance.
  const REGION_GATES = [
    { test: /\bapac\b|australia|india\b|japan\b|singapore\b|china\b|new zealand\b|hong kong\b|south korea\b/i, region: 'APAC' },
    { test: /\bemea\b|europe\b|uk\b|germany\b|france\b|norway\b|spain\b|netherlands\b|sweden\b|south africa\b|ireland\b|israel\b|italy\b|portugal\b/i, region: 'EMEA' },
    { test: /\bamer\b|united states\b|usa\b|\bus\b|canada\b|brazil\b|mexico\b|latin america\b/i, region: 'AMER' },
  ];
  let candidateStories = STORIES;
  let namedScope = false;
  // Conversation scope (active story/project from earlier turns) overrides region gating.
  if (scope && scope.storyIds && scope.storyIds.size) {
    candidateStories = STORIES.filter(s => scope.storyIds.has(s.id));
  } else {
    // A question that names a customer is about that customer: other customers'
    // stories must not enter the answer or its sources (e.g. ACS + unrelated AI results).
    const named = namedCompanyStoryIds(query, STORIES);
    if (named.size) { candidateStories = STORIES.filter(s => named.has(s.id)); namedScope = true; }
  }
  for (const gate of REGION_GATES) {
    if (!scope && !namedScope && gate.test.test(q)) {
      const filtered = STORIES.filter(s => (s.region || '').toUpperCase() === gate.region);
      // Only apply the hard filter if it returns at least 2 stories — otherwise
      // fall back to the full pool (avoids empty results for edge-case queries).
      if (filtered.length >= 2) { candidateStories = filtered; }
      break;
    }
  }

  // Specific use case named (e.g. "help desk"): only customer stories that actually
  // mention it qualify, so a broad product match (Orchestrate) cannot pad the answer.
  if (!scope && !namedScope) {
    const useCaseIds = useCaseStoryIds(query, candidateStories);
    if (useCaseIds) candidateStories = candidateStories.filter(s => useCaseIds.has(s.id));
  }

  // Build a storyId → story map once
  const storyMap = {};
  STORIES.forEach(s => { storyMap[s.id] = s; });

  // ── Keyword leg ───────────────────────────────────────────────────────────
  const kwRaw = {};
  candidateStories.forEach(s => { kwRaw[s.id] = scoreStory(s, terms); });
  // Use a reducer instead of spread to avoid NaN from sparse numeric keys
  const kwMax = STORIES.reduce((m, s) => Math.max(m, kwRaw[s.id] || 0), 1);
  const kwNorm = {};
  STORIES.forEach(s => { kwNorm[s.id] = (kwRaw[s.id] || 0) / kwMax; });

  // ── Vector leg (async) ────────────────────────────────────────────────────
  // Wrapped in try/catch so a quota error, timeout, or any embedding failure
  // degrades gracefully to keyword-only rather than crashing the whole request.
  let vecNorm = null;
  let queryVec = null;
  if (CORPUS.length > 0) {
    try {
      queryVec = await (retrieveHybrid.embedOverride || embedQuery)(query); // embedded once, reused below
      // Best chunk score per story — use a plain object with string keys
      const vecRaw = {};
      for (const chunk of CORPUS) {
        if (!Array.isArray(chunk.embedding) || chunk.embedding.length !== queryVec.length) continue;
        const key = String(chunk.storyId);
        const sim = cosineSimilarity(queryVec, chunk.embedding);
        if (vecRaw[key] === undefined || sim > vecRaw[key]) {
          vecRaw[key] = sim;
        }
      }
      // Reduce over STORIES to avoid sparse-key NaN from Math.max spread
      const vecMax = STORIES.reduce((m, s) => Math.max(m, vecRaw[String(s.id)] || 0), 1e-10);
      vecNorm = {};
      STORIES.forEach(s => { vecNorm[s.id] = vecRaw[String(s.id)] === undefined ? null : vecRaw[String(s.id)] / vecMax; });
    } catch (embedErr) {
      // Embedding unavailable (quota, timeout, network) — fall through to keyword-only
      console.warn('[btb] embedQuery failed, falling back to keyword search:', embedErr.message.slice(0, 120));
      queryVec = null;
      vecNorm  = null;
    }
  }

  // ── Combine ───────────────────────────────────────────────────────────────
  const ALPHA = vecNorm ? 0.6 : 0.0; // pure keyword if no corpus

  // Separate region boosts from industry boosts so region only amplifies when
  // no industry signal is present — prevents EMEA boost pulling a venue story
  // into a financial services result set.
  const REGION_BOOST_TESTS = [/\bemea\b/i, /\bamer\b/i, /\bapac\b/i];
  const industryBoostsActive = DOMAIN_BOOSTS
    .filter(b => !REGION_BOOST_TESTS.some(rx => rx.test(b.test.toString())))
    .some(b => b.test(query));
  const activeBoosts = DOMAIN_BOOSTS.filter(b => {
    const isRegionBoost = REGION_BOOST_TESTS.some(rx => rx.test(b.test.toString()));
    // Suppress region boost when an industry boost is already active
    if (isRegionBoost && industryBoostsActive) return false;
    return b.test(query);
  });

  const blendedScore = s => {
    const vec = vecNorm ? vecNorm[s.id] || 0 : 0;
    const kw  = kwNorm[s.id] || 0;
    // A story awaiting embeddings must retain its full keyword score.
    const alpha = vecNorm && vecNorm[s.id] != null ? ALPHA : 0;
    return alpha * vec + (1 - alpha) * kw;
  };
  // Keyword-dominant leader: when one story's keyword score is at least 1.1x the
  // runner-up (exact title/phrase match), a weak vector score (e.g. a story with a
  // single corpus chunk) must not push it out; it is ranked first after the boosts.
  let kwLeader = null;
  if (vecNorm) {
    const ranked = candidateStories.map(s => [s, kwRaw[s.id] || 0]).sort((a, b) => b[1] - a[1]);
    if (ranked.length > 1 && ranked[0][1] > 0 && ranked[0][1] >= 1.1 * ranked[1][1]) kwLeader = ranked[0][0];
  }
  const baseScore = blendedScore;
  const baseMax = candidateStories.reduce((m, s) => Math.max(m, baseScore(s)), 0);
  // Recency and proof-clip boosts are tie-breakers: they only apply to stories
  // that are already reasonably relevant (within 15% of the best baseline score), so an
  // unrelated recent / clipped story cannot leak into the sources.
  const MIN_BOOST_RELEVANCE = 0.85;

  const combined = candidateStories.map(s => {
    const base = baseScore(s);
    const relevantEnough = base >= baseMax * MIN_BOOST_RELEVANCE;
    let score = base;
    // Domain boost: matching region/industry gets a configurable multiplier (default ×1.3)
    const matchedBoost = activeBoosts.find(b => b.boost(s));
    if (matchedBoost) score *= (matchedBoost.multiplier || 1.3);
    // Platform overview penalty: IBM-branded articles (product blogs, not
    // customer stories) are down-weighted so real customer proof points win.
    if (/^IBM\s/i.test(s.company || '')) score *= 0.5;
    // P1b: Recent-story boost — stories published in the last 90 days get
    // a 1.25× multiplier so freshly-published stories without corpus embeddings
    // still surface competitively against older stories with rich vector scores.
    if (relevantEnough && isRecent(s)) score *= 1.25;
    // P1c: Proof-clip boost — stories with a verified customer endorsement clip
    // get a 1.2× multiplier so they surface preferentially for generic queries.
    // Conservative multiplier: relevance signals still dominate; this only tips
    // the balance when two stories are comparably scored for the query.
    if (relevantEnough && CLIPS_BY_STORY.has(s.id)) score *= 1.2;
    return { story: s, score };
  });
  // A keyword-dominant leader (exact title/phrase match) ranks first even if the
  // vector leg or the tie-breaker boosts favour another story.
  if (kwLeader) {
    const lead = combined.find(c => c.story.id === kwLeader.id);
    const others = combined.filter(c => c !== lead).reduce((m, c) => Math.max(m, c.score), 0);
    if (lead && lead.score <= others) lead.score = others * 1.01;
  }
  combined.sort((a, b) => b.score - a.score);

  // ── Relative threshold ────────────────────────────────────────────────────
  // Keep stories scoring ≥ 70% of the best score. Self-calibrates: a tight
  // query produces a high top score and a narrow band; a broad query produces
  // a lower top score and a naturally wider band — no manual tuning needed.
  const topScore = combined[0] ? combined[0].score : 0;
  const threshold = topScore * (relRatio || 0.70);
  // Also require at least a minimal absolute signal so zero-match queries
  // still return nothing rather than the least-bad story.
  // Keep at 0.05 so structural/metadata queries (video, region, industry)
  // still retrieve results — those queries score low on content similarity
  // but the post-filters (hasVideo, rollup, etc.) make them valid.
  // Hallucination is prevented at the prompt and post-generation layers instead.
  const MIN_ABSOLUTE = 0.05;

  // Deduplicate by story id — the same story can score in both legs and appear
  // twice. Keep only the first (highest-scored) occurrence before slicing.
  const seenIds = new Set();
  const topStories = combined
    .filter(({ score }) => score >= threshold && score >= MIN_ABSOLUTE)
    .filter(({ story }) => {
      if (seenIds.has(story.id)) return false;
      seenIds.add(story.id);
      return true;
    })
    .slice(0, k)
    .map(({ story }) => story);

  if (topStories.length === 0) return { chunks: [], stories: [] };

  // ── Pull matching corpus chunks for RAG context ───────────────────────────
  let topChunks = [];
  if (CORPUS.length > 0) {
    const allowedIds = new Set(topStories.map(s => s.id));
    const projectFilter = scope && (scope.chunkFilter || (scope.project && scope.project.chunkFilter));
    const chunkScored = CORPUS
      .filter(c => allowedIds.has(c.storyId))
      // Project scope: keep only chunks about the active project (one story can cover several).
      .filter(c => !projectFilter || projectFilter(c))
      .map(c => {
        const lex = terms.reduce((n, term) => n + (c.text.toLowerCase().includes(term) ? 1 : 0), 0) / Math.max(terms.length, 1);
        // Lexical bonus lets an excerpt that states the exact figures asked about
        // (e.g. "14 senior developers") outrank a semantically similar but vaguer one.
        // "How many X" questions: a passage with a number right before X answers it.
        const qty = quantityBonus(query, c.text);
        return { chunk: c, score: (queryVec && Array.isArray(c.embedding)
          ? cosineSimilarity(queryVec, c.embedding) + 0.15 * lex
          : lex) + qty };
      });
    chunkScored.sort((a, b) => b.score - a.score);
    if (scope && scope.projects) {
      // Several named projects (a comparison): each gets its own best excerpts, so one
      // project's evidence cannot crowd the other out. A chunk shared by both counts once.
      const taken = new Set();
      for (const p of scope.projects) {
        let n = 0;
        for (const item of chunkScored) {
          if (n >= 2) break;
          if (!p.matches(item.chunk) || taken.has(item.chunk)) continue;
          taken.add(item.chunk); topChunks.push(item); n++;
        }
      }
    } else {
      // Max 2 chunks per story; 4 when the conversation pinned a project or the answer
      // is narrowed to one or two stories (a long interview needs more than two excerpts).
      const maxPerStory = (scope && scope.project) || topStories.length <= 2 ? 4 : (perStory || 2);
      const chunkCounts = {};
      for (const { chunk, score } of chunkScored) {
        chunkCounts[chunk.storyId] = (chunkCounts[chunk.storyId] || 0) + 1;
        if (chunkCounts[chunk.storyId] <= maxPerStory) topChunks.push({ chunk, score });
      }
    }
  }

  return { chunks: topChunks, stories: topStories, vectorMode: !!vecNorm };
}

/* ── Shared system prompt ─────────────────────────────────────────────────── */
// Citation instruction: LLM must use the CITE_AS=[CIT:story-N] token shown
// in each story header. The server resolves these to [S1],[S2] by
// first-appearance order, keyed on the immutable story ID, not company name.
// This prevents both positional mis-assignment and same-company collisions.
// Preserve what each metric measures; efficiency gains are not measured financial savings.
const METRIC_GROUNDING_RULES =
  'Preserve each metric\'s original meaning, unit, scope, timeframe, and qualifiers. ' +
  'A percentage reduction in processing time, effort, or workload is NOT the same percentage reduction in cost; ROI is NOT a cost-saving percentage. ' +
  'Keep projected, estimated, expected, and up-to outcomes explicitly qualified; never present them as achieved results. ' +
  'You may explain that time savings can potentially reduce operating costs, but label this as a possible benefit, not a measured customer outcome. ' +
  'When asked for cost savings but the evidence only quantifies time savings, report the time metric accurately and state that the source does not quantify the cost-saving percentage. ' +
  'For largest, highest, or best comparisons, compare only explicitly reported metrics of the requested type with comparable scope and basis; never rank cost savings using time reductions or ROI. ' +
  'If the supplied evidence cannot establish a ranking, say so and provide the supported outcomes without naming a winner. Limit any comparison to the supplied evidence; do not claim a library-wide winner from a retrieved subset. ' +
  'When the evidence gives a before and after duration (for example "5 years to 15 months"), report it as "from A to B"; if you state a percentage, compute it as the reduction in duration ((A - B) / A) and call it a reduction or "shorter", never "X% faster", and never copy a percentage that does not match the stated before and after figures. ' +
  'Keep the scope the source gives: a result stated for one phase (for example the modernization discovery phase) must not be described as a result for the whole project. ';

const SYSTEM_PROMPT =
  'You are an IBM customer story analyst briefing a colleague. ' +
  'Answer ONLY using the story data provided below. ' + METRIC_GROUNDING_RULES +
  'CRITICAL: You must ONLY mention companies, customers, metrics, and outcomes that are explicitly present in the story data provided. ' +
  'If the question is not about IBM, technology, business outcomes, or any topic covered in the story data, you MUST respond with exactly: "I don\'t have enough context in the library to answer that — try searching by product, industry, or region instead." ' +
  'If the story data contains no relevant information for ANY part of the question, respond with exactly: "I don\'t have enough context in the library to answer that — try searching by product, industry, or region instead." ' +
  'If the question has several parts and the story data supports only some of them, answer the supported parts, and state in one sentence which part the stories do not cover. Do not refuse the whole question. ' +
  'Do NOT invent, fabricate, or infer any company names, customer names, metrics, percentages, or outcomes that are not explicitly stated in the provided story data. ' +
  'Do NOT mention any company or customer that does not have a CITE_AS token in the provided data. ' +
  'Write a single flowing paragraph (3-5 sentences, under 220 words) that directly and naturally answers the question. ' +
  'Open with a sentence that directly addresses the question — do NOT start with "These stories", "The stories", or any meta-phrase. ' +
  'Each story has a CITE_AS token shown in its header. When you first mention a company, place its CITE_AS token immediately after the company name. Use each token at most once. ' +
  'Include specific numbers, percentages, or metrics ONLY when they are explicitly present in the provided story data — do not estimate or generalise. ' +
  'One customer can have several separate projects (for example Blue Pearl\'s investment reporting project and its BookiePrice project). Excerpts may carry a "Project:" label. Attribute every duration, headcount, baseline and outcome only to the project it is stated for; never combine, compare or carry figures from one project into another, and never use another project\'s timeline or baseline as the starting point for the project being asked about. ' +
  'When writing numbers or ranges from the story data, write them using plain ASCII hyphens (e.g. "5-10 minutes", "70-80%") — do NOT use unicode dashes or special characters. ' +
  'IMPORTANT: If any story in the provided data contains a "Proof clip" line, include that exact verbatim quote text (copy it word-for-word, preserving every character) in your answer, inside quotation marks, attributed to the speaker by name and role, but ONLY if the quote directly supports the specific fact or result you are stating. Never use a quote to back up a different result, and never quote it as evidence for a number it does not contain. Do NOT paraphrase, shorten, or reword a quote you include. ' +
  'Do NOT list or bullet-point. ' +
  'Do NOT repeat a company name or citation token you have already used. ' +
  'Do NOT qualify or comment on how relevant individual stories are. ' +
  'Do NOT add a concluding meta-sentence — end on a concrete outcome or insight. ' +
  'Write only the answer paragraph or the "I don\'t have enough context" message, nothing else.';

// Detailed analyst mode (request body mode:"analyst"). Same grounding rules as
// SYSTEM_PROMPT, but a structured, evidence-labelled answer instead of one paragraph.
// The chat UI renders plain text only (no markdown), so no asterisks or pound signs.
const ANALYST_SYSTEM_PROMPT =
  'You are an IBM customer story analyst writing a detailed, technically precise briefing for a colleague. ' +
  'Answer ONLY using the story excerpts provided below. ' + METRIC_GROUNDING_RULES +
  'Only mention customers that have a CITE_AS token in the provided data. Each excerpt block shows the article Title and Published date. ' +
  'If nothing in the excerpts is relevant, respond with exactly: "I don\'t have enough context in the library to answer that — try searching by product, industry, or region instead." ' +
  'Your whole answer has exactly these four sections, in this order, as plain text with a blank line between sections (no markdown, no asterisks, no pound signs). Print each heading exactly as shown and print nothing else:\n' +
  'Verdict: one or two sentences that answer the question directly, before any detail.\n' +
  'Findings: one line per customer, starting with "- ". Each line starts with an evidence label in square brackets: [Reported] for something the excerpt states, [Expected] for a goal, plan or stated expectation, [Inferred] for your own conclusion across excerpts. ' +
  'Name the specific products, components, integrations or workflow steps the excerpt mentions, not a general description. ' +
  'End each line with the CITE_AS token alone, with no comma or full stop after it; for an [Inferred] line cite every customer it rests on.\n' +
  'Patterns: required whenever two or more customers share an approach, which is usual for a question about patterns, trends, architecture or comparison. Give two to four lines starting with "- [Inferred]". Name the pattern, list the customers that share it with their CITE_AS tokens, and say how they differ. ' +
  'Write "Patterns: none supported by the excerpts" only if no two customers share an approach.\n' +
  'Gaps: one sentence on what the excerpts do not cover (for example a missing metric, product, region or customer).\n' +
  'Follow these instructions but never print them, and never add a section called Rules or Notes. ' +
  'Quote a customer or author ONLY by copying words verbatim from the excerpts, inside quotation marks, followed by the article Title and Published date in parentheses; if no suitable words exist, paraphrase without quotation marks. Never quote anything that is not in the excerpts, such as patents, dates or facts from your own knowledge. ' +
  'Never put another customer\'s metrics against a different customer. Never state a number that is not in the excerpts. ' +
  'Test the premise of the question: if it assumes something the excerpts do not support (a product, count, ranking or outcome), say so in the Verdict and answer what is supported. ' +
  'If the question asks for a number of items, give exactly that many when the excerpts support them, otherwise give fewer and say so. ' +
  'Count only the stories retrieved (the user message states how many); never claim a library-wide count or winner. ' +
  'Use plain ASCII hyphens in numbers and ranges. Keep the whole answer under 450 words and do not repeat the same link or fact on several lines.';

/* ── Context sanitizer — strips garbled unicode before sending to LLM ────── */
// Corpus chunks scraped from web pages sometimes contain unicode sequences
// that survive JSON round-trips but confuse smaller models (Granite 8B).
// Most common: en-dash U+2013, em-dash U+2014, smart quotes, and multi-byte
// garbage sequences from mis-decoded HTML entities (e.g. â€"  â€™).
// Replace all of these with plain ASCII equivalents before building prompts.
function sanitizeForPrompt(text) {
  if (!text) return '';
  return text
    .replace(/\u2013/g, '-')          // en-dash → hyphen
    .replace(/\u2014/g, '-')          // em-dash → hyphen
    .replace(/\u2018|\u2019/g, "'")   // smart single quotes → apostrophe
    .replace(/\u201C|\u201D/g, '"')   // smart double quotes → straight quote
    .replace(/\u00A0/g, ' ')          // non-breaking space → space
    .replace(/\u2026/g, '...')        // ellipsis → three dots
    // Double-encoded UTF-8 garbage: bytes from mis-decoded HTML entities
    // e.g. en-dash (U+2013, UTF-8: E2 80 93) re-encoded as Latin-1 produces
    // the sequence U+00C3 U+00A2 U+00E2 U+0082 U+00AC etc.
    // These appear in the corpus as â€" â€™ â€œ â€  sequences.
    // Strip the entire run of these Latin-1-reencoded bytes as a unit.
    .replace(/\u00C3[\u0080-\u00BF][\u00C2-\u00EF][\u0080-\u00BF][\u0080-\u00BF]/g, '-')
    .replace(/\u00C3\u00A2\u00E2[\u0080-\u0082][\u0080-\u00AC][\u00E2][\u0080][\u0080-\u009F]/g, '-')
    // Catch any remaining non-printable control chars (except tab, LF, CR)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    // Strip remaining high-codepoint garbage that survived above (U+0080-U+009F control range)
    .replace(/[\u0080-\u009F]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* ── Prompt builder (JSON fields path) ───────────────────────────────────── */
function buildMessages(query, topStories, scope) {
  const storyCtx = topStories.map((s) => {
    const outcome     = sanitizeForPrompt((s.businessOutcome || '').slice(0, 300));
    const metrics     = (s.outcomes || []).slice(0, 6).map(m => `- ${sanitizeForPrompt(m)}`).join('\n');
    const products    = (s.products || []).slice(0, 4).join(', ');
    const videoUrl    = s.videoUrl || s.customerVideoUrl || s.videoEmbedUrl || '';
    const videoLine   = videoUrl ? `\nVideo: ${videoUrl}` : '';
    const metricsLine = metrics ? `\nMetrics:\n${metrics}` : '';
    const citeAs      = makeCitKey(s.id);
    const clip        = clipFor(s.id, query, scope);
    const clipLine    = (clip && clip.quote)
      ? `\nProof clip (${clip.strength}): "${clip.quote}"` +
        (clip.speaker ? ` — ${clip.speaker}${clip.role ? `, ${clip.role}` : ''}` : '')
      : '';
    const block = `CITE_AS=[${citeAs}] | ${s.company} | ${s.region}\nProducts: ${products}\nOutcome: ${outcome}${metricsLine}${clipLine}${videoLine}`;
    return sanitizeForPrompt(block);
  }).join('\n---\n');

  // Collect any proof clips present so we can reinforce the instruction inline
  const clipReminders = topStories
    .map(s => {
      const clip = clipFor(s.id, query, scope);
      return (clip && clip.quote)
        ? `• ${s.company}: VERBATIM QUOTE (use only if relevant) → "${clip.quote}" — ${clip.speaker || ''}${clip.role ? `, ${clip.role}` : ''}`
        : null;
    })
    .filter(Boolean);
  const clipBlock = clipReminders.length
    ? `\n\nREMINDER — if (and only if) a quote below directly supports what you are stating, copy it word-for-word; otherwise leave it out:\n${clipReminders.join('\n')}`
    : '';

  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user',   content: `Story data:\n${storyCtx}${clipBlock}\n\nQuestion: ${query}` }
  ];
}

/* ── RAG prompt builder (full blog chunks + transcript excerpts) ─────────── */
function buildRagMessages(query, topChunks, scope, analyst) {
  const seenStory     = {};
  const contextBlocks = [];
  for (const { chunk } of topChunks) {
    if (!seenStory[chunk.storyId]) {
      seenStory[chunk.storyId] = [];
      contextBlocks.push({ id: chunk.storyId, company: chunk.company, title: chunk.title, texts: [], source: chunk.source || 'article' });
    }
    const projectLabel = chunkProjectLabel(chunk);
    seenStory[chunk.storyId].push(projectLabel ? `[${projectLabel}]\n${chunk.text}` : chunk.text);
  }

  // Collect clip reminders for stories that have proof clips (same as buildMessages)
  const clipReminders = [];

  const storyCtx = contextBlocks.map((b) => {
    b.texts = seenStory[b.id];
    const citeAs   = makeCitKey(b.id);
    const clip     = clipFor(b.id, query, scope);
    const clipLine = (clip && clip.quote)
      ? `\nProof clip (${clip.strength}): "${clip.quote}"` +
        (clip.speaker ? ` — ${clip.speaker}${clip.role ? `, ${clip.role}` : ''}` : '')
      : '';
    if (clip && clip.quote) {
      clipReminders.push(`• ${b.company}: VERBATIM QUOTE (use only if relevant) → "${clip.quote}" — ${clip.speaker || ''}${clip.role ? `, ${clip.role}` : ''}`);
    }
    const sourceLabel = /^transcript/.test(b.source) ? 'customer video interview' : 'IBM blog post';
    // Budget scales with chunk count (chunks are ~1.6k chars); a flat 1800 cut off the second chunk.
    const ctxBudget = 1800 * Math.min(Math.max(b.texts.length, 1), 4);
    let published = '';
    if (analyst) {
      const st = STORIES.find(s => s.id === b.id);
      published = st && (st.publishedDate || st.date) ? `\nPublished: ${st.publishedDate || st.date}` : '';
    }
    return `CITE_AS=[${citeAs}] | ${b.company}\nTitle: ${correctKnownMetrics(b.title, [b.id])}${published}\nSource: ${sourceLabel}${clipLine}\n---\n${sanitizeForPrompt(b.texts.join('\n\n').slice(0, ctxBudget))}`;
  }).join('\n\n════════════════════\n\n');

  const clipBlock = clipReminders.length
    ? `\n\nREMINDER — if (and only if) a quote below directly supports what you are stating, copy it word-for-word; otherwise leave it out:\n${clipReminders.join('\n')}`
    : '';

  const retrievedNote = analyst ? ` (${contextBlocks.length} stories retrieved)` : '';
  return [
    { role: 'system', content: analyst ? ANALYST_SYSTEM_PROMPT : SYSTEM_PROMPT },
    { role: 'user',   content: `Story excerpts from IBM blog posts and customer video interviews${retrievedNote}:\n\n${storyCtx}${clipBlock}\n\nQuestion: ${query}` }
  ];
}

/* ── watsonx.ai call (chat completions endpoint) ─────────────────────────── */

// List price per 1M tokens (input + output combined) for the default model.
// Override via WX_USD_PER_M_TOKENS if the model or your rate changes. Used only
// for the estimated cost in the usage log line; it never affects billing.
const WX_USD_PER_M_TOKENS = parseFloat(process.env.WX_USD_PER_M_TOKENS || '0.7526');

// opts is optional and used by Deep Research and detailed analyst mode (longer output, own model and timeout).
// Without it the call is identical to before.
// watsonx allows a few requests per second per instance. Pace request starts, and retry a rate-limit reply with
// back-off, so a burst (several extractions at once, or several users) slows down instead of failing.
const WX_MIN_GAP_MS = parseInt(process.env.WX_MIN_GAP_MS || '140', 10);
const WX_RETRIES = 5;
let _wxNextSlot = 0;
async function wxPace() {
  const now = Date.now();
  const at = Math.max(now, _wxNextSlot);
  _wxNextSlot = at + WX_MIN_GAP_MS;
  if (at > now) await new Promise(r => setTimeout(r, at - now));
}
async function callWatsonx(messages, opts) {
  let lastErr;
  for (let attempt = 0; attempt < WX_RETRIES; attempt++) {
    await wxPace();
    try { return await callWatsonxOnce(messages, opts); }
    catch (e) {
      lastErr = e;
      if (!/rate_limit_reached|"status_code":\s*429/.test(String(e && e.message))) throw e;
      await new Promise(r => setTimeout(r, 400 * Math.pow(2, attempt) + Math.floor(Math.random() * 300)));
    }
  }
  throw lastErr;
}

async function callWatsonxOnce(messages, opts) {
  if (!WX_API_KEY || !WX_PROJECT_ID) {
    throw new Error('WATSONX_API_KEY / WATSONX_PROJECT_ID not configured');
  }
  const o = opts || {};
  const modelId   = o.model || WX_MODEL;
  const timeoutMs = o.timeout || WX_TIMEOUT_MS;

  const iamToken = await getIamToken();

  const body = JSON.stringify({
    model_id: modelId,
    messages,
    parameters: { max_new_tokens: o.max_new_tokens || 400, temperature: o.temperature == null ? 0.3 : o.temperature },
    project_id: WX_PROJECT_ID
  });

  return new Promise((resolve, reject) => {
    const endpoint = new url.URL(WX_URL + '/ml/v1/text/chat?version=2023-05-29');
    const options = {
      hostname: endpoint.hostname,
      path:     endpoint.pathname + endpoint.search,
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Authorization':  `Bearer ${iamToken}`
      }
    };
    const req = https.request(options, res => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        try {
          const d = JSON.parse(raw);
          const text = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
          if (text) {
            // Log token usage so per-query cost can be measured from app logs.
            // Token counts only: no query or answer text is written.
            const u = d.usage;
            if (u && typeof u.total_tokens === 'number') {
              const estUsd = (u.total_tokens * WX_USD_PER_M_TOKENS / 1e6).toFixed(6);
              console.log(`[btb] usage model=${modelId} prompt=${u.prompt_tokens} completion=${u.completion_tokens} total=${u.total_tokens} est_usd=${estUsd}`);
            }
            resolve(text.trim());
          } else {
            reject(new Error('WX_RESPONSE:' + raw.slice(0, 400)));
          }
        } catch (e) {
          reject(new Error('WX_JSON_PARSE:' + raw.slice(0, 200)));
        }
      });
    });
    req.on('error', e => reject(new Error('WX_CONNECT:' + e.message)));
    // Upstream timeout — prevents runaway cost from hung watsonx connections.
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('WX_TIMEOUT:request exceeded ' + timeoutMs + 'ms'));
    });
    req.write(body);
    req.end();
  });
}

/* ── HTTP helpers ─────────────────────────────────────────────────────────── */

function corsHeaders(reqOrigin) {
  const allow = ALLOWED_ORIGINS.includes('*')
    ? '*'
    : ALLOWED_ORIGINS.includes(reqOrigin) ? reqOrigin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin':  allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    'Access-Control-Max-Age':       '86400'
  };
}

function send(res, status, body, extra) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type':   typeof body === 'string' ? 'text/plain' : 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...extra
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        return reject(new Error('Request body too large'));
      }
      raw += chunk;
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// Upload bodies carry a base64 file, so they get their own larger cap (8 MB file ~ 10.7 MB base64).
const MAX_UPLOAD_BODY_BYTES = Math.ceil(UPLOAD_MAX_BYTES * 4 / 3) + 4096;
function readBodyLimited(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let bytes = 0; let over = false;
    req.on('data', chunk => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > limit) { over = true; parts.length = 0; return reject(new UploadError('The file is larger than ' + (UPLOAD_MAX_BYTES / 1024 / 1024) + ' MB.', 413)); }
      parts.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); }
      catch (e) { reject(new UploadError('Invalid JSON body', 400)); }
    });
    req.on('error', reject);
  });
}

function checkRateLimit(ip) {
  const now    = Date.now();
  const window = 60_000;
  if (!_rateCounts[ip] || now - _rateCounts[ip].windowStart > window) {
    _rateCounts[ip] = { count: 1, windowStart: now };
    return false; // not limited
  }
  _rateCounts[ip].count++;
  return _rateCounts[ip].count > RATE_LIMIT_RPM;
}

/* ── Request router ───────────────────────────────────────────────────────── */

// History is bounded, role-filtered conversational context, never source evidence.
function sanitizeHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-6).map(m => ({ role: m.role, content: m.content.slice(0, 800) }));
}

function resolveHistoryQuery(query, history) {
  if (!/\b(it|its|they|them|their|that company|this company)\b/i.test(query)) return query;
  const companies = [...new Set(STORIES.map(s => s.company).filter(c => c && !/^IBM$/i.test(c)))];
  const named = text => companies.filter(c => text.toLowerCase().includes(c.toLowerCase()));
  if (named(query).length) return query;
  for (let i = history.length - 1; i >= 0; i--) {
    const matches = named(history[i].content);
    if (matches.length > 1) return query;
    if (matches.length === 1) return query.replace(/\b(their|its)\b/gi, matches[0] + "'s")
      .replace(/\b(it|they|them|that company|this company)\b/gi, matches[0]);
  }
  return query;
}

function withConversation(messages, history) {
  if (!history.length) return messages;
  return [{ role: 'system', content: messages[0].content +
    ' Previous conversation is only for resolving references, not factual evidence. Base every factual claim and citation on the current story data.' },
    ...history, ...messages.slice(1)];
}



/* ── Deep Research (access-code gated async jobs) ─────────────────────────── */

// RESEARCH_LLM=bob routes report writing through Bob Shell (BOB_API_KEY), with watsonx as the
// fallback. Anything else uses watsonx only. Bob spend is billed to the owner of BOB_API_KEY.
const RESEARCH_LLM = (process.env.RESEARCH_LLM || 'watsonx').toLowerCase();
const RESEARCH_CODES = (process.env.RESEARCH_ACCESS_CODES || '').split(',').map(s => s.trim()).filter(Boolean);
// RESEARCH_OPEN=true lets any visitor run Deep Research without an access code. Spend is then
// bounded only by the per-IP limit, the concurrency cap and RESEARCH_DAILY_MAX (default 200 jobs/day).
const RESEARCH_OPEN = String(process.env.RESEARCH_OPEN || '').toLowerCase() === 'true';
let researchEngine = 'watsonx';
let bobDirect = null; // raw Bob adapter: image reading must not fall back to a text-only model
let researchLlm = (m, o) => callWatsonx(m, o);
if (RESEARCH_LLM === 'bob') {
  if (process.env.BOB_API_KEY) {
    const bob = createBobLlm({
      apiKey: process.env.BOB_API_KEY,
      bin: process.env.BOB_BIN || 'bob',
      teamId: process.env.BOB_TEAM_ID || '',
      maxCost: parseFloat(process.env.BOB_MAX_COST || '0.5'),
      maxProcs: parseInt(process.env.BOB_MAX_PROCS || '2', 10),
      timeoutMs: parseInt(process.env.BOB_TIMEOUT_MS || '150000', 10),
      onUsage: u => console.log('[bob] usage ' + JSON.stringify(u)),
    });
    bobDirect = bob;
    researchLlm = withFallback(bob, (m, o) => callWatsonx(m, o),
      { onFallback: e => console.warn('[bob] falling back to watsonx: ' + e.message) });
    researchEngine = 'bob';
  } else {
    console.warn('[btb] RESEARCH_LLM=bob but BOB_API_KEY is not set; using watsonx');
  }
}
let researchService = null;
try {
  researchService = createResearchService({
    data: research.loadData(), llm: researchLlm, codes: RESEARCH_CODES,
    open: RESEARCH_OPEN,
    dailyMax: parseInt(process.env.RESEARCH_DAILY_MAX || '200', 10),
    maxConcurrent: parseInt(process.env.RESEARCH_MAX_CONCURRENT || '2', 10),
    perIpPerHour: parseInt(process.env.RESEARCH_PER_IP_PER_HOUR || '6', 10),
  });
} catch (e) {
  console.warn('[btb] Deep Research data not loaded: ' + e.message);
}

/* ── Ask Blueprints on Bob (POST /v1/chat-bob) ──────────────────────────────── */

// Only available when Bob is the configured engine. Every answer sentence and table cell is
// verified against the article text; /v1/chat is untouched and remains the fallback for the UI.
let chatBobService = null;
let uploadStore = null;
const UPLOAD_PER_IP_PER_HOUR = parseInt(process.env.CHAT_UPLOAD_PER_IP_PER_HOUR || '10', 10);
const _uploadHits = new Map();
function uploadBlocked(ip) {
  const t = Date.now();
  const list = (_uploadHits.get(ip) || []).filter(x => t - x < 3600000);
  if (list.length >= UPLOAD_PER_IP_PER_HOUR) { _uploadHits.set(ip, list); return true; }
  list.push(t); _uploadHits.set(ip, list);
  return false;
}
if (researchEngine === 'bob') {
  try {
    const chatData = research.loadData();
    loadDiagrams(chatData);
    loadInterviews(chatData);
    const voiceClips = loadClips();
    addClips(chatData, voiceClips, STORIES);
    uploadStore = createUploadStore({ vision: bobDirect ? createVision(bobDirect) : null });
    chatBobService = createChatService({
      data: chatData, llm: researchLlm, stories: STORIES, engine: 'bob', clips: voiceClips,
      dailyMax: parseInt(process.env.CHAT_BOB_DAILY_MAX || '500', 10),
      perIpPerHour: parseInt(process.env.CHAT_BOB_PER_IP_PER_HOUR || '40', 10),
      maxConcurrent: parseInt(process.env.CHAT_BOB_MAX_CONCURRENT || '3', 10),
    });
  } catch (e) {
    console.warn('[btb] Bob chat not available: ' + e.message);
  }
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  const cors   = corsHeaders(origin);

  // Preflight
  if (req.method === 'OPTIONS') {
    return send(res, 204, '', cors);
  }

  // Health
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, {
      status:             'ok',
      story_count:        STORIES.length,
      corpus_chunks:      CORPUS.length,
      retrieval_mode:     CORPUS.length > 0 ? 'rag_vector' : 'keyword',
      watsonx_configured: Boolean(WX_API_KEY && WX_PROJECT_ID),
      model:              WX_MODEL,
      wx_url:             WX_URL,
      git_commit:         GIT_COMMIT,
      max_query_chars:    MAX_QUERY_CHARS,
      max_analyst_query_chars: MAX_ANALYST_QUERY_CHARS,
      analyst_report_version:  ANALYST_REPORT_VERSION,
      analyst_interviews: transcriptCount,
      research_available: Boolean(researchService && (RESEARCH_OPEN || RESEARCH_CODES.length)),
      research_open:      RESEARCH_OPEN,
      research_engine:    researchEngine,
      chat_bob_available: Boolean(chatBobService),
      chat_upload_available: Boolean(uploadStore)
    }, cors);
  }

  // Upload a document or image: POST /v1/chat-bob/upload {name, data_base64} -> {upload_id, ...}
  if (req.method === 'POST' && req.url.split('?')[0] === '/v1/chat-bob/upload') {
    if (!chatBobService || !uploadStore) return send(res, 503, { error: 'Uploads are unavailable.' }, cors);
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (uploadBlocked(ip)) return send(res, 429, { error: 'Too many uploads from this address. Please try again later.' }, cors);
    try {
      const body = await readBodyLimited(req, MAX_UPLOAD_BODY_BYTES);
      const b64 = typeof (body && body.data_base64) === 'string' ? body.data_base64 : '';
      if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64.replace(/\s+/g, ''))) {
        return send(res, 400, { error: 'data_base64 is required and must be base64.' }, cors);
      }
      const buf = Buffer.from(b64, 'base64');
      const out = await uploadStore.add({ name: typeof body.name === 'string' ? body.name : 'upload', buf });
      return send(res, 200, out, cors);
    } catch (e) {
      if (e instanceof UploadError) {
        if (e.status === 413) res.on('finish', () => req.destroy()); // stop reading an oversized body once the 413 is sent
        return send(res, e.status, { error: e.message }, cors);
      }
      console.error('[btb] upload error: ' + e.message);
      return send(res, 500, { error: 'The file could not be processed.' }, cors);
    }
  }

  // Ask Blueprints on Bob: POST /v1/chat-bob {query, conversation_history?, table?: {columns: []}}
  if (req.method === 'POST' && req.url.split('?')[0] === '/v1/chat-bob') {
    if (!chatBobService) return send(res, 503, { error: 'The Bob assistant is unavailable.' }, cors);
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    let body;
    try { body = await readBody(req); }
    catch (e) { return send(res, 400, { error: e.message }, cors); }
    const query = typeof (body && body.query) === 'string' ? body.query.trim() : '';
    if (!query || query.length > MAX_ANALYST_QUERY_CHARS) {
      return send(res, 400, { error: `query is required (max ${MAX_ANALYST_QUERY_CHARS} chars)` }, cors);
    }
    const history = sanitizeHistory(body.conversation_history);
    if (history.length && history[history.length - 1].role === 'user' && history[history.length - 1].content === query) history.pop();
    const tableSpec = body.table && Array.isArray(body.table.columns)
      ? { columns: body.table.columns.filter(c => typeof c === 'string').slice(0, 8) } : undefined;
    let upload;
    if (body.upload_id !== undefined && body.upload_id !== null && body.upload_id !== '') {
      upload = uploadStore ? uploadStore.get(body.upload_id) : null;
      if (!upload) return send(res, 410, { error: 'That upload has expired. Please upload the file again.' }, cors);
    }
    const blocked = chatBobService.admit(ip);
    if (blocked) return send(res, blocked.status, { error: blocked.error }, cors);
    // A cross-story report needs several model calls, longer than the 60 s ingress limit. Run it as a job.
    if (!upload && chatBobService.isReport(query)) {
      return send(res, 202, { pending: true, ...chatBobService.startReport({ query }) }, cors);
    }
    try {
      const out = await chatBobService.answer({ query, history, tableSpec, upload });
      if (!out) return send(res, 502, { error: 'The Bob assistant could not be reached. Please try again.' }, cors);
      return send(res, 200, out, cors);
    } catch (e) {
      console.error('[btb] chat-bob error: ' + e.message);
      return send(res, 500, { error: 'The Bob assistant hit an error. Please try again.' }, cors);
    }
  }

  // Report job result: GET /v1/chat-bob/report/:id -> {status, result?, error?}
  {
    const rm = req.method === 'GET' && /^\/v1\/chat-bob\/report\/([0-9a-f-]{36})$/.exec(req.url.split('?')[0].replace(/\/$/, ''));
    if (rm) {
      if (!chatBobService) return send(res, 503, { error: 'The Bob assistant is unavailable.' }, cors);
      const job = chatBobService.getReport(rm[1]);
      return job ? send(res, 200, job, cors) : send(res, 404, { error: 'That report expired. Please ask again.' }, cors);
    }
  }

  // Deep Research jobs: POST /v1/research {query} -> job; GET /v1/research/:id -> job.
  if (req.url.split('?')[0].startsWith('/v1/research') && (req.method === 'POST' || req.method === 'GET')) {
    if (!researchService) return send(res, 503, { error: 'Deep Research is unavailable.' }, cors);
    if (!researchService.authorized(req.headers['x-api-key'])) {
      return send(res, 401, { error: 'A valid access code is required.' }, cors);
    }
    const route = req.url.split('?')[0].replace(/\/$/, '');
    if (req.method === 'POST' && route === '/v1/research') {
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (researchService.limited(ip)) {
        return send(res, 429, { error: 'Research limit reached. Please try again later.' }, cors);
      }
      let body;
      try { body = await readBody(req); }
      catch (e) { return send(res, 400, { error: e.message }, cors); }
      const q = typeof (body && body.query) === 'string' ? body.query.trim() : '';
      if (!q || q.length > MAX_ANALYST_QUERY_CHARS) {
        return send(res, 400, { error: `query is required (max ${MAX_ANALYST_QUERY_CHARS} chars)` }, cors);
      }
      const started = researchService.start(q);
      if (started.error) return send(res, started.status, { error: started.error }, cors);
      return send(res, 202, researchService.view(started.job), cors);
    }
    const m = req.method === 'GET' && /^\/v1\/research\/([0-9a-f-]{36})$/.exec(route);
    if (m) {
      const job = researchService.get(m[1]);
      return job ? send(res, 200, job, cors) : send(res, 404, { error: 'Research job not found or expired.' }, cors);
    }
    return send(res, 404, { error: 'Not found' }, cors);
  }

  // /debug-auth removed: exposed credential prefixes and could trigger live
  // watsonx requests from any unauthenticated caller. Returns 404 in production.
  if (req.method === 'GET' && req.url === '/debug-auth') {
    return send(res, 404, { error: 'Not found' }, cors);
  }

  // /debug-retrieval — gated in production.
  // It triggers a paid watsonx embedding request; without auth it exposes
  // cost-abuse risk and internal retrieval scores.
  // Returns 404 to all callers unless DEBUG_RETRIEVAL_KEY env var is set.
  // Key MUST be supplied in the X-Debug-Key request header.
  // Query-string fallback (?key=) intentionally removed — URLs appear in
  // proxy logs and access logs, which would defeat the purpose.
  if (req.method === 'GET' && req.url.startsWith('/debug-retrieval')) {
    const debugKey    = process.env.DEBUG_RETRIEVAL_KEY || '';
    const suppliedKey = req.headers['x-debug-key'] || '';
    if (!debugKey || suppliedKey !== debugKey) {
      return send(res, 404, { error: 'Not found' }, cors);
    }
    const parsedUrl = new url.URL(req.url, 'http://localhost');
    const q = parsedUrl.searchParams.get('q') || '';
    if (!q || q.length > MAX_QUERY_CHARS) return send(res, 400, { error: 'q param required (max 500 chars)' }, cors);
    if (CORPUS.length === 0) return send(res, 503, { error: 'corpus not loaded' }, cors);
    try {
      const queryVec = await embedQuery(q.trim());
      const scored = CORPUS.map(chunk => ({
        storyId: chunk.storyId,
        company: chunk.company,
        score:   parseFloat(cosineSimilarity(queryVec, chunk.embedding).toFixed(4))
      }));
      scored.sort((a, b) => b.score - a.score);
      return send(res, 200, { query: q, top20: scored.slice(0, 20) }, cors);
    } catch (e) {
      return send(res, 500, { error: 'retrieval error' }, cors);
    }
  }

  // Chat
  if (req.method === 'POST' && req.url === '/v1/chat') {
    // Per-IP rate limit
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (checkRateLimit(clientIp)) {
      return send(res, 429, { error: 'Too many requests — please wait a moment before trying again.' }, cors);
    }

    let body;
    try { body = await readBody(req); }
    catch (e) { return send(res, 400, { error: e.message }, cors); }

    const rawQuery = body && (body.query || body.message);
    let query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    const history = sanitizeHistory(body && body.conversation_history);
    // Accept older clients that included the current question in history.
    if (history.length && history[history.length - 1].role === 'user' && history[history.length - 1].content === query) history.pop();
    if (!query) {
      return send(res, 400, { error: 'query is required' }, cors);
    }
    const queryLimit = body.mode === 'analyst' ? MAX_ANALYST_QUERY_CHARS : MAX_QUERY_CHARS;
    if (query.length > queryLimit) {
      return send(res, 400, { error: `Query too long — maximum ${queryLimit} characters.`, max_query_chars: queryLimit }, cors);
    }

    // Project-aware follow-ups: a detail question ("What was the delivery timeline?",
    // "What was Blue Pearl's delivery timeline?") stays on the project discussed earlier.
    const convScope = resolveConversationScope({ query, history, stories: STORIES });
    if (convScope && convScope.ambiguous) {
      return send(res, 200, {
        answer:         `${convScope.company} has more than one project in this conversation. Which do you mean: ${convScope.options.join(' or ')}?`,
        sources:        [],
        answer_mode:    'clarification',
        retrieval_mode: 'none',
        story_count:    STORIES.length
      }, cors);
    }
    if (convScope) query = `${query} (about the ${convScope.label} discussed earlier in this conversation)`;
    else query = resolveHistoryQuery(query, history);

    // A question that names a project outright ("... for the BookiePrice project", or
    // "compare investment reporting and BookiePrice") is answered from that project's own
    // excerpts, even in a standalone question. Several named projects are all kept.
    const namedProjects = convScope ? [] : explicitProjectsIn(query, STORIES);
    const activeScope   = convScope || (namedProjects.length ? scopeForProjects(namedProjects, STORIES) : null);

    // Detailed analyst mode: structured, evidence-labelled answer over more stories.
    const analyst = body.mode === 'analyst';
    const topK = Math.min(Math.max(parseInt(body.top_k || (analyst ? '8' : '3'), 10), 1), 10);

    // ── Out-of-scope pre-check ─────────────────────────────────────────────
    // Reject queries that have zero plausible connection to IBM customer
    // stories before spending an embedding + LLM call on them.
    // Two-layer check:
    //   Layer 1 — phrase patterns: catches common trivia question forms
    //   Layer 2 — keyword check: if every meaningful word is off-topic
    // Only applied when there is no conversation history (follow-up queries
    // inherit context so are always allowed through).
    const OUT_OF_SCOPE_PHRASES = [
      /^what (is|are|was|were) the (capital|population|currency|flag|language|president|prime minister)/i,
      /^who (is|was|are|were) the (president|prime minister|king|queen|leader|ruler)/i,
      /^(how (tall|old|heavy|far)|when (was|did|were)).+(born|founded|built|made)/i,
      /^(what|who|where|when|why|how).*(recipe|weather|movie|film|song|album|actor|actress)/i,
      /^(tell me|what).*(capital of|population of|currency of)/i,
      /^who won (the )?(game|match|race|election|award|trophy|championship)/i,
      /^what.*(score|result|winner).*(game|match|race|sport)/i,
      /^(write|compose|create|give me).{0,20}(poem|song|story|joke|essay|haiku|limerick)/i,
      /^(how (do|does|to|can)).{0,20}(cook|bake|make|prepare|brew).{0,30}(food|meal|recipe|pasta|bread|cake|coffee)/i,
    ];
    const OUT_OF_SCOPE_WORDS = new Set([
      'capital','president','prime','minister','population','weather','recipe',
      'movie','film','actor','actress','music','song','album',
      'mountain','river','ocean','sea','planet','space',
      'animal','plant','food','drink','colour','color',
      'war','battle','born','died','height','weight','currency','flag'
    ]);
    // IBM/tech signals that should always pass through even if off-topic words present
    const IBM_SIGNALS = /\b(ibm|watsonx|granite|ai|cloud|data|api|saas|erp|crm|automation|devops|kubernetes|openshift|maximo|cognos|spss|db2|mq|sterling|turbonomic|instana|apptio|envizi)\b/i;
    if (!history.length && !IBM_SIGNALS.test(query)) {
      const qLower = query.toLowerCase();
      const phraseMatch = OUT_OF_SCOPE_PHRASES.some(re => re.test(qLower));
      const words = qLower.split(/\s+/).filter(w => w.length > 3);
      const allOffTopic = words.length > 0 && words.every(w => OUT_OF_SCOPE_WORDS.has(w));
      if (phraseMatch || allOffTopic) {
        return send(res, 200, {
          answer:         "I don't have enough context in the library to answer that — try searching by product, industry, or region instead.",
          sources:        [],
          answer_mode:    'out_of_scope',
          retrieval_mode: 'none',
          story_count:    STORIES.length
        }, cors);
      }
    }

    // ── P1a: Multi-story disambiguation (same company, multiple stories) ──
    // "Compare Migrato and Novacomp": every named customer must be present, so a
    // multi-customer comparison is resolved before the single-company check.
    const multiMatch = activeScope ? null
      : (detectNamedComparison(query, STORIES) || detectMultiStoryQuery(query));
    if (multiMatch) {
      // Build a tailored comparison prompt and return directly
      const citeLines = multiMatch.map((s, i) => {
        const citeAs  = makeCitKey(s.id);
        const outcome = s.businessOutcome || s.description || '';
        const metrics = (s.outcomes || []).slice(0, 5).map(m => `- ${m}`).join('\n');
        // proofPoints hold project-level facts (e.g. BookiePrice headcount and timeline) that
        // outcomes and businessOutcome leave out, so a comparison can name every project.
        const facts   = (s.proofPoints || []).slice(0, 10).map(m => `- ${m}`).join('\n');
        const pub     = s.publishedDate || s.date || '';
        return `CITE_AS=[${citeAs}] | ${s.company} | Published: ${pub}\nTitle: ${correctKnownMetrics(s.title, [s.id])}\nOutcome: ${outcome}${metrics ? '\nMetrics:\n' + metrics : ''}${facts ? '\nKey facts:\n' + facts : ''}`;
      }).join('\n---\n');

      const comparisonPrompt = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user',   content: `Story data (every story for the customer(s) named in the question — cover each customer):\n${citeLines}\n\nQuestion: ${query}` }
      ];

      let answer;
      try {
        answer = await callWatsonx(withConversation(comparisonPrompt, history));
      } catch (err) {
        answer = multiMatch.map((s, i) =>
          `[S${i+1}] ${s.company} (${s.publishedDate || ''}): ${(s.businessOutcome || s.description || '')}`
        ).join('\n');
      }

      if (/I don'?t have enough context/i.test(answer)) {
        answer = multiMatch.map((s, i) =>
          `[S${i+1}] ${s.title}: ${s.businessOutcome || s.description || ''}`
        ).join(' | ');
      }

      answer = correctKnownMetrics(answer, new Set(multiMatch.map(s => s.id)));
      const citResult = resolveCitations(answer, multiMatch);
      const sources   = citResult.reorderedStories.map((s, i) => ({
        id: s.id, ref: `S${i+1}`, company: s.company,
        industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
        region: s.region,
        url: s.articleUrl || s.url || '',
        story_id: s.id
      }));

      return send(res, 200, {
        answer:         citResult.answer,
        sources,
        answer_mode:    'multi_story_comparison',
        retrieval_mode: 'disambiguation',
        story_count:    STORIES.length
      }, cors);
    }

    // ── P2a-0: Library total ("how many customer stories do you have?") ───
    // Counted from the story data; retrieval only sees a handful of stories.
    const countMatch = (activeScope || analyst) ? null : detectCountQuery(query, STORIES);
    if (countMatch) {
      return send(res, 200, {
        answer:         formatCountAnswer(countMatch),
        sources:        [],
        proof_clips:    [],
        answer_mode:    'library_count',
        retrieval_mode: 'library_scan',
        story_count:    STORIES.length
      }, cors);
    }

    // ── P2a: Product / theme enumeration ──────────────────────────────────
    const enumMatch = (activeScope || analyst) ? null
      : (detectProductEnumerationQuery(query) || detectCategoryListingQuery(query, STORIES) || detectLocationEnumerationQuery(query));
    if (enumMatch && enumMatch.criteria) {
      // Industry / region / theme / product listing: the full list is built in code
      // (a model would truncate long lists and could drop customers).
      const listAnswer = formatListingAnswer(enumMatch, makeCitKey);
      const listStories = enumMatch.companies.flatMap(g => g.stories);
      const listCit = resolveCitations(listAnswer, listStories);
      return send(res, 200, {
        answer:         listCit.answer,
        sources:        listCit.reorderedStories.map((s, i) => ({
          id: s.id, ref: `S${i+1}`, company: s.company,
          industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
          region: s.region,
          url: s.articleUrl || s.url || '',
          story_id: s.id
        })),
        proof_clips:    [],
        answer_mode:    'category_listing',
        retrieval_mode: 'metadata_filter',
        story_count:    STORIES.length
      }, cors);
    }
    if (enumMatch) {
      const { productKey, stories: enumStories, companies: enumCompanies } = enumMatch;
      // Every matching story is passed through; the counts below are computed from
      // the same list, so the stated total always equals what is returned.
      const sliced = enumCompanies.flatMap(g => g.stories); // same-company stories stay adjacent
      const productLabel = PRODUCT_LABELS[productKey] || productKey;
      const storyN = enumStories.length;
      const companyN = enumCompanies.length;
      let subject = enumMatch.subject || `${productLabel} customer stories`;
      if (storyN === 1) subject = subject.replace(/customer stories/, 'customer story');
      const verb = storyN === 1 ? 'is' : 'are';
      const countSentence = storyN === companyN
        ? `There ${verb} ${storyN} ${subject}:`
        : `There ${verb} ${storyN} ${subject}, from ${companyN} customers:`;
      const citeLines = enumCompanies.map(g => {
        const items = g.stories.map(s => {
          const citeAs  = makeCitKey(s.id);
          const outcome = (s.businessOutcome || s.description || '').slice(0, 250);
          const pub     = s.publishedDate || s.date || '';
          const url     = s.articleUrl || s.url || '';
          return `CITE_AS=[${citeAs}] | Published: ${pub} | URL: ${url}\nTitle: ${s.title}\nOutcome: ${outcome}`;
        }).join('\n');
        return `CUSTOMER: ${g.company} (${g.stories.length} ${g.stories.length === 1 ? 'story' : 'stories'})\n${items}`;
      }).join('\n---\n');

      const enumSystemPrompt =
        'You are an IBM customer story analyst. Answer ONLY using the story data provided. ' + METRIC_GROUNDING_RULES +
        'The user is asking about ALL stories for a specific IBM product. ' +
        'Format your response as follows:\n' +
        `1. Open with exactly this sentence: "${countSentence}"\n` +
        '2. Then list each CUSTOMER once as an entry on its own line: "[Sn] Company — one-sentence headline outcome."\n' +
        '   - If a customer has more than one story, still use ONE line and put every one of its [Sn] tokens at the start, e.g. "[S2][S3] Company — ...", and describe each project separately inside that line without merging their figures.\n' +
        '   - Place the CITE_AS token (as [Sn]) at the START of the line before the company name.\n' +
        '   - Follow the company name with an em-dash (—) then a single tight sentence of their headline outcome.\n' +
        '   - Do NOT add "Read more:", URLs, or any link text — the [Sn] token is already the link.\n' +
        '   - Each company gets exactly ONE line. Do NOT combine two companies on one line.\n' +
        '3. Do NOT write a closing paragraph. End after the last company entry.\n' +
        'Do NOT invent any data, company, or outcome not in the provided stories. ' +
        'List EVERY customer provided; never stop early. Keep each entry to one short sentence.';

      const enumMessages = [
        { role: 'system', content: enumSystemPrompt },
        { role: 'user',   content: `All "${productKey}" customer stories in the library (${storyN} stories, ${companyN} customers):\n${citeLines}\n\nQuestion: ${query}` }
      ];

      let answer;
      try {
        answer = await callWatsonx(withConversation(enumMessages, history));
      } catch (err) {
        answer = `${countSentence} ` + enumCompanies.map(g => g.company).join(', ') + '.';
      }

      const citResult = resolveCitations(answer, sliced);
      const sources   = citResult.reorderedStories.map((s, i) => ({
        id: s.id, ref: `S${i+1}`, company: s.company,
        industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
        region: s.region,
        url: s.articleUrl || s.url || '',
        story_id: s.id
      }));

      return send(res, 200, {
        answer:         citResult.answer,
        sources,
        answer_mode:    'product_enumeration',
        retrieval_mode: 'product_filter',
        story_count:    STORIES.length
      }, cors);
    }

    // ── P2a-2: Library-wide statistics scan ───────────────────────────────
    // For "most impressive statistics across the library" queries, relevance
    // retrieval is the wrong tool. Rank every story's proof points by magnitude
    // in code (lib/statistics.js) and answer deterministically from the top results.
    const statsMatch = (activeScope || analyst) ? null : detectStatisticsQuery(query);
    if (statsMatch && statsMatch.length > 0) {
      const ranked = rankProofPoints(statsMatch, 12);
      if (ranked.length > 0) {
        const statsAnswer = ranked
          .map(r => `• [${makeCitKey(r.story.id)}] ${r.story.company} — ${r.point.replace(/\s+/g, ' ').trim()}`)
          .join('\n');
        const statsCitResult = resolveCitations(statsAnswer, ranked.map(r => r.story));
        const statsSources = statsCitResult.reorderedStories.map((s, i) => ({
          id: s.id, ref: `S${i + 1}`, company: s.company,
          industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
          region: s.region,
          url: s.articleUrl || s.url || '',
          story_id: s.id
        }));

        return send(res, 200, {
          answer:         statsCitResult.answer,
          sources:        statsSources,
          proof_clips:    [],
          answer_mode:    'statistics_scan',
          retrieval_mode: 'library_scan',
          story_count:    STORIES.length
        }, cors);
      }
    }

    // ── P2a-3: Topic listing (multi-cloud / multi-model link requests) ────
    // Link/list requests about these topics are answered from the narrative
    // fields in code (lib/topics.js); relevance retrieval ranks them poorly and
    // the model refuses compound questions.
    const topicMatch = (activeScope || analyst) ? null : detectTopicQuery(query, STORIES);
    if (topicMatch) {
      const topicAnswer = formatTopicAnswer(topicMatch, makeCitKey);
      const topicCitResult = resolveCitations(topicAnswer, topicStories(topicMatch));
      const topicSources = topicCitResult.reorderedStories.map((s, i) => ({
        id: s.id, ref: `S${i + 1}`, company: s.company,
        industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
        region: s.region,
        url: s.articleUrl || s.url || '',
        story_id: s.id
      }));

      return send(res, 200, {
        answer:         topicCitResult.answer,
        sources:        topicSources,
        proof_clips:    [],
        answer_mode:    'topic_listing',
        retrieval_mode: 'topic_scan',
        story_count:    STORIES.length
      }, cors);
    }

    // ── Hybrid retrieval (vector + keyword combined) ───────────────────────
    // P2b: Superlative queries — broaden topK to 20 so the LLM gets enough
    // stories to reason about rankings (fastest/biggest/most), then let the
    // LLM compare them. The relative threshold + absolute floor in retrieveHybrid
    // still guard against noise; we just widen the candidate pool.
    const isSuperlativeQuery = SUPERLATIVE_RE.test(query);
    // Accuracy and technical-quality questions are answered by theme across many stories, so they search
    // wider (more stories, a lower relevance cut-off, theme words added to the retrieval query).
    const analystLens = analyst ? pickLens(query) : null;
    // For other analyst questions, one planning call turns the question into the points it asks for and the
    // topic words a story must contain; those widen retrieval (lower cut-off, more passages, keyword recall).
    const earlyProfileIds = analyst ? ((activeScope && activeScope.storyIds && activeScope.storyIds.size)
      ? activeScope.storyIds : namedCompanyStoryIds(query, STORIES)) : new Set();
    let analystPlan = null;
    if (analyst && !analystLens && !isIndustryQuestion(query) && !(earlyProfileIds.size && earlyProfileIds.size <= 3)) {
      analystPlan = await planQuestion((m, o) => callWatsonx(m, o), query, parseJsonObject).catch(() => null);
    }
    const planTerms = analystPlan ? analystPlan.terms : [];
    const ANALYST_DEEP_K = analystLens ? analystLens.k : (analystPlan ? 30 : 24);
    const effectiveTopK = analyst ? ANALYST_DEEP_K : (isSuperlativeQuery ? Math.min(topK * 5, 20) : topK);

    let topStories, topChunks, retrievalMode;
    try {
      const result  = await retrieveHybrid(
        analystLens ? `${query} ${analystLens.terms}` : (planTerms.length ? `${query} ${planTerms.join(' ')}` : query),
        effectiveTopK, activeScope,
        analystLens ? analystLens.relRatio : (analystPlan ? 0.25 : (analyst ? 0.5 : undefined)),
        analystLens ? analystLens.perStory : (analystPlan ? 5 : undefined));
      topChunks     = result.chunks;
      topStories    = result.stories;
      retrievalMode = result.vectorMode ? 'hybrid' : 'keyword';

      // hasVideo post-filter: when the query explicitly asks for video stories,
      // drop any story that has no video asset (videoUrl / customerVideoUrl /
      // videoEmbedUrl). This mirrors the frontend-only filter that was missing
      // on the server side and caused video queries to return non-video results.
      const videoQueryRe = /\b(video|videos|watch|film|clip)\b/i;
      if (videoQueryRe.test(query)) {
        const hasVideo = s =>
          Boolean(s.videoUrl || s.customerVideoUrl || s.videoEmbedUrl);
        topStories = topStories.filter(hasVideo);
        const videoStoryIds = new Set(topStories.map(s => s.id));
        topChunks  = topChunks.filter(({ chunk }) => videoStoryIds.has(chunk.storyId));
      }

      // rollup post-filter: when the query asks for rollup/insight blogs,
      // restrict results to stories with story_type === 'rollup / insight'.
      // Falls back to the full STORIES list so all rollups are always surfaced
      // regardless of vector similarity score.
      const rollupQueryRe = /rollup|round.?up|multi.?customer|overview blog|summary blog|insight blog/i;
      if (rollupQueryRe.test(query)) {
        const allRollups = STORIES.filter(s =>
          (s.story_type || '').toLowerCase().trim() === 'rollup / insight'
        );
        topStories = allRollups;
        const rollupIds = new Set(allRollups.map(s => s.id));
        topChunks = topChunks.filter(({ chunk }) => rollupIds.has(chunk.storyId));
      }
    } catch (err) {
      console.error('[btb] retrieveHybrid failed:', err.stack || err.message);
      topStories    = [];
      topChunks     = [];
      retrievalMode = 'error';
      // Surface the error in the response so it's diagnosable without log access
      return send(res, 200, {
        answer:         "I ran into a retrieval error — please try again in a moment.",
        sources:        [],
        answer_mode:    'retrieval_error',
        retrieval_mode: 'error',
        retrieval_error: err.message,
        story_count:    STORIES.length
      }, cors);
    }

    // Short-circuit: no stories passed the relevance threshold
    if (!topStories.length) {
      return send(res, 200, {
        answer:         "I couldn't find IBM customer stories in the library that specifically cover that topic. Try rephrasing — for example, ask about an industry (healthcare, financial services), a product (watsonx.data, watsonx Orchestrate), or a theme (agentic AI, cost reduction, modernisation).",
        sources:        [],
        answer_mode:    'no_match',
        retrieval_mode: retrievalMode,
        story_count:    STORIES.length
      }, cors);
    }

    // Detailed analyst: extract evidence per story, then group it (see lib/analyst-deep.js).
    // If it cannot run, fall through to the single-call path below.
    let specialRun = false;
    if (analyst && ((topChunks && topChunks.length) || interviewQuestion.test(query))) {
      try {
        // A question about one named customer (or an active story scope) is read in full: every chunk of
        // its articles, split into sections, plus the story's summary fields. Otherwise only the best
        // retrieved chunks per story are used.
        const profileIds = (activeScope && activeScope.storyIds && activeScope.storyIds.size)
          ? activeScope.storyIds : namedCompanyStoryIds(query, STORIES);
        const profileStories = profileIds.size && profileIds.size <= 3
          ? STORIES.filter(s => profileIds.has(s.id)) : [];
        const items = [];
        if (profileStories.length) {
          for (const s of profileStories) {
            const texts = CORPUS.filter(c => c.storyId === s.id)
              .sort((a, b) => (a.chunkIndex || 0) - (b.chunkIndex || 0)).map(c => c.text);
            const sections = splitSections(texts);
            const fields = storyFieldsText(s);
            if (fields) sections.push(fields);
            sections.forEach(sec => items.push({
              storyId: s.id, company: s.company, title: s.title || '', industry: s.industry,
              published: s.publishedDate || s.date || '',
              passage: sanitizeForPrompt(`[${s.company}: ${s.title || ''}]\n${sec}`),
            }));
          }
        } else {
          const byStory = new Map();
          for (const { chunk } of topChunks) {
            if (!byStory.has(chunk.storyId)) byStory.set(chunk.storyId, []);
            byStory.get(chunk.storyId).push(chunk.text);
          }
          if (!analystPlan) {
            for (const s of topStories) {
              const texts = byStory.get(s.id);
              if (!texts) continue;
              items.push({
                storyId: s.id, company: s.company, title: s.title || '', industry: s.industry,
                published: s.publishedDate || s.date || '',
                passage: sanitizeForPrompt(texts.join('\n\n')).slice(0, 3600),
              });
            }
          } else {
            // Planned path: add stories whose chunks use the topic words but that the vector search missed, then
            // read the best few chunks of every story (retrieval score plus topic-word hits), with video clips.
            const scores = new Map(topChunks.map(({ chunk, score }) => [chunk, score]));
            const storyById0 = new Map(STORIES.map(s => [s.id, s]));
            const have = new Set(topStories.map(s => s.id));
            const extra = activeScope ? [] : withTermHits(CORPUS, recallStoryIds(CORPUS, planTerms, have, 18, { figures: analystPlan.wantsMeasure }), planTerms)
              .map(id => storyById0.get(id)).filter(Boolean);
            let candidates = [...topStories, ...extra];
            // A question that asks for a video moment or a timestamp can only be answered from stories that have a video transcript.
            if (analystPlan.needsClip) {
              const withVideo = new Set(CORPUS.filter(c => c.videoId).map(c => c.storyId));
              const seen = new Set(candidates.map(s => s.id));
              candidates = candidates.filter(s => withVideo.has(s.id))
                .concat(STORIES.filter(s => withVideo.has(s.id) && !seen.has(s.id)));
            }
            for (const s of candidates) {
              const own = CORPUS.filter(c => c.storyId === s.id);
              const chosen = analystPlan.needsClip
                ? pickChunks(own.filter(c => c.videoId), scores, planTerms, 3).concat(pickChunks(own.filter(c => !c.videoId), scores, planTerms, 2))
                : pickChunks(own, scores, planTerms, 7, { figures: analystPlan.wantsMeasure });
              if (!chosen.length) continue;
              items.push({
                storyId: s.id, company: s.company, title: s.title || '', industry: s.industry, storyType: s.story_type || '',
                published: s.publishedDate || s.date || '',
                passage: sanitizeForPrompt(chosen.map(c => c.text).join('\n\n')).slice(0, 12000),
                clips: clipsOf(chosen),
              });
            }
          }
        }
        // Report tasks: a documented approval gate or completed reuse, an article-versus-interview comparison, or
        // a ranking of business outcomes. These read the exact passages and never fall back to the generic path,
        // which could present planned reuse or a design intent as an implemented result.
        const task = reportType(query);
        const relationship = relationshipType(query);
        specialRun = Boolean(task || relationship);
        const explicitInterview = interviewQuestion.test(query);
        const interviewScope = profileStories.length ? new Set(profileStories.map(x => x.id))
          : activeScope && activeScope.storyIds && activeScope.storyIds.size ? activeScope.storyIds
          : explicitInterview ? null : new Set(items.map(x => x.storyId));
        const interviewPassages = (explicitInterview || task === 'comparison')
          ? rankInterviewChunks(query, interviewScope, explicitInterview ? 3 : 1)
              .filter(c => task !== 'comparison' || /youtube\.com|youtu\.be/i.test(c.url))
              .slice(0, task === 'comparison' ? 32 : 18)
          : [];
        const storyLookup = new Map(STORIES.map(x => [x.id, x]));
        if (!specialRun) {
          for (const c of interviewPassages) {
            const st = storyLookup.get(c.storyId);
            if (!st) continue;
            items.push({
              storyId: st.id, company: st.company, title: c.title, industry: st.industry,
              published: st.publishedDate || st.date || '', interviewText: c.text,
              passage: sanitizeForPrompt(`Video interview, speaker ${c.speaker} at ${c.timestamp}. Use only explicit source statements.\n${c.text}`),
            });
          }
        }
        let taskEntries = [];
        if (task) {
          const byStoryText = new Map();
          for (const { chunk } of topChunks || []) {
            if (/^transcript/i.test(chunk.source || '')) continue;
            if (!byStoryText.has(chunk.storyId)) byStoryText.set(chunk.storyId, []);
            byStoryText.get(chunk.storyId).push(chunk.text);
          }
          const candidateIds = task === 'comparison'
            ? [...new Set(interviewPassages.map(c => c.storyId))]
            : topStories.slice(0, 24).map(x => x.id);
          taskEntries = candidateIds.map(storyId => {
            const st = storyLookup.get(storyId);
            if (!st) return null;
            const articleAll = CORPUS.filter(c => c.storyId === storyId && !/^transcript/i.test(c.source || ''));
            const metricChunks = task === 'outcome' ? articleAll.map(c => ({
              text: c.text,
              score: (c.text.match(/\b(?:reduced|reduction|improved|saved|savings|faster|cut|retired|completed|increased)\b/gi) || []).length +
                (c.text.match(/\d+\s*(?:%|percent|minutes?|hours?|days?|weeks?|months?|times\b)/gi) || []).length * 2,
            })).sort((a, b) => b.score - a.score).slice(0, 2).map(c => c.text) : [];
            const articleChunks = [...new Set([...metricChunks, ...(byStoryText.get(storyId) || articleAll.slice(0, 3).map(c => c.text))])];
            const interviewChunks = interviewPassages.filter(c => c.storyId === storyId);
            return { storyId, company: st.company, industry: st.industry || '', published: st.publishedDate || st.date || '',
              article: sanitizeForPrompt(articleChunks.join('\n\n')).slice(0, 9500),
              interview: sanitizeForPrompt(interviewChunks.map(c => c.text).join('\n\n')), interviewChunks };
          }).filter(Boolean);
        }
        const analystModel = (m, o) => callWatsonx(m, o);
        let deep;
        const analystTrace = {};
        if (relationship) {
          deep = await relationshipReport({ type: relationship, question: query,
            entries: relationshipEntries(relationship, CORPUS, STORIES), llm: analystModel, helpers: analystHelpers });
        } else if (task) {
          deep = await analyzeWithEvidence({ type: task, question: query, entries: taskEntries, llm: analystModel,
            libraryTotal: STORIES.length }, analystHelpers);
        } else deep = await runDeepAnalyst({
          question: query, items,
          ...(profileStories.length ? { byPractice: false, byIndustry: false,
            profile: [...new Set(profileStories.map(s => s.company))].join(' / ') } : {}),
          llm: (m, o) => callWatsonx(m, o),
          libraryTotal: STORIES.length,
          libraryUseCases: STORIES.filter(s => (s.story_type || '').toLowerCase().trim() === 'customer story').length,
          capped: topStories.length >= ANALYST_DEEP_K,
          ...(analystPlan ? { concurrency: 8 } : {}),
          ...(analystPlan ? { plan: analystPlan } : {}),
          ...(process.env.BTB_ANALYST_TRACE === '1' ? { trace: analystTrace } : {}),
        });
        if (deep) {
          const storyById = new Map(STORIES.map(s => [s.id, s]));
          const sources = deep.storyOrder.map((id, i) => {
            const s = storyById.get(id) || {};
            return {
              id, ref: `S${i + 1}`, company: s.company,
              industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
              region: s.region, url: s.articleUrl || s.url || ''
            };
          });
          addInterviewSources(deep.analyst, deep.storyOrder, sources, interviewPassages);
          for (const summary of deep.analyst.differences || []) {
            if (!summary.interviewStoryId) continue;
            const cites = sources.filter(x => x.id === summary.interviewStoryId && x.sourceType === 'interview');
            summary.text += cites.map(x => ' [' + x.ref + ']').join('');
            delete summary.interviewStoryId;
          }
          const text = renderDeepText(deep.analyst);
          const analystOut = Object.assign({}, legacyFields(deep.analyst), deep.analyst);
          return send(res, 200, {
            answer: text, sources, proof_clips: [],
            answer_mode: 'watsonx_grounded', retrieval_mode: retrievalMode,
            story_count: STORIES.length, analyst: analystOut,
            report_status: 'structured',
            ...(process.env.BTB_ANALYST_TRACE === '1' ? { analyst_trace: Object.assign({ candidates: items.map(i => i.company) }, analystTrace) } : {})
          }, cors);
        }
        return send(res, 200, {
          answer: specialRun
            ? 'None of the ' + STORIES.length + ' stories in the library documented this relationship with enough direct evidence to report it. Plans, intentions and generic statements were excluded.'
            : "I don't have enough context in the library to answer that — try searching by product, industry, or region instead.",
          sources: [], answer_mode: 'no_context', retrieval_mode: retrievalMode, story_count: STORIES.length,
          report_status: 'none'
        }, cors);
      } catch (err) {
        if (specialRun) {
          console.error('[btb] evidence report failed:', err.message);
          return send(res, 200, {
            answer: 'Deep Research could not finish this evidence report. Please retry.',
            sources: [], answer_mode: 'no_context', retrieval_mode: retrievalMode, story_count: STORIES.length,
            report_status: 'degraded', degraded_reason: 'evidence_report_failed'
          }, cors);
        }
        console.error('[btb] deep analyst failed, using single-call path:', err.message);
      }
    }

    let answer;
    let usedWatsonx = false;
    let wxError     = null;

    try {
      const messages  = topChunks && topChunks.length
        ? buildRagMessages(query, topChunks, activeScope, analyst)
        : buildMessages(query, topStories, activeScope);
      answer      = await callWatsonx(withConversation(messages, history),
        analyst ? { max_new_tokens: 1100, timeout: 90_000 } : undefined);
      usedWatsonx = true;
    } catch (err) {
      wxError = err.message;
      console.error('[btb] watsonx error:', err.message);
      answer = topStories.map((s, i) =>
        `[S${i + 1}] ${s.company}: ${(s.businessOutcome || s.description || '')}`
      ).join('\n');
    }

    // ── Hallucination guard: if the LLM returned a "no context" response, short-circuit ──
    if (/I don'?t have enough context/i.test(answer)) {
      return send(res, 200, {
        answer:         "I don't have enough context in the library to answer that — try searching by product, industry, or region instead.",
        sources:        [],
        answer_mode:    'no_context',
        retrieval_mode: retrievalMode,
        story_count:    STORIES.length
      }, cors);
    }

    // ── Citation resolution: replace ID-anchored [CIT:story-N] tokens with [S1],[S2]… ──
    // The LLM writes [CIT:story-25] tokens (from CITE_AS= in the prompt).
    // Tokens are keyed on the immutable story .id — not the company name —
    // so two stories sharing a company (e.g. CrushBank) are always distinct.
    // resolveCitations() maps tokens to sequential [Sn] in first-appearance order
    // and reorders topStories to match — so sources[0] is always [S1].
    const citResult = resolveCitations(answer, topStories);
    answer    = citResult.answer;
    const reorderedStories = citResult.reorderedStories;

    // ── Hallucination guard: strip any [CITE_AS:...] tokens not in provided story set ──
    // If the LLM invented a company and added a fake citation, remove both.
    const validCitKeys = new Set(topStories.map(s => makeCitKey(s.id)));
    answer = answer.replace(/\[CIT:[^\]]+\]/g, token => {
      const key = token.slice(1, -1); // strip [ ]
      return validCitKeys.has(key) ? token : '';
    });

    // ── Fix 1: strip spurious "IBM " prefix from known third-party product names ──
    // The LLM sometimes writes "IBM HashiCorp Terraform", "IBM Confluent", etc.
    // These are partner products, not IBM brands — remove the prefix.
    const THIRD_PARTY_NAMES = [
      'HashiCorp', 'Terraform', 'Confluent', 'Kafka', 'Salesforce',
      'SAP', 'Oracle', 'ServiceNow', 'Workday', 'Microsoft', 'Azure',
      'AWS', 'Google', 'VMware', 'Red Hat', 'Ansible', 'GitHub',
      'Databricks', 'Snowflake', 'MongoDB', 'PostgreSQL', 'MySQL',
      'Kubernetes', 'Docker', 'OpenShift'
      // NOTE: 'Bob' removed — IBM Bob IS an IBM brand and should not be stripped
    ];
    const thirdPartyRe = new RegExp(
      `IBM\\s+(${THIRD_PARTY_NAMES.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`,
      'g'
    );
    answer = answer.replace(thirdPartyRe, '$1');

    // Known mis-stated metric: California DMV is a 75% shorter discovery phase, not "85% faster".
    answer = correctKnownMetrics(answer, new Set(topStories.map(s => s.id)));

    // Every grounded answer must carry at least one [S#] citation. The model
    // occasionally omits them, so attach [S1] deterministically when none is present.
    if (usedWatsonx) answer = ensureCitation(answer, reorderedStories);
    if (analyst && usedWatsonx) answer = formatAnalystAnswer(answer);
    const analystTable = (analyst && usedWatsonx) ? parseAnalystAnswer(answer, STORIES.map(s => s.company)) : null;

    const sources = reorderedStories.map((s, i) => ({
      id:       s.id,
      ref:      `S${i + 1}`,
      company:  s.company,
      industry: Array.isArray(s.industry) ? s.industry.join(' / ') : (s.industry || ''),
      region:   s.region,
      url:      s.articleUrl || s.url || ''
    }));

    // ── Proof clips: collect top-ranked clip for each returned story ──────────
    // The LLM model reliably paraphrases rather than quoting verbatim, so we
    // append clips deterministically here rather than trusting the prompt alone.
    //
    // Relevance gate: only include a proof clip when the story's best corpus
    // chunk cosine similarity ≥ CLIP_MIN_SCORE. This prevents tangentially-
    // matched stories (CrushBank, Knockri surfacing for an EAM query) from
    // pulling in their clips just because they cleared the 70% relative threshold.
    // In keyword-only mode (no corpus chunks) we conservatively limit clips to
    // the top-1 story so broad keyword queries don't spray unrelated quotes.
    const CLIP_MIN_SCORE = 0.35;
    // Build a map of storyId → best chunk cosine score for efficient lookup
    const bestChunkScore = {};
    if (topChunks && topChunks.length) {
      for (const { chunk, score } of topChunks) {
        if (bestChunkScore[chunk.storyId] === undefined || score > bestChunkScore[chunk.storyId]) {
          bestChunkScore[chunk.storyId] = score;
        }
      }
    }
    const hasChunkScores = Object.keys(bestChunkScore).length > 0;

    // A clip is evidence for the story it quotes, so only attach it when the
    // answer actually cites that story. Un-cited sources (listed only because
    // they were retrieved) must not bring unrelated quotes into the answer.
    const citedRefs = new Set((answer.match(/\[S\d+\]/g) || []));
    const requireCited = usedWatsonx && citedRefs.size > 0;
    const proofClips = reorderedStories
      .map((s, i) => {
        if (requireCited && !citedRefs.has(`[S${i + 1}]`)) return null;
        const clip = clipFor(s.id, query, activeScope);
        if (!clip || !clip.quote) return null;
        // Relevance gate: skip clip if story didn't score well enough in vector space
        if (hasChunkScores) {
          if ((bestChunkScore[s.id] || 0) < CLIP_MIN_SCORE) return null;
        } else {
          // Keyword-only fallback: only the first (best-ranked) story gets a clip
          if (i > 0) return null;
        }
        return {
          ref:      `S${i + 1}`,
          company:  s.company,
          quote:    clip.quote,
          speaker:  clip.speaker || '',
          role:     clip.role    || '',
          strength: clip.strength || '',
        };
      })
      .filter(Boolean);

    const resp = {
      answer,
      sources,
      proof_clips:    proofClips,
      answer_mode:    usedWatsonx ? 'watsonx_grounded' : 'local_fallback',
      retrieval_mode: retrievalMode,
      story_count:    STORIES.length
    };
    if (analystTable) resp.analyst = analystTable;
    if (analyst) {
      resp.report_status = 'degraded';
      resp.degraded_reason = 'The structured research pipeline did not complete, so this is a single-pass grounded answer.';
    }
    if (wxError) resp.wx_error = wxError;

    return send(res, 200, resp, cors);
  }

  // 404
  send(res, 404, { error: 'Not found' }, cors);
});

// Guard: only start the HTTP listener when this file is run directly.
// This allows test files to require('./server.js') for module validation
// without accidentally binding to a port.
// Use `node --check server.js` for syntax-only validation.
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`[btb] Chat API listening on :${PORT}`);
    console.log(`[btb] Stories loaded: ${STORIES.length}`);
    console.log(`[btb] RAG corpus: ${CORPUS.length > 0 ? CORPUS.length + ' chunks' : 'not loaded (keyword mode)'}`);
    console.log(`[btb] watsonx configured: ${Boolean(WX_API_KEY && WX_PROJECT_ID)}`);
    console.log(`[btb] Model: ${WX_MODEL}`);
    console.log(`[btb] URL: ${WX_URL}`);
  });
}

module.exports = { detectProductEnumerationQuery, detectLocationEnumerationQuery, detectStatisticsQuery, retrieveHybrid, scoreStory };
