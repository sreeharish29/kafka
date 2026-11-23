import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.helper.attention import extract_trigger_tokens
from backend.helper.nli import (
    aggregate_nli_verdict,
    classify_nli_pairs,
    verify_numeric_claim,
)
from backend.helper.retrieve import hybrid_retrieve


# Deterministic mock of pop_os MCP tools (Qdrant + Neo4j) for fast offline testing
MOCK_QDRANT_DOCS = [
    {
        "chunk_id": "chk-001",
        "score": 0.91,
        "source": "PIB Press Release",
        "metadata": {"document_title": "PIB: Union Cabinet approves VB-G RAM G", "url": "https://pib.gov.in/vb-g-ram-g"},
        "text": (
            "The Union Cabinet approved the Viksit Bharat Guarantee for Rozgar and Ajeevika Mission "
            "(VB-G RAM G) to replace the Mahatma Gandhi National Rural Employment Guarantee Act (MGNREGA)."
        ),
    },
    {
        "chunk_id": "chk-002",
        "score": 0.87,
        "source": "Reuters India",
        "metadata": {"document_title": "Reuters: Rural employment overhaul", "url": "https://reuters.com/india/vbg-ramg"},
        "text": (
            "India's new rural employment framework VB-G RAM G replaces MGNREGA and introduces "
            "a 12% average reduction in peak seasonal person-days in select districts, not 40%."
        ),
    },
    {
        "chunk_id": "chk-003",
        "score": 0.72,
        "source": "Stale Opinion Blog",
        "metadata": {"document_title": "Blog: MGNREGA unchanged", "url": "https://example.org/blog"},
        "text": "MGNREGA remains completely untouched and no replacement scheme has been approved.",
    },
]


async def mock_mcp_call(tool_name: str, args: dict):
    if tool_name == "memory_search":
        return {"results": MOCK_QDRANT_DOCS}
    if tool_name == "graph_find_entities":
        return {"entities": [{"key": "vb-g ram g", "name": "VB-G RAM G"}, {"key": "mgnrega", "name": "MGNREGA"}]}
    if tool_name == "graph_connected_context":
        return {
            "nodes": [
                {"key": "government of india", "name": "Government of India"},
                {"key": "vb-g ram g", "name": "VB-G RAM G"},
                {"key": "mgnrega", "name": "MGNREGA"},
            ],
            "edges": [
                {
                    "id": "fact-101",
                    "source": "vb-g ram g",
                    "target": "mgnrega",
                    "predicate": "replaces",
                    "label": "replaces",
                    "valid_from": "2026-01-15T00:00:00Z",
                    "confidence": 0.95,
                }
            ],
        }
    return {}


async def test_factual_pipeline():
    print("\n=== 1. FACTUAL CLAIM TEST (B1 Retrieve -> B2 NLI -> B3 Attention) ===")
    claim = "Government of India replaced MGNREGA with VB-G RAM G."

    ret = await hybrid_retrieve(
        claim_text=claim,
        triple_entities=["Government of India", "MGNREGA", "VB-G RAM G"],
        mcp_call=mock_mcp_call,
        top_k=4,
        skip_web_fallback=True,
    )
    print("Query Variants:", ret["queries"])
    assert len(ret["evidence"]) > 0, "Expected fused RRF evidence items"

    scored = classify_nli_pairs(claim, ret["evidence"])
    for item in scored:
        print(f"  [{item['source']}] rrf={item['rrf_score']:.4f} -> {item['nli_label']} ({item['nli_conf']})")

    agg = aggregate_nli_verdict(scored)
    print("Aggregate Verdict:", agg)
    assert agg["verdict"] == "SUPPORTED", f"Expected SUPPORTED, got {agg}"

    top_entailing = next(e for e in scored if e["nli_label"] == "ENTAILMENT")
    triggers = extract_trigger_tokens(
        claim_text=claim,
        premise_text=top_entailing["text"],
        target_label="ENTAILMENT",
        top_k=4,
    )
    print("B3 Trigger Tokens:", triggers)
    assert len(triggers) > 0, "Expected non-empty trigger tokens"


async def test_numeric_pipeline():
    print("\n=== 2. NUMERIC CLAIM TEST (B6 Retrieve -> B7 Numeric NLI -> B8 Numeric Attention) ===")
    claim = "Government of India slashed rural employment person-days by 40% under VB-G RAM G."

    ret = await hybrid_retrieve(
        claim_text=claim,
        triple_entities=["Government of India", "VB-G RAM G"],
        mcp_call=mock_mcp_call,
        top_k=4,
        skip_web_fallback=True,
    )

    num_res = await verify_numeric_claim(claim, ret["evidence"])
    print("B7 Numeric Check:", num_res)
    assert num_res["verdict"] == "REFUTED", f"Expected REFUTED on numeric magnitude, got {num_res}"

    top_premise = ret["evidence"][0]["text"]
    flagged = extract_trigger_tokens(
        claim_text=claim,
        premise_text=top_premise,
        target_label="CONTRADICTION",
        top_k=2,
        numeric_only=True,
    )
    print("B8 Flagged Numeric Tokens:", flagged)
    assert any("40" in t["token"] for t in flagged), f"Expected '40%' to be flagged, got {flagged}"


async def main():
    await test_factual_pipeline()
    await test_numeric_pipeline()
    print("\n[PASS] All Stage B helper tests (retrieve, nli, attention) succeeded!")


if __name__ == "__main__":
    asyncio.run(main())