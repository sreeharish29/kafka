import re

import torch

from backend.helper.nli import _empty_cuda_cache, _is_oom, _switch_to_cpu, load_nli

_WORD = re.compile(r"[A-Za-z0-9%₹]")  # keep words with letters, digits, % or ₹
_NUM = re.compile(r"[0-9%₹]")         # numeric / percent / currency words
SCALE = 1024.0                        # avoids fp16 gradient underflow


def _merge_words(tokens, scores, seq_ids, side):
    """Glue SentencePiece pieces ('▁' starts a new word) into words for one side (0=evidence, 1=claim)."""
    words, cur, sc = [], "", []
    for t, s, sid in zip(tokens, scores, seq_ids):
        if sid != side:
            continue
        if t.startswith("▁") and cur:  # a new word starts, so close the previous one
            words.append((cur, max(sc)))
            cur, sc = "", []
        piece = t.lstrip("▁")
        if piece:
            cur += piece
            sc.append(s)
    if cur:
        words.append((cur, max(sc)))
    return words


def _top(words, top_k, numeric_only, side):
    words = [(w, s) for w, s in words if _WORD.search(w)]
    if numeric_only:
        words = [(w, s) for w, s in words if _NUM.search(w)] or words
    words = [(w, s) for w, s in words if s > 0]  # keep only words that push TOWARD the target label
    if not words:
        return []
    top = max(s for _, s in words)
    ranked = sorted(words, key=lambda x: x[1], reverse=True)[:top_k]
    return [{"token": w, "score": round(s / top, 2), "side": side} for w, s in ranked]


def extract_trigger_tokens(
    claim_text: str,
    premise_text: str,
    target_label: str = "ENTAILMENT",
    top_k: int = 5,
    numeric_only: bool = False,
) -> list[dict]:
    """
    Input x Gradient on the loaded DeBERTa NLI model: which words push the score of
    `target_label` up the most. Returns top_k words from the claim and top_k from the
    evidence: [{"token", "score" (0-1, relative), "side": "claim" | "evidence"}, ...]
    """
    if not claim_text.strip() or not premise_text.strip():
        return []

    on_cpu = False
    while True:
        tok, model, device = load_nli()
        if on_cpu and str(device) != "cpu":
            _switch_to_cpu("attention retry requested")
            tok, model, device = load_nli()
        id2label = {k: v.upper() for k, v in model.config.id2label.items()}
        target_idx = next((i for i, lbl in id2label.items() if target_label.upper()[:6] in lbl), 0)

        # Same input as nli.py: premise (evidence) first, hypothesis (claim) second
        enc = input_ids = mask = embeds = grad = logit = None
        try:
            enc = tok(premise_text[:1400], claim_text, truncation=True, max_length=512, return_tensors="pt")
            input_ids = enc["input_ids"].to(device)
            mask = enc["attention_mask"].to(device)
            seq_ids = enc.sequence_ids(0)  # 0 = evidence, 1 = claim, None = special tokens

            with torch.enable_grad():
                embeds = model.get_input_embeddings()(input_ids).detach().requires_grad_(True)
                logit = model(inputs_embeds=embeds, attention_mask=mask).logits[0, target_idx].float()
                (grad,) = torch.autograd.grad(logit * SCALE, embeds)  # gradient on embeddings only

            # signed: positive = this token raises the target label's score
            salience = ((grad.float() / SCALE) * embeds.detach().float()).sum(-1).squeeze(0).cpu().tolist()
            tokens = tok.convert_ids_to_tokens(input_ids.squeeze(0).cpu().tolist())
            del enc, input_ids, mask, embeds, grad, logit
            if str(device) != "cpu":
                _empty_cuda_cache()
            break
        except (torch.OutOfMemoryError, RuntimeError) as exc:
            enc = input_ids = mask = embeds = grad = logit = None
            if str(device) != "cpu":
                _empty_cuda_cache()
            if not _is_oom(exc) or str(device) == "cpu":
                raise
            _switch_to_cpu(str(exc))
            on_cpu = True

    claim = _top(_merge_words(tokens, salience, seq_ids, 1), top_k, numeric_only, "claim")
    evidence = _top(_merge_words(tokens, salience, seq_ids, 0), top_k, numeric_only, "evidence")
    return claim + evidence