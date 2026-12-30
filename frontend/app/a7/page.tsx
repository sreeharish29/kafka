'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

import styles from './a7.module.css';
import {
  getJob,
  lastSentence,
  startVerify,
  type RunEvent,
} from '../lib/verifyClient';

type Triple = { subj: string; rel: string; obj: string };

type Claim = {
  id: string;
  text: string;
  triple: Triple;
  kind?: string | null;
  route?: string | null;
  depends_on: string[];
};

type KindInfo = { kind?: string | null; route?: string | null };

type A7State = {
  sentence: string;
  claims: Claim[];
  kinds: Record<string, KindInfo>;
  durationMs: number | null;
  error: string | null;
  source: 'loading' | 'live' | 'replay';
};

const INITIAL_STATE: A7State = {
  sentence: '',
  claims: [],
  kinds: {},
  durationMs: null,
  error: null,
  source: 'loading',
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseClaims(output: unknown): Claim[] {
  const o = asObject(output);
  if (!o || !Array.isArray(o.claims)) return [];

  return o.claims.map((raw, index) => {
    const c = asObject(raw) ?? {};
    const t = asObject(c.triple) ?? {};
    return {
      id: typeof c.id === 'string' ? c.id : `C${index + 1}`,
      text: typeof c.text === 'string' ? c.text : '',
      triple: {
        subj: typeof t.subj === 'string' ? t.subj : '',
        rel: typeof t.rel === 'string' ? t.rel : '',
        obj: typeof t.obj === 'string' ? t.obj : '',
      },
      kind: typeof c.kind === 'string' ? c.kind : null,
      route: typeof c.route === 'string' ? c.route : null,
      depends_on: Array.isArray(c.depends_on) ? c.depends_on.map(String) : [],
    };
  });
}

/** Pure fold over one raw backend event into the A7 view state. */
function applyEvent(state: A7State, ev: RunEvent): A7State {
  if (
    (ev.type === 'run_start' || ev.type === 'run_queued') &&
    typeof ev.sentence === 'string' &&
    ev.sentence.trim() &&
    ev.sentence !== state.sentence
  ) {
    return { ...state, sentence: ev.sentence };
  }

  if (ev.type === 'node_output' && ev.node === 'a7') {
    const claims = parseClaims(ev.output);
    return claims.length ? { ...state, claims } : state;
  }

  // A6 runs right after A7 and fills in `kind`; use it to enrich the labels
  // when it is available, without hiding the A7 decomposition itself.
  if (ev.type === 'node_output' && ev.node === 'a6') {
    const parsed = parseClaims(ev.output);
    if (!parsed.length) return state;
    const kinds: Record<string, KindInfo> = {};
    for (const c of parsed) kinds[c.id] = { kind: c.kind, route: c.route };
    return { ...state, kinds };
  }

  if (ev.type === 'node_done' && ev.node === 'a7' && typeof ev.ms === 'number') {
    return { ...state, durationMs: ev.ms };
  }

  if ((ev.type === 'node_error' && ev.node === 'a7') || ev.type === 'run_error') {
    return { ...state, error: String(ev.error ?? 'stage failed') };
  }

  return state;
}

function parseLog(text: string): RunEvent[] {
  const out: RunEvent[] = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const ev = JSON.parse(s) as RunEvent;
      if (ev && typeof ev.type === 'string') out.push(ev);
    } catch {
      /* ignore truncated lines */
    }
  }
  return out;
}

export default function A7Page() {
  const [state, setState] = useState<A7State>(INITIAL_STATE);

  useEffect(() => {
    let dead = false;
    let unsubscribe: (() => void) | null = null;
    let liveAttached = false;

    // Replay fallback: /events.jsonl serves the newest backend log.
    fetch('/events.jsonl')
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.text();
      })
      .then((text) => {
        if (dead || liveAttached) return;
        const evs = parseLog(text);
        setState((prev) => {
          let next: A7State = { ...prev, source: 'replay' };
          for (const ev of evs) next = applyEvent(next, ev);
          return next;
        });
      })
      .catch(() => {
        if (!dead && !liveAttached) {
          setState((prev) =>
            prev.source === 'loading' ? { ...prev, source: 'replay' } : prev,
          );
        }
      });

    // Follow the live run when there is one. Only reuse a remembered sentence
    // from sessionStorage; never start a fresh run on page load by accident.
    queueMicrotask(() => {
      if (dead) return;
      let job = getJob();
      if (!job) {
        const remembered = lastSentence();
        if (!remembered) return;
        job = startVerify(remembered);
      }
      const activeJob = job;
      liveAttached = true;
      setState((prev) => ({
        ...prev,
        sentence: activeJob.sentence,
        source: 'live',
      }));
      unsubscribe = activeJob.subscribeRaw((ev) => {
        if (!dead) setState((prev) => applyEvent(prev, ev));
      });
    });

    return () => {
      dead = true;
      unsubscribe?.();
    };
  }, []);

  const claims = state.claims.map((c) => ({
    ...c,
    kind: c.kind ?? state.kinds[c.id]?.kind ?? null,
    route: c.route ?? state.kinds[c.id]?.route ?? null,
  }));
  const hasClaims = claims.length > 0;
  const showLoading = !hasClaims && !state.error && state.source === 'loading';

  return (
    <main className={styles.workspace}>
      <div className={styles.ambientGlow} />
      <div className={styles.vignette} />

      <header className={styles.topBar}>
        <div className={styles.brand}>
          <span className={styles.brandMark}>N</span>
          <span>NEWS INTELLIGENCE</span>
        </div>

        <div className={styles.stageIndicator}>
          <span className={styles.stageCompleted}>A5</span>
          <span className={styles.stageLine} />
          <span className={styles.stageActive}>A7</span>
          <span className={styles.stageLine} />
          <span className={styles.stageUpcoming}>A6</span>
        </div>

        <div className={styles.topRight}>
          <span className={styles.stageLabel}>CLAIM DECOMPOSITION</span>
        </div>
      </header>

      <section className={styles.content}>
        <div className={styles.heading}>
          <div className={styles.eyebrow}>
            <span className={styles.eyebrowDot} />
            STAGE 07 / CLAIM DECOMPOSITION
          </div>

          <h1>
            Split into <span>atomic claims.</span>
          </h1>

          <p>
            A7 breaks the neutralized statement into individual, verifiable
            claims with subject–verb–object triples before A6 assigns each
            claim its kind.
          </p>
        </div>

        {/* Visible pipeline-order change */}
        <div className={styles.orderBanner}>
          <div className={styles.orderText}>
            <span className={styles.orderTag}>PIPELINE ORDER CHANGE</span>
            <div className={styles.orderFlow}>
              <span className={styles.orderChip}>
                A7 (claim decomposition)
              </span>
              <span className={styles.orderArrow}>→</span>
              <span className={styles.orderChipNext}>
                A6 (kind classification)
              </span>
            </div>
          </div>

          <Link href="/run" className={`${styles.navButton} ${styles.primaryButton}`}>
            <span>A7 before A6 · Continue to A6</span>
            <span className={styles.nextArrow}>→</span>
          </Link>
        </div>

        <section className={styles.inputCard}>
          <div className={styles.cardHeading}>
            <div>
              <span className={styles.cardEyebrow}>ORIGINAL INPUT</span>
              <h2>Submitted statement</h2>
            </div>
            <span className={styles.inputTag}>A1 INPUT</span>
          </div>
          <p className={styles.inputText}>
            {state.sentence || 'Waiting for the claim under investigation…'}
          </p>
        </section>

        <section className={styles.resultSection}>
          <div className={styles.resultHeader}>
            <span className={styles.resultLine} />
            DECOMPOSED CLAIMS
            {hasClaims && (
              <span className={styles.claimCount}>
                {claims.length} {claims.length === 1 ? 'CLAIM' : 'CLAIMS'}
              </span>
            )}
            <span className={styles.resultLine} />
          </div>

          {showLoading && (
            <div className={styles.stateCard}>
              <div className={styles.loader} />
              <h2>Waiting for A7 output</h2>
              <p>Decomposing the statement into atomic claims and SVO triples…</p>
            </div>
          )}

          {state.error && !hasClaims && (
            <div className={`${styles.stateCard} ${styles.errorCard}`}>
              <h2>Unable to load A7 result</h2>
              <p>{state.error}</p>
            </div>
          )}

          {!showLoading && !state.error && !hasClaims && (
            <div className={styles.stateCard}>
              <h2>No decomposed claims yet</h2>
              <p>
                Start an investigation from <Link href="/home">Home</Link>, or
                open a completed replay to see A7&apos;s claims here.
              </p>
            </div>
          )}

          {hasClaims && (
            <div className={styles.claimsList}>
              {claims.map((claim, index) => (
                <article key={`${claim.id}#${index}`} className={styles.claimCard}>
                  <div className={styles.claimHeader}>
                    <span className={styles.claimId}>{claim.id}</span>
                    {claim.kind && (
                      <span className={`${styles.pill} ${styles.pillKind}`}>
                        {claim.kind}
                      </span>
                    )}
                    {claim.route && (
                      <span className={`${styles.pill} ${styles.pillRoute}`}>
                        {claim.route}
                      </span>
                    )}
                    {claim.depends_on.length > 0 && (
                      <span className={styles.dependsOn}>
                        depends on {claim.depends_on.join(', ')}
                      </span>
                    )}
                  </div>

                  <p className={styles.claimText}>
                    {claim.text || 'No claim text recorded.'}
                  </p>

                  <div className={styles.triple} aria-label="Subject verb object triple">
                    <span className={styles.triplePart}>
                      <span className={styles.tripleRole}>SUBJ</span>
                      <span className={styles.tripleValue}>
                        {claim.triple.subj || '—'}
                      </span>
                    </span>
                    <span className={styles.tripleConnector}>—[</span>
                    <span className={styles.triplePart}>
                      <span className={styles.tripleRole}>REL</span>
                      <span className={styles.tripleValue}>
                        {claim.triple.rel || '—'}
                      </span>
                    </span>
                    <span className={styles.tripleConnector}>]→</span>
                    <span className={styles.triplePart}>
                      <span className={styles.tripleRole}>OBJ</span>
                      <span className={styles.tripleValue}>
                        {claim.triple.obj || '—'}
                      </span>
                    </span>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>

        <div className={styles.navigation}>
          <div className={styles.navGroup}>
            <Link href="/a5" className={styles.navButton}>
              <span>← Back to A5</span>
            </Link>
            <Link href="/home" className={styles.navButton}>
              <span>Home</span>
            </Link>
          </div>

          <Link href="/run" className={`${styles.navButton} ${styles.primaryButton}`}>
            <span>A7 before A6 · Continue to A6</span>
            <span className={styles.nextArrow}>→</span>
          </Link>
        </div>

        <p className={styles.sourceNote}>
          Source: {state.source === 'live' ? 'live run stream' : 'newest replay log'}
          {state.durationMs != null
            ? ` · A7 completed in ${(state.durationMs / 1000).toFixed(2)}s`
            : ''}
        </p>
      </section>

      <footer className={styles.footer}>
        <span>REAL-TIME NEWS MISINFORMATION DETECTION</span>
        <span>AI372IA · TEAM 12</span>
      </footer>
    </main>
  );
}
