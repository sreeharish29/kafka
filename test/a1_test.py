import asyncio, sys
from pathlib import Path
from types import SimpleNamespace

sys.path.append(str(Path(__file__).resolve().parents[1]))
from backend.nodes.a1 import run

state = SimpleNamespace(query="The Indian government replaced MGNREGA with VBG-RAMG Yojana and reduced person days by 40%, because India's richest man's brother controls the government.", memory={})
print(asyncio.run(run(state)))