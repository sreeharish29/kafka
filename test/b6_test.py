"""test/b6_test.py - B6 retrieval. Offline by default (retrieval is stubbed).
Run:  python test/b6_test.py          (offline)
      python test/b6_test.py --live   (real hybrid_retrieve: needs Cohere key + pop_os MCP / web)
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.stageB.reduction import b6
from backend.state import Claim, EvidenceItem, StageBState, Triple

CLAIM = Claim(
    id="C2",
    text="MGNREGA person-days were reduced by 40% in 2025.",
    triple=Triple(subj="MGNREGA", rel="reduced", obj="ENT1"),
    kind="numeric",
)
STATE = StageBState(session_id="t", claim=CLAIM)

FAKE = {
    "queries": {"original": "o", "neutral": "n", "negation": "x"},
    "evidence": [
        {"text": "The scheme continues with state-level audits.", "source": "a"},
        {"text": "Person-days fell 12% year on year, per the ministry.", "source": "b"},
        {"text": "Officials discussed the budget.", "source": "c"},
        {"text": "Allocation was Rs 86,000 crore.", "source": "d", "rrf_score": 0.02, "extra_key": 1},
    ],
}


async def offline():
    captured = {}

    async def fake_retrieve(text, entities, mcp_call=None, **kw):
        captured["text"], captured["entities"] = text, entities
        return FAKE

    b6.hybrid_retrieve = fake_retrieve
    out = await b6.run(STATE)

    assert captured["text"] == CLAIM.text
    assert captured["entities"] == ["MGNREGA", "ENT1"]  # placeholder is dropped later, inside retrieve.py
    ev = out["evidence"]
    assert all(isinstance(e, EvidenceItem) for e in ev)  # unknown keys ignored, model fields kept
    assert "12%" in ev[0].text and "86,000" in ev[1].text, [e.text for e in ev]  # numeric chunks first
    assert ev[1].rrf_score == 0.02
    assert set(out["queries"]) == {"original", "neutral", "negation"}
    StageBState(session_id="t", claim=CLAIM, queries=out["queries"], evidence=ev)  # fits the state
    print("PASS offline: entities passed, EvidenceItem built, numeric chunks first, state accepts output")


async def live():
    out = await b6.run(STATE, mcp_call=None)
    print("queries:", out["queries"])
    for e in out["evidence"]:
        print("-", e.source, "|", e.text[:100].replace("\n", " "))
    assert out["queries"] and "evidence" in out
    print("PASS live")


if __name__ == "__main__":
    asyncio.run(live() if "--live" in sys.argv else offline())