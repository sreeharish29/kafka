"""test/b8_test.py - B8 numeric attention extraction.
Run:  python test/b8_test.py          (selection / fallback / skip logic, attention stubbed)
      python test/b8_test.py --live   (real Input x Gradient on DeBERTa)
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.stageB.reduction import b8
from backend.state import Claim, ClaimVerificationResult, EvidenceItem, StageBState, Triple

CLAIM = Claim(
    id="C2",
    text="MGNREGA person-days were reduced by 40% in 2025.",
    triple=Triple(subj="MGNREGA", rel="reduced", obj="person-days"),
    kind="numeric",
)
EVIDENCE = [
    EvidenceItem(source="blog", text="Critics said the scheme was starved of funds.",
                 nli_probs={"CONTRADICTION": 0.60, "ENTAILMENT": 0.1, "NEUTRAL": 0.3}),
    EvidenceItem(source="PIB", text="Ministry data show person-days fell by 12% in 2025.",
                 nli_probs={"CONTRADICTION": 0.20, "ENTAILMENT": 0.5, "NEUTRAL": 0.3}),
]


def make_state(verdict="REFUTED"):
    res = ClaimVerificationResult(claim_id="C2", claim_text=CLAIM.text, kind="numeric", verdict=verdict,
                                  confidence=0.79, claimed_value="40%", evidence_value="12%",
                                  evidence=EVIDENCE)
    return StageBState(session_id="t", claim=CLAIM, result=res)


async def offline():
    seen = {}

    def fake_extract(claim, premise, target, top_k, numeric_only):
        seen.update(premise=premise, target=target, numeric_only=numeric_only)
        return [{"token": "reduced", "score": 1.0, "side": "claim"}]

    b8.extract_trigger_tokens = fake_extract

    # REFUTED: premise = chunk containing the real figure (not the highest-contradiction chunk),
    # target = CONTRADICTION, numeric filter on, and '40%' is guaranteed on the claim side
    out = (await b8.run(make_state()))["result"]
    assert isinstance(out, ClaimVerificationResult)
    assert "12%" in seen["premise"] and seen["target"] == "CONTRADICTION" and seen["numeric_only"] is True
    assert out.trigger_tokens[0] == {"token": "40%", "score": 1.0, "side": "claim", "source": "numeric_check"}
    assert out.verdict == "REFUTED" and out.confidence == 0.79  # rest of the result untouched

    # token already found by attention -> no duplicate fallback
    b8.extract_trigger_tokens = lambda *a: [{"token": "40%", "score": 1.0, "side": "claim"}]
    out = (await b8.run(make_state()))["result"]
    assert len(out.trigger_tokens) == 1

    # SUPPORTED -> target ENTAILMENT
    b8.extract_trigger_tokens = fake_extract
    await b8.run(make_state("SUPPORTED"))
    assert seen["target"] == "ENTAILMENT"

    # INSUFFICIENT_EVIDENCE -> skipped, model never called
    def boom(*a):
        raise AssertionError("attention must be skipped")

    b8.extract_trigger_tokens = boom
    out = (await b8.run(make_state("INSUFFICIENT_EVIDENCE")))["result"]
    assert out.trigger_tokens == []

    # no result from B7 -> error recorded, no crash
    out = await b8.run(StageBState(session_id="t", claim=CLAIM))
    assert out["errors"] and "result" not in out
    print("PASS offline: premise pick, fallback, no duplicate, target label, skip, missing result")


async def live():
    out = (await b8.run(make_state()))["result"]
    for t in out.trigger_tokens:
        print(t)
    assert any("40" in t["token"] for t in out.trigger_tokens if t["side"] == "claim")
    print("PASS live")


if __name__ == "__main__":
    asyncio.run(live() if "--live" in sys.argv else offline())