# Project Context — `kafka` (Fact-Checking / Misinformation Detection Pipeline)

> Generated from the repository at `/home/sreeharishtj/Desktop/kafka/kafka` on 2026-12-30.
> **Code is authoritative** where it disagrees with design notes; the notes in `agentic_rag2/notes/` are a dated design/decision log.

---

## 1. What this project is (and the name)

Despite the folder name `kafka`, **there is no Kafka broker in the implementation**. `idea-kafka.txt` is the original architecture sketch (Kafka ingestion → atomic claim decomposition → SVO knowledge graph → hybrid RAG → NLI + attention → Elasticsearch). The working system implements that concept as:

- **LangGraph** state machine (`backend/graph.py`, registered as `misinformation_pipeline` in `langgraph.json`)
- **FastAPI** HTTP + SSE service (`api/main.py`, `api/routes/runs.py`)
- **Next.js 16 / React 19** visualization frontend (`frontend/`) with Three.js / React Three Fiber
- **JSONL event log** (`backend/logs/<run_id>.jsonl`) as the single source of truth for live streaming, replay, and analytics
- **Cohere LLMs** + **local HuggingFace NLI / bias-NER models** + a remote **"pop_os" MCP server** (Qdrant + Neo4j + Markdown notes) + **Newsdata.io / free-search-mcp / crawl4ai** web fallback

The project is an AI372IA Team 12 course project; the 8 stated objectives are reference resolution, bias neutralization, atomic claim decomposition, stance-diverse retrieval, multi-signal verification, explainability, real-time streaming, and evaluation (see `agentic_rag2/notes/2026-11-23_project-demo-rubric.md`).

---

## 2. Repository layout

| Path | Role |
|---|---|
| `idea-kafka.txt` | Original design vision (Kafka, claim extraction, KG, hybrid RAG, NLI, attention, Elasticsearch, multi-hop) |
| `README.md` | Launch commands and example `curl` calls |
| `langgraph.json` | Exposes `./backend/graph.py:graph` as `misinformation_pipeline` for `langgraph dev` |
| `config.json` | MCP proxy config (`rag-memory` via `mcp-remote http://localhost:8765/mcp`) |
| `backend/graph.py`, `backend/state.py` | LangGraph topology, routing, aggregation, Pydantic state models |
| `backend/nodes/` | Stage A nodes `a1.py`–`a8.py`, `mcp_client.py`, scratch `open_router.py` |
| `backend/stageB/` | `Replacement/` (B1–B5), `reduction/` (B6–B8), `influence/` (B9–B10), `synthesize.py` |
| `backend/helper/` | `events.py`, `retrieve.py`, `nli.py`, `attention.py`, `search_fetch.py`, plus prototype artifacts (`articles.json`, `events.jsonl`, `timing_report.json`) |
| `backend/prompt_templates/` | `a1.json`, `a2.json`, `a3.json`, `a6.json`, `a7.json` (other prompts are inline) |
| `backend/logs/` | One `<run_id>.jsonl` per run — event source of truth |
| `api/main.py`, `api/routes/runs.py` | Active FastAPI app and run/SSE/replay endpoints |
| `api/routes/verify.py`, `verify_stream.py`, `graph.py`, `api/services/` | Legacy/disabled or empty (`graph.py` 0 bytes, `services/` empty) |
| `frontend/` | Next.js App Router UI: `/home`, `/a1`, `/a2`, `/a3`, `/a3/files`, `/run` |
| `test/` | 16 standalone `python test/<name>.py` scripts (not pytest) |
| `agentic_rag/`, `agentic_rag2/` | **Gitignored** supporting RAG/MCP stack (v1/v2) + project design notes archive |
| `.langgraph_api/` | LangGraph checkpoints/store (gitignored) |

---

## 3. End-to-end architecture

```
POST /api/runs {"sentence": "..."}
        │  api/routes/runs.py  →  run_id = uuid4().hex[:12], background _execute()
        ▼
backend/graph.py : graph.ainvoke(StageAState(session_id=run_id, query=sentence))
        │
        ├─ Stage A (linear): START → a1 → a2 → a3 → a4 → a5 → a7 → a6 → a8
        │                        (A7 decomposition runs BEFORE A6 kind classification)
        │
        ├─ fanout_stage_b: Send() per claim with route in (None, "verification")
        │       ├─ factual  → b_replacement: b1 → b2 → b3 → b4 → b5
        │       ├─ numeric  → b_reduction:   b6 → b7 → b8
        │       └─ causal   → b_influence:   b9 → b10
        │
        └─ b_aggregate → b_synthesize → END
        │
        └─ @traced(node, stage) emits node_start / node_done / node_error / node_output
        ▼
backend/helper/events.py : jsonl_sink → backend/logs/<run_id>.jsonl
        │  + in-memory sink via loop.call_soon_threadsafe(_push, ev)
        ▼
GET /api/runs/{run_id}/events (SSE live)  |  GET /api/runs/{run_id}/replay?speed=N (timed SSE)
        ▼
frontend/ EventSource → /home → /a1 → /a2 → /a3/files → /run
```

### 3.1 Stage A (`backend/nodes/`)

Text lineage: `query` (raw, immutable) → `modified_sentence` (entity-resolved, A4-patched) → `neutral_text` (A5) → `claims` (A7/A6/A8).

| Node | File | What it does |
|---|---|---|
| **A1** | `a1.py:25` | Session memory / KG grounding. Cohere generates 3–5 keywords; `asyncio.gather` of `memory_search(query, limit=5)` + `graph_find_entities` per keyword via `mcp_client.get_tools()`. Up to 5 `graph_seeds` → `graph_connected_context(seeds, hops=2, limit=50)`. Consolidates context (≤4000 chars) with Cohere; `NONE` → `already_present_in_db="no"`. Mutates `state` in place as well as returning an update. |
| **A2** | `a2.py:28` | Intent classification (`challenging \| neutral \| evaluative`, clamped confidence) via Cohere structured output. **Stored but unused downstream.** |
| **A3** | `a3.py:73` | Multi-hop / coreference resolution. `SlotPlan` produces `Slot(id, mention, question, queries, depends_on)` with `ENT1`/`ENT2` placeholders for nested relations. Dependency waves run concurrently; `_resolve_slot` calls `search_fetch(queries)` and Cohere `SlotAnswer`, accepting answers with `confidence >= 0.6`. Longest-first substitution into `state.query`; emits `Entity(..., latent=True)` and `a3_unresolved`. Mutates `state` in place. |
| **A4** | `a4.py:10` | Human-in-the-loop clarification via `langgraph.types.interrupt({"question", "unresolved"})` when `a3_unresolved` is non-empty; on resume rewrites `modified_sentence` with Cohere. Only sets `entity.resolved` when there is exactly one unresolved mention. |
| **A5** | `a5.py:32` | Bias / loaded-language neutralization. Local `newsmediabias/UnBIAS-Named-Entity-Recognition` token-classification (loaded at import, GPU if available); keeps `BIAS` entity groups with `score >= 0.65`, snaps to whole words; Cohere rewrites neutrally preserving facts/numbers. Returns `neutral_text`, `removed_spans`. |
| **A7** | `a7.py:40` | Claim decomposition (Claimify-style). Cohere `ClaimPlan` → `RawClaim(id, text, triple: RawTriple, depends_on)`: standalone claims ≤15 words, exact sections/years/numbers preserved, SVO triples ≤6 words/field, `depends_on` for causal chains. |
| **A6** | `a6.py:16` | Claim kind classification (`factual \| numeric \| subjective \| causal`) via Cohere `KindPlan`; missing IDs default to `factual`. |
| **A8** | `a8.py:11` | Routing: `factual/numeric/causal → "verification"`, `subjective → "stance"`. |

`mcp_client.py` caches `MultiServerMCPClient` tools from `POP_OS_MCP_URL` (default `https://harimcp.shares.zrok.io/metamcp/pop_os/mcp`, `streamable_http`, `x-api-key: POP_OS_MCP_API_KEY`), keyed by `t.name.split("__")[-1]`. `open_router.py` is an unimported scratch script.

### 3.2 Stage B (`backend/stageB/`)

`fanout_stage_b` (`graph.py:60`) dispatches one `Send(target, StageBState(session_id, claim))` per claim with `route in (None, "verification")`. `pick_stage_b_branch` (`graph.py:52`): `numeric → b_reduction`; `causal`/`subjective` or non-empty `depends_on → b_influence`; else `b_replacement`. Track wrappers `_run_replacement` / `_run_reduction` / `_run_influence` pass `config` explicitly so events land in the same run log; `StageAState.claim_results` uses the `add` reducer to merge parallel results.

**Replacement track (factual):**
- **B1** `Replacement/b1.py`: `hybrid_retrieve(claim.text, [subj, obj], mcp_call=mcp_call)` → `queries`, `evidence`.
- **B2** `b2.py`: `classify_nli_pairs` (in `to_thread`) + `aggregate_nli_verdict` → `ClaimVerificationResult`.
- **B3** `b3.py`: Input×Gradient trigger tokens; target `CONTRADICTION` if `REFUTED` else `ENTAILMENT`; picks max-probability evidence chunk, skips if `INSUFFICIENT_EVIDENCE` or prob `< 0.3`.
- **B4** `b4.py`: `source_stance` mapping (`ENTAILMENT→supporting`, `NEUTRAL→neutral`, `CONTRADICTION→opposing`) + `stance_distribution`.
- **B5** `b5.py`: `score_specificity` (zero-shot NLI) → `specificity_score`.

**Reduction track (numeric):**
- **B6** `reduction/b6.py`: like B1 but `_numeric_first` stable-sorts chunks containing `\d|%|₹` to the front (B7 reads only top 5).
- **B7** `b7.py`: `classify_nli_pairs` + Cohere `verify_numeric_claim` concurrently; `combine_verdicts` with `NUM_MIN_CONF = 0.60` (numeric REFUTED ≥0.60 wins; numeric SUPPORTED vs NLI REFUTED → `INSUFFICIENT_EVIDENCE` with `conflict=True`; else `INSUFFICIENT_EVIDENCE`). Conflict / `decided_by` / NLI verdict are encoded in `rationale` tags because the model has no dedicated fields. Populates `claimed_value`, `evidence_value`, `stance_distribution`.
- **B8** `b8.py`: numeric-focused attention; premise chosen by `evidence_value` substring match else max target probability; `numeric_only=True`, no probability gate; `ensure_claimed_value` injects the claimed figure token if missing.

**Influence track (causal / dependent):**
- **B9** `influence/b9.py`: `hybrid_retrieve` preserving RRF order.
- **B10** `b10.py`: `classify_nli_pairs` + `score_specificity` in one `to_thread`; `evaluate_influence_verdict` with `CAUSAL_MIN_CONF = 0.70` downgrades low-confidence or conflicting causal/influence claims to `INSUFFICIENT_EVIDENCE` (`decided_by="causal_guard"`). No attention tokens.

**Aggregation & synthesis (`graph.py:100`, `synthesize.py:64`):**
- `b_aggregate` orders results in A7 claim order, drops claims without a result, and applies the prerequisite rule: if any `dep_id` in `claim.depends_on` is `REFUTED` and this claim is `SUPPORTED`, downgrade to `INSUFFICIENT_EVIDENCE` with `[downgraded_by=prerequisite_refuted:<ids>]`.
- `b_synthesize` computes `overall_verdict` by precedence (`SUPPORTED`, `REFUTED`, both → `MIXED`, `REFUTED` present → `PARTIALLY_REFUTED`, `SUPPORTED` present → `PARTIALLY_SUPPORTED`, `CONFLICTING`, else `INSUFFICIENT_EVIDENCE`) and calls Cohere `command-a-03-2025` (temp 0.1) for a 3–6 sentence `final_statement` with inline `[Source Title](URL)` citations; falls back to a template statement if no `COHERE_API_KEY` or on error.

### 3.3 State schema (`backend/state.py`)

- `Entity(mention, resolved, latent)`, `Triple(subj, rel, obj)`, `Claim(id, text, triple, kind, route, depends_on)`, `MemoryState(consolidated_context, entities)`, `EvidenceItem(chunk_id, url, source, text, dense_score, rrf_score, nli_label, nli_conf, nli_probs, source_stance)`.
- `ClaimVerificationResult` (alias `VerificationResult`): `claim_id`, `claim_text`, `kind`, `verdict` (`SUPPORTED | REFUTED | INSUFFICIENT_EVIDENCE | CONFLICTING`), `confidence`, `rationale`, `queries`, `evidence`, `trigger_tokens`, `stance_distribution`, `specificity_score`, `claimed_value`, `evidence_value`.
- `StageAState`: required `session_id`, `query` (never overwritten); `errors` and `claim_results` use `add` reducer; fields grouped by stage (A1 `already_present_in_db`, `memory`, `graph_seeds`, `retrieved_chunks`; A2 `intent`, `intent_conf`; A3 `given_sentence`, `modified_sentence`, `entities`, `triples`, `a3_unresolved`, `a3_*`; A4 `needs_clarification`, `clarification_*`; A5 `neutral_text`, `removed_spans`; A6/A7/A8 + Stage B `claims`, `claim_results`, `final_results`, `overall_verdict`, `final_statement`).
- `StageBState`: `session_id`, `claim`, `queries`, `evidence`, `result`, `errors`. `StageBParentState` is defined but unused. `crawl_event_queue` ContextVar is only used by the disabled legacy stream route.

### 3.4 Helpers (`backend/helper/`)

| Module | Key behavior |
|---|---|
| `events.py` | Run-scoped emitter. `LOG_DIR = EVENTS_LOG_DIR or backend/logs`. `start_run(run_id, sinks, log_to_file)` returns `_emit` stamping `{"t", "ts", "run_id", "type", **data}`; `end_run`, `emit`, `read_run`; `_safe()` trims payloads (600-char strings, 20 items, 40 keys, depth 6); `@traced(node, stage)` wraps sync/async nodes and emits `node_start`, `node_done(ms)`, `node_error`, `node_output`, attaching `claim_id`/`claim_kind` for Stage B. |
| `nli.py` | `NLI_MODEL` default `MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli`, lazy thread-safe load (FP16 CUDA / FP32 CPU). `classify_nli_pairs(claim_text, evidence_items, min_conf=0.60, batch_size=8)` — **premise = evidence[:1400] first, hypothesis = claim second**, max_length 512, low-confidence → NEUTRAL. `aggregate_nli_verdict` uses RRF-weighted `P(ENTAILMENT)` vs `P(CONTRADICTION)`, `best_sure < 0.5 → INSUFFICIENT_EVIDENCE`, `conflict = lose >= 0.5*win`. `verify_numeric_claim` (Cohere `NumericCheck` on top 5 × 650 chars). `score_specificity` (zero-shot NLI). |
| `attention.py` | `extract_trigger_tokens(claim_text, premise_text, target_label, top_k=5, numeric_only=False)` — **Input × Gradient** on the NLI model (`SCALE=1024.0` for fp16), `sequence_ids(0)` splits evidence (0) vs claim (1), SentencePiece `▁` word merging, positive-salience tokens normalized by max, returns `top_k` per side as `{"token","score","side"}`. |
| `retrieve.py` | `hybrid_retrieve(claim_text, triple_entities, mcp_call, top_k=6, min_local_hits=3, skip_web_fallback=False)`. Cohere `QueryVariants(original, neutral, negation)`; if `mcp_call`: 3 `memory_search(limit=8)` + `graph_find_entities` per non-`^ENT\d+$` entity + `graph_connected_context(hops=1, limit=30)` → `_graph_facts`; `_rrf_fuse` (`RRF_K=60`, `GRAPH_WEIGHT=0.5`, dedup by `text[:160]`); if `n_local < min_local_hits`, `search_and_fetch` web fallback re-ranked by word overlap. Emits `retrieval_*` events. |
| `search_fetch.py` | `MAX_URLS=12`, `MAX_CHARS=15_000`, skips social domains. Newsdata.io (`NEWSDATA_API_KEY`) + `uvx free-search-mcp` (stdio, serialized by `asyncio.Lock` for one Chrome profile) → `crawl4ai.AsyncWebCrawler` headless Chromium with `PruningContentFilter(threshold=0.45)`. Emits `fetch_*`, `search_*`, `url_queued`, `crawl_*`. |

### 3.5 External models, services, and env vars

- **Cohere**: `COHERE_MODEL` (default `command-a-03-2025`, temp 0) for A1–A7, query variants, numeric check; `COHERE_API_KEY` for `b_synthesize`. LangSmith `@traceable` on A1 and `app_run_id` metadata in `runs.py`.
- **Local HF**: `newsmediabias/UnBIAS-Named-Entity-Recognition` (A5, import-time load) and `MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli` (override `NLI_MODEL`, lazy load).
- **Remote MCP `pop_os`**: `POP_OS_MCP_URL`, `POP_OS_MCP_API_KEY` — Qdrant + Neo4j + notes tools.
- **Web**: `NEWSDATA_API_KEY`, `uvx free-search-mcp`, crawl4ai/Chromium.
- **Events**: `EVENTS_LOG_DIR` (backend and frontend `newestLog.ts` share this), `PIN_RUN` (frontend replay pinning).
- **Frontend**: `NEXT_PUBLIC_API_URL` (active, default `http://localhost:8000`), `NEXT_PUBLIC_GRAPH_URL` (default `http://localhost:8080`), `NEXT_PUBLIC_API` (only in unused `runStore.ts`).
- `.env` and `frontend/.env.local` exist locally (gitignored); do not commit them.

---

## 4. Event system and HTTP API

**Event envelope** (`backend/helper/events.py:59`): `{"t": seconds_since_run_start, "ts": unix_time, "run_id": ..., "type": ..., **payload}`. `backend/logs/<run_id>.jsonl` is the single source of truth for replay, evidence, and analytics.

Event types: lifecycle (`run_queued`, `run_start`, `run_result`, `run_done`, `run_error`), node tracing (`node_start`, `node_done`, `node_error`, `node_output`), search/fetch (`fetch_start`, `fetch_done`, `search_start`, `search_done`, `search_error`, `url_queued`, `crawl_start`, `crawl_done`), retrieval (`retrieval_start`, `query_variants`, `local_retrieval`, `web_fallback`, `web_fallback_error`, `retrieval_done`).

**`api/main.py`** — FastAPI "Fact Checking API" v1.1.0, CORS for `localhost:3000` / `127.0.0.1:3000`, includes `runs.router` at `/api`. `GET /` and `GET /api/health`. Legacy `verify` / `verify_stream` routers are imported in `try/except ImportError` and **disabled at runtime** because they do `from backend.nodes.a3 import a3` (A3 is now a `run` function, not a compiled graph).

**`api/routes/runs.py`** (active):
- `POST /api/runs` — `{"sentence": str (1..5000)}` → `{"run_id": <12-hex>, "events_url": "/api/runs/{run_id}/events"}`; starts `_execute` as a background task with `StageAState(session_id=run_id, query=sentence)` and `config={"configurable": {"run_id": run_id}, "metadata": {"app_run_id": run_id}}`. `asyncio.Semaphore(2)` concurrency, `KEEP_FINISHED=20` in-memory runs. Pipeline continues after browser disconnect.
- `GET /api/runs/{run_id}/events` — SSE live (`id: {idx}\ndata: {json}\n\n`, no `event:` field), `Last-Event-ID` resume, 15s `: ping` heartbeat; falls back to instant file replay if the run is no longer in memory.
- `GET /api/runs/{run_id}/replay?speed=1.0` — timed SSE replay from JSONL, speed clamped `[0.1, 20]`, gaps capped at `MAX_REPLAY_GAP_S=3.0`.
- `GET /api/runs/{run_id}` — `{summary..., "events": [...]}`; `GET /api/runs?limit=20` — recent runs by log mtime.

---

## 5. Frontend (`frontend/`)

Next.js `16.4.5`, React `19.3.0`, TypeScript, Three.js `0.187`, `@react-three/fiber` `9.8`, `react-force-graph-3d`, `reactflow`, `zustand`, `lucide-react`. `next.config.ts` enables `cacheComponents: true`, `partialPrefetching: true`, and rewrites `/events.jsonl → /api/replay/events`, `/articles.json → /api/replay/articles`. `frontend/AGENTS.md` warns that this Next.js version has breaking changes — read `node_modules/next/dist/docs/` before writing code.

**Client flow:** `home/page.tsx` submits via `startVerify()` (`app/lib/verifyClient.ts` → `app/a3/files/live.ts`: `POST /api/runs`, then `EventSource /api/runs/{id}/events`, resolves on `run_done`/`run_error`), plays a laser-beam animation, and routes to `/a1`. `verifyClient.ts` translates raw `node_output` for `a1`/`a2` into legacy events so `/a1` and `/a2` pages were unchanged; `sessionStorage.verify:lastSentence` preserves the sentence across navigation.

| Route | File | Purpose |
|---|---|---|
| `/home` | `app/home/page.tsx` | Sentence input + laser animation, starts run and navigates to `/a1` |
| `/a1` | `app/a1/page.tsx` | Full-screen `Graph3D` (seeds from `a1.graph_seeds`), memory/chunk cards, status panel |
| `/a2` | `app/a2/page.tsx` | Intent orb (`challenging\|neutral\|evaluative`), confidence bar |
| `/a3` | `app/a3/page.tsx` | Standalone "Wire routing test" demo (A* wire router on a 4×3 grid, R3F + Bloom); no backend calls |
| `/a3/files` | `app/a3/files/page.tsx` | Search & fetch replay: loads `/events.jsonl` + `/articles.json` or live `streamVerify`; `model.ts` builds jobs/crawls/wires with time-compression `Warp`; R3F glowing wires + 96 flow particles, pause/play/speed/scrub controls |
| `/run` | `app/run/page.tsx` | Full pipeline dashboard: inline raw Three.js `Pipeline3D`, Stage A/B chip bars, node detail drawer, verdict & evidence (stance distribution + attention tokens), step timings, ingestion stats, evaluation panel |

**Replay helpers:** `app/lib/newestLog.ts` picks the newest `backend/logs/*.jsonl` by mtime (or `PIN_RUN`); `app/api/replay/events/route.ts` serves it as `application/x-ndjson`; `app/api/replay/articles/route.ts` derives an article map from `crawl_done` events.

**Components:** `app/components/Graph3D.tsx` (force-graph-3d + SpriteText + UnrealBloomPass; fetches `${NEXT_PUBLIC_GRAPH_URL}/api/graph?limit=10000`, holds 7s, then focused 2-hop `?seed=...&hops=2`; only used by `/a1`; the graph service at `:8080` lives in `agentic_rag2/viz.py`, not in `api/`). `app/components/Pipeline3D.tsx` (R3F 6-lane crawl viz) is **unused** — `/run` defines its own inline `Pipeline3D`. `app/lib/runStore.ts` and `app/lib/crawlAdapter.ts` are also unused. `app/page.tsx` is stock Next.js starter; real entry is `/home`.

---

## 6. Supporting RAG/MCP stack (`agentic_rag/`, `agentic_rag2/`)

Both directories are **gitignored** and are two iterations of the same standalone `rag-memory` MCP + temporal knowledge-graph stack (Qdrant 6333, Neo4j 7474/7687, MCP 8765, viz 8080), not part of the application source. They provide the memory/graph tools that the pipeline calls through the remote `pop_os` MetaMCP endpoint, and `agentic_rag2/notes/` is the project's design log.

- **`agentic_rag/` (v1)**: `memory_mcp.py`, `agent_tools.py`, `facts.py`, `consolidate.py`, Docker stack, and a fictional test-story `vault/`.
- **`agentic_rag2/` (v2)**: `server.py` (MCP tools: `memory_search`, `memory_store*`, `notes_*`, `graph_find_entities`, `graph_connected_context`, `graph_read_cypher`, `graph_record_fact`, `graph_supersede_fact`, `graph_expire_fact`, GraphXR styling, `backup_now`), `qdrant.py` (dense `nomic-embed-text` + BM25 hybrid), `neo4js.py` (`(:Entity)-[:FACT {valid_from, valid_until, source_chunk}]->(:Entity)`; supersession never deletes), `tracker.py` (SQLite pending/processed/failed queue), `mdstore.py` (Markdown notes with `<!-- chunk_id: ... -->`), `agent.py` (LangGraph consolidation `fetch → extract → judge → write → finish`), `viz.py` + `index.html` (3D graph viewer on 8080, `/api/graph`), `gateway_python/rag_waker.py` (on-demand Docker/Ollama waker), `main_mcp_gateway/metamcp/` (vendored MetaMCP), `backup.py` + `backups/` (many timestamped snapshots).

**Storage policy** (`agentic_rag2/notes/2026-11-03_rules.md`): one Markdown note + one Qdrant tag per stage/step, shared graph linking step nodes to tag/note nodes, canonical entity spelling, `FACT` edges with `valid_from` and `source_chunk`, supersede/expire instead of delete, write order **note → Qdrant → graph**. Exception for code/frontend records: Markdown + Qdrant only, no graph facts.

**Key design notes** (all under `agentic_rag2/notes/`, dated; earlier versions may be superseded by current code):
- `2026-11-01_fact-checking-project.md` — origin, worked examples, risks, three-container design
- `2026-11-03_rules.md`, `2026-11-03_fact-checking-code-frontend-handoff.md`, `2026-11-03_fact-checking-project-code.md`, `2026-11-03_news-crawler-stage-a3.md`
- `2026-11-22_stage-a-architecture.md` — authoritative Stage A overview; plus `2026-11-01_stagea-a1.md`, `2026-11-02_stagea-a2.md`, `2026-11-03_stagea-a3.md`, `2026-11-22_stagea-a3.md`, `2026-11-22_a3-hop-by-hop-entity-resolution.md`, `2026-11-22_stagea-a5.md`, `2026-11-22_stagea-a7.md`
- `2026-11-23_misinformation-detection-stage-b.md`, `2026-11-23_stageb-helper-{retrieve,nli,attention}.md`, `2026-11-23_stageb-b{6,7,8,9,10}.md`
- `2026-11-23_frontend-{events,a3,a3-files,a1-a2-client,replay-endpoints}.md`, `2026-11-23_project-demo-rubric.md`
- `2026-11-22_a3-tmp-*.md` are transient test-run summaries, not design docs.

---

## 7. Tests (`test/`)

Standalone scripts run as `python test/<name>.py` (not pytest): `a1_test.py`–`a8_test.py` cover Stage A nodes (A4 builds its own `StateGraph` with `InMemorySaver` to test `interrupt`/resume); `b1-b5_test.py` uses `mock_mcp_call` for end-to-end Replacement; `b6_test.py`, `b7_test.py`, `b8_test.py`, `b9_test.py`, `b10_test.py` have offline stubbed defaults plus `--live` modes; `nli_test.py` and `stage_b_helper_test.py` exercise the helpers directly. Several A-stage tests call live Cohere/HF models.

---

## 8. Current status, known gaps, and working tree

**Working tree (as of 2026-12-30, branch `hari_pop_os`, HEAD `8c836fb`):**
- `M frontend/app/api/replay/events/route.ts` — **emptied to 0 bytes** (16 lines deleted). `/events.jsonl` rewrite now returns an empty 200, breaking replay loading in `/run` and `/a3/files` (which falls back to `makeSample()`). Restore the handler from HEAD to fix replay.
- `M frontend/app/components/Graph3D.tsx` — uncommitted compact refactor (579 → 188 lines): new `customData`/`height`/`onNodeClick` props, `HOLD_MS=7000`, `LABELS=120`, `PENDING` dim material + glow caching, `ResizeObserver`, stronger bloom `(0.85, 0.7, 0.14)`, removed `focusedRequested` guard.
- Modified/untracked `.pyc` files and `backend/logs/7cd8f2d701b1.jsonl` (a real MGNREGA/VBG-RAMG run log used by `newestLog()`).

**Known implementation gaps / gotchas:**
1. **Stage B never hits local Qdrant/Neo4j in the live graph.** `b1`/`b6`/`b9` call `hybrid_retrieve` with `mcp_call=None`, and `graph.py` invokes `mod.run` with only `state`, so `if mcp_call:` in `retrieve.py` is always False → `web_fallback` fires for every claim. Tests inject `mock_mcp_call` to exercise local retrieval. `mcp_client.get_tools()` is only used by A1.
2. **A4 `interrupt()` is unusable in the API path.** `graph = build()` has no checkpointer and `runs.py` calls `graph.ainvoke` with no `thread_id`; unresolved mentions raise `GraphInterrupt` caught as `run_error` (seen in `backend/logs/7cd8f2d701b1.jsonl`). `test/a4_test.py` works only because it builds its own graph with `InMemorySaver`.
3. **Subjective claims are routed but never verified.** A8 sets `route="stance"`, `fanout_stage_b` only dispatches `route in (None, "verification")`, and `b_aggregate` drops claims with no result; the `"subjective"` branch in `pick_stage_b_branch` is unreachable and no stance-analysis node exists.
4. **Legacy `/api/verify` and `/api/verify/stream` are disabled** (broken `from backend.nodes.a3 import a3`); `api/routes/graph.py` and `api/services/` are empty.
5. **`CONFLICTING` verdict is never produced** by Stage B nodes; conflicts are encoded in `rationale` tags, making the `CONFLICTING` branch in `synthesize.py` dead.
6. **Unused state fields / dead code**: A2 `intent` is unused; `retrieved_chunks`, `a3_run_id`, `a3_queries`, `a3_skipped_crawl`, `a3_ingested_articles`, `a3_articles`, `chunk_ids`, `clarification`, `StageBParentState`, `crawl_event_queue`, `nodes/open_router.py`, `frontend/app/lib/runStore.ts`, `crawlAdapter.ts`, `components/Pipeline3D.tsx` are not used by the active flow.
7. **Frontend inconsistencies**: two env var names (`NEXT_PUBLIC_API_URL` active vs `NEXT_PUBLIC_API` unused); `/results.json` fetched by `/run` has no rewrite or file; `Graph3D.tsx` depends on an external graph service at `localhost:8080` (`agentic_rag2/viz.py`); A1 and A3 mutate `state` in place; B5 calls `score_specificity` synchronously while other GPU work uses `to_thread`; A4 only resolves `entity.resolved` for a single unresolved mention.
8. **Demo risks noted in the rubric**: need a clear `SUPPORTED`/`REFUTED` run with non-empty `trigger_tokens`; evaluation accuracy/F1 not yet measured; neutral query variants can drop entities; captcha pages can be marked `ok=true`.

---

## 9. Quick start

```bash
# 1. MCP proxy / supporting rag-memory stack (optional for local memory/graph)
npx -y @leeroy/mcp-superassistant-proxy@latest --config ./config.json --outputTransport http

# 2. Backend API (port 8000)
uvicorn api.main:app --reload --host 0.0.0.0 --port 8000

# 3. Frontend (port 3000)
cd frontend && npm install && npm run dev
# Optional: PIN_RUN=<run_id> npm run dev  to pin replay to a specific log
```

Example run:
```bash
curl -X POST localhost:8000/api/runs -H 'content-type: application/json' \
  -d '{"sentence":"MGNREGA was replaced with the VBG-RAMG Yojana, and person-days were cut by 40%"}'
curl -N localhost:8000/api/runs/<run_id>/events
```

`langgraph dev` uses `langgraph.json` to serve `misinformation_pipeline` from `backend/graph.py:graph`.
