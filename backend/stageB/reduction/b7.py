"""B7 - NLI classification + numeric check for reduction claims.

Plain NLI says ENTAILMENT for "a reduction happened" even when the figure is wrong, so the
numeric check (verify_numeric_claim) is the deciding signal whenever it is confident.

Reads : state.claim, state.queries, state.evidence (EvidenceItem list from B6)
Writes: state.result (ClaimVerificationResult). conflict / decided_by / nli verdict have no field
        in the model, so they are written into `rationale`.
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.helper.nli import aggregate_nli_verdict, classify_nli_pairs, verify_numeric_claim
from backend.state import ClaimVerificationResult, EvidenceItem

NUM_MIN_CONF = 0.60  # below this the numeric check is not trusted to decide alone
STANCE = {"ENTAILMENT": "supporting", "NEUTRAL": "neutral", "CONTRADICTION": "opposing"}


def combine_verdicts(nli: dict, num: dict) -> dict:
    """Merge the claim-level NLI verdict with the numeric verdict. Pure function (easy to test)."""
    n_verdict, n_conf = nli["verdict"], float(nli.get("confidence", 0.0))
    m_verdict, m_conf = num.get("verdict", "INSUFFICIENT_EVIDENCE"), float(num.get("confidence") or 0.0)

    if m_verdict == "REFUTED" and m_conf >= NUM_MIN_CONF:
        # wrong figure beats "the event happened"; flag it when NLI disagrees
        return {"verdict": "REFUTED", "confidence": round(m_conf, 4),
                "conflict": n_verdict == "SUPPORTED", "decided_by": "numeric"}

    if m_verdict == "SUPPORTED" and m_conf >= NUM_MIN_CONF:
        if n_verdict == "REFUTED":  # figure matches but NLI contradicts: do not pick a side
            return {"verdict": "INSUFFICIENT_EVIDENCE", "confidence": round(min(m_conf, n_conf), 4),
                    "conflict": True, "decided_by": "numeric_vs_nli"}
        conf = min(m_conf, n_conf) if n_verdict == "SUPPORTED" else m_conf
        return {"verdict": "SUPPORTED", "confidence": round(conf, 4),
                "conflict": bool(nli.get("conflict")), "decided_by": "numeric"}

    # figure not verifiable (or numeric check unsure): the event may be true, the number is unproven
    return {"verdict": "INSUFFICIENT_EVIDENCE", "confidence": round(max(m_conf, 0.0), 4),
            "conflict": False, "decided_by": "numeric_unverified"}


def _stance_distribution(scored: list[dict]) -> dict:
    dist = {"supporting": 0, "neutral": 0, "opposing": 0}
    for e in scored:
        dist[STANCE.get(e.get("nli_label", "NEUTRAL"), "neutral")] += 1
    return dist


def _rationale(final: dict, nli: dict, num: dict) -> str:
    base = (num.get("rationale") or "").strip()
    tag = (f"[decided_by={final['decided_by']}; nli_verdict={nli['verdict']} "
           f"({nli['confidence']}); conflict={final['conflict']}]")
    return f"{base} {tag}".strip()


async def run(state) -> dict:
    claim = state.claim
    evidence = [e.model_dump() for e in state.evidence]

    # NLI is GPU-bound (worker thread); the numeric check is a Cohere call. They are independent.
    scored, num = await asyncio.gather(
        asyncio.to_thread(classify_nli_pairs, claim.text, evidence),
        verify_numeric_claim(claim.text, evidence),
    )
    for e in scored:
        e["source_stance"] = STANCE.get(e["nli_label"], "neutral")

    nli = aggregate_nli_verdict(scored)
    final = combine_verdicts(nli, num)

    result = ClaimVerificationResult(
        claim_id=claim.id,
        claim_text=claim.text,
        kind=claim.kind or "factual",
        verdict=final["verdict"],
        confidence=final["confidence"],
        rationale=_rationale(final, nli, num),
        queries=state.queries,
        evidence=[EvidenceItem(**{k: v for k, v in e.items() if k in EvidenceItem.model_fields}) for e in scored],
        stance_distribution=_stance_distribution(scored),
        claimed_value=num.get("claimed_value"),
        evidence_value=num.get("evidence_value"),
    )
    return {"result": result}