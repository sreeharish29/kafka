from backend.state import StageAState

ROUTE_BY_KIND = {
    "factual": "verification",
    "numeric": "verification",
    "causal": "verification",
    "subjective": "stance",
}


async def run(state: StageAState) -> dict:
    routed_claims = [
        c.model_copy(update={"route": ROUTE_BY_KIND.get(c.kind or "factual", "verification")})
        for c in state.claims
    ]

    verif_ids = [c.id for c in routed_claims if c.route == "verification"]
    stance_ids = [c.id for c in routed_claims if c.route == "stance"]
    print(f"A8 ROUTES -> verification={verif_ids} | stance={stance_ids} | removed_spans={state.removed_spans}")

    return {"claims": routed_claims}