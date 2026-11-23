import asyncio

from backend.helper.nli import aggregate_nli_verdict, classify_nli_pairs
from backend.state import ClaimVerificationResult, EvidenceItem, StageBState


async def run(state: StageBState) -> dict:
    scored = await asyncio.to_thread(  # changed: run the GPU work off the event loop
        classify_nli_pairs, state.claim.text, [e.model_dump() for e in state.evidence]
    )
    agg = aggregate_nli_verdict(scored)
    evidence = [EvidenceItem(**e) for e in scored]
    result = ClaimVerificationResult(
        claim_id=state.claim.id,
        claim_text=state.claim.text,
        kind=state.claim.kind or "factual",
        verdict=agg["verdict"],
        confidence=agg["confidence"],
        queries=state.queries,
        evidence=evidence,
    )
    return {"evidence": evidence, "result": result}