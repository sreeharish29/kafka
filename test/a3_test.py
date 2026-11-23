import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.nodes import a3
from backend.state import StageAState

state = StageAState(
    session_id="a3-test",
    query="The Indian government replaced MGNREGA with VBG-RAMG Yojana and reduced person days by 40%, because India's richest man's brother controls the government.",
)
asyncio.run(a3.run(state))