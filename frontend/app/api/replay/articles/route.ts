import { readFile } from "fs/promises";
import { connection } from "next/server";
import { newestLog } from "../../../lib/newestLog";

export async function GET() {
  await connection();
  try {
    const file = await newestLog();
    if (!file) return Response.json({}, { status: 404 });
    const arts: Record<string, unknown> = {};
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (e.type === "crawl_done")
        arts[e.url] = {
          url: e.url, final_url: e.url, success: e.ok,
          error: e.error, title: e.title, text: "",
        };
    }
    return Response.json(arts);
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}