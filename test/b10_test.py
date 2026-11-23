"""test/b10_test.py - B10 influence/causal NLI + stance + specificity.
Run:  python test/b10_test.py          (offline: guard logic + result mapping)
      python test/b10_test.py --live   (real DeBERTa NLI + specificity)
"""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.stageB.influence import b10
from backend.stageB.influence.b10 import evaluate_influence_verdict, run
from backend.state import Claim, ClaimVerificationResult, EvidenceItem, StageBState, Triple

CLAIM = Claim(
    id="C3",
    text="The MGNREGA cut was done to influence rural voters ahead of state elections.",
    triple=Triple(subj="MGNREGA cut", rel="influenced", obj="rural voters"),
    kind="causal",
    depends_on=["C1", "C2"],
)

def offline_verdict_rules():
    # Weak or conflicted causal support -> downgraded to INSUFFICIENT_EVIDENCE
    r = evaluate_influence_verdict({"verdict": "SUPPORTED", "confidence": 0.62, "conflict": False}, is_causal=True)
    assert r["verdict"] == "INSUFFICIENT_EVIDENCE" and r["decided_by"] == "causal_guard"

    r = evaluate_influence_verdict({"verdict": "SUPPORTED", "confidence": 0.85, "conflict": True}, is_causal=True)
    assert r["verdict"] == "INSUFFICIENT_EVIDENCE" and r["decided_by"] == "causal_guard"

    # Weak or conflicted causal refutation -> also downgraded to INSUFFICIENT_EVIDENCE
    r = evaluate_influence_verdict({"verdict": "REFUTED", "confidence": 0.52, "conflict": True}, is_causal=True)
    assert r["verdict"] == "INSUFFICIENT_EVIDENCE" and r["decided_by"] == "causal_guard"

    # Strong unconflicted support -> SUPPORTED
    r = evaluate_influence_verdict({"verdict": "SUPPORTED", "confidence": 0.85, "conflict": False}, is_causal=True)
    assert r["verdict"] == "SUPPORTED" and r["decided_by"] == "nli"

    # Strong unconflicted refutation -> REFUTED
    r = evaluate_influence_verdict({"verdict": "REFUTED", "confidence": 0.80, "conflict": False}, is_causal=True)
    assert r["verdict"] == "REFUTED" and r["decided_by"] == "nli"
    print("PASS offline: 5 evaluate_influence_verdict cases")


async def offline_run():
    def fake_classify(claim_text, evidence_items):
        labels = ["ENTAILMENT", "CONTRADICTION", "NEUTRAL"]
        probs = [
            {"ENTAILMENT": 0.75, "NEUTRAL": 0.20, "CONTRADICTION": 0.05},
            {"ENTAILMENT": 0.05, "NEUTRAL": 0.15, "CONTRADICTION": 0.80},
            {"ENTAILMENT": 0.10, "NEUTRAL": 0.80, "CONTRADICTION": 0.10},
        ]
        return [{**e, "nli_label": l, "nli_conf": max(p.values()), "nli_probs": p}
                for e, l, p in zip(evidence_items, labels, probs)]

    b10.classify_nli_pairs = fake_classify
    b10.score_specificity = lambda text: 0.42

    state = StageBState(
        session_id="t",
        claim=CLAIM,
        queries={"original": "o"},
        evidence=[
            EvidenceItem(source="op_ed", text="Critics alleged the cut targeted swing rural districts.", rrf_score=0.03),
            EvidenceItem(source="pib", text="Budget allocation followed pre-scheduled finance commission norms.", rrf_score=0.03),
            EvidenceItem(source="wire", text="Analysts debated rural employment trends.", rrf_score=0.02),
        ],
    )
    res = (await run(state))["result"]
    assert isinstance(res, ClaimVerificationResult)
    assert res.claim_id == "C3" and res.kind == "causal"
    assert res.verdict == "INSUFFICIENT_EVIDENCE"
    assert res.stance_distribution == {"supporting": 1, "neutral": 1, "opposing": 1}
    assert [e.source_stance for e in res.evidence] == ["supporting", "opposing", "neutral"]
    assert res.specificity_score == 0.42
    assert res.trigger_tokens == []
    assert "decided_by=causal_guard" in res.rationale
    print("PASS offline: run() builds ClaimVerificationResult (INSUFFICIENT_EVIDENCE, stance 1/1/1, spec 0.42)")


async def live():
    state = StageBState(
        session_id="t",
        claim=CLAIM,
        evidence=[
            EvidenceItem(source="op_ed", rrf_score=0.03,
                         text="Opposition parties claimed the MGNREGA revision was timed to sway rural voters."),
            EvidenceItem(source="pib", rrf_score=0.03,
                         text="The ministry stated MGNREGA allocations are demand-driven and audited annually."),
        ],
    )
    res = (await run(state))["result"]
    print(res.verdict, res.confidence, res.specificity_score, res.stance_distribution)
    print(res.rationale)
    print("PASS live")


if __name__ == "__main__":
    if "--live" in sys.argv:
        asyncio.run(live())
    else:
        offline_verdict_rules()
        asyncio.run(offline_run())