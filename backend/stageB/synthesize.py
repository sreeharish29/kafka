"""backend/stageB/synthesize.py — Final Stage B synthesis node.

Reads aggregated VerificationResult objects from StageAState.final_results
and produces a cohesive, evidence-grounded final statement + overall verdict.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from dotenv import load_dotenv
import cohere

from backend.state import StageAState, VerificationResult

load_dotenv(Path(__file__).resolve().parents[2] / ".env")

_SYSTEM = """You are a rigorous fact-checking synthesis engine.
Given the user's original query, the neutralized claim text, and per-claim verification results
(each with verdict, confidence, rationale, numeric comparisons, and top evidence URLs),
write a clear, objective final verification statement (3-6 sentences).

Rules:
- Address every sub-claim (C1, C2, ...) accurately using ONLY the provided verification results.
- Explicitly note if a dependent claim was downgraded because an earlier prerequisite claim was refuted.
- For numeric claims, state both the claimed figure and the verified evidence figure if available.
- Cite supporting or refuting source titles/URLs inline in brackets [Source Title](URL).
- Do not invent facts outside the provided evidence."""


def _compute_overall_verdict(results: list[VerificationResult]) -> str:
    if not results:
        return "INSUFFICIENT_EVIDENCE"
    verdicts = {r.verdict for r in results}
    if verdicts == {"SUPPORTED"}:
        return "SUPPORTED"
    if verdicts == {"REFUTED"}:
        return "REFUTED"
    if "REFUTED" in verdicts and "SUPPORTED" in verdicts:
        return "MIXED"
    if "REFUTED" in verdicts:
        return "PARTIALLY_REFUTED"
    if "SUPPORTED" in verdicts:
        return "PARTIALLY_SUPPORTED"
    if "CONFLICTING" in verdicts:
        return "CONFLICTING"
    return "INSUFFICIENT_EVIDENCE"


def _fallback_statement(overall: str, results: list[VerificationResult]) -> str:
    lines = [f"Overall Verdict: {overall}."]
    for r in results:
        top_src = next((f"[{e.source}]({e.url})" for e in r.evidence if e.url), "no source URL")
        num_note = ""
        if r.claimed_value or r.evidence_value:
            num_note = f" (claimed: {r.claimed_value}, evidence: {r.evidence_value})"
        lines.append(
            f"- {r.claim_id} ({r.kind}): {r.verdict} (conf={r.confidence:.2f}){num_note} — "
            f"{r.claim_text} [Ref: {top_src}]"
        )
    return "\n".join(lines)


def b_synthesize(state: StageAState) -> dict:
    """Read StageAState after b_aggregate and generate overall_verdict + final_statement."""
    results: list[VerificationResult] = list(state.final_results or [])
    overall = _compute_overall_verdict(results)

    if not results:
        return {
            "overall_verdict": overall,
            "final_statement": "No verifiable claims were routed to Stage B for this query.",
        }

    payload = {
        "original_query": state.query,
        "neutralized_query": state.neutral_text or state.query,
        "overall_verdict": overall,
        "claims": [
            {
                "id": r.claim_id,
                "kind": r.kind,
                "text": r.claim_text,
                "verdict": r.verdict,
                "confidence": r.confidence,
                "rationale": r.rationale,
                "claimed_value": r.claimed_value,
                "evidence_value": r.evidence_value,
                "top_evidence": [
                    {"source": e.source, "url": e.url, "stance": e.source_stance}
                    for e in r.evidence[:3]
                ],
            }
            for r in results
        ],
    }

    api_key = os.getenv("COHERE_API_KEY", "")
    if not api_key:
        return {
            "overall_verdict": overall,
            "final_statement": _fallback_statement(overall, results),
        }

    try:
        client = cohere.ClientV2(api_key=api_key)
        resp = client.chat(
            model="command-a-03-2025",
            temperature=0.1,
            messages=[
                {"role": "system", "content": _SYSTEM},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ],
        )
        text = "".join(
            block.text for block in (resp.message.content or []) if getattr(block, "text", None)
        ).strip()
        statement = text or _fallback_statement(overall, results)
    except Exception as exc:
        print(f"[WARN] b_synthesize Cohere call failed, using deterministic fallback: {exc}")
        statement = _fallback_statement(overall, results)

    return {
        "overall_verdict": overall,
        "final_statement": statement,
    }