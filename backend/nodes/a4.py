import os, re
from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from langgraph.types import interrupt
from backend.state import Entity

load_dotenv()
LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)

async def run(state) -> dict:
    if not state.a3_unresolved:
        return {"needs_clarification": False}
    q = f"Please clarify who or what these refer to: {', '.join(state.a3_unresolved)}"
    ans = str(interrupt({"question": q, "unresolved": state.a3_unresolved})).strip()
    base = state.modified_sentence or state.query
    res = await LLM.ainvoke(
        f"Replace {state.a3_unresolved} in this sentence using the user's clarification ({ans!r}). "
        f"Keep everything else verbatim; if unclear, leave unchanged. Return ONLY the updated sentence:\n{base}"
    )
    updated = res.content.strip()
    entities = [
        Entity(mention=e.mention, resolved=(ans if e.mention in state.a3_unresolved and len(state.a3_unresolved) == 1 else e.resolved), latent=e.latent)
        for e in state.entities
    ]
    return {
        "needs_clarification": True,
        "clarification_q": q,
        "clarification_a": ans,
        "clarification": ans,
        "modified_sentence": updated,
        "entities": entities,
    }