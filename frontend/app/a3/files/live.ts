/* live.ts — start a run with POST /api/runs, then follow its events over SSE.
   `base` is "<host>/api" (no trailing slash).
   Calls onEvent(type, event) for EVERY event the backend emits
   (run_start, node_start, node_output, search_start, crawl_start, ..., run_done).
   Resolves when the run ends (run_done / run_error), rejects on abort or a dropped stream. */

export async function streamVerify(
  base: string,
  sentence: string,
  onEvent: (name: string, data: unknown) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(`${base}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sentence }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { run_id } = (await res.json()) as { run_id: string };
  onEvent('session', { run_id });

  await new Promise<void>((resolve, reject) => {
    const es = new EventSource(`${base}/runs/${run_id}/events`);

    const stop = () => {
      es.close();
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      stop();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort);

    es.onmessage = (m) => {
      let ev: { type?: string };
      try {
        ev = JSON.parse(m.data);
      } catch {
        return; // ignore a malformed block
      }
      if (typeof ev.type !== 'string') return;
      onEvent(ev.type, ev);
      if (ev.type === 'run_done' || ev.type === 'run_error') {
        stop(); // must close here, or EventSource reconnects forever after the server ends the stream
        resolve();
      }
    };
    // EventSource retries by itself (and resumes through Last-Event-ID); only give up if it is closed for good
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) {
        stop();
        reject(new Error('event stream closed'));
      }
    };
  });
}