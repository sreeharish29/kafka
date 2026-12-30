"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "next/navigation";

import styles from "./a4.module.css";

import {
  clearClarification,
  getClarification,
  getJob,
  loadClarification,
  submitClarification,
  type ClarificationState,
} from "../lib/verifyClient";
import { resolveRunId } from "../lib/a5Client";

type ViewState = "loading" | "required" | "none" | "error";

export default function A4Page() {
  const router = useRouter();

  const [clarification, setClarification] =
    useState<ClarificationState | null>(null);
  const [view, setView] = useState<ViewState>("loading");
  const [answer, setAnswer] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resolvedRunId, setResolvedRunId] = useState<string>("");

  useEffect(() => {
    let active = true;

    void (async () => {
      await Promise.resolve(); // keep state updates async (react-hooks/set-state-in-effect)
      const cached = getClarification();
      if (cached && cached.runId) {
        if (!active) return;
        setClarification(cached);
        setResolvedRunId(cached.runId);
        setView("required");
        return;
      }

      // Fall back to the active job, then the backend's latest run, so direct
      // navigation to /a4 still shows the run context instead of "Unavailable".
      let runId = getJob()?.runId || null;
      if (!runId) {
        runId = await resolveRunId();
        if (!active) return;
        if (runId) setResolvedRunId(runId);
      }
      const state = await loadClarification(runId);
      if (!active) return;
      setClarification(state);
      setView(state ? "required" : "none");
    })();

    return () => {
      active = false;
    };
  }, []);

  const runId = clarification?.runId || getJob()?.runId || resolvedRunId;
  const trimmedAnswer = answer.trim();
  const canSubmit = view === "required" && !!runId && !!trimmedAnswer && !submitting;

  const statusLabel =
    view === "loading"
      ? "CHECKING INTERRUPT"
      : submitting
      ? "RESUMING PIPELINE"
      : error
      ? "FAILED"
      : view === "required"
      ? "AWAITING CLARIFICATION"
      : view === "error"
      ? "UNAVAILABLE"
      : "NOT REQUIRED";

  const statusKind =
    error || view === "error"
      ? "failed"
      : submitting
      ? "running"
      : view === "required"
      ? "running"
      : "completed";

  const question =
    clarification?.question ||
    (clarification?.unresolved.length
      ? `Please clarify who or what these refer to: ${clarification.unresolved.join(", ")}`
      : "Please clarify the unresolved mentions in the claim.");

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canSubmit || !clarification) return;

    setSubmitting(true);
    setError(null);

    try {
      await submitClarification(runId, trimmedAnswer);
      clearClarification();
      router.push("/a5");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  }

  function startNewInvestigation() {
    router.push("/home");
  }

  function backToA3() {
    router.push("/a3");
  }

  return (
    <main className={styles.workspace}>
      <div className={styles.ambientGlow} />
      <div className={styles.vignette} />

      <header className={styles.topBar}>
        <div className={styles.topLeft}>
          <span className={styles.stageLabel}>
            A4 <span>/</span> HUMAN CLARIFICATION
          </span>
        </div>

        <div className={styles.topCenter}>
          <span
            className={`${styles.statusDot} ${
              statusKind === "failed"
                ? styles.statusFailed
                : statusKind === "running"
                ? styles.statusRunning
                : styles.statusCompleted
            }`}
          />
          <span className={styles.statusText}>{statusLabel}</span>
        </div>

        <div className={styles.topActions}>
          <button
            type="button"
            className={styles.newInvestigation}
            onClick={startNewInvestigation}
          >
            <span>+</span>
            New investigation
          </button>
          <button
            type="button"
            className={styles.newInvestigation}
            onClick={backToA3}
          >
            <span>←</span>
            Back to A3
          </button>
          <button
            type="button"
            className={styles.newInvestigation}
            onClick={() => router.push("/a5")}
          >
            <span>→</span>
            A5
          </button>
        </div>
      </header>

      <aside className={`${styles.panel} ${styles.claimPanel}`}>
        <div className={styles.panelHeading}>CLARIFICATION QUESTION</div>

        {view === "loading" && (
          <p className={styles.claimText}>Loading clarification request...</p>
        )}

        {view === "none" && (
          <p className={styles.claimText}>
            No clarification is required for this run. You can continue to the
            next stage.
          </p>
        )}

        {(view === "required" || view === "error") && (
          <p className={styles.questionText}>{question}</p>
        )}

        <div className={styles.sectionDivider} />

        <div className={styles.panelHeaderInline}>
          <div className={styles.panelHeading}>UNRESOLVED MENTIONS</div>
          {clarification && clarification.unresolved.length > 0 && (
            <span className={styles.mentionCount}>
              {clarification.unresolved.length}
            </span>
          )}
        </div>

        {view === "loading" && (
          <div className={styles.emptyState}>
            <span className={styles.loadingOrb} />
            <p>Checking LangGraph interrupt</p>
          </div>
        )}

        {view === "required" && clarification?.unresolved.length ? (
          <ul className={styles.mentionList}>
            {clarification.unresolved.map((mention, index) => (
              <li
                key={`${mention}-${index}`}
                className={styles.mentionChip}
              >
                <span className={styles.mentionDot} />
                <span className={styles.mentionText}>{mention}</span>
              </li>
            ))}
          </ul>
        ) : (
          view !== "loading" && (
            <p className={styles.mentionEmpty}>No unresolved mentions.</p>
          )
        )}

        <div className={styles.sectionDivider} />

        <div className={styles.panelHeading}>RUN CONTEXT</div>

        <div className={styles.stats}>
          <div className={styles.statItem}>
            <span className={styles.statLabel}>Run ID</span>
            <span className={`${styles.statValue} ${styles.sessionId}`}>
              {runId || "Unavailable"}
            </span>
          </div>

          <div className={styles.statItem}>
            <span className={styles.statLabel}>Checkpoint</span>
            <span className={styles.statValue}>
              {view === "required"
                ? "LangGraph interrupt (A4)"
                : runId
                ? "Completed (no interrupt)"
                : "—"}
            </span>
          </div>
        </div>
      </aside>

      <aside className={`${styles.panel} ${styles.answerPanel}`}>
        <div className={styles.panelHeader}>
          <div className={styles.panelHeading}>YOUR CLARIFICATION</div>
          {view === "required" && (
            <span className={styles.memoryCount}>REQUIRED</span>
          )}
        </div>

        {view === "loading" && (
          <div className={styles.emptyState}>
            <span className={styles.loadingOrb} />
            <p>Loading clarification form</p>
            <span>Retrieving the interrupt state for this run...</span>
          </div>
        )}

        {view === "required" && (
          <form className={styles.answerForm} onSubmit={handleSubmit}>
            <label className={styles.inputLabel} htmlFor="a4-clarification">
              ANSWER
            </label>

            <textarea
              id="a4-clarification"
              className={styles.answerInput}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder="Explain who or what the unresolved mentions refer to..."
              rows={5}
              required
              minLength={1}
              disabled={submitting}
              aria-label="Clarification answer"
            />

            <p className={styles.inputHint}>
              A non-empty answer is required to resume the pipeline.
            </p>

            {error && <div className={styles.errorMessage}>{error}</div>}

            <button
              type="submit"
              className={styles.submitButton}
              disabled={!canSubmit}
            >
              <span>→</span>
              {submitting ? "Resuming pipeline..." : "Submit clarification"}
            </button>
          </form>
        )}

        {view === "none" && (
          <div className={styles.emptyState}>
            <p>No clarification needed</p>
            <span>Continue directly to the next stage of the pipeline.</span>
            <button
              type="button"
              className={styles.submitButton}
              onClick={() => router.push("/a5")}
            >
              <span>→</span>
              Continue to A5
            </button>
          </div>
        )}

        {view === "error" && (
          <div className={styles.emptyState}>
            <p className={styles.errorText}>Clarification state unavailable</p>
            <span>{error ?? "Start a new investigation to try again."}</span>
            <button
              type="button"
              className={styles.newInvestigation}
              onClick={startNewInvestigation}
            >
              <span>+</span>
              New investigation
            </button>
          </div>
        )}
      </aside>

      <div className={styles.graphHint}>
        <span className={styles.hintDot} />
        <span>Human-in-the-loop checkpoint</span>
        <span className={styles.hintSeparator}>·</span>
        <span>LangGraph interrupt</span>
      </div>

      <div className={styles.graphMeta}>
        <span>{statusLabel}</span>
        <span className={styles.hintSeparator}>·</span>
        <span>Stage A4</span>
      </div>
    </main>
  );
}
