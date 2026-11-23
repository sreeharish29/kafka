import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.stageB.Replacement import b1, b2, b3, b4, b5
from backend.state import Claim, StageBState, Triple


MOCK_QDRANT_DOCS = [
    {
        "chunk_id": "chk-001",
        "score": 0.92,
        "source": "PIB Press Release",
        "metadata": {"document_title": "PIB: Union Cabinet approves VB-G RAM G", "url": "https://pib.gov.in/vb-g-ram-g"},
        "text": (
            "In January 2026, the Union Cabinet approved the Viksit Bharat Guarantee for Rozgar "
            "and Ajeevika Mission (VB-G RAM G) to replace the Mahatma Gandhi National Rural "
            "Employment Guarantee Act (MGNREGA)."
        ),
    },
    {
        "chunk_id": "chk-002",
        "score": 0.88,
        "source": "Reuters India",
        "metadata": {"document_title": "Reuters: Rural employment overhaul", "url": "https://reuters.com/india/vbg-ramg"},
        "text": (
            "The Government of India officially replaced MGNREGA with the VB-G RAM G rural "
            "employment framework across all states."
        ),
    },
    {
        "chunk_id": "chk-003",
        "score": 0.70,
        "source": "Critic Blog",
        "metadata": {"document_title": "Blog: MGNREGA remains active", "url": "https://example.org/blog"},
        "text": "MGNREGA has not been replaced and continues unchanged without any new law.",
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


async def main():
    claim = Claim(
        id="C1",
        text="Government of India replaced MGNREGA with VB-G RAM G in January 2026.",
        triple=Triple(subj="Government of India", rel="replaced", obj="MGNREGA with VB-G RAM G"),
        kind="factual",
        route="verification",
        depends_on=[],
    )
    state = StageBState(session_id="test-b1-b5", claim=claim)

    # B1: Stance-Diverse Hybrid Retrieval
    state = state.model_copy(update=await b1.run(state, mcp_call=mock_mcp_call))
    print("\n[B1] Queries:", state.queries)
    print(f"[B1] Retrieved {len(state.evidence)} RRF chunks")
    assert len(state.evidence) > 0

    # B2: NLI Classification + Verdict Aggregation
    state = state.model_copy(update=await b2.run(state))
    print(f"[B2] Verdict: {state.result.verdict} (conf={state.result.confidence})")
    for e in state.evidence:
        print(f"     {e.source[:28]:28} ent={e.nli_probs.get('ENTAILMENT')} "
              f"con={e.nli_probs.get('CONTRADICTION')} neu={e.nli_probs.get('NEUTRAL')} rrf={e.rrf_score:.4f}")
    assert state.result.verdict in ("SUPPORTED", "REFUTED")

    # B3: Attention / Trigger Token Extraction
    state = state.model_copy(update=await b3.run(state))
    print("[B3] Trigger Tokens:", state.result.trigger_tokens)
    assert len(state.result.trigger_tokens) > 0

    # B4: Source Stance Detection
    state = state.model_copy(update=await b4.run(state))
    print("[B4] Source Stances:", [(e.source, e.source_stance) for e in state.evidence])
    print("[B4] Stance Distribution:", state.result.stance_distribution)
    assert sum(state.result.stance_distribution.values()) == len(state.evidence)

    # B5: Zero-Shot Model Specificity Score
    state = state.model_copy(update=await b5.run(state))
    print("[B5] Specificity Score:", state.result.specificity_score)
    assert 0.0 <= state.result.specificity_score <= 1.0

    print("\n=== FINAL VERIFIED CLAIM RESULT (C1) ===")
    print(state.result.model_dump_json(indent=2, exclude={"evidence"}))
    print("\n[PASS] Replacement pipeline (B1 -> B5) verified end-to-end!")


if __name__ == "__main__":
    asyncio.run(main())