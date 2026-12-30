/* verifyClient.ts — keeps the exports the A1 / A2 pages already use
   (getJob, lastSentence, startVerify, A1Payload, RetrievedChunk, VerifyResponse)
   but talks to the new POST /api/runs + SSE backend.

   The run emits one flat event stream. This file turns it back into the events the pages expect:
     session | a1 | a2 | clarification_required | error | done
   and also exposes the raw events (job.subscribeRaw) for the pages that need them (a3, run). */

import { streamVerify } from '../a3/files/live';

// NEXT_PUBLIC_API_URL may be the base ("http://localhost:8000") or any older full URL.
const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000')
  .replace(/\/+$/, '')
  .replace(/\/api\/verify\/stream$/, '')
  .replace(/\/api$/, '');
export const API = `${API_BASE}/api`;

/* ------------------------------------------------------------------ types */

/** sessionStorage key for the pending LangGraph A4 human-clarification interrupt. */
export const CLARIFICATION_KEY = 'verify:clarification';

export type ClarificationState = {
  runId: string;
  question: string;
  unresolved: string[];
};

export type RetrievedChunk = {
  chunk_id: string;
  score?: number;
  source?: string;
  created_at?: number | string | null;
  text?: string;
  metadata?: Record<string, unknown>;
};

export type A1Payload = {
  already_present_in_db: 'yes' | 'no';
  memory: Record<string, unknown>; // entity map (may be empty: the context now lives in retrieved_chunks)
  entities_found: number;
  retrieved_chunks: RetrievedChunk[];
  graph_seeds: string[];
};

export type A2Payload = {
  status?: string;
  intent?: 'challenging' | 'neutral' | 'evaluative';
  confidence?: number;
  warnings?: string[];
};

export type VerifyResponse = Record<string, unknown>; // kept so old imports still compile

export type VerifyEvent =
  | { type: 'session'; session_id: string }
  | { type: 'a1'; session_id: string; a1: A1Payload }
  | { type: 'a2'; a2: A2Payload }
  | { type: 'clarification_required'; run_id: string; question: string; unresolved: string[] }
  | { type: 'error'; stage: string; error: string }
  | { type: 'done'; execution_time_seconds: number };

export type RunEvent = { t: number; type: string; [k: string]: unknown };

export type VerifyJob = {
  sentence: string;
  startedAt: number;
  runId: string | null;
  /** replays everything received so far, then follows new events. Returns an unsubscribe function. */
  subscribe: (cb: (ev: VerifyEvent) => void) => () => void;
  /** same, for the raw backend events (node_output, crawl_start, run_result, ...). */
  subscribeRaw: (cb: (ev: RunEvent) => void) => () => void;
  cancel: () => void;
};

/* --------------------------------------------------- clarification helpers */

type Obj = Record<string, unknown>;

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string' && value.trim()) return [value];
  return [];
}

function clarificationFromEvent(
  ev: RunEvent,
  fallbackRunId?: string | null,
): ClarificationState | null {
  const question = typeof ev.question === 'string' ? ev.question : '';
  const unresolved = asStringList(ev.unresolved);
  const runId =
    typeof ev.run_id === 'string' && ev.run_id
      ? ev.run_id
      : (fallbackRunId ?? '');
  if (!question && unresolved.length === 0) return null;
  return { runId, question, unresolved };
}

let clarificationCache: ClarificationState | null | undefined = undefined;
const clarificationListeners = new Set<() => void>();

function notifyClarification() {
  clarificationListeners.forEach((cb) => cb());
}

function readClarification(): ClarificationState | null {
  try {
    const raw = sessionStorage.getItem(CLARIFICATION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ClarificationState>;
    if (typeof parsed?.question !== 'string' && !Array.isArray(parsed?.unresolved)) {
      return null;
    }
    return {
      runId: typeof parsed.runId === 'string' ? parsed.runId : '',
      question: typeof parsed.question === 'string' ? parsed.question : '',
      unresolved: asStringList(parsed.unresolved),
    };
  } catch {
    return null;
  }
}

/** Stable snapshot for useSyncExternalStore; first read hydrates from sessionStorage. */
export function getClarificationSnapshot(): ClarificationState | null {
  if (clarificationCache === undefined) clarificationCache = readClarification();
  return clarificationCache;
}

export function subscribeClarification(cb: () => void): () => void {
  clarificationListeners.add(cb);
  return () => void clarificationListeners.delete(cb);
}

export function saveClarification(state: ClarificationState): void {
  try {
    sessionStorage.setItem(CLARIFICATION_KEY, JSON.stringify(state));
  } catch {
    /* storage unavailable */
  }
  clarificationCache = state;
  notifyClarification();
}

export function getClarification(): ClarificationState | null {
  return getClarificationSnapshot();
}

export function hasClarification(): boolean {
  return getClarification() !== null;
}

export function clearClarification(): void {
  try {
    sessionStorage.removeItem(CLARIFICATION_KEY);
  } catch {
    /* storage unavailable */
  }
  clarificationCache = null;
  notifyClarification();
}

/** Read from sessionStorage, or fall back to GET /api/runs/{run_id} for its events. */
export async function loadClarification(
  runId?: string | null,
): Promise<ClarificationState | null> {
  const cached = getClarification();
  if (cached && (!runId || cached.runId === runId)) return cached;

  const id = runId ?? cached?.runId ?? null;
  if (!id) return null;

  try {
    const res = await fetch(`${API}/runs/${encodeURIComponent(id)}`, {
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { events?: RunEvent[] };
    const ev = (data.events ?? []).find((e) => e.type === 'clarification_required');
    if (!ev) return null;
    const state = clarificationFromEvent(ev, id);
    if (state) saveClarification(state);
    return state;
  } catch {
    return null;
  }
}

/** POST the human answer to the LangGraph interrupt and follow the resumed SSE run. */
export async function submitClarification(
  runId: string,
  answer: string,
): Promise<void> {
  const trimmed = answer.trim();
  if (!runId || !trimmed) {
    throw new Error('A clarification answer is required.');
  }

  const res = await fetch(
    `${API}/runs/${encodeURIComponent(runId)}/clarify`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: trimmed }),
    },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  await new Promise<void>((resolve, reject) => {
    const es = new EventSource(
      `${API}/runs/${encodeURIComponent(runId)}/events`,
    );
    const stop = () => es.close();

    es.onmessage = (m) => {
      let ev: { type?: string; error?: string };
      try {
        ev = JSON.parse(m.data);
      } catch {
        return;
      }
      if (ev.type === 'run_done') {
        stop();
        resolve();
      } else if (ev.type === 'run_error') {
        stop();
        reject(new Error(String(ev.error ?? 'run failed')));
      }
    };
    // EventSource retries by itself (and resumes through Last-Event-ID); only fail if permanently closed.
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        stop();
        reject(new Error('event stream closed'));
      }
    };
  });
}

/* ------------------------------------------------------- event translation */

/** pure: one backend event -> the event the A1/A2 pages understand (or null) */
export function toLegacyEvent(ev: RunEvent, runId: string | null): VerifyEvent | null {
  switch (ev.type) {
    case 'clarification_required': {
      const state = clarificationFromEvent(ev, runId);
      if (!state) return null;
      return {
        type: 'clarification_required',
        run_id: state.runId,
        question: state.question,
        unresolved: state.unresolved,
      };
    }
    case 'node_output': {
      const o = (ev.output ?? {}) as Obj;

      if (ev.node === 'a1') {
        const mem = (o.memory ?? {}) as Obj;
        const entities = (mem.entities ?? {}) as Record<string, unknown>;
        const seeds = Array.isArray(o.graph_seeds) ? o.graph_seeds.map(String) : [];
        const chunks: RetrievedChunk[] = Array.isArray(o.retrieved_chunks) ? (o.retrieved_chunks as RetrievedChunk[]) : [];
        // A1 now returns one consolidated context instead of raw chunks, so show it as a single card
        if (!chunks.length && typeof mem.consolidated_context === 'string' && mem.consolidated_context) {
          chunks.push({
            chunk_id: 'a1-consolidated',
            source: 'A1 consolidated memory (notes + Qdrant + graph)',
            created_at: null,
            text: mem.consolidated_context,
            metadata: { graph_seeds: seeds },
          });
        }
        return {
          type: 'a1',
          session_id: runId ?? '',
          a1: {
            already_present_in_db: o.already_present_in_db === 'yes' ? 'yes' : 'no',
            memory: entities,
            entities_found: Object.keys(entities).length || seeds.length,
            retrieved_chunks: chunks,
            graph_seeds: seeds,
          },
        };
      }

      if (ev.node === 'a2') {
        return {
          type: 'a2',
          a2: {
            status: 'completed',
            intent: o.intent as A2Payload['intent'],
            confidence: typeof o.intent_conf === 'number' ? o.intent_conf : undefined,
            warnings: [],
          },
        };
      }
      return null;
    }
    case 'node_error':
      return { type: 'error', stage: String(ev.node ?? '?'), error: String(ev.error ?? 'node failed') };
    case 'run_error':
      return { type: 'error', stage: 'run', error: String(ev.error ?? 'run failed') };
    case 'run_done':
      return { type: 'done', execution_time_seconds: Number(ev.ms ?? 0) / 1000 };
    default:
      return null;
  }
}

/* -------------------------------------------------------------------- job */

const LAST_KEY = 'verify:lastSentence';
let current: VerifyJob | null = null;

export const getJob = (): VerifyJob | null => current;

export function lastSentence(): string | null {
  try {
    return sessionStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}

export function startVerify(sentence: string): VerifyJob {
  current?.cancel(); // stops following the previous run (the server finishes it on its own)
  clearClarification(); // a new investigation starts with no pending A4 interrupt
  try {
    sessionStorage.setItem(LAST_KEY, sentence);
  } catch {
    /* storage unavailable */
  }

  const ac = new AbortController();
  const mapped: VerifyEvent[] = [];
  const raw: RunEvent[] = [];
  const subs = new Set<(ev: VerifyEvent) => void>();
  const rawSubs = new Set<(ev: RunEvent) => void>();

  const job: VerifyJob = {
    sentence,
    startedAt: Date.now(),
    runId: null,
    subscribe(cb) {
      [...mapped].forEach(cb); // late subscribers (a2 opens after a1) still get everything
      subs.add(cb);
      return () => void subs.delete(cb);
    },
    subscribeRaw(cb) {
      [...raw].forEach(cb);
      rawSubs.add(cb);
      return () => void rawSubs.delete(cb);
    },
    cancel: () => ac.abort(),
  };

  const emit = (ev: VerifyEvent) => {
    mapped.push(ev);
    subs.forEach((cb) => cb(ev));
  };

  streamVerify(
    API,
    sentence,
    (name, data) => {
      if (name === 'session') {
        job.runId = String((data as { run_id?: string }).run_id ?? '');
        emit({ type: 'session', session_id: job.runId });
        return;
      }
      const ev = data as RunEvent;
      if (ev.type === 'clarification_required') {
        const state = clarificationFromEvent(ev, job.runId);
        if (state) saveClarification(state);
      }
      raw.push(ev);
      rawSubs.forEach((cb) => cb(ev));
      const out = toLegacyEvent(ev, job.runId);
      if (out) emit(out);
    },
    ac.signal,
  ).catch((e: unknown) => {
    if ((e as Error)?.name === 'AbortError') return;
    emit({ type: 'error', stage: 'connect', error: `${(e as Error)?.message ?? e} (${API})` });
  });

  current = job;
  return job;
}