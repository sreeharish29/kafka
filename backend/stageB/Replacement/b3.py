import asyncio

from backend.helper.attention import extract_trigger_tokens
from backend.state import StageBState


async def run(state: StageBState) -> dict:
    if not state.result or not state.evidence:
        return {}
    target = "CONTRADICTION" if state.result.verdict == "REFUTED" else "ENTAILMENT"
    top = max(state.evidence, key=lambda e: e.nli_probs.get(target, 0.0))
    if state.result.verdict == "INSUFFICIENT_EVIDENCE" or top.nli_probs.get(target, 0.0) < 0.3:
        tokens = []
    else:
        tokens = await asyncio.to_thread(extract_trigger_tokens, state.claim.text, top.text, target_label=target)
    return {"result": state.result.model_copy(update={"trigger_tokens": tokens})}