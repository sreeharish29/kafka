import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.nodes import a8
from backend.state import Claim, StageAState, Triple


async def main():
    state = StageAState(
        session_id="a8-test",
        query="raw",
        removed_spans=["corrupt", "recklessly"],
        claims=[
            Claim(
                id="C1",
                text="Government of India replaced MGNREGA with VBG-RAMG Yojana.",
                triple=Triple(subj="Government of India", rel="replaced", obj="MGNREGA"),
                kind="factual",
            ),
            Claim(
                id="C2",
                text="Government of India reduced person days by 40%.",
                triple=Triple(subj="Government of India", rel="reduced", obj="person days by 40%"),
                kind="numeric",
            ),
            Claim(
                id="C3",
                text="VBG-RAMG Yojana is the worst policy in Indian history.",
                triple=Triple(subj="VBG-RAMG Yojana", rel="is", obj="worst policy"),
                kind="subjective",
            ),
            Claim(
                id="C4",
                text="Anil Ambani's control caused MGNREGA replacement and 40% reduction.",
                triple=Triple(subj="Anil Ambani", rel="caused", obj="policy change"),
                kind="causal",
                depends_on=["C1", "C2"],
            ),
        ],
    )

    out = await a8.run(state)
    routes = {c.id: c.route for c in out["claims"]}
    assert routes == {
        "C1": "verification",
        "C2": "verification",
        "C3": "stance",
        "C4": "verification",
    }
    print("[PASS] A8 routes assigned cleanly:", routes)


if __name__ == "__main__":
    asyncio.run(main())