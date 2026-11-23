# backend/state.py
from __future__ import annotations

import contextvars
from operator import add
from typing import Annotated, Literal

from pydantic import BaseModel, Field

crawl_event_queue = contextvars.ContextVar("crawl_event_queue", default=None)


class Entity(BaseModel):
    mention: str                      # "India's richest man"
    resolved: str | None = None       # canonical name (filled by A3 from chunks), None if unresolved
    latent: bool = False              # unnamed placeholder (ENT1)


class Triple(BaseModel):
    subj: str                         # entity mention or placeholder
    rel: str
    obj: str


class Claim(BaseModel):
    id: str                           # "C1"
    text: str                         # standalone sentence
    triple: Triple
    kind: Literal["factual", "numeric", "subjective", "causal"] | None = None  # A6
    route: Literal["verification", "stance"] | None = None                     # A8
    depends_on: list[str] = Field(default_factory=list)  # causal: ["C3"] -> ["C1", "C2"]


class MemoryState(BaseModel):
    consolidated_context: str = ""
    entities: dict[str, str] = Field(default_factory=dict)  # optional structured map for A3


class EvidenceItem(BaseModel):
    chunk_id: str | None = None
    url: str | None = None
    source: str
    text: str
    dense_score: float = 0.0
    rrf_score: float = 0.0
    nli_label: Literal["ENTAILMENT", "CONTRADICTION", "NEUTRAL"] | None = None
    nli_conf: float = 0.0
    nli_probs: dict[str, float] = Field(default_factory=dict)
    source_stance: Literal["supporting", "neutral", "opposing"] | None = None


class ClaimVerificationResult(BaseModel):
    claim_id: str
    claim_text: str
    kind: Literal["factual", "numeric", "subjective", "causal"] = "factual"
    verdict: Literal["SUPPORTED", "REFUTED", "INSUFFICIENT_EVIDENCE", "CONFLICTING"] = "INSUFFICIENT_EVIDENCE"
    confidence: float = 0.0
    rationale: str = ""
    queries: dict[str, str] = Field(default_factory=dict)
    evidence: list[EvidenceItem] = Field(default_factory=list)
    trigger_tokens: list[dict] = Field(default_factory=list)            # B3 / B8
    stance_distribution: dict[str, int] = Field(default_factory=dict)   # B4 / B10
    specificity_score: float = 0.0                                      # B5
    claimed_value: str | None = None                                    # B7
    evidence_value: str | None = None                                   # B7


# Backwards-compatible alias for modules importing VerificationResult
VerificationResult = ClaimVerificationResult


class StageAState(BaseModel):
    # ---- input and meta
    session_id: str
    query: str                                        # never overwritten
    created_at: str | None = None
    errors: Annotated[list[str], add] = Field(default_factory=list)

    # ---- A1
    already_present_in_db: Literal["yes", "no"] = "no"
    memory: MemoryState = Field(default_factory=MemoryState)
    graph_seeds: list[str] = Field(default_factory=list)
    retrieved_chunks: list[dict] = Field(default_factory=list)

    # ---- A2 (not used by A3)
    intent: Literal["challenging", "neutral", "evaluative"] | None = None
    intent_conf: float = 0.0

    # ---- A3: reference resolution
    given_sentence: str | None = None
    modified_sentence: str | None = None
    chunk_ids: list[str] = Field(default_factory=list)
    clarification: str | None = None
    entities: list[Entity] = Field(default_factory=list)
    triples: list[Triple] = Field(default_factory=list)
    a3_unresolved: list[str] = Field(default_factory=list)
    a3_run_id: str | None = None
    a3_queries: list[str] = Field(default_factory=list)
    a3_skipped_crawl: bool = False
    a3_skip_reason: str | None = None
    a3_ingested_articles: int = 0
    a3_articles: dict = Field(default_factory=dict)

    # ---- A4
    needs_clarification: bool = False
    clarification_q: str | None = None
    clarification_a: str | None = None

    # ---- A5
    neutral_text: str | None = None
    removed_spans: list[str] = Field(default_factory=list)

    # ---- A7 / A6 / A8
    claims: list[Claim] = Field(default_factory=list)
    claim_results: Annotated[list[ClaimVerificationResult], add] = Field(default_factory=list)
    final_results: list[ClaimVerificationResult] = Field(default_factory=list)
    overall_verdict: str = ""
    final_statement: str = ""


class StageBState(BaseModel):
    session_id: str
    claim: Claim                                                        # Active claim for this branch
    queries: dict[str, str] = Field(default_factory=dict)               # B1 3-variant queries
    evidence: list[EvidenceItem] = Field(default_factory=list)          # B1 RRF-ranked evidence
    result: ClaimVerificationResult | None = None                       # Final per-claim output
    errors: Annotated[list[str], add] = Field(default_factory=list)


class StageBParentState(BaseModel):
    session_id: str
    claims: list[Claim] = Field(default_factory=list)
    results: Annotated[list[ClaimVerificationResult], add] = Field(default_factory=list)
    final_results: list[ClaimVerificationResult] = Field(default_factory=list)
    errors: Annotated[list[str], add] = Field(default_factory=list)