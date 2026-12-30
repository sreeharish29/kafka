/* a5Client.ts — backend data for the A5 neutralization visualization.

   Two complementary sources, both on the FastAPI backend:
   - POST /api/analyze/stream -> progressive per-word labels ("n" | "s" | "e") for the animation
   - POST /api/analyze        -> whole-text labels (compatibility endpoint)
   - GET  /api/runs/{run_id}  -> the pipeline's A5 node output (neutral_text, removed_spans)
     and the original run sentence. Live updates arrive through verifyClient's job.subscribeRaw. */

import { API, type RunEvent } from './verifyClient';

export type Word = { t: string; l: string };

export type A5Output = {
  neutral_text?: string;
  removed_spans?: string[];
};

export type RunSnapshot = {
  runId: string;
  sentence: string | null;
  a5: A5Output | null;
  events: RunEvent[];
};

function asA5Output(ev: RunEvent | undefined): A5Output | null {
  if (!ev || ev.type !== 'node_output' || ev.node !== 'a5') return null;
  const output = (ev.output ?? {}) as Record<string, unknown>;
  return {
    neutral_text: typeof output.neutral_text === 'string' ? output.neutral_text : undefined,
    removed_spans: Array.isArray(output.removed_spans)
      ? output.removed_spans.map(String)
      : [],
  };
}

export function a5OutputFromEvents(events: RunEvent[]): A5Output | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const out = asA5Output(events[i]);
    if (out) return out;
  }
  return null;
}

export function sentenceFromEvents(events: RunEvent[]): string | null {
  for (const ev of events) {
    if ((ev.type === 'run_start' || ev.type === 'run_queued') && typeof ev.sentence === 'string') {
      return ev.sentence;
    }
  }
  return null;
}

/** POST /api/analyze -> [{ t, l }] labels from the backend bias detector + neutralizer. */
export async function analyzeWords(
  text: string,
  signal?: AbortSignal,
): Promise<Word[]> {
  const res = await fetch(`${API}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal,
  });
  if (!res.ok) throw new Error(`POST /analyze failed: HTTP ${res.status}`);
  const data = (await res.json()) as { words?: Word[] };
  return Array.isArray(data.words) ? data.words : [];
}

export type StreamProgress = { processed: number; total: number };

type AnalyzeStreamEvent =
  | { type: 'start'; total: number }
  | { type: 'words'; words: Word[]; processed: number; total: number }
  | { type: 'done'; total_words: number }
  | { type: 'error'; error: string };

/**
 * POST /api/analyze/stream -> SSE frames, one per paragraph.
 * Calls `onWords` as soon as each paragraph is labelled; resolves with the
 * backend's total labelled word count on `done`.
 */
export async function streamAnalyzeWords(
  text: string,
  onWords: (words: Word[], progress: StreamProgress) => void,
  signal?: AbortSignal,
): Promise<number> {
  const res = await fetch(`${API}/analyze/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal,
  });
  if (!res.ok) throw new Error(`POST /analyze/stream failed: HTTP ${res.status}`);
  if (!res.body) throw new Error('POST /analyze/stream returned no body');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let totalWords = 0;
  let done = false;

  function handleFrame(frame: string) {
    // Strip one optional space after "data:" per the SSE spec, and join
    // multiple data lines with newlines (JSON payload itself never contains raw newlines).
    const dataLine = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!dataLine) return;
    const ev = JSON.parse(dataLine) as AnalyzeStreamEvent;
    if (ev.type === 'words') {
      const words = Array.isArray(ev.words) ? ev.words : [];
      totalWords += words.length;
      onWords(words, { processed: ev.processed, total: ev.total });
    } else if (ev.type === 'done') {
      if (typeof ev.total_words === 'number') totalWords = ev.total_words;
      done = true;
    } else if (ev.type === 'error') {
      throw new Error(ev.error || 'A5 analysis failed');
    }
  }

  try {
    while (true) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.charCodeAt(0) === 0xfeff) buffer = buffer.slice(1);
      let end = buffer.search(/\r?\n\r?\n/);
      while (end !== -1) {
        const sep = buffer.slice(end).match(/^\r?\n\r?\n/)?.[0].length ?? 2;
        handleFrame(buffer.slice(0, end));
        buffer = buffer.slice(end + sep);
        end = buffer.search(/\r?\n\r?\n/);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleFrame(buffer);
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (!done) throw new Error('POST /analyze/stream ended before done');
  return totalWords;
}

/** GET /api/runs/{run_id} -> run sentence + A5 pipeline output. */
export async function fetchRun(
  runId: string,
  signal?: AbortSignal,
): Promise<RunSnapshot> {
  const res = await fetch(`${API}/runs/${encodeURIComponent(runId)}`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw new Error(`GET /runs/${runId} failed: HTTP ${res.status}`);
  const data = (await res.json()) as { events?: RunEvent[]; sentence?: string | null };
  const events = Array.isArray(data.events) ? data.events : [];
  return {
    runId,
    sentence: sentenceFromEvents(events) ?? data.sentence ?? null,
    a5: a5OutputFromEvents(events),
    events,
  };
}

/** Resolve the run to show: active job first, then the backend's latest run. */
export async function resolveRunId(signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(`${API}/runs/latest`, { cache: 'no-store', signal });
    if (res.ok) {
      const data = (await res.json()) as { run_id?: string | null };
      if (data.run_id) return data.run_id;
    }
  } catch {
    /* backend unreachable — fall through */
  }
  return null;
}

export type Article = {
  url: string;
  final_url?: string;
  title?: string;
  text?: string;
  success?: boolean;
  error?: string | null;
  found_by?: string[];
};

/** GET /api/runs/{run_id}/articles -> A3-extracted link + title + full body text. */
export async function fetchArticles(
  runId: string,
  signal?: AbortSignal,
): Promise<Record<string, Article>> {
  const res = await fetch(`${API}/runs/${encodeURIComponent(runId)}/articles`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw new Error(`GET /runs/${runId}/articles failed: HTTP ${res.status}`);
  const data = (await res.json()) as Record<string, Article>;
  return data && typeof data === 'object' ? data : {};
}

/** Fallback to the Next.js /articles.json route (rewritten to /api/replay/articles). */
export async function fetchLatestArticles(signal?: AbortSignal): Promise<Record<string, Article>> {
  const res = await fetch('/articles.json', { cache: 'no-store', signal });
  if (!res.ok) return {};
  const data = (await res.json()) as Record<string, Article>;
  return data && typeof data === 'object' ? data : {};
}

const COMMON_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'were', 'was', 'are', 'has', 'have',
  'india', 'indian', 'government', 'govt', 'official', 'officials', 'name', 'scheme',
  'replaced', 'reduced', 'person', 'persons', 'days', 'day', 'bill', 'act', 'new',
  'about', 'into', 'after', 'before', 'their', 'them', 'they', 'what', 'when', 'which',
  'people', 'year', 'years', 'state', 'states', 'central', 'union', 'minister',
]);

/** Aliases for common Indian scheme acronyms so entity resolution still matches. */
const ALIASES: Record<string, string[]> = {
  mgnrega: ['mgnrega', 'nrega', 'mahatma gandhi national rural employment'],
  'vbg-ramg': ['vbg-ramg', 'vbg ram g', 'vb-g ram g', 'vb-g-ram-g', 'viksit bharat guarantee'],
};

/**
 * Keep A3-extracted articles that actually talk about the run's sentence,
 * dropping search-engine noise (e.g. "Indian motorcycle", "Call Me Indian").
 * When no sentence is known, all articles are kept for backwards compatibility.
 */
export function articleTextFromArticles(
  articles: Record<string, Article>,
  sentence = '',
): { text: string; included: Article[]; totalChars: number } {
  const withText = Object.values(articles).filter((a) => a && (a.text ?? '').trim());
  const words = sentence.match(/[A-Za-z0-9₹%\-]+/g) ?? [];
  // Distinctive terms = proper nouns / acronyms (not the first word) and numbers.
  const terms = new Set<string>();
  words.forEach((w, i) => {
    const lw = w.toLowerCase();
    if (i > 0 && /[A-Z]/.test(w) && !COMMON_WORDS.has(lw)) terms.add(lw);
    if (/\d/.test(w)) terms.add(lw);
  });
  // Weak standalone terms (bare numbers or generic words) must not create a group.
  const needleGroups = [...terms]
    .filter((t) => !/^\d+%$/.test(t) && (ALIASES[t] !== undefined || t.length >= 6))
    .map((t) => ALIASES[t] ?? [t]);

  let included = withText;
  if (needleGroups.length) {
    included = withText.filter((a) => {
      const head = `${a.title ?? ''} ${a.url ?? ''}`.toLowerCase();
      const body = (a.text ?? '').slice(0, 12000).toLowerCase();
      let score = 0;
      for (const group of needleGroups) {
        if (group.some((n) => head.includes(n))) score += 3;
        if (group.some((n) => body.includes(n))) score += 1;
      }
      // Title/URL must name a distinctive anchor, or the body must repeat several.
      return score >= 3;
    });
    if (!included.length) included = withText.slice(0, 5);
  }
  const parts = included.map((a) => `${(a.title || a.url).trim()}\n${(a.text ?? '').trim()}`);
  const text = parts.join('\n\n');
  return { text, included, totalChars: text.length };
}

export { asA5Output };
