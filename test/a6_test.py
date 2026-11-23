import asyncio, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.nodes import a6
from backend.state import Claim, StageAState, Triple

state = StageAState(
    session_id="a6-test",
    query="raw",
    claims=[
        Claim(id="C1", text="Government of India replaced MGNREGA with VBG-RAMG Yojana.", triple=Triple(subj="Government of India", rel="replaced", obj="MGNREGA")),
        Claim(id="C2", text="Government of India reduced person days by 40%.", triple=Triple(subj="Government of India", rel="reduced", obj="person days by 40%")),
        Claim(id="C3", text="VBG-RAMG Yojana is the worst policy in Indian history.", triple=Triple(subj="VBG-RAMG Yojana", rel="is", obj="worst policy")),
        Claim(id="C4", text="Anil Ambani's control caused MGNREGA replacement and 40% reduction.", triple=Triple(subj="Anil Ambani", rel="caused", obj="policy change"), depends_on=["C1", "C2"]),
    ],
)
out = asyncio.run(a6.run(state))
assert [c.kind for c in out["claims"]] == ["factual", "numeric", "subjective", "causal"]
print("[PASS] All 4 claim kinds classified cleanly.")