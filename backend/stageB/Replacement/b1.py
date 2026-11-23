from backend.helper.retrieve import hybrid_retrieve
from backend.state import EvidenceItem, StageBState


async def run(state: StageBState, mcp_call=None) -> dict:
    entities = [e for e in (state.claim.triple.subj, state.claim.triple.obj) if e]
    ret = await hybrid_retrieve(state.claim.text, entities, mcp_call=mcp_call)
    return {"queries": ret["queries"], "evidence": [EvidenceItem(**e) for e in ret["evidence"]]}