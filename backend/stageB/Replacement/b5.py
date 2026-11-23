from backend.helper.nli import score_specificity
from backend.state import StageBState


async def run(state: StageBState) -> dict:
    score = score_specificity(state.claim.text)
    return {"result": state.result.model_copy(update={"specificity_score": score})} if state.result else {}