from backend.state import StageBState

_MAP = {"ENTAILMENT": "supporting", "NEUTRAL": "neutral", "CONTRADICTION": "opposing"}


async def run(state: StageBState) -> dict:
    evidence = [e.model_copy(update={"source_stance": _MAP.get(e.nli_label or "", "neutral")}) for e in state.evidence]
    dist = {s: sum(1 for e in evidence if e.source_stance == s) for s in ("supporting", "neutral", "opposing")}
    res = state.result.model_copy(update={"evidence": evidence, "stance_distribution": dist}) if state.result else None
    return {"evidence": evidence, "result": res}