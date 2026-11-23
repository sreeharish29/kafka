// app/lib/crawlAdapter.ts
// store.crawl (from url_queued / crawl_start / crawl_done events) -> Pipeline3D's CrawlNode[].
// The backend sends no worker id, so lanes are packed by time interval:
// each crawl takes the lane that frees up earliest (a lane is busy from crawl_start until crawl_done).
import type { CrawlItem } from "./runStore";
import type { CrawlNode } from "../components/Pipeline3D";

export const LANES = 6;
export const THIN_CHARS = 500;   // captcha / bot-wall pages come back with 60-190 chars but ok=true

export const isThin = (c: CrawlItem) => c.ok === true && (c.chars ?? 0) < THIN_CHARS;

export function crawlToNodes(crawl: Record<string, CrawlItem>): CrawlNode[] {
  const items = Object.values(crawl);
  const started = items.filter((c) => c.startT !== undefined).sort((a, b) => a.startT! - b.startT!);
  const queued = items.filter((c) => c.startT === undefined);

  const freeAt = Array<number>(LANES).fill(0);      // time each lane becomes free
  const out: CrawlNode[] = [];

  for (const c of started) {
    // lane that is free by startT, else the one that frees earliest
    let lane = freeAt.findIndex((t) => t <= c.startT!);
    if (lane === -1) lane = freeAt.indexOf(Math.min(...freeAt));
    freeAt[lane] = c.doneT ?? Number.POSITIVE_INFINITY;

    const status: CrawlNode["status"] =
      c.doneT === undefined ? "processing" : c.ok === false ? "error" : "done";
    out.push({ id: c.url, url: c.url, worker: lane, status, startTime: c.startT! });
  }

  // urls found by search but not crawling yet: spread over lanes so they show as grey "queued" boxes
  queued.forEach((c, i) =>
    out.push({ id: c.url, url: c.url, worker: i % LANES, status: "queued", startTime: 0 }));

  return out;
}

export function crawlStats(crawl: Record<string, CrawlItem>) {
  const all = Object.values(crawl);
  const done = all.filter((c) => c.doneT !== undefined);
  return {
    found: all.length,
    crawling: all.filter((c) => c.startT !== undefined && c.doneT === undefined).length,
    ok: done.filter((c) => c.ok && !isThin(c)).length,
    thin: done.filter(isThin).length,
    failed: done.filter((c) => c.ok === false).length,
    chars: done.reduce((n, c) => n + (c.chars ?? 0), 0),
  };
}