import { readdir, stat } from "fs/promises";
import path from "path";

export const LOG_DIR =
  process.env.EVENTS_LOG_DIR ?? path.join(process.cwd(), "..", "backend", "logs");

export async function newestLog(): Promise<string | null> {
  const pin = process.env.PIN_RUN;
  if (pin) return path.join(LOG_DIR, `${pin}.jsonl`);
  const files = (await readdir(LOG_DIR)).filter((f) => f.endsWith(".jsonl"));
  const withTime = await Promise.all(
    files.map(async (f) => ({ f, t: (await stat(path.join(LOG_DIR, f))).mtimeMs })),
  );
  withTime.sort((a, b) => b.t - a.t);
  return withTime[0] ? path.join(LOG_DIR, withTime[0].f) : null;
}