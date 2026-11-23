import json
import os
import sys
from pathlib import Path

from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.state import Claim, Triple

PROMPTS = json.loads((ROOT / "backend/prompt_templates/a7.json").read_text())
BASE_LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)


class RawTriple(BaseModel):
    subj: str
    rel: str
    obj: str


class RawClaim(BaseModel):
    id: str
    text: str
    triple: RawTriple
    depends_on: list[str]


class ClaimPlan(BaseModel):
    claims: list[RawClaim]


CLAIM_LLM = BASE_LLM.with_structured_output(ClaimPlan)


async def run(state) -> dict:
    sentence = state.neutral_text or state.modified_sentence or state.query
    ent_summary = [f"{e.mention} -> {e.resolved}" for e in state.entities if e.resolved]

    plan = await CLAIM_LLM.ainvoke(
        PROMPTS["decompose"].format(sentence=sentence, entities=ent_summary or "None")
    )

    claims = [
        Claim(
            id=c.id,
            text=c.text.strip(),
            triple=Triple(subj=c.triple.subj, rel=c.triple.rel, obj=c.triple.obj),
            depends_on=c.depends_on,
        )
        for c in plan.claims
    ]
    triples = [c.triple for c in claims]

    print(f"\nA7 INPUT: {sentence}\nCLAIMS:")
    for c in claims:
            deps = f" (depends on: {', '.join(c.depends_on)})" if c.depends_on else ""
            print(f"  - {c.id}: {c.text}{deps}")
            print(f"       Triple: ({c.triple.subj} | {c.triple.rel} | {c.triple.obj})")

    return {"claims": claims, "triples": triples}