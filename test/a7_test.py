import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.nodes import a7
from backend.state import Claim, Entity, StageAState, Triple


async def main():
    # Case 1: Multi-claim + causal dependency sentence ("X because Y")
    causal_state = StageAState(
        session_id="a7-test-causal",
        query="raw",
        neutral_text=(
            "The Government of India replaced MGNREGA with VBG-RAMG Yojana and reduced person days by 40%, "
            "because Anil Ambani controls the Government of India."
        ),
        entities=[
            Entity(mention="the government", resolved="Government of India", latent=True),
            Entity(mention="India's richest man's brother", resolved="Anil Ambani", latent=True),
        ],
    )
    out1 = await a7.run(causal_state)
    claims1 = out1["claims"]
    triples1 = out1["triples"]

    assert len(claims1) >= 3, f"Expected >=3 claims, got {len(claims1)}"
    assert len(triples1) == len(claims1)
    assert all(isinstance(c, Claim) and isinstance(c.triple, Triple) for c in claims1)

    ids = {c.id for c in claims1}
    causal_claims = [c for c in claims1 if c.depends_on]
    assert len(causal_claims) >= 1, "Expected at least one causal claim with non-empty depends_on"
    for cc in causal_claims:
        assert all(dep in ids for dep in cc.depends_on), f"Invalid dependency IDs in {cc}"

    print("[PASS] Case 1 (Multi-claim + causal):", [(c.id, c.depends_on) for c in claims1])

    # Case 2: Simple single factual claim -> 1 claim with empty depends_on
    simple_state = StageAState(
        session_id="a7-test-simple",
        query="raw",
        neutral_text="Mukesh Ambani is the chairman of Reliance Industries.",
        entities=[Entity(mention="India's richest man", resolved="Mukesh Ambani", latent=True)],
    )
    out2 = await a7.run(simple_state)
    claims2 = out2["claims"]

    assert len(claims2) == 1, f"Expected 1 atomic claim, got {len(claims2)}"
    assert claims2[0].depends_on == []
    assert claims2[0].triple.subj and claims2[0].triple.rel and claims2[0].triple.obj
    print("[PASS] Case 2 (Single atomic claim):", claims2[0].model_dump())


if __name__ == "__main__":
    asyncio.run(main())