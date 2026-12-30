import { readdir, stat } from "fs/promises";
import path from "path";

export const LOG_DIR =
  process.env.EVENTS_LOG_DIR ?? path.join(process.cwd(), "..", "backend", "logs");

export async function newestLog(): Promise<string | null> {
  const pin = process.env.PIN_RUN;
  if (pin) return path.join(LOG_DIR, `${pin}.jsonl`);

  // Follow the backend's current run so replay never shows a previous run's events.
  try {
    const base = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").replace(/\/+$/, "");
    const res = await fetch(`${base}/api/runs/latest`, { cache: "no-store", signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const { run_id } = (await res.json()) as { run_id?: string | null };
      if (run_id && /^[A-Za-z0-9_-]{1,64}$/.test(run_id)) {
        const file = path.join(LOG_DIR, `${run_id}.jsonl`);
        try {
          await stat(file);
          return file;
        } catch { /* fall back to newest log */ }
      }
    }
  } catch { /* backend unavailable */ }

  const files = (await readdir(LOG_DIR)).filter((f) => f.endsWith(".jsonl"));
  const withTime = await Promise.all(
    files.map(async (f) => ({ f, t: (await stat(path.join(LOG_DIR, f))).mtimeMs })),
  );
  withTime.sort((a, b) => b.t - a.t);
  return withTime[0] ? path.join(LOG_DIR, withTime[0].f) : null;
}
