import json, os, sys
from pathlib import Path
from typing import Literal
from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT)); load_dotenv(ROOT / ".env")
PROMPT = json.loads((ROOT / "backend/prompt_templates/a6.json").read_text())["classify"]

class ClaimKind(BaseModel): id: str; kind: Literal["factual", "numeric", "subjective", "causal"]
class KindPlan(BaseModel): items: list[ClaimKind]

LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0).with_structured_output(KindPlan)

async def run(state) -> dict:
    if not state.claims: return {"claims": []}
    payload = [{"id": c.id, "text": c.text, "depends_on": c.depends_on} for c in state.claims]
    res = await LLM.ainvoke(PROMPT.format(claims=json.dumps(payload)))
    kind_map = {x.id: x.kind for x in res.items}
    claims = [c.model_copy(update={"kind": kind_map.get(c.id, "factual")}) for c in state.claims]
    print("A6 KINDS:", [(c.id, c.kind, c.text) for c in claims])
    return {"claims": claims}