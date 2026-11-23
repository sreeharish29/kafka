"""B10 - NLI classification, causal/influence verdict aggregation, stance distribution,
and specificity scoring for influence / causal claims.

Reads : state.claim, state.queries, state.evidence (EvidenceItem list from B9)
Writes: state.result (ClaimVerificationResult)
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.helper.nli import aggregate_nli_verdict, classify_nli_pairs, score_specificity
from backend.state import ClaimVerificationResult, EvidenceItem

CAUSAL_MIN_CONF = 0.70  # causal / influence links require stronger consensus than simple facts
STANCE = {"ENTAILMENT": "supporting", "NEUTRAL": "neutral", "CONTRADICTION": "opposing"}


def evaluate_influence_verdict(nli: dict, is_causal: bool) -> dict:
    """Apply stricter evidentiary bar for causal/influence claims."""
    verdict = nli["verdict"]
    conf = float(nli.get("confidence", 0.0))
    conflict = bool(nli.get("conflict", False))

    if verdict == "INSUFFICIENT_EVIDENCE":
        return {"verdict": "INSUFFICIENT_EVIDENCE", "confidence": round(conf, 4),
                "conflict": conflict, "decided_by": "nli_insufficient"}

    if is_causal and (conf < CAUSAL_MIN_CONF or conflict):
        return {"verdict": "INSUFFICIENT_EVIDENCE", "confidence": round(conf, 4),
                "conflict": conflict, "decided_by": "causal_guard"}

    return {"verdict": verdict, "confidence": round(conf, 4),
            "conflict": conflict, "decided_by": "nli"}

def _stance_distribution(scored: list[dict]) -> dict:
    dist = {"supporting": 0, "neutral": 0, "opposing": 0}
    for e in scored:
        dist[STANCE.get(e.get("nli_label", "NEUTRAL"), "neutral")] += 1
    return dist


def _rationale(final: dict, nli: dict, dist: dict) -> str:
    return (
        f"Influence/causal NLI aggregation: {dist['supporting']} supporting, "
        f"{dist['opposing']} opposing, {dist['neutral']} neutral "
        f"[decided_by={final['decided_by']}; nli_verdict={nli['verdict']} "
        f"({nli['confidence']}); conflict={final['conflict']}]"
    )


async def run(state) -> dict:
    claim = state.claim
    evidence = [e.model_dump() for e in state.evidence]

    def _run_models():
        scored_items = classify_nli_pairs(claim.text, evidence)
        spec = score_specificity(claim.text)
        return scored_items, spec

    scored, specificity = await asyncio.to_thread(_run_models)
    for e in scored:
        e["source_stance"] = STANCE.get(e["nli_label"], "neutral")

    nli = aggregate_nli_verdict(scored)
    is_causal = bool(claim.depends_on) or (claim.kind in ("causal", "subjective"))
    final = evaluate_influence_verdict(nli, is_causal=is_causal)
    dist = _stance_distribution(scored)

    result = ClaimVerificationResult(
        claim_id=claim.id,
        claim_text=claim.text,
        kind=claim.kind or "causal",
        verdict=final["verdict"],
        confidence=final["confidence"],
        rationale=_rationale(final, nli, dist),
        queries=state.queries,
        evidence=[EvidenceItem(**{k: v for k, v in e.items() if k in EvidenceItem.model_fields}) for e in scored],
        trigger_tokens=[],
        stance_distribution=dist,
        specificity_score=specificity,
    )
    return {"result": result}