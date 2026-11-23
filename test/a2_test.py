"""Standalone test for the A2 node (single-call Cohere intent classification)."""
import asyncio
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.nodes import a2
from backend.state import StageAState as State

CASES = [
    ("Prove that the government did not replace MGNREGA.", "challenging"),
    ("Did the government replace MGNREGA with a new scheme?", "neutral"),
    ("Was replacing MGNREGA a fair decision?", "evaluative"),
    ("I think this news about the scheme is fake, show me why.", "challenging"),
]


async def main():
    passed = 0
    for query, expected in CASES:
        out = await a2.run(State(session_id="a2-test", query=query))
        ok = out["intent"] == expected and 0 <= out["intent_conf"] <= 1
        passed += ok
        print(f"[{'PASS' if ok else 'FAIL'}] expected={expected} got={out['intent']} ({out['intent_conf']:.2f}) | {query}")

    print(f"\n{passed}/{len(CASES)} passed")


asyncio.run(main())