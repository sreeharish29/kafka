import json
import os
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")

TEMPLATE_PATH = ROOT / "backend/prompt_templates/a2.json"
PROMPT = json.loads(TEMPLATE_PATH.read_text())["intent"]


class IntentOut(BaseModel):
    intent: Literal["challenging", "neutral", "evaluative"]
    intent_conf: float


LLM = ChatCohere(
    model=os.getenv("COHERE_MODEL", "command-a-03-2025"),
    temperature=0,
).with_structured_output(IntentOut)


async def run(state) -> dict:
    memory_ctx = getattr(state.memory, "consolidated_context", "")
    formatted_prompt = PROMPT.format(
        query=state.query,
        memory=memory_ctx,
    )

    res = await LLM.ainvoke(formatted_prompt)

    return {
        "intent": res.intent,
        "intent_conf": max(0.0, min(1.0, res.intent_conf)),
    }