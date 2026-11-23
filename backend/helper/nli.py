import os
import sys
import threading
from pathlib import Path
from typing import Literal

import torch
from dotenv import load_dotenv
from langchain_cohere import ChatCohere
from pydantic import BaseModel
from transformers import AutoModelForSequenceClassification, AutoTokenizer

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

NLI_MODEL_NAME = os.getenv(
    "NLI_MODEL",
    "MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli",
)
_TOKENIZER = None
_MODEL = None
_DEVICE = None
_LOAD_LOCK = threading.Lock()  # nodes run in threads; stops two claims loading the model twice

BASE_LLM = ChatCohere(model=os.getenv("COHERE_MODEL", "command-a-03-2025"), temperature=0)


class NumericCheck(BaseModel):
    claimed_value: str
    evidence_value: str
    matches: bool
    verdict: Literal["SUPPORTED", "REFUTED", "INSUFFICIENT_EVIDENCE"]
    confidence: float
    rationale: str


NUMERIC_LLM = BASE_LLM.with_structured_output(NumericCheck)


def load_nli():
    """Lazy-loads DeBERTa-v3-large NLI in FP16 on CUDA (or FP32 on CPU). Thread-safe."""
    global _TOKENIZER, _MODEL, _DEVICE
    with _LOAD_LOCK:
        if _MODEL is None:
            device = "cuda" if torch.cuda.is_available() else "cpu"
            dtype = torch.float16 if device == "cuda" else torch.float32
            tokenizer = AutoTokenizer.from_pretrained(NLI_MODEL_NAME)
            model = AutoModelForSequenceClassification.from_pretrained(
                NLI_MODEL_NAME,
                dtype=dtype,
            ).to(device)
            model.eval()
            # assign only when fully loaded, so another thread never sees a half-ready model
            _TOKENIZER, _MODEL, _DEVICE = tokenizer, model, device
    return _TOKENIZER, _MODEL, _DEVICE


def classify_nli_pairs(
    claim_text: str,
    evidence_items: list[dict],
    min_conf: float = 0.60,
    batch_size: int = 8,
) -> list[dict]:
    """
    Premise (evidence text) is passed FIRST, hypothesis (claim_text) SECOND.
    Adds nli_label / nli_conf / nli_probs to each evidence item.
    Low-confidence predictions (< min_conf) are downgraded to NEUTRAL.
    """
    if not evidence_items:
        return []

    tok, model, device = load_nli()
    id2label = {k: v.upper() for k, v in model.config.id2label.items()}

    enriched: list[dict] = []
    for start in range(0, len(evidence_items), batch_size):
        batch = evidence_items[start : start + batch_size]
        premises = [e["text"][:1400] for e in batch]
        hypotheses = [claim_text] * len(premises)

        enc = tok(
            premises,
            hypotheses,
            padding=True,
            truncation=True,
            max_length=512,
            return_tensors="pt",
        ).to(device)

        with torch.no_grad():
            logits = model(**enc).logits.float()
            probs = torch.softmax(logits, dim=-1).cpu()

        for item, prob_row in zip(batch, probs):
            prob_map: dict[str, float] = {}
            for idx, p_val in enumerate(prob_row.tolist()):
                raw = id2label[idx]
                if "ENTAIL" in raw:
                    prob_map["ENTAILMENT"] = round(p_val, 4)
                elif "CONTRADICT" in raw:
                    prob_map["CONTRADICTION"] = round(p_val, 4)
                else:
                    prob_map["NEUTRAL"] = round(p_val, 4)

            best_label = max(prob_map, key=prob_map.get)
            best_conf = prob_map[best_label]

            # Abstain to NEUTRAL when model confidence is below threshold
            final_label = best_label if best_conf >= min_conf else "NEUTRAL"

            enriched.append({
                **item,
                "nli_label": final_label,
                "nli_conf": best_conf,
                "nli_probs": prob_map,
            })

    return enriched


def aggregate_nli_verdict(scored_evidence: list[dict]) -> dict:
    """
    Claim-level verdict (B2), in plain words:
      1. Every chunk gives probabilities: P(supports), P(contradicts), P(neutral).
      2. Add up P(supports) over all chunks   -> support score
         Add up P(contradicts) over all chunks -> refute score
         (each chunk counts in proportion to its rrf_score, i.e. how well it was retrieved)
      3. Bigger score wins. If NO chunk is at least 50% sure either way -> INSUFFICIENT_EVIDENCE.
    Soft probabilities are used on purpose: a chunk that is 55% "supports" still helps, instead
    of being thrown away as NEUTRAL. `conflict` is True when the losing side has at least half
    of the winner's score (sources really disagree).
    """
    if not scored_evidence:
        return {"verdict": "INSUFFICIENT_EVIDENCE", "confidence": 0.0, "conflict": False}

    support = refute = best_sure = best_neutral = 0.0
    for e in scored_evidence:
        w = float(e.get("rrf_score") or 1.0)  # 1.0 when called without retrieve.py
        p = e.get("nli_probs") or {}
        ent, con = p.get("ENTAILMENT", 0.0), p.get("CONTRADICTION", 0.0)
        support += w * ent
        refute += w * con
        best_sure = max(best_sure, ent, con)
        best_neutral = max(best_neutral, p.get("NEUTRAL", 0.0))

    if best_sure < 0.5:
        return {"verdict": "INSUFFICIENT_EVIDENCE", "confidence": round(best_neutral, 4), "conflict": False}

    verdict, win, lose = ("REFUTED", refute, support) if refute > support else ("SUPPORTED", support, refute)
    return {
        "verdict": verdict,
        "confidence": round(win / (win + lose), 4),  # share of the decisive evidence on the winning side
        "conflict": lose >= 0.5 * win,
    }


async def verify_numeric_claim(claim_text: str, evidence_items: list[dict]) -> dict:
    """
    B7 Numeric NLI: extracts claimed metric vs. actual evidence metric
    (e.g., claimed '40%' vs. evidence '12%' -> REFUTED).
    """
    if not evidence_items:
        return {
            "claimed_value": None,
            "evidence_value": None,
            "verdict": "INSUFFICIENT_EVIDENCE",
            "confidence": 0.0,
            "rationale": "No evidence chunks retrieved.",
        }

    snippets = "\n".join(
        f"[{i+1}] ({e.get('source', 'src')}): {e['text'][:650]}"
        for i, e in enumerate(evidence_items[:5])
    )
    prompt = (
        "Compare the numeric value asserted in the Claim against the retrieved Evidence.\n"
        "- If the event happened but the actual figure differs significantly, set matches=False and verdict='REFUTED'.\n"
        "- If the figure matches within rounding, set matches=True and verdict='SUPPORTED'.\n"
        "- If no evidence states the figure, set verdict='INSUFFICIENT_EVIDENCE'.\n\n"
        f"Claim: {claim_text}\n\nEvidence:\n{snippets}"
    )
    res = await NUMERIC_LLM.ainvoke(prompt)
    return res.model_dump()


def score_specificity(claim_text: str) -> float:
    """Scores claim specificity (0.0-1.0) via zero-shot NLI entailment using the loaded DeBERTa model."""
    res = classify_nli_pairs(
        "This statement specifies concrete named entities, exact numbers, or verifiable dates.",
        [{"text": claim_text}],
        min_conf=0.0,
    )
    return round(res[0]["nli_probs"].get("ENTAILMENT", 0.0), 4) if res else 0.0