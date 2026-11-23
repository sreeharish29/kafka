import os
import torch
from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from transformers import pipeline

load_dotenv()

NER = pipeline(
    "token-classification",
    model="newsmediabias/UnBIAS-Named-Entity-Recognition",
    aggregation_strategy="simple",
    device=0 if torch.cuda.is_available() else -1,
)
LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)


def detect_biased_spans(text: str, min_conf: float = 0.65) -> list[dict]:
    spans = []
    for e in NER(text):
        if not e["entity_group"].endswith("BIAS") or e["score"] < min_conf:
            continue
        s, t = e["start"], e["end"]
        while s > 0 and not text[s - 1].isspace():   # snap to whole words
            s -= 1
        while t < len(text) and not text[t].isspace():
            t += 1
        spans.append({"span": text[s:t].rstrip(".,;:!?"), "confidence": round(float(e["score"]), 3)})
    return spans


async def run(state) -> dict:
    text = state.modified_sentence or state.query
    detected = detect_biased_spans(text)
    removed = [d["span"] for d in detected]

    neutral = text
    if removed:
        res = await LLM.ainvoke(
            f"These phrases contain biased or emotional wording: {removed}\n"
            "Rewrite the sentence in neutral, factual wording. Keep the core claim, entities and numbers; "
            "drop only the loaded language. Do not add new facts. Return ONLY the sentence:\n" + text
        )
        neutral = res.content.strip()

    print(f"A5 INPUT   : {text}")
    print(f"A5 DETECTED: {detected}")
    print(f"A5 NEUTRAL : {neutral}")
    return {"neutral_text": neutral, "removed_spans": removed}