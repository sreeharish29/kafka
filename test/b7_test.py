"""test/b7_test.py - B7 NLI + numeric check.
Run:  python test/b7_test.py          (combine logic + result mapping, no model, no network)
      python test/b7_test.py --live   (real DeBERTa + Cohere on the 40% vs 12% case)
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.stageB.reduction import b7
from backend.stageB.reduction.b7 import combine_verdicts, run
from backend.state import Claim, ClaimVerificationResult, EvidenceItem, StageBState, Triple

CLAIM = Claim(
    id="C2",
    text="MGNREGA person-days were reduced by 40% in 2025.",
    triple=Triple(subj="MGNREGA", rel="reduced", obj="person-days"),
    kind="numeric",
)


def nli(v, c=0.8, conflict=False):
    return {"verdict": v, "confidence": c, "conflict": conflict}


def num(v, c=0.8):
    return {"verdict": v, "confidence": c}


def offline_combine():
    # C2: event supported by NLI, figure wrong -> REFUTED with conflict
    r = combine_verdicts(nli("SUPPORTED", 0.9), num("REFUTED", 0.79))
    assert (r["verdict"], r["confidence"], r["conflict"], r["decided_by"]) == ("REFUTED", 0.79, True, "numeric")

    # figure matches, NLI supports -> SUPPORTED, confidence = min of both
    r = combine_verdicts(nli("SUPPORTED", 0.7), num("SUPPORTED", 0.9))
    assert r["verdict"] == "SUPPORTED" and r["confidence"] == 0.7

    # figure matches but NLI refutes -> no side chosen, conflict flagged
    r = combine_verdicts(nli("REFUTED", 0.8), num("SUPPORTED", 0.9))
    assert r["verdict"] == "INSUFFICIENT_EVIDENCE" and r["conflict"] is True

    # no figure in evidence -> INSUFFICIENT even when NLI supports the event
    r = combine_verdicts(nli("SUPPORTED", 0.9), num("INSUFFICIENT_EVIDENCE", 0.0))
    assert r["verdict"] == "INSUFFICIENT_EVIDENCE" and r["decided_by"] == "numeric_unverified"

    # numeric REFUTED but unsure (< 0.60) must not decide alone
    r = combine_verdicts(nli("SUPPORTED", 0.9), num("REFUTED", 0.4))
    assert r["verdict"] == "INSUFFICIENT_EVIDENCE"
    print("PASS offline: 5 combine_verdicts cases")


async def offline_run():
    """run() with the model and Cohere stubbed: checks the ClaimVerificationResult mapping."""
    def fake_classify(claim_text, evidence_items):
        labels = ["ENTAILMENT", "ENTAILMENT", "NEUTRAL"]
        probs = [{"ENTAILMENT": 0.9, "NEUTRAL": 0.08, "CONTRADICTION": 0.02},
                 {"ENTAILMENT": 0.8, "NEUTRAL": 0.15, "CONTRADICTION": 0.05},
                 {"ENTAILMENT": 0.1, "NEUTRAL": 0.8, "CONTRADICTION": 0.1}]
        return [{**e, "nli_label": l, "nli_conf": max(p.values()), "nli_probs": p}
                for e, l, p in zip(evidence_items, labels, probs)]

    async def fake_numeric(claim_text, evidence_items):
        return {"claimed_value": "40%", "evidence_value": "12%", "matches": False,
                "verdict": "REFUTED", "confidence": 0.79, "rationale": "Claimed 40% but evidence says 12%."}

    b7.classify_nli_pairs, b7.verify_numeric_claim = fake_classify, fake_numeric
    state = StageBState(
        session_id="t", claim=CLAIM, queries={"original": "o"},
        evidence=[EvidenceItem(source="PIB", text="Person-days fell 12%.", rrf_score=0.03),
                  EvidenceItem(source="Reuters", text="Decline of about 12 percent.", rrf_score=0.02),
                  EvidenceItem(source="blog", text="Critics said funds were short.", rrf_score=0.01)],
    )
    res = (await run(state))["result"]
    assert isinstance(res, ClaimVerificationResult)
    assert (res.verdict, res.confidence) == ("REFUTED", 0.79)
    assert (res.claimed_value, res.evidence_value) == ("40%", "12%")
    assert res.claim_id == "C2" and res.kind == "numeric" and res.queries == {"original": "o"}
    assert res.stance_distribution == {"supporting": 2, "neutral": 1, "opposing": 0}
    assert [e.source_stance for e in res.evidence] == ["supporting", "supporting", "neutral"]
    assert "decided_by=numeric" in res.rationale and "conflict=True" in res.rationale
    print("PASS offline: run() builds ClaimVerificationResult (REFUTED 0.79, 40% vs 12%, stance 2/1/0)")


async def live():
    state = StageBState(
        session_id="t", claim=CLAIM,
        evidence=[
            EvidenceItem(source="PIB", rrf_score=0.03,
                         text="Ministry data show MGNREGA person-days generated fell by 12% in 2025 "
                              "compared with 2024."),
            EvidenceItem(source="Reuters", rrf_score=0.02,
                         text="Reuters reports a decline in rural job days under MGNREGA, about 12 percent."),
            EvidenceItem(source="blog", rrf_score=0.01,
                         text="Critics said the scheme was being starved of funds."),
        ],
    )
    res = (await run(state))["result"]
    print(res.verdict, res.confidence, res.claimed_value, res.evidence_value, res.stance_distribution)
    print(res.rationale)
    assert res.verdict == "REFUTED", res.verdict
    print("PASS live")


if __name__ == "__main__":
    if "--live" in sys.argv:
        asyncio.run(live())
    else:
        offline_combine()
        asyncio.run(offline_run())