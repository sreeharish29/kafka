"use client";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph3D from "react-force-graph-3d";
import SpriteText from "three-spritetext";
import * as THREE from "three";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";

const API = process.env.NEXT_PUBLIC_GRAPH_URL || "http://localhost:8080";
const BG = "#05070c", HOLD_MS = 7000, LABELS = 120, DEFAULT = "#4F9DFF";
const FLY: any = {
  global: { ms: HOLD_MS, start: 4.5, end: 0.85, sweep: 1.6 },
  focused: { ms: 3200, start: 3.0, end: 1.5, sweep: 1.0 },
};
const GROUPS: Record<string, string[]> = {
  "#FF99C8": ["Person"],
  "#FFC857": ["Organization", "Course", "Decision", "Rules", "Convention", "Limit"],
  "#8AC926": ["Project", "RiceProject", "TestResult"],
  "#70C1B3": ["Module", "Component"],
  "#FF7A59": ["Library", "Technology"],
  "#B388EB": ["File", "Note"],
  "#2EC4B6": ["Service", "Container"],
  "#F25F5C": ["KafkaTopic", "Stage", "Step", "ConcurrencyModel"],
  "#4F9DFF": ["Concept", "Entity", "Domain"],
  "#C8D0D8": ["City", "Country", "Tag", "Metadata", "Property", "StateField"],
};
const COLORS: Record<string, string> = Object.fromEntries(
  Object.entries(GROUPS).flatMap(([c, ts]) => ts.map((t) => [t, c]))
);
const colorOf = (n: any) => COLORS[n.type] ?? n.color ?? DEFAULT;

const LOW = new THREE.SphereGeometry(1, 10, 8), HIGH = new THREE.SphereGeometry(1, 20, 16);
const mats = new Map<string, THREE.MeshBasicMaterial>();
const PENDING = "#2a3244"; // pipeline stage still running: dim, no bloom
const glow = (hex: string) => {
  const b = hex === PENDING ? 0.25 : hex === "#55d6b0" ? 2.8 : 1.35; // done stages bloom hard
  const k = `${hex}:${b}`;
  if (!mats.has(k)) mats.set(k, new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(b), toneMapped: false }));
  return mats.get(k)!;
};

const fetchGraph = async (params: Record<string, string>, signal: AbortSignal) => {
  const r = await fetch(`${API}/api/graph?${new URLSearchParams(params)}`, { cache: "no-store", signal });
  if (!r.ok) throw new Error(`Graph API returned ${r.status}`);
  const j = await r.json();
  return { nodes: j.nodes || [], links: j.edges || [] };
};

function measure(g: any) {
  const b = g?.getGraphBbox?.();
  if (!b) return null;
  const [[x0, x1], [y0, y1], [z0, z1]] = [b.x, b.y, b.z];
  if (![x0, x1, y0, y1, z0, z1].every(Number.isFinite)) return null;
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, cz: (z0 + z1) / 2, r: Math.max(x1 - x0, y1 - y0, z1 - z0, 60) / 2 };
}

function Graph3D({ seeds, investigating, customData, height, onNodeClick }: {
  seeds?: string[]; investigating: boolean; customData?: { nodes: any[]; links: any[] };
  height?: number; onNodeClick?: (n: any) => void;
}) {
  const box = useRef<HTMLDivElement>(null), fg = useRef<any>(null), bloomed = useRef(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [data, setData] = useState<{ nodes: any[]; links: any[] }>({ nodes: [], links: [] });
  const [mode, setMode] = useState<"global" | "focused">("global");
  const [held, setHeld] = useState(true); // global view is held for 7s after it loads
  const [error, setError] = useState("");
  const seed = seeds?.length ? seeds.join(",") : "A1";
  const focused = mode === "focused", has = data.nodes.length > 0;

  const labelKeys = useMemo(() => focused ? null : new Set<string>(
    [...data.nodes].sort((a, b) => (b.size || 1) - (a.size || 1)).slice(0, LABELS).map((n) => n.key)
  ), [data, focused]);
  const live = useRef({ focused, labelKeys });
  live.current = { focused, labelKeys };

  useEffect(() => { // track container size
    const ro = new ResizeObserver(([e]) => {
      const { width: w, height: h } = e.contentRect;
      if (w > 0 && h > 0) setSize({ w: Math.round(w), h: Math.round(h) });
    });
    box.current && ro.observe(box.current);
    return () => ro.disconnect();
  }, []);

  useEffect(() => { // stage 1+2: full graph, then hold it for 7s
    if (customData) { setError(""); setData(customData); setMode("focused"); return; }
    const ac = new AbortController();
    let t: number;
    setError(""); setMode("global"); setHeld(true);
    fetchGraph({ limit: "10000" }, ac.signal)
      .then((g) => { setData(g); t = window.setTimeout(() => setHeld(false), HOLD_MS); })
      .catch((e) => !ac.signal.aborted && setError(e.message));
    return () => { ac.abort(); clearTimeout(t); };
  }, [customData]);

  useEffect(() => { // stage 3: 7s elapsed + investigation done -> 2-hop graph
    if (customData || held || investigating || mode !== "global" || !has) return;
    const ac = new AbortController();
    fetchGraph({ seed, hops: "2", limit: "1000" }, ac.signal)
      .then((g) => { if (!g.nodes.length) throw new Error("The focused graph returned no nodes"); setData(g); setMode("focused"); })
      .catch((e) => !ac.signal.aborted && setError(e.message));
    return () => ac.abort();
  }, [customData, held, investigating, mode, has, seed]);

  useEffect(() => { // bloom, added once
    const c = fg.current?.postProcessingComposer?.();
    if (!has || bloomed.current || !c) return;
    bloomed.current = true;
    c.addPass(new UnrealBloomPass(new THREE.Vector2(size.w || innerWidth, height || size.h || innerHeight), 0.85, 0.7, 0.14));
    fg.current.renderer?.().setPixelRatio(Math.min(devicePixelRatio, 1.5));
  }, [has, size.w, size.h, height]);

  useEffect(() => { // camera: static for customData, else eased fly-in then auto-rotate
    if (!has) return;
    let raf = 0, stop = false, ctl: any, onStart: any;
    const begin = () => {
      const g = fg.current; ctl = g?.controls?.();
      if (!g || !ctl) { raf = requestAnimationFrame(begin); return; }
      if (customData) {
        ctl.autoRotate = false;
        g.cameraPosition({ x: 0, y: 0, z: Math.max(95, data.nodes.length * 42) }, { x: 0, y: 0, z: 0 }, 300);
        return;
      }
      Object.assign(ctl, { autoRotate: false, autoRotateSpeed: -0.35, enableDamping: true, dampingFactor: 0.04 });
      onStart = () => { stop = true; cancelAnimationFrame(raf); ctl.autoRotate = true; };
      ctl.addEventListener("start", onStart);
      const cfg = FLY[mode], t0 = performance.now();
      let last = measure(g) ?? { cx: 0, cy: 0, cz: 0, r: 400 }, smooth = last.r;
      const step = (now: number) => {
        if (stop) return;
        const p = Math.min(1, (now - t0) / cfg.ms), e = 1 - (1 - p) ** 3;
        last = measure(g) ?? last;
        smooth += (last.r - smooth) * 0.15;
        const d = smooth * (cfg.start + (cfg.end - cfg.start) * e), th = 0.4 + cfg.sweep * e, ph = 1.05 + 0.2 * e;
        g.cameraPosition(
          { x: last.cx + d * Math.sin(ph) * Math.sin(th), y: last.cy + d * Math.cos(ph), z: last.cz + d * Math.sin(ph) * Math.cos(th) },
          { x: last.cx, y: last.cy, z: last.cz }, 0);
        p < 1 ? (raf = requestAnimationFrame(step)) : (ctl.autoRotate = true);
      };
      raf = requestAnimationFrame(step);
    };
    begin();
    return () => { stop = true; cancelAnimationFrame(raf); onStart && ctl?.removeEventListener("start", onStart); };
  }, [data, mode, has, customData]);

  const nodeObj = useCallback((n: any) => {
    const { focused: f, labelKeys: keys } = live.current;
    const r = 3 * Math.cbrt(Math.max(1, (n.size || 1) * 2));
    const sphere = new THREE.Mesh(f ? HIGH : LOW, glow(colorOf(n)));
    sphere.scale.setScalar(r);
    if (keys && !keys.has(n.key)) return sphere;
    const s = new SpriteText(n.display_label || n.name || n.key);
    Object.assign(s, { color: colorOf(n) === PENDING ? "#64748b" : colorOf(n), textHeight: 3.5, backgroundColor: "rgba(5,7,12,.85)", padding: 1.5, borderRadius: 2 });
    s.position.y = r + 5;
    s.material.depthWrite = false;
    return new THREE.Group().add(sphere, s);
  }, []);

  const w = size.w || undefined, h = height || size.h || undefined;
  const pill: React.CSSProperties = { position: "absolute", fontSize: 11, padding: "6px 10px", borderRadius: 6 };
  return (
    <div ref={box} style={{ position: "absolute", inset: 0, background: BG, overflow: "hidden" }}>
      {has && w && h && (
        <ForceGraph3D
          ref={fg} width={w} height={h} graphData={data} nodeId="key" backgroundColor={BG}
          showNavInfo={false} controlType="orbit" enableNodeDrag={false}
          rendererConfig={{ antialias: false, powerPreference: "high-performance" }}
          nodeThreeObject={nodeObj} nodeLabel={(n: any) => `${n.display_label || n.name} · ${n.type}`}
          onNodeClick={onNodeClick}
          linkColor={(l: any) => l.color || "#657080"} linkLabel={(l: any) => l.label || l.predicate || ""}
          linkOpacity={0.45} linkWidth={focused ? 0.9 : 0}
          linkDirectionalParticles={focused ? 1 : 0} linkDirectionalParticleWidth={1.6} linkDirectionalParticleSpeed={0.003}
          warmupTicks={customData ? 0 : 60} cooldownTime={customData ? 0 : focused ? 3000 : 6000}
          d3AlphaDecay={0.025} d3VelocityDecay={0.25}
        />
      )}
      {error && <div style={{ ...pill, bottom: 24, left: 24, color: "#ff8b9b", background: "rgba(20,12,24,.9)" }}>Graph unavailable: {error}</div>}
      {!customData && (
        <div style={{ ...pill, bottom: 16, right: 20, color: "#9298a8", pointerEvents: "none", background: "rgba(5,7,12,.75)" }}>
          {focused ? "2-HOP INVESTIGATION GRAPH" : "GLOBAL KNOWLEDGE GRAPH"} · {data.nodes.length} NODES
        </div>
      )}
    </div>
  );
}

export default memo(Graph3D, (a, b) =>
  a.investigating === b.investigating && a.height === b.height && a.customData === b.customData &&
  (a.seeds ?? []).join(",") === (b.seeds ?? []).join(","));