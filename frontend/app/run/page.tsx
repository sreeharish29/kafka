"use client";
/* eslint-disable */
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { getJob, startVerify } from "../lib/verifyClient";

type Ev = { t: number; type: string; node?: string; claim_id?: string; [k: string]: any };
type NodeRec = {
  key: string;
  node: string;
  claim_id?: string;
  stage?: string;
  state: "running" | "done" | "error";
  ms?: number;
  output?: any;
};

const OBJECTIVES = [
  { id: "ref", title: "Reference resolution", sub: "Resolve nested entities", nodes: ["a3"] },
  { id: "neu", title: "Neutralization", sub: "Remove stance bias", nodes: ["a5"] },
  { id: "dec", title: "Claim decomposition", sub: "Atomic, verifiable units", nodes: ["a7"] },
  { id: "ret", title: "Stance-diverse retrieval", sub: "Original / neutral / negation queries", nodes: ["b1", "b6", "b9"] },
  { id: "ver", title: "Multi-signal verification", sub: "NLI + stance + specificity", nodes: ["b2", "b4", "b5", "b7", "b10"] },
  { id: "exp", title: "Explainability layer", sub: "Evidence, highlights, reasoning", nodes: ["b_synthesize"] },
  { id: "rt", title: "Real-time capability", sub: "End-to-end latency", nodes: [] as string[] },
  { id: "eval", title: "Evaluation", sub: "Accuracy, F1, quality", nodes: [] as string[] },
];

const CONTAINERS = new Set(["b_replacement", "b_influence", "b_reduction"]);
const NODE_ORDER: Record<string, number> = {
  a1: 0, a2: 1, a3: 2, a4: 3, a5: 4, a6: 5, a7: 6,
  b1: 8, b2: 9, b3: 10, b4: 11, b5: 12, b6: 13, b7: 14, b8: 15, b9: 16, b10: 17,
  b_aggregate: 19, b_synthesize: 21,
};

const strip = (s: any) => String(s ?? "").replace(/\*\*/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
const vColor = (v?: string) => (v === "SUPPORTED" ? "#34d399" : v === "REFUTED" ? "#f87171" : "#fbbf24");

export default function RunPage() {
  const [events, setEvents] = useState<Ev[]>([]);
  const [source, setSource] = useState("loading…");
  const [results, setResults] = useState<any>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number>(Infinity);
  const [playing, setPlaying] = useState(false);
  const [input, setInput] = useState("");
  const started = useRef(false);

  useEffect(() => {
    const sentence = new URLSearchParams(window.location.search).get("sentence");
    fetch("/results.json").then((r) => (r.ok ? r.json() : null)).then(setResults).catch(() => {});
    if (sentence) {
      setInput(sentence);
      setSource("live run");
      if (!started.current) { started.current = true; startVerify(sentence); }
      const job = getJob();
      if (!job) return;
      setEvents([]);
      return job.subscribeRaw((ev) => setEvents((p) => [...p, ev as Ev]));
    }
    fetch("/events.jsonl")
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
      .then((txt) => {
        const evs = txt.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
        setEvents(evs);
        setSource("replay · /events.jsonl");
      })
      .catch((e) => setSource(`no log (${e.message})`));
  }, []);

  const total = events.length ? events[events.length - 1].t : 0;
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      setCursor((c) => {
        const n = c + 0.4;
        if (n >= total) { setPlaying(false); return Infinity; }
        return n;
      });
    }, 100);
    return () => clearInterval(id);
  }, [playing, total]);

  const vis = useMemo(() => events.filter((e) => e.t <= cursor), [events, cursor]);

  const d = useMemo(() => {
    const nodes = new Map<string, NodeRec>();
    const crawls: Ev[] = [];
    let runResult: any = null, done: Ev | null = null, err: Ev | null = null, sentence = "";
    const queries: Ev[] = [];
    for (const e of vis) {
      if (e.type === "run_start" || e.type === "run_queued") sentence = e.sentence || sentence;
      if (e.type === "query_variants") queries.push(e);
      if (e.type === "crawl_done") crawls.push(e);
      if (e.type === "run_result") runResult = e.result;
      if (e.type === "run_done") done = e;
      if (e.type === "run_error") err = e;
      if (!e.node) continue;
      const key = e.claim_id ? `${e.node}:${e.claim_id}` : e.node;
      const cur = nodes.get(key) ?? { key, node: e.node, claim_id: e.claim_id, stage: e.stage, state: "running" as const };
      if (e.type === "node_start") nodes.set(key, { ...cur, state: "running" });
      if (e.type === "node_done") nodes.set(key, { ...cur, state: "done", ms: e.ms });
      if (e.type === "node_error") nodes.set(key, { ...cur, state: "error" });
      if (e.type === "node_output") nodes.set(key, { ...cur, output: e.output });
    }
    const list = [...nodes.values()];
    const agg = list.find((n) => n.node === "b_aggregate")?.output;
    const syn = list.find((n) => n.node === "b_synthesize")?.output;
    return {
      list, crawls, queries, runResult, done, err,
      sentence: sentence || runResult?.query || "",
      finals: runResult?.final_results ?? agg?.final_results ?? [],
      overall: runResult?.overall_verdict ?? syn?.overall_verdict,
      statement: runResult?.final_statement ?? syn?.final_statement,
    };
  }, [vis]);

  const nodeDone = (names: string[]) => d.list.some((n) => names.includes(n.node) && n.state === "done");
  const objDone = (o: (typeof OBJECTIVES)[number]) =>
    o.id === "rt" ? !!d.done : o.id === "eval" ? !!results : nodeDone(o.nodes);

  const stageA = d.list.filter((n) => n.stage === "A");
  const stageB = d.list.filter((n) => n.stage === "B");
  const maxMs = Math.max(1, ...d.list.filter((n) => n.ms && !CONTAINERS.has(n.node)).map((n) => n.ms!));
  const okCrawls = d.crawls.filter((c) => c.ok).length;
  const thin = d.crawls.filter((c) => c.ok && (c.chars ?? 0) < 500).length;
  const selected = d.list.find((n) => n.key === sel) ?? null;

  return (
    <div className="rv">
      <style>{CSS}</style>
      <header className="rv-top">
        <div>
          <div className="rv-eyebrow">CLAIM UNDER INVESTIGATION · {source}</div>
          <div className="rv-claim">{d.sentence || "—"}</div>
        </div>
        <div className="rv-badges">
          {d.done && <span className="rv-badge">⏱ {(Number(d.done.ms) / 1000).toFixed(1)} s end-to-end</span>}
          {d.err && <span className="rv-badge" style={{ color: "#f87171" }}>run error</span>}
          {d.overall && (
            <span className="rv-badge" style={{ color: vColor(d.overall), borderColor: vColor(d.overall) }}>
              {d.overall.replace(/_/g, " ")}
            </span>
          )}
        </div>
      </header>

      <form
        className="rv-bar"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim()) window.location.href = `/run?sentence=${encodeURIComponent(input.trim())}`;
        }}
      >
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Type a claim and verify…" />
        <button type="submit">Verify</button>
        <button type="button" className="ghost" onClick={() => { setCursor(0); setPlaying(true); }} disabled={!events.length}>
          ▶ Replay
        </button>
        <button type="button" className="ghost" onClick={() => { setPlaying(false); setCursor(Infinity); }}>
          Show full
        </button>
        <a className="ghost" href="/a3/files">Crawl view →</a>
      </form>

      <div className="rv-grid">
        <aside className="rv-card">
          <h3>Objectives</h3>
          {OBJECTIVES.map((o, i) => (
            <div key={o.id} className={`rv-obj ${objDone(o) ? "on" : ""}`}>
              <span className="dot">{objDone(o) ? "✓" : i + 1}</span>
              <div><b>{o.title}</b><small>{o.sub}</small></div>
            </div>
          ))}
        </aside>

        <main>
          <section className="rv-card">
            <h3>
              3D Execution Graph <small>drag to orbit · scroll to zoom · click node to inspect</small>
            </h3>
            <Pipeline3D nodes={d.list} sel={sel} setSel={setSel} />

            {/* Compact quick-select fallback strip */}
            <div className="rv-lbl">STAGE A · understanding</div>
            <div className="rv-chips">{stageA.map((n) => <Chip key={n.key} n={n} sel={sel} setSel={setSel} />)}</div>
            <div className="rv-lbl">STAGE B · verification</div>
            <div className="rv-chips">{stageB.map((n) => <Chip key={n.key} n={n} sel={sel} setSel={setSel} />)}</div>
          </section>

          <section className="rv-card">
            <h3>{selected ? `Node ${selected.node}${selected.claim_id ? " · " + selected.claim_id : ""}` : "Node detail"}</h3>
            {selected ? (
              <Drawer n={selected} />
            ) : (
              <p className="mut">
                Select a node in the 3D graph or chip bar. a3 = reference resolution, a5 = neutralization, a7 = decomposition, b1/b9 = retrieval, b2/b10 = NLI.
              </p>
            )}
          </section>

          <section className="rv-card">
            <h3>Verdict &amp; evidence</h3>
            {d.statement && <p className="rv-stmt">{strip(d.statement)}</p>}
            {d.finals.length === 0 && <p className="mut">Waiting for Stage B…</p>}
            {d.finals.map((f: any) => <Final key={f.claim_id} f={f} />)}
          </section>
        </main>

        <aside>
          <section className="rv-card">
            <h3>Step timings</h3>
            {d.list.filter((n) => n.ms != null && !CONTAINERS.has(n.node)).map((n) => (
              <div key={n.key} className="rv-t">
                <span>{n.node}{n.claim_id ? `·${n.claim_id}` : ""}</span>
                <div className="bar"><i style={{ width: `${Math.max(2, (n.ms! / maxMs) * 100)}%` }} /></div>
                <em>{n.ms! >= 1000 ? (n.ms! / 1000).toFixed(1) + " s" : n.ms + " ms"}</em>
              </div>
            ))}
            <a className="mut" href="https://smith.langchain.com" target="_blank" rel="noreferrer">Open LangSmith traces →</a>
          </section>
          <section className="rv-card">
            <h3>Real-time ingestion</h3>
            <div className="rv-stats">
              <div><b>{d.crawls.length}</b><small>pages crawled</small></div>
              <div><b>{okCrawls}</b><small>succeeded</small></div>
              <div><b style={{ color: thin ? "#fbbf24" : undefined }}>{thin}</b><small>thin (&lt;500 chars)</small></div>
            </div>
            {d.crawls.slice(-6).map((c, i) => (
              <div key={i} className="rv-crawl" style={{ color: c.ok ? ((c.chars ?? 0) < 500 ? "#fbbf24" : "#34d399") : "#f87171" }}>
                {c.ok ? "●" : "✕"} {(c.title || c.url || "").slice(0, 46)}
              </div>
            ))}
          </section>
          <section className="rv-card">
            <h3>Evaluation</h3>
            {results ? <Results r={results} /> : <p className="mut">No <code>public/results.json</code> yet.</p>}
          </section>
        </aside>
      </div>
    </div>
  );
}

/* ============================================================================
   THREE.JS INTERACTIVE 3D PIPELINE DAG
============================================================================ */
function Pipeline3D({
  nodes,
  sel,
  setSel,
}: {
  nodes: NodeRec[];
  sel: string | null;
  setSel: (k: string | null) => void;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const labelLayerRef = useRef<HTMLDivElement>(null);

  // Keep latest props in refs so the Three.js render loop stays 60fps without re-init
  const stateRef = useRef({ nodes, sel, setSel });
  stateRef.current = { nodes, sel, setSel };

  const resetCamRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    const labelLayer = labelLayerRef.current;
    if (!container || !labelLayer) return;

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x05060a, 0.022);

    const camera = new THREE.PerspectiveCamera(44, container.clientWidth / container.clientHeight, 0.1, 200);
    camera.position.set(0, 4.5, 19);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      // WebGL unavailable (e.g. headless/software GPU): keep the DOM dashboard usable.
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(container.clientWidth, container.clientHeight);
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.minDistance = 6;
    controls.maxDistance = 42;
    controls.maxPolarAngle = Math.PI * 0.85;

    resetCamRef.current = () => {
      camera.position.set(0, 4.5, 19);
      controls.target.set(0, 0, 0);
      controls.update();
    };

    // Subtle spatial grid & ambient starfield
    const grid = new THREE.GridHelper(44, 44, 0x17253b, 0x0c1322);
    grid.position.y = -4.5;
    scene.add(grid);

    const starGeo = new THREE.BufferGeometry();
    const starPos = new Float32Array(450);
    for (let i = 0; i < 450; i += 3) {
      starPos[i] = (Math.random() - 0.5) * 60;
      starPos[i + 1] = (Math.random() - 0.5) * 30;
      starPos[i + 2] = (Math.random() - 0.5) * 40 - 8;
    }
    starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
    scene.add(new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0x38bdf8, size: 0.12, transparent: true, opacity: 0.45 })));

    // Lighting
    scene.add(new THREE.AmbientLight(0x94a3b8, 1.4));
    const keyLight = new THREE.PointLight(0x38bdf8, 45, 50);
    keyLight.position.set(-8, 10, 12);
    scene.add(keyLight);
    const rimLight = new THREE.PointLight(0x34d399, 35, 50);
    rimLight.position.set(10, -4, 10);
    scene.add(rimLight);

    // Dynamic groups
    const nodeGroup = new THREE.Group();
    const edgeGroup = new THREE.Group();
    const pulseGroup = new THREE.Group();
    scene.add(edgeGroup, nodeGroup, pulseGroup);

    const sphereGeo = new THREE.IcosahedronGeometry(0.55, 2);
    const haloGeo = new THREE.IcosahedronGeometry(0.82, 1);

    type MeshEntry = {
      rec: NodeRec;
      mesh: THREE.Mesh;
      halo: THREE.Mesh;
      targetPos: THREE.Vector3;
      labelEl: HTMLDivElement;
    };
    const entries = new Map<string, MeshEntry>();
    let curves: { curve: THREE.CatmullRomCurve3; active: boolean }[] = [];

    // Particle pool for edge data-flow pulses
    const pulseCount = 36;
    const pulseMeshes: { mesh: THREE.Mesh; offset: number; speed: number }[] = [];
    const pGeo = new THREE.SphereGeometry(0.11, 8, 8);
    const pMat = new THREE.MeshBasicMaterial({ color: 0x7dd3fc });
    for (let i = 0; i < pulseCount; i++) {
      const m = new THREE.Mesh(pGeo, pMat);
      m.visible = false;
      pulseGroup.add(m);
      pulseMeshes.push({ mesh: m, offset: Math.random(), speed: 0.35 + Math.random() * 0.25 });
    }

    // Raycasting for click & hover
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2(-99, -99);
    let hoveredKey: string | null = null;
    let downPos = { x: 0, y: 0 };

    const onPointerMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    };
    const onPointerDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
    };
    const onPointerUp = (e: PointerEvent) => {
      const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
      if (dist < 6 && hoveredKey) {
        stateRef.current.setSel(hoveredKey);
      }
    };

    renderer.domElement.addEventListener("pointermove", onPointerMove);
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);

    const onResize = () => {
      if (!container) return;
      camera.aspect = container.clientWidth / container.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(container.clientWidth, container.clientHeight);
    };
    window.addEventListener("resize", onResize);

    let lastSignature = "";
    let rafId = 0;
    const timer = new THREE.Timer();

    const syncGraph = (list: NodeRec[], selectedKey: string | null) => {
      const activeNodes = list.filter((n) => !CONTAINERS.has(n.node));
      const sig = activeNodes.map((n) => `${n.key}:${n.state}:${n.ms ?? 0}`).join("|") + `::${selectedKey}`;
      if (sig === lastSignature) return;
      lastSignature = sig;

      // Compute 3D DAG coordinates
      const claims = Array.from(new Set(activeNodes.map((n) => n.claim_id).filter(Boolean))) as string[];
      const claimIndex = new Map(claims.map((c, i) => [c, i]));

      const activeKeys = new Set(activeNodes.map((n) => n.key));
      for (const [k, entry] of entries) {
        if (!activeKeys.has(k)) {
          nodeGroup.remove(entry.mesh);
          nodeGroup.remove(entry.halo);
          entry.labelEl.remove();
          entries.delete(k);
        }
      }

      activeNodes.forEach((n, idx) => {
        const order = NODE_ORDER[n.node] ?? (n.stage === "A" ? 4 + (idx % 4) : 12 + (idx % 6));
        const x = (order - 10) * 1.15;
        let y = 0;
        let z = 0;

        if (n.claim_id && claimIndex.has(n.claim_id)) {
          const ci = claimIndex.get(n.claim_id)!;
          const centerOffset = ci - (claims.length - 1) / 2;
          y = -centerOffset * 2.1;
          z = Math.sin(ci * 1.4) * 1.5;
        } else if (n.stage === "A") {
          y = Math.sin(idx * 0.9) * 0.65;
          z = 0.6;
        }

        const targetPos = new THREE.Vector3(x, y, z);
        const colorHex =
          n.state === "done" ? 0x34d399 : n.state === "error" ? 0xf87171 : 0x38bdf8;
        const isSel = n.key === selectedKey;

        let entry = entries.get(n.key);
        if (!entry) {
          const mat = new THREE.MeshStandardMaterial({
            color: colorHex,
            emissive: colorHex,
            emissiveIntensity: 0.45,
            roughness: 0.25,
            metalness: 0.3,
          });
          const mesh = new THREE.Mesh(sphereGeo, mat);
          mesh.userData.key = n.key;
          mesh.position.copy(targetPos);

          const haloMat = new THREE.MeshBasicMaterial({
            color: colorHex,
            wireframe: true,
            transparent: true,
            opacity: 0.3,
          });
          const halo = new THREE.Mesh(haloGeo, haloMat);
          halo.position.copy(targetPos);

          const labelEl = document.createElement("div");
          labelEl.className = "rv-3d-lbl";
          labelLayer.appendChild(labelEl);

          nodeGroup.add(mesh, halo);
          entry = { rec: n, mesh, halo, targetPos, labelEl };
          entries.set(n.key, entry);
        }

        entry.rec = n;
        entry.targetPos.copy(targetPos);

        const mat = entry.mesh.material as THREE.MeshStandardMaterial;
        mat.color.setHex(colorHex);
        mat.emissive.setHex(colorHex);
        mat.emissiveIntensity = isSel ? 1.1 : n.state === "running" ? 0.85 : 0.4;

        const haloMat = entry.halo.material as THREE.MeshBasicMaterial;
        haloMat.color.setHex(isSel ? 0xffffff : colorHex);
        haloMat.opacity = isSel ? 0.75 : n.state === "running" ? 0.45 : 0.14;

        // Scale slightly by execution duration
        const durBoost = n.ms ? Math.min(0.45, Math.log10(Math.max(10, n.ms)) * 0.12) : 0;
        const baseScale = (isSel ? 1.32 : 1.0) + durBoost;
        entry.mesh.scale.setScalar(baseScale);

        entry.labelEl.innerHTML = `<b>${n.node}</b>${n.claim_id ? `<span>${n.claim_id}</span>` : ""}`;
        entry.labelEl.className = `rv-3d-lbl ${n.state} ${isSel ? "sel" : ""}`;
      });

      // Rebuild edges
      while (edgeGroup.children.length) edgeGroup.remove(edgeGroup.children[0]);
      curves = [];

      const addEdge = (from: MeshEntry, to: MeshEntry) => {
        const mid = from.targetPos.clone().lerp(to.targetPos, 0.5);
        mid.y += 0.35;
        const curve = new THREE.CatmullRomCurve3([from.targetPos.clone(), mid, to.targetPos.clone()]);
        const geo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(24));
        const active = from.rec.state === "done" || to.rec.state === "running";
        const mat = new THREE.LineBasicMaterial({
          color: active ? 0x38bdf8 : 0x1e293b,
          transparent: true,
          opacity: active ? 0.65 : 0.35,
        });
        edgeGroup.add(new THREE.Line(geo, mat));
        curves.push({ curve, active });
      };

      const stageANodes = activeNodes
        .filter((n) => n.stage === "A")
        .sort((a, b) => (NODE_ORDER[a.node] ?? 0) - (NODE_ORDER[b.node] ?? 0));

      for (let i = 0; i < stageANodes.length - 1; i++) {
        const a = entries.get(stageANodes[i].key);
        const b = entries.get(stageANodes[i + 1].key);
        if (a && b) addEdge(a, b);
      }

      const lastA = stageANodes.length ? entries.get(stageANodes[stageANodes.length - 1].key) : null;
      const aggEntry = entries.get("b_aggregate");
      const synEntry = entries.get("b_synthesize");

      for (const cid of claims) {
        const cNodes = activeNodes
          .filter((n) => n.claim_id === cid)
          .sort((a, b) => (NODE_ORDER[a.node] ?? 0) - (NODE_ORDER[b.node] ?? 0));
        if (lastA && cNodes[0]) {
          const firstC = entries.get(cNodes[0].key);
          if (firstC) addEdge(lastA, firstC);
        }
        for (let i = 0; i < cNodes.length - 1; i++) {
          const a = entries.get(cNodes[i].key);
          const b = entries.get(cNodes[i + 1].key);
          if (a && b) addEdge(a, b);
        }
        if (aggEntry && cNodes.length) {
          const lastC = entries.get(cNodes[cNodes.length - 1].key);
          if (lastC) addEdge(lastC, aggEntry);
        }
      }

      if (aggEntry && synEntry) addEdge(aggEntry, synEntry);
    };

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      timer.update();
      const t = timer.getElapsed();
      const { nodes: curNodes, sel: curSel } = stateRef.current;

      syncGraph(curNodes, curSel);

      // Raycast hover
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(Array.from(entries.values()).map((e) => e.mesh), false);
      hoveredKey = hits.length ? (hits[0].object.userData.key as string) : null;
      renderer.domElement.style.cursor = hoveredKey ? "pointer" : "grab";

      // Animate nodes & project 3D -> 2D labels
      const w = container.clientWidth;
      const h = container.clientHeight;
      const proj = new THREE.Vector3();

      for (const [key, entry] of entries) {
        entry.mesh.position.lerp(entry.targetPos, 0.14);
        entry.halo.position.copy(entry.mesh.position);
        entry.halo.rotation.y = t * 0.7;
        entry.halo.rotation.x = t * 0.35;

        if (entry.rec.state === "running") {
          const pulse = 1 + Math.sin(t * 6) * 0.22;
          entry.halo.scale.setScalar(pulse);
        } else {
          entry.halo.scale.setScalar(key === hoveredKey ? 1.25 : 1.0);
        }

        // Project label
        proj.copy(entry.mesh.position).add(new THREE.Vector3(0, 0.85, 0)).project(camera);
        if (proj.z > 1) {
          entry.labelEl.style.display = "none";
        } else {
          entry.labelEl.style.display = "block";
          const sx = (proj.x * 0.5 + 0.5) * w;
          const sy = (-proj.y * 0.5 + 0.5) * h;
          entry.labelEl.style.transform = `translate(-50%, -50%) translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)`;
        }
      }

      // Animate data-flow pulses along active edges
      const activeCurves = curves.filter((c) => c.active);
      pulseMeshes.forEach((p, idx) => {
        if (!activeCurves.length) {
          p.mesh.visible = false;
          return;
        }
        const targetCurve = activeCurves[idx % activeCurves.length].curve;
        p.mesh.visible = true;
        const u = (t * p.speed + p.offset) % 1;
        p.mesh.position.copy(targetCurve.getPointAt(u));
      });

      controls.update();
      renderer.render(scene, camera);
    };

    animate();

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      controls.dispose();
      renderer.dispose();
      container.removeChild(renderer.domElement);
      labelLayer.innerHTML = "";
    };
  }, []);

  return (
    <div className="rv-3d-wrap">
      <div ref={mountRef} className="rv-3d-canvas" />
      <div ref={labelLayerRef} className="rv-3d-labels" />
      <div className="rv-3d-hud">
        <span><i style={{ background: "#38bdf8" }} /> running</span>
        <span><i style={{ background: "#34d399" }} /> done</span>
        <span><i style={{ background: "#f87171" }} /> error</span>
        <button type="button" onClick={() => resetCamRef.current?.()}>Reset view</button>
      </div>
    </div>
  );
}

/* ============================================================================
   EXISTING SUBCOMPONENTS
============================================================================ */
function Chip({ n, sel, setSel }: { n: NodeRec; sel: string | null; setSel: (k: string) => void }) {
  return (
    <button className={`rv-chip ${n.state} ${sel === n.key ? "sel" : ""}`} onClick={() => setSel(n.key)}>
      {n.node}{n.claim_id ? <small> {n.claim_id}</small> : null}
      {n.ms != null && <small> · {n.ms >= 1000 ? (n.ms / 1000).toFixed(1) + "s" : n.ms + "ms"}</small>}
    </button>
  );
}

function Evidence({ ev }: { ev: any[] }) {
  if (!ev?.length) return null;
  return (
    <div className="rv-ev">
      {ev.map((e, i) => {
        const probs = e.nli_probs || {};
        const p = (k: string) => (typeof probs[k] === "number" ? probs[k] : null);
        return (
          <div key={i} className="row">
            <div className="src">{String(e.source || e.url || "").slice(0, 70)}</div>
            <div className="meta">
              {e.nli_label && <span className={`pill ${e.nli_label}`}>{e.nli_label} {typeof e.nli_conf === "number" ? e.nli_conf.toFixed(2) : ""}</span>}
              {e.source_stance && <span className="pill st">{e.source_stance}</span>}
              {p("ENTAILMENT") != null && <small>E {p("ENTAILMENT")!.toFixed(2)} · N {p("NEUTRAL")!.toFixed(2)} · C {p("CONTRADICTION")!.toFixed(2)}</small>}
              {typeof e.rrf_score === "number" && <small>rrf {e.rrf_score.toFixed(4)}</small>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Claims({ claims }: { claims: any[] }) {
  return (
    <>
      {claims.map((c) => (
        <div key={c.id} className="rv-claimcard">
          <b>{c.id}</b> <span className="pill st">{c.kind ?? "…"}</span> {c.route && <span className="pill st">{c.route}</span>}
          <p>{c.text}</p>
          <small>({c.triple?.subj}) —[{c.triple?.rel}]→ ({c.triple?.obj}){c.depends_on?.length ? ` · depends on ${c.depends_on.join(", ")}` : ""}</small>
        </div>
      ))}
    </>
  );
}

function Drawer({ n }: { n: NodeRec }) {
  const o = n.output;
  if (!o) return <p className="mut">{n.state === "running" ? "Running…" : "No output recorded."}</p>;
  if (n.node === "a3")
    return (<>
      <div className="rv-lbl">BEFORE</div><p>{o.given_sentence}</p>
      <div className="rv-lbl">AFTER (entities resolved)</div><p className="hl">{o.modified_sentence}</p>
      {(o.entities || []).map((e: any, i: number) => <div key={i} className="pillrow"><span className="pill st">{e.mention}</span> → <b>{e.resolved}</b>{e.latent ? " (latent)" : ""}</div>)}
    </>);
  if (n.node === "a5")
    return (<>
      <div className="rv-lbl">NEUTRALIZED</div><p className="hl">{o.neutral_text}</p>
      <div className="rv-lbl">REMOVED SPANS</div>
      <div>{(o.removed_spans || []).map((s: string, i: number) => <span key={i} className="pill REFUTED">{s}</span>)}</div>
    </>);
  if (o.claims) return <Claims claims={o.claims} />;
  if (o.queries)
    return (<>
      <div className="rv-lbl">QUERY VARIANTS</div>
      {Object.entries(o.queries).map(([k, v]) => <div key={k} className="pillrow"><span className="pill st">{k}</span> {String(v)}</div>)}
      <div className="rv-lbl">RETRIEVED EVIDENCE ({o.evidence?.length ?? 0})</div>
      <Evidence ev={o.evidence} />
    </>);
  if (o.final_statement) return <p className="rv-stmt">{strip(o.final_statement)}</p>;
  if (o.result || o.evidence)
    return (<>
      {o.result && <div className="pillrow"><span className="pill" style={{ color: vColor(o.result.verdict) }}>{o.result.verdict}</span> confidence {Number(o.result.confidence).toFixed(2)} · specificity {Number(o.result.specificity_score ?? 0).toFixed(2)}</div>}
      {o.result?.rationale && <p className="mut">{o.result.rationale}</p>}
      <Evidence ev={o.evidence || o.result?.evidence} />
    </>);
  return <pre className="rv-pre">{JSON.stringify(o, null, 1).slice(0, 1500)}</pre>;
}

function Final({ f }: { f: any }) {
  const sd = f.stance_distribution || {};
  const sum = (sd.supporting || 0) + (sd.neutral || 0) + (sd.opposing || 0) || 1;
  const tokens: any[] = f.trigger_tokens || [];
  return (
    <div className="rv-final">
      <div className="head">
        <b>{f.claim_id}</b> <span className="pill st">{f.kind}</span>
        <span className="verdict" style={{ color: vColor(f.verdict) }}>{String(f.verdict).replace(/_/g, " ")}</span>
        <small>confidence {Number(f.confidence).toFixed(2)} · specificity {Number(f.specificity_score ?? 0).toFixed(2)}</small>
      </div>
      <p>{f.claim_text}</p>
      <div className="rv-stack" title="stance distribution">
        <i style={{ width: `${((sd.supporting || 0) / sum) * 100}%`, background: "#34d399" }} />
        <i style={{ width: `${((sd.neutral || 0) / sum) * 100}%`, background: "#64748b" }} />
        <i style={{ width: `${((sd.opposing || 0) / sum) * 100}%`, background: "#f87171" }} />
      </div>
      <small className="mut">{sd.supporting || 0} supporting · {sd.neutral || 0} neutral · {sd.opposing || 0} opposing</small>
      <div className="rv-lbl">ATTENTION HIGHLIGHTS</div>
      {tokens.length === 0 ? <small className="mut">none for this claim (verdict had no decisive evidence)</small> : (
        <div>{tokens.map((t, i) => {
          const w = typeof t === "string" ? t : t.token ?? t.word ?? t.text ?? JSON.stringify(t);
          const s = typeof t === "object" ? t.score ?? t.salience : null;
          return <span key={i} className="tok" style={{ opacity: 0.55 + Math.min(0.45, Math.abs(Number(s) || 0.4) * 0.45) }}>{w}{s != null ? ` ${Number(s).toFixed(2)}` : ""}</span>;
        })}</div>
      )}
      <div className="rv-lbl">EVIDENCE</div>
      <Evidence ev={f.evidence} />
    </div>
  );
}

function Results({ r }: { r: any }) {
  const rows = Object.entries(r).filter(([, v]) => typeof v === "number" || typeof v === "string");
  return <div>{rows.map(([k, v]) => <div key={k} className="rv-t"><span>{k}</span><em>{typeof v === "number" ? (v <= 1 ? v.toFixed(3) : v) : String(v)}</em></div>)}</div>;
}

const CSS = `
.rv{min-height:100vh;background:#05060a;color:#e5e7eb;font-family:ui-sans-serif,system-ui,sans-serif;padding:20px 24px;font-size:14px}
.rv *{box-sizing:border-box}
.rv-top{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;margin-bottom:14px}
.rv-eyebrow{font-size:11px;letter-spacing:.14em;color:#6ee7f9;opacity:.8}
.rv-claim{font-size:20px;font-weight:600;margin-top:4px;max-width:900px}
.rv-badges{display:flex;gap:8px;flex-wrap:wrap}
.rv-badge{border:1px solid #334155;border-radius:999px;padding:6px 12px;font-weight:600;white-space:nowrap}
.rv-bar{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
.rv-bar input{flex:1;min-width:260px;background:#0b0d14;border:1px solid #1e293b;border-radius:10px;color:#fff;padding:10px 14px;box-shadow:0 0 18px rgba(56,189,248,.12)}
.rv-bar button,.rv-bar a{background:#0ea5e9;color:#02131c;border:0;border-radius:10px;padding:10px 16px;font-weight:700;cursor:pointer;text-decoration:none}
.rv-bar .ghost{background:#0b0d14;color:#cbd5e1;border:1px solid #1e293b}
.rv-grid{display:grid;grid-template-columns:260px minmax(0,1fr) 300px;gap:14px}
@media(max-width:1100px){.rv-grid{grid-template-columns:1fr}}
.rv-grid main,.rv-grid aside{display:flex;flex-direction:column;gap:14px}
.rv-card{background:#0b0d14;border:1px solid #172033;border-radius:14px;padding:14px 16px}
.rv-card h3{margin:0 0 10px;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#94a3b8}
.rv-card h3 small{text-transform:none;letter-spacing:0;margin-left:8px;color:#64748b}

/* 3D Pipeline Viewport */
.rv-3d-wrap{position:relative;width:100%;height:330px;border-radius:12px;overflow:hidden;border:1px solid #172033;background:radial-gradient(circle at 50% 45%,#0c1426 0%,#05060a 100%);margin-bottom:12px}
.rv-3d-canvas{width:100%;height:100%}
.rv-3d-labels{position:absolute;inset:0;pointer-events:none;overflow:hidden}
.rv-3d-lbl{position:absolute;top:0;left:0;background:rgba(11,13,20,.85);border:1px solid #1e293b;border-radius:6px;padding:2px 6px;font-size:11px;color:#cbd5e1;white-space:nowrap;backdrop-filter:blur(4px);transition:border-color .2s}
.rv-3d-lbl span{margin-left:4px;opacity:.65;font-size:10px}
.rv-3d-lbl.running{border-color:#38bdf8;color:#7dd3fc}
.rv-3d-lbl.done{border-color:#34d39988;color:#6ee7b7}
.rv-3d-lbl.error{border-color:#f87171;color:#fca5a5}
.rv-3d-lbl.sel{border-color:#fff;background:#0f172a;box-shadow:0 0 12px rgba(255,255,255,.35)}
.rv-3d-hud{position:absolute;bottom:10px;right:10px;display:flex;gap:10px;align-items:center;background:rgba(11,13,20,.8);border:1px solid #1e293b;border-radius:8px;padding:5px 10px;font-size:11px;color:#94a3b8;backdrop-filter:blur(4px)}
.rv-3d-hud span{display:flex;align-items:center;gap:4px}
.rv-3d-hud i{width:7px;height:7px;border-radius:50%;display:inline-block}
.rv-3d-hud button{background:#172033;color:#cbd5e1;border:1px solid #334155;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer}
.rv-3d-hud button:hover{border-color:#38bdf8;color:#fff}

.rv-obj{display:flex;gap:10px;align-items:center;padding:8px 0;opacity:.4;transition:.3s}
.rv-obj.on{opacity:1}
.rv-obj .dot{width:24px;height:24px;border-radius:50%;border:1px solid #334155;display:grid;place-items:center;font-size:12px;flex:none}
.rv-obj.on .dot{background:#34d399;color:#04130c;border-color:#34d399;box-shadow:0 0 12px #34d39988}
.rv-obj small{display:block;color:#64748b;font-size:11px}
.rv-lbl{font-size:10px;letter-spacing:.14em;color:#64748b;margin:10px 0 6px}
.rv-chips{display:flex;flex-wrap:wrap;gap:8px}
.rv-chip{background:#0f172a;color:#cbd5e1;border:1px solid #1e293b;border-radius:10px;padding:7px 12px;cursor:pointer;font-weight:600}
.rv-chip small{font-weight:400;opacity:.7}
.rv-chip.running{border-color:#38bdf8;color:#7dd3fc;animation:rvp 1.1s infinite}
.rv-chip.done{border-color:#34d399;color:#6ee7b7;box-shadow:0 0 10px #34d39933}
.rv-chip.error{border-color:#f87171;color:#fca5a5}
.rv-chip.sel{outline:2px solid #e2e8f0}
@keyframes rvp{50%{box-shadow:0 0 14px #38bdf8aa}}
.mut{color:#64748b}
.hl{background:#0f1a2e;border-left:3px solid #38bdf8;padding:8px 12px;border-radius:6px}
.pill{display:inline-block;border:1px solid #334155;border-radius:999px;padding:2px 9px;margin:2px 6px 2px 0;font-size:12px}
.pill.ENTAILMENT,.pill.SUPPORTED{color:#34d399;border-color:#34d39966}
.pill.CONTRADICTION,.pill.REFUTED{color:#f87171;border-color:#f8717166}
.pill.NEUTRAL,.pill.st{color:#94a3b8}
.pillrow{margin:5px 0}
.rv-ev .row{padding:7px 0;border-top:1px solid #131c2e}
.rv-ev .src{font-size:13px}
.rv-ev .meta{margin-top:3px}.rv-ev small{color:#64748b;margin-right:8px}
.rv-claimcard{border:1px solid #172033;border-radius:10px;padding:10px 12px;margin-bottom:8px}
.rv-claimcard p{margin:6px 0 4px}
.rv-stmt{line-height:1.55}
.rv-final{border:1px solid #172033;border-radius:12px;padding:12px 14px;margin-top:10px}
.rv-final .head{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.rv-final .verdict{font-weight:800;letter-spacing:.04em}
.rv-final p{margin:8px 0}
.rv-stack{display:flex;height:10px;border-radius:6px;overflow:hidden;background:#111827;margin:6px 0}
.tok{display:inline-block;background:#facc15;color:#1a1300;border-radius:6px;padding:2px 8px;margin:3px 5px 3px 0;font-weight:700}
.rv-t{display:grid;grid-template-columns:78px 1fr 56px;gap:8px;align-items:center;margin:5px 0;font-size:12px}
.rv-t .bar{background:#111827;border-radius:5px;height:8px}.rv-t .bar i{display:block;height:100%;background:linear-gradient(90deg,#0ea5e9,#6ee7f9);border-radius:5px}
.rv-t em{font-style:normal;color:#94a3b8;text-align:right}
.rv-stats{display:flex;gap:14px;margin-bottom:8px}.rv-stats b{font-size:22px;display:block}.rv-stats small{color:#64748b}
.rv-crawl{font-size:12px;margin:3px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rv-pre{background:#05060a;border:1px solid #172033;border-radius:8px;padding:10px;overflow:auto;font-size:12px}
`;