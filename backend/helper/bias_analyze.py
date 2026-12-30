"""Local word-level bias labelling: "e" = non-neutral, "n" = neutral."""
import re
import threading

import torch
from transformers import AutoModelForTokenClassification, AutoTokenizer

MODEL = "newsmediabias/UnBIAS-NER"
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
THRESHOLD = 0.5      # raise to flag fewer words
MAX_CHUNK_WORDS = 240
BATCH = 16

_lock = threading.Lock()
_tok = _model = None
_bias_ids: list[int] = []


def load_models():
    global _tok, _model, _bias_ids
    with _lock:
        if _model is None:
            _tok = AutoTokenizer.from_pretrained(MODEL)
            m = AutoModelForTokenClassification.from_pretrained(MODEL).eval()
            if DEVICE == "cuda":
                m = m.half()
            _bias_ids = [i for i, n in m.config.id2label.items() if "BIAS" in n.upper()]
            if not _bias_ids:
                raise ValueError(f"No BIAS labels: {m.config.id2label}")
            _model = m.to(DEVICE)
    return _tok, _model


def split_paragraphs(text: str) -> list[str]:
    return [p.strip() for p in re.split(r"\n\s*\n+", text or "") if p.strip()]


def _sentence_chunks(text: str) -> list[list[str]]:
    chunks = []
    for sentence in re.split(r"(?<=[.!?])\s+", text.strip()):
        words = sentence.split()
        chunks += [words[i:i + MAX_CHUNK_WORDS]
                   for i in range(0, len(words), MAX_CHUNK_WORDS)]
    return chunks


def analyze_chunks(chunks: list[list[str]]) -> list[dict[str, str]]:
    if not chunks:
        return []
    tok, model = load_models()
    out = []
    for start in range(0, len(chunks), BATCH):
        batch = chunks[start:start + BATCH]
        enc = tok(batch, is_split_into_words=True, padding=True, truncation=True,max_length=512, return_overflowing_tokens=True, return_tensors="pt")
        source = enc.pop("overflow_to_sample_mapping").tolist()
        with torch.inference_mode():
            logits = model(**enc.to(DEVICE)).logits
        probs = logits.float().softmax(-1)[..., _bias_ids].sum(-1).cpu()

        labels = [["n"] * len(c) for c in batch]
        for row, src in enumerate(source):
            for pos, word in enumerate(enc.word_ids(row)):
                if word is not None and probs[row, pos] >= THRESHOLD:
                    labels[src][word] = "e"

        for chunk, lab in zip(batch, labels):
            out += [{"t": w, "l": l} for w, l in zip(chunk, lab)]
    return out


def analyze_paragraph(paragraph: str) -> list[dict[str, str]]:
    return analyze_chunks(_sentence_chunks(paragraph or ""))


def analyze(text: str) -> list[dict[str, str]]:
    return [w for p in split_paragraphs(text) for w in analyze_paragraph(p)]