import { readFile } from "fs/promises";
import path from "path";
import { connection } from "next/server";
import { LOG_DIR, newestLog } from "../../../lib/newestLog";

export async function GET() {
  await connection();
  try {
    const file = await newestLog();
    if (!file) return Response.json({}, { status: 404 });

    // A3 writes the full link + title + body per run to {run_id}.articles.json.
    const runId = path.basename(file, ".jsonl");
    try {
      const full = await readFile(path.join(LOG_DIR, `${runId}.articles.json`), "utf8");
      const parsed = JSON.parse(full);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length) {
        return Response.json(parsed);
      }
    } catch { /* no full articles yet — fall back to event snippets */ }

    const arts: Record<string, unknown> = {};
    const snippets: Record<string, string> = {};
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (e.type === "crawl_done") {
        arts[e.url] = {
          url: e.url, final_url: e.url, success: e.ok,
          error: e.error, title: e.title, text: "",
        };
      }
      const evidence = e.type === "retrieval_done"
        ? e.evidence
        : e.type === "node_output" && e.output?.evidence
          ? e.output.evidence
          : null;
      if (Array.isArray(evidence)) {
        for (const item of evidence) {
          if (item?.url && item.text && !snippets[item.url]) snippets[item.url] = item.text;
        }
      }
    }
    for (const [url, art] of Object.entries(arts)) {
      if (snippets[url]) (art as { text: string }).text = snippets[url];
    }
    return Response.json(arts);
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
