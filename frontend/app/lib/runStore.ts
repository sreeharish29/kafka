// app/lib/runStore.ts   (npm i zustand)
// Typed against a real run log (49a222cfa790.jsonl). Live and replay share one code path:
// only the URL differs (/events vs /replay?speed=N).
import { create } from "zustand";

export const API = process.env.NEXT_PUBLIC_API ?? "http://localhost:8000/api";

export type Ev = { t: number; ts: number; run_id: string; type: string; [k: string]: any };

export type NodeState = {
  key: string;            // "a3" or "b7:C2" (Stage B nodes are per-claim)
  node: string;
  claimId?: string;
  claimKind?: string;
  status: "running" | "done" | "error";
  startT: number;
  ms?: number;
  output?: any;           // node_output payload (what the node produced)
};

export type CrawlItem = {
  url: string; startT?: number; doneT?: number;
  ok?: boolean; chars?: number; title?: string; error?: string | null;
};

export type Claim = { id: string; text: string; kind: string; triple?: any; depends_on: string[] };

type S = {
  runId?: string;
  mode: "live" | "replay";
  status: "idle" | "running" | "done" | "error";
  sentence?: string;
  totalMs?: number;
  error?: string;
  events: Ev[];
  nodes: Record<string, NodeState>;
  crawl: Record<string, CrawlItem>;
  searches: Record<string, { source: string; query: string; startT: number; doneT?: number; nUrls?: number }>;
  queryVariants: { original: string; neutral: string; negation: string; t: number }[];
  webFallbacks: { reason: string; queries: string[]; t: number }[];
  result?: any;           // run_result.result (full final state)
  selected?: string;      // node key shown in the drawer

  start: (sentence: string) => Promise<string>;
  attach: (runId: string, mode?: "live" | "replay", speed?: number) => void;
  select: (key?: string) => void;
  reset: () => void;
};

let es: EventSource | null = null;

const keyOf = (e: Ev) => (e.claim_id ? `${e.node}:${e.claim_id}` : e.node);

function reduce(s: S, e: Ev): Partial<S> {
  const out: Partial<S> = { events: [...s.events, e] };
  switch (e.type) {
    case "run_start":
      out.sentence = e.sentence; break;
    case "node_start": {
      const key = keyOf(e);
      out.nodes = { ...s.nodes, [key]: { key, node: e.node, claimId: e.claim_id, claimKind: e.claim_kind,
        status: "running", startT: e.t } }; break;
    }
    case "node_done": {
      const key = keyOf(e); const cur = s.nodes[key];
      out.nodes = { ...s.nodes, [key]: { ...(cur ?? { key, node: e.node, startT: e.t }),
        status: "done", ms: e.ms } as NodeState }; break;
    }
    case "node_error": {
      const key = keyOf(e); const cur = s.nodes[key];
      out.nodes = { ...s.nodes, [key]: { ...(cur ?? { key, node: e.node, startT: e.t }),
        status: "error" } as NodeState }; break;
    }
    case "node_output": {
      const key = keyOf(e); const cur = s.nodes[key];
      if (cur) out.nodes = { ...s.nodes, [key]: { ...cur, output: e.output } }; break;
    }
    case "search_start":
      out.searches = { ...s.searches, [e.job + "|" + e.query]: { source: e.source, query: e.query, startT: e.t } }; break;
    case "search_done": {
      const k = e.job + "|" + e.query;
      out.searches = { ...s.searches, [k]: { ...(s.searches[k] ?? { source: e.source, query: e.query, startT: e.t }),
        doneT: e.t, nUrls: e.n_urls } }; break;
    }
    case "url_queued":
      out.crawl = { ...s.crawl, [e.url]: { ...(s.crawl[e.url] ?? {}), url: e.url } }; break;
    case "crawl_start":
      out.crawl = { ...s.crawl, [e.url]: { ...(s.crawl[e.url] ?? { url: e.url }), startT: e.t } }; break;
    case "crawl_done":
      out.crawl = { ...s.crawl, [e.url]: { ...(s.crawl[e.url] ?? { url: e.url }), doneT: e.t,
        ok: e.ok, chars: e.chars, title: e.title, error: e.error } }; break;
    case "query_variants":
      out.queryVariants = [...s.queryVariants, { original: e.original, neutral: e.neutral, negation: e.negation, t: e.t }]; break;
    case "web_fallback":
      out.webFallbacks = [...s.webFallbacks, { reason: e.reason, queries: e.queries, t: e.t }]; break;
    case "run_result":
      out.result = e.result; break;
    case "run_done":
      out.status = "done"; out.totalMs = e.ms; break;
    case "run_error":
      out.status = "error"; out.error = e.error; break;
  }
  return out;
}

const blank = {
  status: "idle" as const, events: [], nodes: {}, crawl: {}, searches: {},
  queryVariants: [], webFallbacks: [], result: undefined, error: undefined,
  totalMs: undefined, sentence: undefined, selected: undefined,
};

export const useRun = create<S>((set, get) => ({
  mode: "live",
  ...blank,

  async start(sentence) {
    const r = await fetch(`${API}/runs`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sentence }),
    });
    if (!r.ok) throw new Error(`POST /runs failed: ${r.status}`);
    const { run_id } = await r.json();
    get().attach(run_id, "live");
    return run_id;
  },

  attach(runId, mode = "live", speed = 1) {
    es?.close();
    set({ ...blank, runId, mode, status: "running" });
    const url = mode === "replay"
      ? `${API}/runs/${runId}/replay?speed=${speed}`
      : `${API}/runs/${runId}/events`;
    es = new EventSource(url);
    es.onmessage = (m) => {
      const e: Ev = JSON.parse(m.data);
      set((s) => reduce(s, e) as S);
      if (e.type === "run_done" || e.type === "run_error") es?.close();
    };
    // EventSource auto-reconnects and resumes via Last-Event-ID; only give up once the run is over.
    es.onerror = () => { if (get().status !== "running") es?.close(); };
  },

  select: (key) => set({ selected: key }),
  reset: () => { es?.close(); set({ ...blank }); },
}));

// ---- selectors the UI needs (pure, no extra state) ----
export const claimsOf = (s: S): Claim[] =>
  (s.nodes["a8"]?.output?.claims ?? s.nodes["a6"]?.output?.claims ?? s.nodes["a7"]?.output?.claims ?? []);

export const finalResults = (s: S): any[] => s.result?.final_results ?? s.nodes["b_aggregate"]?.output?.final_results ?? [];

// Stage A is sequential (a1 a2 a3 a4 a5 a7 a6 a8); Stage B fans out per claim.
export const STAGE_A = ["a1", "a2", "a3", "a4", "a5", "a7", "a6", "a8"];
export const TRACKS: Record<string, string[]> = {
  b_replacement: ["b1", "b2", "b3", "b4", "b5"],
  b_reduction: ["b6", "b7", "b8"],
};

// Objective -> the node whose completion lights it up on the objectives panel.
export const OBJECTIVES: { label: string; nodes: string[] }[] = [
  { label: "Reference resolution", nodes: ["a3"] },
  { label: "Neutralization", nodes: ["a5"] },
  { label: "Claim decomposition", nodes: ["a7"] },
  { label: "Stance-diverse retrieval", nodes: ["b1", "b6"] },
  { label: "Multi-signal verification", nodes: ["b3", "b5", "b7"] },
  { label: "Explainability layer", nodes: ["b_synthesize"] },
  { label: "Real-time capability", nodes: ["b_synthesize"] },
];