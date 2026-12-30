import { readFile } from "fs/promises";
import { connection } from "next/server";
import { newestLog } from "../../../lib/newestLog";

export async function GET() {
  await connection();
  try {
    const file = await newestLog();
    if (!file) return new Response("no logs", { status: 404 });
    return new Response(await readFile(file, "utf8"), {
      headers: { "Content-Type": "application/x-ndjson" },
    });
  } catch (e) {
    return new Response(String(e), { status: 500 });
  }
}
