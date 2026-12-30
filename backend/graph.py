"""Unified LangGraph pipeline: Stage A (Understanding & Routing) -> Stage B (Verification)."""
from __future__ import annotations

import sys
import time
from pathlib import Path

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphInterrupt
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.helper.events import _safe, emit, start_run, traced
from backend.nodes import a1, a2, a3, a4, a5, a6, a7, a8
from backend.stageB.influence import b9, b10
from backend.stageB.reduction import b6, b7, b8
from backend.stageB.Replacement import b1, b2, b3, b4, b5
from backend.stageB.synthesize import b_synthesize
from backend.state import (
    Claim,
    ClaimVerificationResult,
    StageAState,
    StageBState,
)

STAGE_A_ORDER = [
    ("a1", a1), ("a2", a2), ("a3", a3), ("a4", a4),
    ("a5", a5), ("a7", a7), ("a6", a6), ("a8", a8),
]

REPLACEMENT_ORDER = [("b1", b1), ("b2", b2), ("b3", b3), ("b4", b4), ("b5", b5)]
REDUCTION_ORDER = [("b6", b6), ("b7", b7), ("b8", b8)]
INFLUENCE_ORDER = [("b9", b9), ("b10", b10)]


def _build_stage_b_branch(order: list[tuple[str, object]]):
    g = StateGraph(StageBState)
    for name, mod in order:
        g.add_node(name, traced(name, "B")(mod.run))
    names = [START] + [n for n, _ in order] + [END]
    for src, dst in zip(names, names[1:]):
        g.add_edge(src, dst)
    return g.compile()


replacement_branch = _build_stage_b_branch(REPLACEMENT_ORDER)
reduction_branch = _build_stage_b_branch(REDUCTION_ORDER)
influence_branch = _build_stage_b_branch(INFLUENCE_ORDER)


def pick_stage_b_branch(claim: Claim) -> str:
    if claim.kind == "numeric":
        return "b_reduction"
    if claim.kind in ("causal", "subjective") or bool(claim.depends_on):
        return "b_influence"
    return "b_replacement"


def fanout_stage_b(state: StageAState) -> list[Send] | str:
    """After A8, dispatch verification-routed claims in parallel across Stage B tracks."""
    verifiable = [
        c for c in state.claims
        if c.route in (None, "verification")
    ]
    if not verifiable:
        return "b_aggregate"
    return [
        Send(
            pick_stage_b_branch(claim),
            StageBState(session_id=state.session_id, claim=claim),
        )
        for claim in verifiable
    ]


# Track wrappers: `config` is passed explicitly into the subgraph so its node events land in the same
# run log (config is not auto-propagated on Python 3.10).
@traced("b_replacement", "B")
async def _run_replacement(sub: StageBState, config: RunnableConfig) -> dict:
    out = await replacement_branch.ainvoke(sub, config)
    res = out.get("result")
    return {"claim_results": [res] if res is not None else [], "errors": out.get("errors", [])}


@traced("b_reduction", "B")
async def _run_reduction(sub: StageBState, config: RunnableConfig) -> dict:
    out = await reduction_branch.ainvoke(sub, config)
    res = out.get("result")
    return {"claim_results": [res] if res is not None else [], "errors": out.get("errors", [])}


@traced("b_influence", "B")
async def _run_influence(sub: StageBState, config: RunnableConfig) -> dict:
    out = await influence_branch.ainvoke(sub, config)
    res = out.get("result")
    return {"claim_results": [res] if res is not None else [], "errors": out.get("errors", [])}


def b_aggregate(state: StageAState) -> dict:
    """Sort per-claim results into A7 claim order and enforce prerequisite depends_on rules."""
    by_id: dict[str, ClaimVerificationResult] = {r.claim_id: r for r in state.claim_results}
    ordered: list[ClaimVerificationResult] = []

    for claim in state.claims:
        res = by_id.get(claim.id)
        if res is None:
            continue

        refuted_deps = [
            dep_id for dep_id in claim.depends_on
            if dep_id in by_id and by_id[dep_id].verdict == "REFUTED"
        ]
        if refuted_deps and res.verdict == "SUPPORTED":
            tag = f"[downgraded_by=prerequisite_refuted:{','.join(refuted_deps)}]"
            res = res.model_copy(
                update={
                    "verdict": "INSUFFICIENT_EVIDENCE",
                    "rationale": f"{res.rationale} {tag}".strip(),
                }
            )
            by_id[claim.id] = res

        ordered.append(res)

    return {"final_results": ordered}


def _traced_a4(fn):
    """Like traced('a4', 'A'), but an interrupt is a pause for clarification, not a node error."""
    async def wrapper(state, config: RunnableConfig):
        cfg = (config or {}).get("configurable", {}) or {}
        start_run(str(cfg.get("run_id") or cfg.get("thread_id") or "dev"))
        emit("node_start", node="a4", stage="A")
        t = time.monotonic()
        try:
            out = await fn(state)
        except GraphInterrupt:
            emit("node_waiting", node="a4", stage="A")
            raise
        except Exception as e:
            emit("node_error", node="a4", stage="A", error=repr(e))
            raise
        emit("node_done", node="a4", stage="A", ms=round((time.monotonic() - t) * 1000))
        emit("node_output", node="a4", stage="A", output=_safe(out))
        return out

    wrapper.__name__ = "a4"
    wrapper.__annotations__["state"] = StageAState
    return wrapper


def build(checkpointer=None):
    g = StateGraph(StageAState)

    # Stage A nodes
    for name, mod in STAGE_A_ORDER:
        g.add_node(name, (_traced_a4 if name == "a4" else traced(name, "A"))(mod.run))

    stage_a_names = [START] + [n for n, _ in STAGE_A_ORDER]
    for src, dst in zip(stage_a_names, stage_a_names[1:]):
        g.add_edge(src, dst)

    # Stage B parallel track subgraphs + aggregator + final statement synthesis
    g.add_node("b_replacement", _run_replacement)
    g.add_node("b_reduction", _run_reduction)
    g.add_node("b_influence", _run_influence)
    g.add_node("b_aggregate", traced("b_aggregate", "B")(b_aggregate))
    g.add_node("b_synthesize", traced("b_synthesize", "B")(b_synthesize))

    g.add_conditional_edges(
        "a8",
        fanout_stage_b,
        ["b_replacement", "b_reduction", "b_influence", "b_aggregate"],
    )
    g.add_edge("b_replacement", "b_aggregate")
    g.add_edge("b_reduction", "b_aggregate")
    g.add_edge("b_influence", "b_aggregate")
    g.add_edge("b_aggregate", "b_synthesize")
    g.add_edge("b_synthesize", END)

    return g.compile(checkpointer=checkpointer)


graph = build(checkpointer=InMemorySaver())  # checkpointer required for A4 interrupt/resume