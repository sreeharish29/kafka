import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.nodes import a5
from backend.state import StageAState


async def main():
    # 1. Loaded / emotional sentence -> strips biased spans & keeps neutral_text
    loaded = StageAState(
        session_id="s1",
        query="raw",
        modified_sentence="The corrupt government recklessly slashed rural jobs to favor greedy cronies.",
    )
    out1 = await a5.run(loaded)
    assert len(out1["removed_spans"]) > 0
    assert out1["neutral_text"] and out1["neutral_text"] != loaded.modified_sentence
    print("[PASS] Loaded sentence -> removed_spans:", out1["removed_spans"])
    print("       neutral_text:", out1["neutral_text"])

    # 2. Already neutral factual claim -> leaves text unchanged
    neutral = StageAState(
        session_id="s2",
        query="raw",
        modified_sentence="The Government of India replaced MGNREGA with VBG-RAMG Yojana in 2026.",
    )
    out2 = await a5.run(neutral)
    assert out2["removed_spans"] == []
    assert out2["neutral_text"] == neutral.modified_sentence
    print("[PASS] Neutral sentence unchanged:", out2["neutral_text"])


if __name__ == "__main__":
    asyncio.run(main())