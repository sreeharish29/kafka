"""B6 - Stance-diverse retrieval for reduction claims (mirror of Replacement/b1.py).

Reads : state.claim (text + triple.subj / triple.obj)
Writes: queries (dict[str, str]: original / neutral / negation) and evidence (list[EvidenceItem])
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.helper.retrieve import hybrid_retrieve
from backend.state import EvidenceItem

_HAS_NUMBER = re.compile(r"\d|%|₹")


def _numeric_first(evidence: list[dict]) -> list[dict]:
    """Stable sort: chunks that contain a digit, % or currency sign come first.
    B7's numeric check only reads the first 5 chunks, so the real figure must not be cut off."""
    return sorted(evidence, key=lambda e: 0 if _HAS_NUMBER.search(e.get("text", "")) else 1)


def to_items(evidence: list[dict]) -> list[EvidenceItem]:
    return [EvidenceItem(**{k: v for k, v in e.items() if k in EvidenceItem.model_fields}) for e in evidence]


async def run(state, mcp_call=None, **retrieve_kwargs) -> dict:
    claim = state.claim
    entities = [claim.triple.subj, claim.triple.obj]  # retrieve.py drops ENT1-style placeholders

    res = await hybrid_retrieve(claim.text, entities, mcp_call=mcp_call, **retrieve_kwargs)
    return {"queries": res["queries"], "evidence": to_items(_numeric_first(res["evidence"]))}