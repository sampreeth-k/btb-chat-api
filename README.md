# Beyond the Blueprints — Chat API

Node.js HTTP server that provides retrieval-augmented generation over the 47-story Beyond the Blueprints corpus using IBM watsonx.ai.

## Repository architecture

This project uses **two separate repositories**:

| Repository | Host | Purpose |
|---|---|---|
| `github.com/sampreeth-k/btb-chat-api` | Public GitHub | **This repo.** Production chatbot backend. Built and deployed on IBM Cloud Code Engine. |
| `github.ibm.com/Sampreeth-Kumar/beyondtheblueprints` | IBM GitHub Enterprise | Frontend (`index.html`), story data, and application assets. |

The backend runs on IBM Cloud Code Engine, built from this **public** repository (see Deployment).  
The IBM Enterprise repository holds the frontend and is served via IBM GitHub Pages.

> **Before making any part of this project more widely accessible**: confirm that publishing the corpus (`corpus.json`, `stories.json`) and backend source on public GitHub is intentional and approved per IBM open-source and data-sharing policy.

---

## Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness + config check. Returns `git_commit`, model, story count, corpus chunk count. |
| `GET` | `/debug-retrieval?q=` | Returns raw hybrid retrieval scores for a query (no LLM call). **Gated** — requires `X-Debug-Key: <value>` header; `?key=` query-string fallback removed (URLs appear in proxy logs). Returns 404 when `DEBUG_RETRIEVAL_KEY` env var is unset (production default). |
| `POST` | `/v1/chat` | Main chat endpoint. Body: `{ "query": "...", "top_k": 3 }` |
| `POST` | `/v1/research` | Start a Deep Research job. Body: `{ "query": "..." }`. Requires an `X-API-Key` access code unless `RESEARCH_OPEN=true`. Returns `202` with a job. |
| `GET` | `/v1/research/:id` | Poll a job (`running`, `complete`, `failed`). Jobs are in memory and expire after 30 minutes. |
| `POST` | `/v1/chat-bob` | Ask Blueprints on Bob. Body: `{ "query", "conversation_history"?, "table"?: {"columns": []}, "upload_id"? }`. Handles user-defined tables, multi-turn Q&A and architecture-diagram questions; every sentence is verified against the articles. With `upload_id` it answers only from that upload. |
| `POST` | `/v1/chat-bob/upload` | Upload a PDF, DOCX, PPTX or image. Body: `{ "name", "data_base64" }` (max 8 MB). Returns `{ upload_id, ... }`. Documents are parsed in Node (Bob cannot read them); images are read by Bob vision. Uploads live in memory for 30 minutes. |
| `GET` | `/v1/chat-bob/report/:id` | Poll a cross-story report job. Returns `{ id, status: running or complete or failed, result, error }`, or 404 when unknown or expired (30 minutes). |

### Ask Blueprints on Bob (`/v1/chat-bob`)

Needs `BOB_API_KEY` and `RESEARCH_LLM=bob`. `/health` reports `chat_bob_available` and `chat_upload_available`.
Architecture diagrams are described in `research/diagram-descriptions.json` and used for diagram questions.
Measured Bob cost per call: text 0.011 to 0.023 Bobcoins, table 0.05 to 0.08, Q&A turn 0.02 to 0.05, image about 0.035. Latency 7 to 38 s.

| Variable | Default | Description |
|---|---|---|
| `CHAT_BOB_DAILY_MAX` | `500` | Requests per UTC day across all visitors. |
| `CHAT_BOB_PER_IP_PER_HOUR` | `40` | Requests per IP per hour. |
| `CHAT_BOB_MAX_CONCURRENT` | `3` | Concurrent requests. |
| `CHAT_UPLOAD_PER_IP_PER_HOUR` | `10` | Uploads per IP per hour. |



#### Cross-story report mode

A question that asks for analysis across all the stories (for example "what technical patterns emerge beyond accuracy") returns `202 { pending: true, id, status }` instead of an answer, because the report takes several Bob calls and the ingress allows 60 s. The page polls `GET /v1/chat-bob/report/:id` until `status` is `complete`; `result` then has the usual `{ answer, sources, answer_mode, story_count }`.

The report is built in `lib/chat-report.js` in two layers. Counts, share of stories per theme, the figures tables and the verbatim quotes are computed in code from the article text and are never written by the model. The model only writes the "how" bullets, and each sentence is checked with `verifySentence`. Layout: short answer first, method and caveats, theme overview table, one section per theme with a figures table, under-represented themes, seller implications (labelled Inferred), verbatim quotes, sources. Stories missing from the verified set are disclosed, and legal-hold stories are excluded.
`/debug-auth` returns 404 in all environments.

### Deep Research engine

Report sections are written by `RESEARCH_LLM`. Every sentence is then verified in Node against the
stored source quotes (`lib/research.js`), so the engine only drafts prose. `/health` reports
`research_available` and `research_engine`.

| Variable | Default | Description |
|---|---|---|
| `RESEARCH_ACCESS_CODES` | *(unset)* | Comma-separated access codes. With none set and `RESEARCH_OPEN` off, every research request returns 401. |
| `RESEARCH_OPEN` | *(unset)* | `true` lets any visitor run Deep Research with no code. Spend is then bounded only by the limits below. |
| `RESEARCH_DAILY_MAX` | `200` | Research jobs per UTC day across all visitors; further requests get 503. `0` disables the cap. |
| `RESEARCH_LLM` | `watsonx` | `bob` runs each call through `bob run` and falls back to watsonx on error. |
| `BOB_API_KEY` | *(unset)* | Bob Shell API key. Use an Inference key for a dedicated team. Store as a secret. |
| `BOB_TEAM_ID` | *(unset)* | Only needed for a `general` key type. |
| `BOB_BIN` | `bob` | Path to the Bob Shell executable. It must be installed in the image. |
| `BOB_MAX_COST` | `0.5` | Bobcoin cap per call (`--max-cost`). |
| `BOB_MAX_PROCS` | `2` | Concurrent Bob processes. |
| `BOB_TIMEOUT_MS` | `150000` | Per-call timeout. |
| `RESEARCH_MAX_CONCURRENT` | `2` | Concurrent research jobs. |
| `RESEARCH_PER_IP_PER_HOUR` | `6` | Jobs per IP per hour. |

Bob spend is charged to the owner of `BOB_API_KEY`, against that user's team Bobcoin budget. Bob runs
in an empty temp workspace with all tool groups except `read` disabled, in `ask` mode. After three
consecutive Bob failures it is skipped for five minutes and watsonx is used. Each call logs
`[bob] usage {...}` with `session_costs`, since Bob has no per-key usage report.

---

## Required environment variables

| Variable | Description |
|---|---|
| `WATSONX_API_KEY` | IBM Cloud IAM API key |
| `WATSONX_PROJECT_ID` | watsonx.ai project ID |

## Optional environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `WATSONX_URL` | `https://us-south.ml.cloud.ibm.com` | watsonx.ai region endpoint |
| `WATSONX_MODEL` | `meta-llama/llama-3-3-70b-instruct` | Inference model ID |
| `ALLOWED_ORIGINS` | `*` | Comma-separated CORS origins |
| `GIT_COMMIT` | `unknown` | Optional override — surfaced in `/health`. Set it on the Code Engine app to show the deployed commit. |
| `DEBUG_RETRIEVAL_KEY` | *(unset)* | If set, enables `/debug-retrieval` when supplied via `X-Debug-Key: <value>` header. Query-string fallback removed — never pass secrets in URLs. |

---

## Deployment (IBM Cloud Code Engine)

Project `btb-beyond-the-blueprints` (us-south), app `btb-chat-api-prod`. The image is built by the Code Engine build `btb-chat-api-test-build-l2xzr` from this repository, pinned to a commit.

```bash
ibmcloud ce build update -n btb-chat-api-test-build-l2xzr --commit <sha>
ibmcloud ce buildrun submit --build btb-chat-api-test-build-l2xzr --name <new-run-name> --wait
ibmcloud ce app update -n btb-chat-api-prod --image private.us.icr.io/btb-beyond-the-blueprints/btb-chat-api-test:latest --wait
```

Set `WATSONX_API_KEY` and `WATSONX_PROJECT_ID` on the app (preferably as a Code Engine secret).
There is no auto-deploy: pushing to `main` does not update the live service until you run the build and app update above.


### Enabling Bob for Deep Research

Deep Research runs as its own app, `btb-chat-api-bob`, separate from `btb-chat-api-prod`. The repo has a
`Dockerfile` (Node 22, with `@ibm/bob` installed). Bob Shell needs Node >= 22.15, so the Node 20 buildpack
cannot run it. The build is `btb-chat-api-bob-build` (Dockerfile strategy, branch `bob-research`):

```bash
ibmcloud ce buildrun submit -b btb-chat-api-bob-build -n <new-run-name> -w
ibmcloud ce app update -n btb-chat-api-bob --image private.us.icr.io/btb-beyond-the-blueprints/btb-chat-api-bob:latest
```

The app runs open (`RESEARCH_OPEN=true`, `RESEARCH_DAILY_MAX=200`, `ALLOWED_ORIGINS` set to the site origin) on
watsonx. Store the Bob key as a secret (never in the repo), then switch:

```bash
ibmcloud ce secret create -n btb-bob --from-literal BOB_API_KEY=<inference key>
ibmcloud ce app update -n btb-chat-api-bob --env-from-secret btb-bob --env RESEARCH_LLM=bob
```

`/health` should then show `research_engine: "bob"`. To roll back, unset `RESEARCH_LLM` (watsonx only).


Measure cost and latency before going live (needs Node >= 22.15 and `npm i -g @ibm/bob`; the key stays in
your shell only):

```bash
RESEARCH_LLM=bob BOB_API_KEY=<inference key> BOB_MAX_PROCS=3 node tools/research-run.js "How are customers using IBM Bob?"
```

Each Bob call prints `[bob] {...session_costs...}` to stderr, followed by a total of calls, Bobcoins and wall
time. Use that total times your expected traffic to set `RESEARCH_DAILY_MAX` and the team spending limit.
Measured on the deployed app (2 reports): 4 and 5 Bob calls, 0.076 and 0.095 Bobcoins per report, 59 s and 44 s wall time. Calls cost 0.014 to 0.025 Bobcoins each. A report can use up to 10 calls (about 0.2 Bobcoins), so RESEARCH_DAILY_MAX=200 caps spend at roughly 20 to 40 Bobcoins a day.






---

## CI — citation integrity tests

GitHub Actions runs `npm test` on every push and pull request to `main`.  
This is a **zero-tolerance gate**: citation test failures block the merge.

To make the gate enforceable, enable branch protection on `main`:  
Settings → Branches → Branch protection rules → Require status checks → select **"Citation integrity tests"**.

Without branch protection enabled, the CI check runs but cannot block direct pushes to `main`.

---

## Running tests

```bash
npm test
# → node test/citations.test.js
# → 34 passed, 0 failed
```

For syntax-only validation (no server startup):
```bash
node --check server.js
```

---

## Corpus

`corpus.json` (172 article chunks + transcript chunks from 14 customer video interviews) is committed to the repository so the Code Engine build needs no separate build step.

The corpus has two chunk sources:
- **Article chunks** — scraped from `articleUrl` fields in `stories.json` via `build-corpus.js`
- **Transcript chunks** — extracted from `.docx` interview recordings via `build-transcripts.js`

Each context block sent to the LLM is labelled `Source: customer video interview` or `Source: IBM blog post` so the model understands which source it's drawing from.

To add transcript chunks for new or missing transcripts:
```bash
WATSONX_API_KEY=<key> WATSONX_PROJECT_ID=<id> \
WATSONX_URL=https://us-south.ml.cloud.ibm.com \
TRANSCRIPTS_DIR=/path/to/Video_Transcripts_Roses \
node build-transcripts.js
```

To regenerate all article chunks after adding or changing stories:
```bash
WATSONX_API_KEY=<key> WATSONX_PROJECT_ID=<id> node build-corpus.js
```

To embed only the null-embedding chunks without re-crawling everything (faster):
```bash
WATSONX_API_KEY=<key> WATSONX_PROJECT_ID=<id> node patch_embed_null_chunks.js
# or: npm run embed-nulls
```
The script finds every `"embedding": null` entry in `corpus.json`, embeds only those, and writes the file back in-place. Safe to re-run; already-embedded chunks are untouched.

Then commit the updated `corpus.json`.

---

## Abuse controls

| Control | Value | Notes |
|---|---|---|
| Body size limit | 8 KB | Hard cap in `readBody()` |
| Query length | 500 chars | Checked before retrieval |
| IAM timeout | 30 s | `req.setTimeout` on token exchange |
| Embedding timeout | 30 s | `req.setTimeout` on every RAG embed |
| Chat timeout | 30 s | `req.setTimeout` on watsonx call |
| Rate limit | 30 req/IP/min | Fixed window, in-process — see comment in `server.js` for known limitations |

For production scale, use API gateway rate-limiting or a CDN WAF rule in front of this service.

---

## Citation integrity

Citation tokens are keyed on the **immutable story `.id`** (e.g. `CIT:story-25`), not the company name. This prevents collisions between stories that share a company name.

The `sources[]` array in every response is ordered to match `[S1]`, `[S2]` … in the answer text. `sources[0]` is always the story cited as `[S1]`.

See [`lib/citations.js`](lib/citations.js) for the implementation and [`test/citations.test.js`](test/citations.test.js) for the regression tests.

---

## Retrieval algorithm

1. **Vector leg** — embed query with `ibm/slate-125m-english-rtrvr-v2`, cosine-score all 172 corpus chunks, take best chunk score per story, normalise 0→1.
2. **Keyword leg** — TF-IDF overlap with synonym expansion, normalise 0→1.
3. **Combined** — 0.6 × vector + 0.4 × keyword.
4. **Domain boost** — region / industry / brand match → ×1.3.
5. **Relative threshold** — keep stories ≥ 70% of top score (self-calibrating).
6. **hasVideo post-filter** — applied when query mentions video/watch/film/clip.

---

## Open items

| # | Item | Status | Blocking for |
|---|---|---|---|
| 1 | ~~Set `GIT_COMMIT` for `/health`~~ — optional; set `GIT_COMMIT` on the Code Engine app to show the commit | **Optional** | Production auditability |
| 2 | ~~Embed null Blue Pearl story-59 chunks~~ — done in `3fce30c` | **Resolved** | Vector retrieval for story-59 |
| 3 | Confirm historical API key is revoked in IBM Cloud IAM | Open | Security |
| 4 | Enable branch protection on `main` requiring CI status check | Open | Enforceable merge gate |
| 5 | Privacy review: Formspree, Microsoft Clarity, consent notice | Open | External promotion |
| 6 | Layer 2 mocked integration tests + Layer 3 live eval suite | Open | Test coverage |
| 7 | Frontend XSS (innerHTML), accessibility (aria-modal, focus trap) | Open | Broader rollout |
