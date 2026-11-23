import asyncio
import sys
from pathlib import Path

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.nodes import a4
from backend.state import Entity, StageAState


def build_a4_graph():
    g = StateGraph(StageAState)
    g.add_node("a4", a4.run)
    g.add_edge(START, "a4")
    g.add_edge("a4", END)
    return g.compile(checkpointer=InMemorySaver())


async def main():
    graph = build_a4_graph()

    # 1. No unresolved mentions -> bypasses interrupt
    res1 = await graph.ainvoke(
        StageAState(session_id="s1", query="Mukesh Ambani is chairman of Reliance.", a3_unresolved=[]),
        config={"configurable": {"thread_id": "t1"}},
    )
    assert "__interrupt__" not in res1 and res1["needs_clarification"] is False
    print("[PASS] Skip path:", res1["needs_clarification"])

    # 2. Unresolved mention -> pauses at interrupt(), then resumes with Command(resume=...)
    cfg = {"configurable": {"thread_id": "t2"}}
    state_in = StageAState(
        session_id="s2",
        query="The regulator froze the accounts yesterday.",
        modified_sentence="The regulator froze the accounts yesterday.",
        entities=[Entity(mention="The regulator", resolved=None, latent=True)],
        a3_unresolved=["The regulator"],
    )
    paused = await graph.ainvoke(state_in, config=cfg)
    assert "__interrupt__" in paused
    print("[PASS] Paused payload:", paused["__interrupt__"][0].value)

    resumed = await graph.ainvoke(Command(resume="SEBI"), config=cfg)
    assert resumed["needs_clarification"] is True
    assert resumed["clarification_a"] == "SEBI"
    assert "SEBI" in resumed["modified_sentence"]
    assert resumed["entities"][0].resolved == "SEBI"
    print("[PASS] Resumed modified_sentence:", resumed["modified_sentence"])


if __name__ == "__main__":
    asyncio.run(main())