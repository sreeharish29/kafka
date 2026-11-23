"""B8 - Attention (trigger-token) extraction focused on the number.

Reads : state.result (ClaimVerificationResult from B7), state.claim.text
Writes: state.result with trigger_tokens filled in
Skips : INSUFFICIENT_EVIDENCE (nothing to explain).
Unlike B3 there is no probability gate: a numeric-REFUTED verdict can have a low NLI
contradiction probability, and that is exactly the case this step explains.
"""
import asyncio
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.helper.attention import extract_trigger_tokens


def _d(e) -> dict:
    return e if isinstance(e, dict) else e.model_dump()


def _norm(s: str) -> str:
    return re.sub(r"\s+", "", (s or "").lower())


def pick_premise(evidence: list, evidence_value, target_label: str) -> dict | None:
    """Prefer the chunk that states the real figure; else the chunk most aligned with the target label."""
    items = [_d(e) for e in evidence]
    if not items:
        return None
    if evidence_value:
        needle = _norm(str(evidence_value))
        for e in items:
            if needle and needle in _norm(e.get("text", "")):
                return e
    return max(items, key=lambda e: (e.get("nli_probs") or {}).get(target_label, 0.0))


def ensure_claimed_value(tokens: list[dict], claimed_value) -> list[dict]:
    """Guarantee the claimed figure (e.g. '40%') appears on the claim side."""
    if not claimed_value:
        return tokens
    key = _norm(str(claimed_value))
    if any(t["side"] == "claim" and key in _norm(t["token"]) for t in tokens):
        return tokens
    return [{"token": str(claimed_value), "score": 1.0, "side": "claim", "source": "numeric_check"}, *tokens]


async def run(state) -> dict:
    result = state.result
    if result is None:
        return {"errors": ["B8: no result from B7"]}
    if result.verdict == "INSUFFICIENT_EVIDENCE":
        return {"result": result.model_copy(update={"trigger_tokens": []})}

    target = "CONTRADICTION" if result.verdict == "REFUTED" else "ENTAILMENT"
    premise = pick_premise(result.evidence, result.evidence_value, target)
    if premise is None:
        return {"result": result.model_copy(update={"trigger_tokens": []})}

    # gradient pass runs after B7's classification finished, in a worker thread (fp16 GPU model)
    tokens = await asyncio.to_thread(
        extract_trigger_tokens, state.claim.text, premise["text"], target, 5, True
    )
    tokens = ensure_claimed_value(tokens, result.claimed_value)
    return {"result": result.model_copy(update={"trigger_tokens": tokens})}