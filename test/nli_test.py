import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.helper.nli import aggregate_nli_verdict, classify_nli_pairs

claim = "Government of India replaced MGNREGA with VB-G RAM G."
evidence = [
    {"source": "PIB", "text": "The Union Cabinet approved VB-G RAM G to replace the Mahatma Gandhi National Rural Employment Guarantee Act (MGNREGA)."},
    {"source": "Blog", "text": "MGNREGA continues unchanged across all states with no replacement scheme."},
    {"source": "Weather", "text": "Bengaluru recorded light rainfall on Monday morning."},
]

scored = classify_nli_pairs(claim, evidence)
for s in scored:
    print(s["source"], "->", s["nli_label"], s["nli_conf"], s["nli_probs"])
print("AGGREGATE ->", aggregate_nli_verdict(scored))