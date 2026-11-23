"""test/b9_test.py - B9 retrieval for influence/causal claims.
Run:  python test/b9_test.py          (offline)
      python test/b9_test.py --live   (real hybrid_retrieve)
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.stageB.influence import b9
from backend.state import Claim, EvidenceItem, StageBState, Triple

CLAIM = Claim(
    id="C3",
    text="The MGNREGA cut was done to influence rural voters ahead of state elections.",
    triple=Triple(subj="MGNREGA cut", rel="influenced", obj="rural voters"),
    kind="causal",
    depends_on=["C1", "C2"],
)
STATE = StageBState(session_id="t", claim=CLAIM)

FAKE = {
    "queries": {"original": "o", "neutral": "n", "negation": "x"},
    "evidence": [
        {"text": "Opposition leaders alleged electoral motives behind the scheme changes.", "source": "news_a", "rrf_score": 0.032},
        {"text": "Ministry officials stated the revision followed audit recommendations.", "source": "pib", "rrf_score": 0.028, "extra_key": 1},
    ],
}


async def offline():
    captured = {}

    async def fake_retrieve(text, entities, mcp_call=None, **kw):
        captured["text"], captured["entities"] = text, entities
        return FAKE

    b9.hybrid_retrieve = fake_retrieve
    out = await b9.run(STATE)

    assert captured["text"] == CLAIM.text
    assert captured["entities"] == ["MGNREGA cut", "rural voters"]
    ev = out["evidence"]
    assert all(isinstance(e, EvidenceItem) for e in ev)
    assert ev[0].source == "news_a" and ev[1].rrf_score == 0.028  # RRF order preserved (no numeric sort)
    assert set(out["queries"]) == {"original", "neutral", "negation"}
    StageBState(session_id="t", claim=CLAIM, queries=out["queries"], evidence=ev)
    print("PASS offline: B9 retrieval preserves RRF order and fits StageBState")


async def live():
    out = await b9.run(STATE, mcp_call=None)
    print("queries:", out["queries"])
    for e in out["evidence"]:
        print("-", e.source, "|", e.text[:100].replace("\n", " "))
    assert out["queries"] and "evidence" in out
    print("PASS live")


if __name__ == "__main__":
    asyncio.run(live() if "--live" in sys.argv else offline())