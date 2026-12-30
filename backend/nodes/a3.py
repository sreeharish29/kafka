import asyncio
import json
import os
import re
import sys
from pathlib import Path

from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.helper.events import emit
from backend.helper.search_fetch import search_fetch
from backend.state import Entity

PROMPTS = json.loads((ROOT / "backend/prompt_templates/a3.json").read_text())
BASE_LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)


class Slot(BaseModel):
    id: str
    mention: str
    question: str
    queries: list[str]
    depends_on: list[str]


class SlotPlan(BaseModel):
    slots: list[Slot]


class SlotAnswer(BaseModel):
    answer: str
    confidence: float


SLOT_LLM = BASE_LLM.with_structured_output(SlotPlan)
ANSWER_LLM = BASE_LLM.with_structured_output(SlotAnswer)


def _fill(text: str, resolved: dict[str, str]) -> str:
    return re.sub(r"\{(ENT\d+)\}", lambda m: resolved.get(m.group(1), m.group(0)), text)


async def _resolve_slot(query: str, slot: Slot, resolved: dict[str, str]) -> tuple[str, str]:
    q_text = _fill(slot.question, resolved)
    queries = [_fill(q, resolved) for q in slot.queries]

    try:
        articles = await search_fetch(queries)
        snippets = [
            f"[{a['title']}]\n{a['text'][:2500]}"
            for a in articles.values()
            if a.get("success") and a.get("text")
        ][:6]

        if not snippets:
            return slot.id, ""

        res = await ANSWER_LLM.ainvoke(
            PROMPTS["resolve_slot"].format(
                mention=slot.mention,
                query=query,
                question=q_text,
                context="\n\n".join(snippets),
            )
        )
        return slot.id, (res.answer.strip() if res.confidence >= 0.6 else "")
    except Exception as e:
        # A failed search or LLM call must not abort the whole run: treat this slot as unresolved.
        emit("a3_slot_error", slot=slot.id, mention=slot.mention, error=repr(e))
        return slot.id, ""


async def run(state) -> dict:
    memory_ctx = getattr(state.memory, "consolidated_context", "")
    try:
        plan = await SLOT_LLM.ainvoke(PROMPTS["extract_slots"].format(query=state.query, memory=memory_ctx))
    except Exception as e:
        # Cohere/structured-output failure: emit a clear event and fall through unchanged.
        emit("a3_error", phase="slot_plan", error=repr(e))
        update = {
            "given_sentence": state.query,
            "modified_sentence": state.query,
            "entities": [],
            "a3_unresolved": [],
        }
        for k, v in update.items():
            if hasattr(state, k):
                setattr(state, k, v)
        return update

    pending = list(plan.slots)
    resolved: dict[str, str] = {}
    failed: set[str] = set()

    while pending:
        ready = [s for s in pending if all(d in resolved for d in s.depends_on)]
        blocked = [s for s in pending if any(d in failed for d in s.depends_on)]
        for b in blocked:
            failed.add(b.id)
            pending.remove(b)
        if not ready:
            break

        results = await asyncio.gather(
            *[_resolve_slot(state.query, s, resolved) for s in ready],
            return_exceptions=True,
        )
        for s, res in zip(ready, results):
            if isinstance(res, BaseException):
                emit("a3_slot_error", slot=s.id, mention=s.mention, error=repr(res))
                failed.add(s.id)
                continue
            sid, ans = res
            if ans:
                resolved[sid] = ans
            else:
                failed.add(sid)
        pending = [s for s in pending if s not in ready]

    modified = state.query
    entities: list[Entity] = []
    for s in sorted(plan.slots, key=lambda x: -len(x.mention)):
        ans = resolved.get(s.id)
        entities.append(Entity(mention=s.mention, resolved=ans, latent=True))
        if ans:
            modified = re.sub(re.escape(s.mention), ans, modified, count=1, flags=re.I)

    unresolved = [s.mention for s in plan.slots if s.id not in resolved]

    print(f"ORIGINAL : {state.query}")
    print(f"RESOLVED : {modified}")
    print(f"ENTITIES : {[e.model_dump() for e in entities]}")
    print(f"UNRESOLVED: {unresolved}")

    update = {
        "given_sentence": state.query,
        "modified_sentence": modified,
        "entities": entities,
        "a3_unresolved": unresolved,
    }
    for k, v in update.items():
        if hasattr(state, k):
            setattr(state, k, v)
    return update