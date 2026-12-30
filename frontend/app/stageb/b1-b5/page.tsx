'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';

import { API, getJob, type RunEvent } from '../../lib/verifyClient';
import { resolveRunId } from '../../lib/a5Client';

/* ------------------------------------------------------------------ types */

type Evidence = {
  title?: string; source?: string; url?: string; text?: string;
  nli_label?: string | null; nli_probs?: Record<string, number>; source_stance?: string | null;
};
type Claim = {
  claim_id: string; claim_text?: string; verdict?: string; confidence?: number;
  evidence?: Evidence[]; trigger_tokens?: unknown[];
  stance_distribution?: Record<string, number>; specificity_score?: number;
};
type Keyword = { word: string; score: number | null };

/* -------------------------------------------------------- reading backend */

const isEmpty = (v: unknown) =>
  v == null || v === '' || (typeof v === 'object' && Object.keys(v as object).length === 0);

const evidenceKey = (e: Evidence) => `${e.url ?? ''}|${(e.text ?? e.title ?? e.source ?? '').slice(0, 80)}`;

/** Later events only add to a claim; an empty field never erases an earlier value. */
function mergeClaim(old: Claim | undefined, next: Claim): Claim {
  const out: Record<string, unknown> = { ...old };
  for (const [k, v] of Object.entries(next)) if (!isEmpty(v)) out[k] = v;
  if (old?.evidence && next.evidence?.length) {
    const before = new Map(old.evidence.map((e) => [evidenceKey(e), e]));
    out.evidence = next.evidence.map((e) => ({ ...before.get(evidenceKey(e)), ...e }));
  }
  return out as Claim;
}

/** Finds claim results at any depth, so it does not depend on backend node names. */
function collectClaims(value: unknown, found: Claim[] = []): Claim[] {
  if (!value || typeof value !== 'object') return found;
  const o = value as Record<string, unknown>;
  if (typeof o.claim_id === 'string' && ('verdict' in o || 'claim_text' in o)) {
    found.push(o as unknown as Claim);
    return found;
  }
  for (const v of Object.values(o)) collectClaims(v, found);
  return found;
}

/** Accepts "word", ["word", 0.8] or {token|word, score|weight|attention}. */
function keywords(tokens: unknown[] = []): Keyword[] {
  return tokens.map((t) => {
    let word = '', score: unknown = null;
    if (typeof t === 'string') word = t;
    else if (Array.isArray(t)) [word, score] = [String(t[0]), t[1]];
    else if (t && typeof t === 'object') {
      const o = t as Record<string, unknown>;
      word = String(o.token ?? o.word ?? o.text ?? '');
      score = o.score ?? o.weight ?? o.attention ?? o.importance;
    }
    return { word: word.replace(/^(##|Ġ|▁)/, '').trim(), score: typeof score === 'number' ? score : null };
  }).filter((k) => k.word);
}

const SAMPLE: Claim[] = [{
  claim_id: 'C1',
  claim_text: 'MGNREGA was replaced by VB-G RAM G.',
  verdict: 'SUPPORTED',
  confidence: 0.85,
  evidence: [
    { title: 'PIB press release (sample)', nli_label: 'ENTAILMENT', nli_probs: { ENTAILMENT: 0.91 } },
    { title: 'Reuters report (sample)', nli_label: 'ENTAILMENT', nli_probs: { ENTAILMENT: 0.84 } },
    { title: 'Stale document (sample)', nli_label: 'CONTRADICTION', nli_probs: { CONTRADICTION: 0.72 } },
  ],
  trigger_tokens: [['replaced', 0.82], ['VB-G RAM G', 0.71], ['MGNREGA', 0.68]],
  stance_distribution: { supporting: 2, neutral: 0, opposing: 1 },
  specificity_score: 0.9,
}];

function useClaims() {
  const [claims, setClaims] = useState<Claim[]>([]);
  const [status, setStatus] = useState('Waiting for Stage B results…');

  useEffect(() => {
    const ac = new AbortController();
    const map = new Map<string, Claim>();
    let timer: number | undefined;

    const take = (payload: unknown) => {
      const found = collectClaims(payload);
      if (!found.length || ac.signal.aborted) return;
      for (const c of found) map.set(c.claim_id, mergeClaim(map.get(c.claim_id), c));
      setClaims([...map.values()].sort((a, b) => a.claim_id.localeCompare(b.claim_id, undefined, { numeric: true })));
      setStatus('Live results');
    };

    const job = getJob();
    const unsubscribe = job?.subscribeRaw((ev: RunEvent) => take(ev));

    // Also read the stored run, for page reloads.
    const load = async (tries: number) => {
      let finished = false;
      try {
        const id = job?.runId || (await resolveRunId(ac.signal));
        if (id) {
          const res = await fetch(`${API}/runs/${encodeURIComponent(id)}`, { cache: 'no-store', signal: ac.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = (await res.json()) as { events?: RunEvent[] };
          take(data);
          finished = !!data.events?.some((e) => e.type === 'run_done' || e.type === 'run_error');
        }
      } catch (err) {
        if (!ac.signal.aborted) setStatus(`Backend error: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!finished && tries < 100 && !ac.signal.aborted) {
        timer = window.setTimeout(() => void load(tries + 1), 3000);
      }
    };
    void load(0);

    return () => {
      ac.abort();
      window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, []);

  return { claims, status };
}

/* ---------------------------------------------------------------- 3D bits */

const GAP = 14;
const COLOR: Record<string, string> = { supporting: '#3ce68c', neutral: '#50beff', opposing: '#ff4b55' };
const STANCE: Record<string, string> = { ENTAILMENT: 'supporting', NEUTRAL: 'neutral', CONTRADICTION: 'opposing' };
const stanceOf = (e: Evidence) => e.source_stance || STANCE[e.nli_label ?? ''] || 'neutral';
const titleOf = (e: Evidence) => e.title || e.source || e.url || e.text || 'Untitled article';
const fixed = (n: number | undefined | null) => (typeof n === 'number' ? n.toFixed(2) : '—');

function fit(g: CanvasRenderingContext2D, text: string, max: number) {
  if (g.measureText(text).width <= max) return text;
  let s = text;
  while (s && g.measureText(`${s}…`).width > max) s = s.slice(0, -1);
  return `${s}…`;
}

type Draw = (g: CanvasRenderingContext2D, w: number, h: number) => void;

/** A canvas-drawn card. 100 px = 1 world unit. It flies in from depth when its section is on screen. */
function Card({ w, h, pos, rgb = '80,190,255', bare = false, delay = 0, draw, onClick }: {
  w: number; h: number; pos: [number, number, number]; rgb?: string; bare?: boolean;
  delay?: number; draw: Draw; onClick?: () => void;
}) {
  const mesh = useRef<THREE.Mesh>(null);
  const material = useRef<THREE.MeshBasicMaterial>(null);

  const texture = useMemo(() => {
    const c = document.createElement('canvas');
    c.width = w * 2;
    c.height = h * 2;
    const g = c.getContext('2d')!;
    g.scale(2, 2);
    if (!bare) {
      g.beginPath();
      g.roundRect(2, 2, w - 4, h - 4, 16);
      g.fillStyle = 'rgba(14,28,44,.94)';
      g.fill();
      g.strokeStyle = `rgba(${rgb},.85)`;
      g.lineWidth = 2;
      g.stroke();
    }
    g.fillStyle = '#eef8fb';
    g.textBaseline = 'middle';
    draw(g, w, h);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 8;
    return t;
  }, [w, h, rgb, bare, draw]);
  useEffect(() => () => texture.dispose(), [texture]);

  useFrame(({ camera, clock }, dt) => {
    const m = mesh.current, mat = material.current;
    if (!m || !mat) return;
    const near = Math.abs(camera.position.y - Math.round(pos[1] / -GAP) * -GAP) < GAP * 0.55;
    const k = 1 - Math.exp(-dt * Math.max(2, 7 - delay * 0.7));
    m.position.z += ((near ? pos[2] : pos[2] - 9) - m.position.z) * k;
    mat.opacity += ((near ? 1 : 0) - mat.opacity) * k;
    m.position.y = pos[1] + Math.sin(clock.elapsedTime * 0.9 + delay) * 0.04;
    m.rotation.y = -pos[0] * 0.012;
  });

  return (
    <mesh
      ref={mesh}
      position={[pos[0], pos[1], pos[2] - 9]}
      onClick={onClick}
      onPointerOver={() => { if (onClick) document.body.style.cursor = 'pointer'; }}
      onPointerOut={() => { document.body.style.cursor = ''; }}
    >
      <planeGeometry args={[w / 100, h / 100]} />
      <meshBasicMaterial ref={material} map={texture} transparent opacity={0} depthWrite={false} />
    </mesh>
  );
}

function Label({ text, pos, size = 30, color = '#eef8fb', width = 1200 }: {
  text: string; pos: [number, number, number]; size?: number; color?: string; width?: number;
}) {
  const draw = useMemo<Draw>(() => (g, w, h) => {
    g.font = `600 ${size}px system-ui`;
    g.fillStyle = color;
    g.textAlign = 'center';
    g.fillText(fit(g, text, w - 20), w / 2, h / 2);
  }, [text, size, color]);
  return <Card w={width} h={size * 2} pos={pos} bare draw={draw} />;
}

function Section({ i, title, children }: { i: number; title: string; children: ReactNode }) {
  return (
    <>
      <Label text={title} pos={[0, -i * GAP + 4.1, 0]} size={44} />
      {children}
    </>
  );
}

const MAX_ROWS = 6;

function More({ n, y }: { n: number; y: number }) {
  return n > MAX_ROWS ? <Label text={`+ ${n - MAX_ROWS} more articles`} pos={[0, y, 0]} size={24} color="#8fa9b8" /> : null;
}

/* B1: article titles only */
function B1({ claim }: { claim: Claim }) {
  const list = claim.evidence ?? [];
  return (
    <Section i={0} title="B1 · Articles found">
      {!list.length && <Label text="No articles yet" pos={[0, 0, 0]} />}
      {list.slice(0, MAX_ROWS).map((e, n) => (
        <Card
          key={n} w={1100} h={80} delay={n}
          pos={[(n % 2 ? 1 : -1) * 0.5, 2.8 - n * 1.05, n % 2 ? -0.6 : 0.4]}
          onClick={e.url ? () => window.open(e.url, '_blank', 'noopener,noreferrer') : undefined}
          draw={(g, w, h) => {
            g.font = '600 30px system-ui';
            g.fillText(fit(g, `${n + 1}.  ${titleOf(e)}`, w - 60), 30, h / 2);
          }}
        />
      ))}
      <More n={list.length} y={-3.7} />
    </Section>
  );
}

/* B2: what each article says about the claim */
function B2({ claim }: { claim: Claim }) {
  const list = claim.evidence ?? [];
  const y = -GAP;
  return (
    <Section i={1} title="B2 · Does each article agree?">
      {list.slice(0, MAX_ROWS).map((e, n) => {
        const stance = stanceOf(e), color = COLOR[stance] ?? COLOR.neutral;
        const score = e.nli_probs?.[e.nli_label ?? ''];
        return (
          <Card
            key={n} w={1300} h={80} delay={n}
            rgb={stance === 'supporting' ? '60,230,140' : stance === 'opposing' ? '255,75,85' : '80,190,255'}
            pos={[0, y + 2.8 - n * 0.95, stance === 'supporting' ? 0.5 : stance === 'opposing' ? -0.7 : 0]}
            draw={(g, w, h) => {
              g.font = '600 26px system-ui';
              g.fillText(fit(g, titleOf(e), 640), 28, h / 2);
              g.fillStyle = color;
              g.fillText(e.nli_label ?? 'PENDING', 700, h / 2);
              g.fillRect(950, h / 2 - 7, (score ?? 0) * 220, 14);
              g.textAlign = 'right';
              g.fillText(fixed(score), w - 28, h / 2);
            }}
          />
        );
      })}
      <More n={list.length} y={y - 2.9} />
      <Label
        text={`Result: ${claim.verdict ?? 'pending'}  ·  confidence ${fixed(claim.confidence)}`}
        pos={[0, y - 3.8, 1]} size={38} color="#ffd479"
      />
    </Section>
  );
}

/* B3: keywords highlighted inside the claim, with scores */
function B3({ claim }: { claim: Claim }) {
  const words = useMemo(() => keywords(claim.trigger_tokens).slice(0, MAX_ROWS), [claim.trigger_tokens]);
  const text = claim.claim_text ?? '';
  const sentence = useMemo<Draw>(() => (g, w) => {
    const low = text.toLowerCase();
    const ranges: [number, number][] = [];
    for (const k of words) {
      const needle = k.word.toLowerCase();
      for (let a = low.indexOf(needle); a >= 0; a = low.indexOf(needle, a + needle.length)) {
        ranges.push([a, a + needle.length]);
      }
    }
    g.font = '600 38px system-ui';
    let x = 40, line = 0;
    for (const m of text.matchAll(/\S+/g)) {
      const width = g.measureText(m[0]).width;
      if (x + width > w - 40 && x > 40) { x = 40; line += 1; }
      if (line > 3) break;
      const y = 55 + line * 62;
      if (ranges.some(([a, b]) => m.index < b && m.index + m[0].length > a)) {
        g.fillStyle = '#ffd479';
        g.fillRect(x - 6, y - 27, width + 12, 54);
        g.fillStyle = '#10202c';
      } else g.fillStyle = '#eef8fb';
      g.fillText(m[0], x, y);
      x += width + 16;
    }
  }, [text, words]);

  const y = -2 * GAP;
  return (
    <Section i={2} title="B3 · Keywords">
      <Card w={1300} h={300} pos={[0, y + 1.7, 0]} rgb="255,212,121" draw={sentence} />
      {!words.length && <Label text="No keywords (not found, or evidence too weak)" pos={[0, y - 1.5, 0]} />}
      {words.map((k, n) => (
        <Card
          key={`${k.word}-${n}`} w={220} h={190} delay={n} rgb="255,212,121"
          pos={[(n - (words.length - 1) / 2) * 2.4, y - 2, 0.4 + (k.score ?? 0) * 1.2]}
          draw={(g, w) => {
            g.textAlign = 'center';
            g.font = '600 28px system-ui';
            g.fillText(fit(g, k.word, w - 24), w / 2, 48);
            g.fillStyle = '#ffd479';
            g.font = '700 46px system-ui';
            g.fillText(fixed(k.score), w / 2, 112);
            g.fillRect(24, 156, (w - 48) * Math.min(1, Math.max(0, k.score ?? 0)), 12);
          }}
        />
      ))}
    </Section>
  );
}

/* B4: stacks of 3D blocks, one block per article */
function Block({ pos, color }: { pos: [number, number, number]; color: string }) {
  const mesh = useRef<THREE.Mesh>(null);
  useFrame(({ clock }) => {
    if (mesh.current) mesh.current.rotation.y = Math.sin(clock.elapsedTime * 0.6 + pos[1]) * 0.35 + 0.4;
  });
  return (
    <mesh ref={mesh} position={pos}>
      <boxGeometry args={[1.5, 0.42, 1.2]} />
      <meshStandardMaterial color={color} metalness={0.2} roughness={0.35} />
    </mesh>
  );
}

function B4({ claim }: { claim: Claim }) {
  const y = -3 * GAP;
  const list = claim.evidence ?? [];
  return (
    <Section i={3} title="B4 · Who is on which side?">
      {(['supporting', 'neutral', 'opposing'] as const).map((s, col) => {
        const count = claim.stance_distribution?.[s] ?? list.filter((e) => stanceOf(e) === s).length;
        const x = (col - 1) * 4.5;
        return (
          <group key={s}>
            {Array.from({ length: Math.min(count, 10) }, (_, n) => (
              <Block key={n} pos={[x, y - 2.4 + n * 0.52, 0]} color={COLOR[s]} />
            ))}
            <Label text={`${s}: ${count}`} pos={[x, y - 3.5, 0.8]} size={36} color={COLOR[s]} width={420} />
          </group>
        );
      })}
    </Section>
  );
}

/* B5: a ring filled up to the specificity score */
function B5({ claim }: { claim: Claim }) {
  const y = -4 * GAP;
  const score = claim.specificity_score;
  const fill = Math.min(1, Math.max(0, score ?? 0));
  return (
    <Section i={4} title="B5 · How precise is the claim?">
      <mesh position={[0, y, -0.2]}>
        <torusGeometry args={[2.5, 0.28, 24, 120]} />
        <meshStandardMaterial color="#1d3448" />
      </mesh>
      {fill > 0 && (
        <mesh position={[0, y, 0]} rotation={[0, 0, Math.PI / 2]} scale={[1, -1, 1]}>
          <torusGeometry args={[2.5, 0.34, 24, 120, fill * Math.PI * 2]} />
          <meshStandardMaterial color="#3ce68c" emissive="#12633c" side={THREE.DoubleSide} />
        </mesh>
      )}
      <Label text={fixed(score)} pos={[0, y, 0.5]} size={110} width={420} />
      <Label text="Closer to 1 = more precisely worded" pos={[0, y - 3.7, 0]} size={30} color="#8fa9b8" />
    </Section>
  );
}

/** Moves the camera down as you scroll, and backs off on narrow screens. */
function Rig({ progress }: { progress: RefObject<number> }) {
  const aspect = useThree((s) => s.size.width / s.size.height);
  useFrame(({ camera, pointer }, dt) => {
    const tan = Math.tan((20 * Math.PI) / 180);
    const distance = Math.max(5.6 / tan, 7.2 / (tan * aspect));
    const k = 1 - Math.exp(-dt * 6);
    camera.position.x += (pointer.x * 0.8 - camera.position.x) * k;
    camera.position.y += (-progress.current * GAP - camera.position.y) * k;
    camera.position.z = distance;
    camera.lookAt(0, camera.position.y, 0);
  });
  return null;
}

/* ------------------------------------------------------------------- page */

const STEPS = ['B1', 'B2', 'B3', 'B4', 'B5'];

const CSS = `
.sb{position:fixed;inset:0;overflow-y:auto;scroll-snap-type:y mandatory;background:#07111d;color:#eef8fb;font-family:system-ui}
.sb-view{position:sticky;top:0;height:100%}
.sb-pages{margin-top:-100vh}
.sb-pages div{height:100vh;scroll-snap-align:start;pointer-events:none}
.sb-bar{position:absolute;top:0;left:0;right:0;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:14px 20px;z-index:2}
.sb button{background:#10243a;color:#eef8fb;border:1px solid #2b4b66;border-radius:8px;padding:6px 14px;cursor:pointer}
.sb button[aria-pressed="true"]{background:#50beff;color:#07111d;border-color:#50beff}
.sb-steps{position:absolute;right:14px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:8px;z-index:2}
.sb-status{margin-left:auto;font-size:13px;color:#8fa9b8}
.sb-empty{position:absolute;inset:0;display:grid;place-content:center;gap:12px;text-align:center}
`;

export default function Page() {
  const live = useClaims();
  const [sample, setSample] = useState(false);
  const [selected, setSelected] = useState('');
  const [step, setStep] = useState(0);
  const scroller = useRef<HTMLElement>(null);
  const progress = useRef(0);

  const claims = sample ? SAMPLE : live.claims;
  const claim = claims.find((c) => c.claim_id === selected) ?? claims[0];

  const goTo = (i: number) =>
    scroller.current?.scrollTo({ top: i * scroller.current.clientHeight, behavior: 'smooth' });

  return (
    <main
      ref={scroller}
      className="sb"
      onScroll={(e) => {
        const el = e.currentTarget;
        progress.current = Math.min(4, el.scrollTop / el.clientHeight);
        setStep(Math.round(progress.current));
      }}
    >
      <style>{CSS}</style>
      <div className="sb-view">
        <div className="sb-bar">
          <b>STAGE B</b>
          {claims.map((c) => (
            <button key={c.claim_id} type="button" aria-pressed={c === claim}
              onClick={() => { setSelected(c.claim_id); goTo(0); }}>
              {c.claim_id}
            </button>
          ))}
          <span className="sb-status">{sample ? 'SAMPLE DATA (not real results)' : live.status}</span>
          <button type="button" onClick={() => { setSample((v) => !v); goTo(0); }}>
            {sample ? 'Show live' : 'Show sample'}
          </button>
        </div>

        {claim ? (
          <>
            <nav className="sb-steps">
              {STEPS.map((s, i) => (
                <button key={s} type="button" aria-pressed={step === i} onClick={() => goTo(i)}>{s}</button>
              ))}
            </nav>
            <Canvas
              dpr={[1, 2]}
              flat
              camera={{ fov: 40, near: 0.1, far: 200, position: [0, 0, 16] }}
              fallback={<p>WebGL unavailable</p>}
            >
              <ambientLight intensity={1.4} />
              <directionalLight position={[5, 8, 10]} intensity={1.8} />
              <Rig progress={progress} />
              <group key={claim.claim_id}>
                <B1 claim={claim} />
                <B2 claim={claim} />
                <B3 claim={claim} />
                <B4 claim={claim} />
                <B5 claim={claim} />
              </group>
            </Canvas>
          </>
        ) : (
          <div className="sb-empty">{live.status}</div>
        )}
      </div>
      <div className="sb-pages" aria-hidden>
        {STEPS.map((s) => <div key={s} />)}
      </div>
    </main>
  );
}