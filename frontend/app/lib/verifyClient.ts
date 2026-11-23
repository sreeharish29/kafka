/* verifyClient.ts — keeps the exports the A1 / A2 pages already use
   (getJob, lastSentence, startVerify, A1Payload, RetrievedChunk, VerifyResponse)
   but talks to the new POST /api/runs + SSE backend.

   The run emits one flat event stream. This file turns it back into the events the pages expect:
     session | a1 | a2 | error | done
   and also exposes the raw events (job.subscribeRaw) for the pages that need them (a3, run). */

import { streamVerify } from '../a3/files/live';

// NEXT_PUBLIC_API_URL may be the base ("http://localhost:8000") or any older full URL.
const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000')
  .replace(/\/+$/, '')
  .replace(/\/api\/verify\/stream$/, '')
  .replace(/\/api$/, '');
export const API = `${API_BASE}/api`;

/* ------------------------------------------------------------------ types */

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

/* ------------------------------------------------------- event translation */

type Obj = Record<string, unknown>;

/** pure: one backend event -> the event the A1/A2 pages understand (or null) */
export function toLegacyEvent(ev: RunEvent, runId: string | null): VerifyEvent | null {
  switch (ev.type) {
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