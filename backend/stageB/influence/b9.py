"""B9 - Stance-diverse retrieval for influence / causal claims (mirror of B1 and B6).

Reads : state.claim (text + triple.subj / triple.obj)
Writes: queries (dict[str, str]: original / neutral / negation) and evidence (list[EvidenceItem])
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.helper.retrieve import hybrid_retrieve
from backend.state import EvidenceItem


def to_items(evidence: list[dict]) -> list[EvidenceItem]:
    return [EvidenceItem(**{k: v for k, v in e.items() if k in EvidenceItem.model_fields}) for e in evidence]


async def run(state, mcp_call=None, **retrieve_kwargs) -> dict:
    claim = state.claim
    entities = [e for e in (claim.triple.subj, claim.triple.obj) if e]

    res = await hybrid_retrieve(claim.text, entities, mcp_call=mcp_call, **retrieve_kwargs)
    return {"queries": res["queries"], "evidence": to_items(res["evidence"])}