import asyncio
import os
import re
import sys
from pathlib import Path

from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.helper import search_fetch

LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)
RRF_K, GRAPH_WEIGHT = 60, 0.5                # graph facts are short, weak NLI premises
PLACEHOLDER = re.compile(r"^ENT\d+$", re.I)  # latent entities from A3


class QueryVariants(BaseModel):
    original: str
    neutral: str
    negation: str


VARIANT_LLM = LLM.with_structured_output(QueryVariants)
PROMPT = ("Write 3 short search queries to verify this claim: original (exact entities, numbers, action), "
          "neutral (objective keywords, no conclusion), negation (targets fact-checks, clarifications, "
          "refutations).\n\nClaim: {claim}")


def _doc(text, source, score, chunk_id=None, url=None):
    return {"chunk_id": chunk_id, "url": url, "source": source, "text": text, "dense_score": score}


def _qdrant_doc(r):
    m = r.get("metadata") or {}
    return _doc(r["text"].strip(), m.get("document_title") or r.get("source") or "qdrant",
                float(r.get("score", 0.0)), r.get("chunk_id"), m.get("url"))


def _graph_facts(ctx):
    names = {n["key"]: n.get("name", n["key"]) for n in ctx.get("nodes", []) if "key" in n}
    facts = []
    for e in ctx.get("edges", []):
        s, t = (names.get(e.get(k, ""), e.get(k, "")) for k in ("source", "target"))
        rel = e.get("label") or e.get("predicate", "").replace("_", " ")
        vf = e.get("valid_from", "")
        text = f"{s} {rel} {t}".strip() + (f" (valid_from: {vf[:10]})" if vf else "")
        facts.append(_doc(text, "neo4j_graph", float(e.get("confidence", 0.85)), e.get("source_chunk") or e.get("id")))
    return sorted(facts, key=lambda d: d["dense_score"], reverse=True)


def _rrf_fuse(ranked_lists, k=RRF_K):  # rank only, never raw scores (different scales)
    fused = {}
    for docs, weight in ranked_lists:
        for rank, d in enumerate(docs):
            e = fused.setdefault(d["text"][:160], {**d, "rrf_score": 0.0})
            e["dense_score"] = max(e["dense_score"], d["dense_score"])
            e["rrf_score"] += weight / (k + rank + 1)
    return sorted(fused.values(), key=lambda x: x["rrf_score"], reverse=True)


async def hybrid_retrieve(claim_text, triple_entities=None, mcp_call=None, top_k=6,
                          min_local_hits=3, skip_web_fallback=False) -> dict:
    v = (await VARIANT_LLM.ainvoke(PROMPT.format(claim=claim_text))).model_dump()
    queries = [v["original"], v["neutral"], v["negation"]]
    qdrant_lists, graph, web = [], [], []

    if mcp_call:
        ents = [e.strip() for e in (triple_entities or []) if e and e.strip() and not PLACEHOLDER.match(e.strip())]
        calls = [mcp_call("memory_search", {"query": q, "limit": 8}) for q in queries]
        calls += [mcp_call("graph_find_entities", {"query": e, "limit": 5}) for e in ents]
        seeds = []
        for i, res in enumerate(await asyncio.gather(*calls, return_exceptions=True)):
            if isinstance(res, Exception) or not res:
                continue
            items = res.get("results" if i < 3 else "entities", []) if isinstance(res, dict) else res
            if i < 3:  # Qdrant already ran dense+BM25; keep its rank order
                qdrant_lists.append([_qdrant_doc(r) for r in items if (r.get("text") or "").strip()])
            else:
                seeds += [n for o in items if (n := (o.get("name") or o.get("key")) if isinstance(o, dict) else str(o))]
        if seeds:
            try:
                ctx = await mcp_call("graph_connected_context",
                                     {"seeds": list(dict.fromkeys(seeds))[:6], "hops": 1, "limit": 30})
                graph = _graph_facts(ctx) if isinstance(ctx, dict) else []
            except Exception:
                pass

    if len({d["text"][:160] for lst in qdrant_lists for d in lst}) < min_local_hits and not skip_web_fallback:
        fetched = await search_fetch.search_and_fetch(queries, max_results_per_query=3)
        web = [_doc(t[:1500], a.get("title") or a.get("url") or "web", 0.0, url=a.get("url"))
               for a in fetched if (t := (a.get("text") or a.get("snippet") or "").strip())]

    lists = [(lst, 1.0) for lst in qdrant_lists] + [(graph, GRAPH_WEIGHT), (web, 1.0)]
    return {"queries": v, "evidence": _rrf_fuse(lists)[:top_k]}