'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { useRouter } from 'next/navigation';
import { Canvas, useFrame } from '@react-three/fiber';
import * as THREE from 'three';

import styles from './a5.module.css';
import { getJob, lastSentence, type RunEvent } from '../lib/verifyClient';
import {
  articleTextFromArticles, asA5Output, fetchArticles, fetchLatestArticles, fetchRun,
  resolveRunId, streamAnalyzeWords,
  type A5Output, type Article, type StreamProgress, type Word,
} from '../lib/a5Client';

/* ------------------------------------------------------------ scene helpers */

const COL = { p: '170,200,215', n: '60,230,140', e: '255,75,85', m: '80,190,255' };
const X0 = 48, X1 = 592, W = X1 - X0, PIPE = X0 + W / 2, LAST = 6, SPEED = 220;
const SLOTS = 160, TEX_LIMIT = 1400;
const lineY = (r: number) => 175 + r * 75;
const vec = ([x, y]: number[]) => new THREE.Vector3(x, -y, 1);
const GOOD = { x: 990, y: 100, w: 580, h: 420 };
const BAD = { x: 990, y: 550, w: 580, h: 300 };

function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void) {
  const c = document.createElement('canvas');
  c.width = w * 2;
  c.height = h * 2;
  const g = c.getContext('2d')!;
  g.scale(2, 2);
  draw(g);
  const t = new THREE.CanvasTexture(c);
  t.minFilter = THREE.LinearFilter;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function glass(g: CanvasRenderingContext2D, w: number, h: number, rgb: string, a: number) {
  const f = g.createLinearGradient(0, 0, 0, h);
  f.addColorStop(0, `rgba(${rgb},${a * 1.8})`);
  f.addColorStop(0.5, `rgba(${rgb},${a * 0.6})`);
  f.addColorStop(1, `rgba(${rgb},${a})`);
  g.beginPath();
  g.roundRect(2, 2, w - 4, h - 4, 10);
  g.fillStyle = f;
  g.fill();
  g.strokeStyle = `rgba(${rgb},.8)`;
  g.lineWidth = 1.5;
  g.stroke();
}

function Panel({ x, y, w, h, title, rgb }: {
  x: number; y: number; w: number; h: number; title: string; rgb: string;
}) {
  const map = useMemo(() => canvasTexture(w, h, (g) => {
    glass(g, w, h, rgb, 0.05);
    g.font = '600 22px system-ui';
    g.fillStyle = '#d8e8ee';
    g.fillText(title, 20, 34);
  }), [w, h, title, rgb]);
  useEffect(() => () => map.dispose(), [map]);
  return (
    <mesh position={[x + w / 2, -(y + h / 2), 0]}>
      <planeGeometry args={[w, h]} />
      <meshBasicMaterial map={map} transparent depthWrite={false} />
    </mesh>
  );
}

function Guide({ points, rgb }: { points: number[][]; rgb: string }) {
  const line = useMemo(() => {
    const curve = new THREE.CatmullRomCurve3(points.map(vec), false, 'centripetal');
    return new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(curve.getPoints(60)),
      new THREE.LineBasicMaterial({ color: `rgb(${rgb})`, transparent: true, opacity: 0.5 }),
    );
  }, [points, rgb]);
  return <primitive object={line} />;
}

/* ------------------------------------------------------- word flow (engine) */

type Item = { t: string; l: string; w: number; start: number };
type Chip = THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
type Flyer = { item: Item; mesh: Chip; t: number; path: THREE.CatmullRomCurve3 };
type Car = Item & { meshes: Chip[] };
/** One of the right-hand boxes: its own train, snaking row by row. */
type Yard = {
  left: number; top: number; width: number; rows: number; planes: THREE.Plane[];
  cars: Car[]; total: number; shown: number;
};

function createEngine() {
  const group = new THREE.Group();
  const geo = new THREE.PlaneGeometry(1, 1);
  const cache = new Map<string, { tex: THREE.CanvasTexture; frame: number }>();
  const measure = document.createElement('canvas').getContext('2d')!;
  measure.font = '22px system-ui';

  const clip = (a: number, b: number) => [
    new THREE.Plane(new THREE.Vector3(1, 0, 0), -a),
    new THREE.Plane(new THREE.Vector3(-1, 0, 0), b),
  ];
  const FULL = clip(X0, X1), BEFORE = clip(X0, PIPE), AFTER = clip(PIPE, X1);

  function newChip(w: number): Chip {
    const m: Chip = new THREE.Mesh(
      geo, new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }),
    );
    m.scale.set(w, 40, 1);
    group.add(m);
    return m;
  }
  // 4 meshes per visible word: 2 plain + 2 coloured (for line wrapping).
  const slots = Array.from({ length: SLOTS }, () =>
    Array.from({ length: 4 }, () => Object.assign(newChip(1), { visible: false })));

  let frame = 0, seen = 0, nonce = 0, moved = 0, settled = 0, pulse = 0;
  let queue: Word[] = [], head = 0, train: Item[] = [], flyers: Flyer[] = [];
  const makeYard = (box: typeof GOOD): Yard => {
    const left = box.x + 18, width = box.w - 36;
    return {
      left, width,
      top: box.y + 80, // centre of the first row
      rows: Math.floor((box.h - 118) / 44) + 1,
      planes: clip(left, left + width),
      cars: [], total: 0, shown: 0,
    };
  };
  const good = makeYard(GOOD), bad = makeYard(BAD);
  const yards = [good, bad];

  function removeChip(m: Chip) {
    group.remove(m);
    m.material.dispose();
  }

  function chipTex(word: string, key: string, w: number) {
    const id = `${word}|${key}|${w}`;
    let hit = cache.get(id);
    if (!hit) {
      if (cache.size >= TEX_LIMIT) {
        for (const [k, v] of cache) {
          if (v.frame < frame - 4) { v.tex.dispose(); cache.delete(k); }
          if (cache.size < TEX_LIMIT) break;
        }
      }
      const tex = canvasTexture(w, 40, (g) => {
        if (key !== 'p') glass(g, w, 40, key === 'e' ? COL.e : COL.n, 0.2);
        g.font = '22px system-ui';
        g.fillStyle = '#eef8fb';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(word, w / 2, 21);
      });
      hit = { tex, frame };
      cache.set(id, hit);
    }
    hit.frame = frame;
    return hit.tex;
  }

  function setMap(m: Chip, tex: THREE.Texture) {
    if (m.material.map === tex) return;
    m.material.map = tex;
    m.material.needsUpdate = true;
  }

  function reset() {
    for (const f of flyers) removeChip(f.mesh);
    for (const y of yards) {
      for (const c of y.cars) c.meshes.forEach(removeChip);
      y.cars = [];
      y.total = y.shown = 0;
    }
    for (const parts of slots) for (const m of parts) m.visible = false;
    queue = []; train = []; flyers = [];
    head = seen = moved = settled = pulse = 0;
  }
  reset();

  /** Append newly streamed words; restart on replay or a new corpus. */
  function sync(words: Word[], replay: number) {
    if (replay !== nonce || words.length < seen) { reset(); nonce = replay; }
    for (let i = seen; i < words.length; i++) queue.push(words[i]);
    seen = words.length;
  }

  function launch(o: Item) {
    const yard = o.l === 'e' ? bad : good;
    const end = [yard.left + o.w / 2, yard.top];
    const mesh = newChip(o.w);
    setMap(mesh, chipTex(o.t, o.l, o.w));
    mesh.position.copy(vec([X1, lineY(LAST)]));
    const path = new THREE.CatmullRomCurve3(
      [[X1, lineY(LAST)], [690, 450], [800, 450], [925, 450], [960, (450 + end[1]) / 2], end].map(vec),
      false, 'centripetal',
    );
    flyers.push({ item: o, mesh, t: 0, path });
  }

  /** A landed word becomes the last car of its box's train. */
  function couple(o: Item, yard: Yard) {
    const meshes = [newChip(o.w), newChip(o.w)];
    for (const m of meshes) {
      m.visible = false;
      m.material.clippingPlanes = yard.planes;
    }
    yard.cars.push({ ...o, start: yard.total, meshes });
    yard.total += o.w + 4;
  }

  function drive(yard: Yard, dt: number) {
    const { left, top, width, rows } = yard;
    yard.shown = Math.min(yard.total, yard.shown + SPEED * dt);
    // Drop cars that have left the last row.
    while (yard.cars.length && yard.shown - yard.cars[0].start >= rows * width) {
      yard.cars.shift()!.meshes.forEach(removeChip);
    }
    for (const c of yard.cars) {
      const d = yard.shown - c.start;
      const r = Math.floor(d / width);
      const x = left + d - r * width + c.w / 2;
      const tex = chipTex(c.t, c.l, c.w);
      // Two copies, so a word can straddle the end of one row and the start of the next.
      c.meshes.forEach((m, next) => {
        const row = r + next;
        m.visible = row >= 0 && row < rows;
        if (!m.visible) return;
        setMap(m, tex);
        m.position.set(x - next * width, -(top + row * 44), 1);
      });
    }
  }

  function update(dt: number) {
    frame += 1;
    pulse *= 0.92;
    moved += SPEED * dt;

    while (train.length && train[train.length - 1].start + moved >= (LAST + 1) * W) {
      launch(train.pop()!);
    }
    while (head < queue.length && (!train.length || train[0].start + moved >= -W)) {
      const { t, l } = queue[head++];
      const w = Math.ceil(measure.measureText(t).width) + 22;
      const start = train.length ? train[0].start - w - 4 : -W - moved;
      train.unshift({ t, l, w, start });
    }

    let used = 0;
    for (let i = train.length - 1; i >= 0 && used < SLOTS; i--) {
      const o = train[i];
      const d = o.start + moved;
      if (d < -W) break;
      const r = Math.floor(d / W);
      const x = X0 + d - r * W + o.w / 2;
      slots[used++].forEach((m, idx) => {
        const next = idx % 2, line = r + next, colored = idx > 1;
        m.visible = line >= 0 && line <= LAST && (!colored || line === LAST);
        if (!m.visible) return;
        setMap(m, chipTex(o.t, colored ? o.l : 'p', o.w));
        m.scale.x = o.w;
        m.position.set(x - next * W, -lineY(line), 1);
        m.material.clippingPlanes = colored ? AFTER : line === LAST ? BEFORE : FULL;
      });
    }
    for (let s = used; s < SLOTS; s++) for (const m of slots[s]) m.visible = false;

    for (const f of flyers) {
      const map = f.mesh.material.map;
      f.t = Math.min(1, f.t + dt * 0.7);
      f.path.getPoint(f.t, f.mesh.position);
      if (Math.abs(f.mesh.position.x - 800) < 25) pulse = 1;
      // Keep the in-flight texture from being evicted.
      for (const v of cache.values()) if (v.tex === map) { v.frame = frame; break; }
    }
    flyers = flyers.filter((f) => {
      if (f.t < 1) return true;
      couple(f.item, f.item.l === 'e' ? bad : good);
      removeChip(f.mesh);
      settled += 1;
      return false;
    });
    for (const y of yards) drive(y, dt);

    const parked = yards.every((y) => y.shown >= y.total);
    return { pulse, done: seen > 0 && settled >= seen && parked };
  }

  function dispose() {
    geo.dispose();
    group.traverse((o) => (o as Chip).material?.dispose());
    cache.forEach((v) => v.tex.dispose());
  }

  return { group, sync, update, dispose };
}

/* ------------------------------------------------------------ R3F elements */

type FlowProps = {
  words: Word[];
  replayNonce: number;
  onDone: (done: boolean) => void;
  statusRef: RefObject<HTMLSpanElement | null>;
};

const GUIDES = [
  { rgb: COL.m, points: [[610, lineY(LAST)], [650, 500], [690, 450]] },
  { rgb: COL.n, points: [[910, 450], [950, 420], [960, 200], [GOOD.x, 180]] },
  { rgb: COL.e, points: [[910, 450], [950, 480], [960, 620], [BAD.x, 630]] },
];

function WordFlow({ words, replayNonce, onDone, statusRef }: FlowProps) {
  const engine = useMemo(createEngine, []);
  const model = useRef<THREE.Group>(null);
  const doneRef = useRef(false);

  useEffect(() => () => engine.dispose(), [engine]);
  useEffect(() => engine.sync(words, replayNonce), [engine, words, replayNonce]);

  useFrame((_, delta) => {
    const { pulse, done } = engine.update(Math.min(0.05, delta));
    model.current?.scale.setScalar(1 + pulse * 0.08);
    if (statusRef.current) {
      statusRef.current.textContent = done ? 'Done' : 'Text is flowing through the pipe';
    }
    if (done !== doneRef.current) { doneRef.current = done; onDone(done); }
  });

  return (
    <>
      <Panel x={30} y={100} w={580} h={700} title="Article text" rgb={COL.p} />
      {/* Group sits at the panel centre so the pulse scales in place. */}
      <group ref={model} position={[800, -450, 0]}>
        <group position={[-800, 450, 0]}>
          <Panel x={690} y={370} w={220} h={160} title="Model processor" rgb={COL.m} />
        </group>
      </group>
      <Panel {...GOOD} title="Kept for training" rgb={COL.n} />
      <Panel {...BAD} title="Emotional, for training" rgb={COL.e} />
      {GUIDES.map((g) => <Guide key={g.rgb} {...g} />)}
      {/* Glass pipe halfway along the last line. */}
      <mesh position={[PIPE, -lineY(LAST), 2]}>
        <planeGeometry args={[30, 60]} />
        <meshBasicMaterial color="#78dcff" transparent opacity={0.16} depthWrite={false} />
      </mesh>
      <primitive object={engine.group} />
    </>
  );
}

function Stage(props: Omit<FlowProps, 'statusRef'>) {
  const statusRef = useRef<HTMLSpanElement>(null);
  return (
    <>
      <div style={{ width: '100%', height: '100%' }}>
        <Canvas
          orthographic
          flat
          dpr={[1, 2]}
          gl={{ antialias: true, alpha: true }}
          camera={{ manual: true, left: 0, right: 1600, top: 0, bottom: -900, near: -10, far: 10, position: [0, 0, 5] }}
          onCreated={({ gl, camera }) => {
            gl.localClippingEnabled = true;
            camera.updateProjectionMatrix();
          }}
          fallback={<p>WebGL unavailable</p>}
        >
          <WordFlow {...props} statusRef={statusRef} />
        </Canvas>
      </div>
      <span ref={statusRef} className={styles.stageStatus} />
    </>
  );
}

/* -------------------------------------------------------------------- page */

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default function Page() {
  const router = useRouter();
  const [text, setText] = useState('');
  const [words, setWords] = useState<Word[]>([]);
  const [a5Output, setA5Output] = useState<A5Output | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [included, setIncluded] = useState<Article[]>([]);
  const [articleCount, setArticleCount] = useState(0);
  const [source, setSource] = useState<'articles' | 'custom'>('articles');
  const [status, setStatus] = useState('Connecting to backend…');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [replayNonce, setReplayNonce] = useState(0);
  const [animDone, setAnimDone] = useState(false);
  const lastNeutralRef = useRef<string | undefined>(undefined);
  const sentenceRef = useRef('');

  const handleDone = useCallback((done: boolean) => setAnimDone(done), []);

  const applyText = useCallback(async (
    value: string,
    signal?: AbortSignal,
    onProgress?: (batchSize: number, progress: StreamProgress) => void,
  ): Promise<number> => {
    setWords([]);
    setAnimDone(false);
    return streamAnalyzeWords(value, (batch, progress) => {
      setWords((prev) => [...prev, ...batch]);
      onProgress?.(batch.length, progress);
    }, signal);
  }, []);

  /** Load A3's extracted article bodies and label them. */
  const loadArticles = useCallback(async (id: string, signal?: AbortSignal): Promise<boolean> => {
    let arts: Record<string, Article> = {};
    try {
      arts = await fetchArticles(id, signal);
    } catch { /* fall back to /articles.json */ }
    if (!Object.keys(arts).length) {
      try { arts = await fetchLatestArticles(signal); } catch { /* backend down */ }
    }
    const { text: body, included: picked } = articleTextFromArticles(arts, sentenceRef.current);
    if (!body || signal?.aborted) return false;
    setArticleCount(Object.keys(arts).length);
    setIncluded(picked);
    setText(body);
    setSource('articles');
    setBusy(true);
    setError(null);
    const head = `${picked.length} A3 articles, ${body.length.toLocaleString()} chars`;
    setStatus(`${head}, labelling…`);
    try {
      let labelled = 0;
      const total = await applyText(body, signal, (batchSize, p) => {
        labelled += batchSize;
        if (!signal?.aborted) {
          setStatus(`${head}, ${labelled.toLocaleString()} words labelled… (${p.processed}/${p.total} paragraphs)`);
        }
      });
      if (!signal?.aborted) setStatus(`${head}, ${total.toLocaleString()} words labelled`);
      return true;
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, [applyText]);

  useEffect(() => {
    const ac = new AbortController();
    const job = getJob();
    let unsub: (() => void) | undefined;
    let poll: number | undefined;

    void (async () => {
      await Promise.resolve(); // keep state updates async
      sentenceRef.current = lastSentence() ?? '';
      const id = job?.runId ?? (await resolveRunId(ac.signal));
      if (ac.signal.aborted) return;

      if (!id) {
        setError('No A3 extracted articles available yet — start a run first');
        setStatus('Waiting for A3 extracted articles');
        setBusy(false);
        return;
      }

      setRunId(id);
      try {
        const snap = await fetchRun(id, ac.signal);
        if (ac.signal.aborted) return;
        if (snap.sentence) sentenceRef.current = snap.sentence;
        setA5Output(snap.a5);
        lastNeutralRef.current = snap.a5?.neutral_text;
      } catch (err) {
        if (ac.signal.aborted) return;
        setError(message(err));
      }

      // Poll until A3 has written articles.json.
      let loaded = false, failed = false;
      for (let tries = 0; tries <= 30 && !ac.signal.aborted; tries++) {
        setStatus(`Loading A3 extracted article text… (run ${id})`);
        try {
          loaded = await loadArticles(id, ac.signal);
        } catch (err) {
          // A thrown error means labelling failed, so don't retry.
          failed = true;
          if (!ac.signal.aborted) setError(message(err));
        }
        if (loaded || failed || tries === 30) break;
        await new Promise((r) => { poll = window.setTimeout(r, 2000); });
      }
      if (ac.signal.aborted) return;
      if (!loaded && !failed) {
        setError('No A3 extracted articles available yet');
        setStatus('Waiting for A3 extracted articles');
      }
      setBusy(false);
    })();

    if (job) {
      unsub = job.subscribeRaw((ev: RunEvent) => {
        if (ev.type === 'articles_ready' && job.runId) {
          void loadArticles(job.runId).catch((err: unknown) => setError(message(err)));
        }
        const out = asA5Output(ev);
        if (!out || out.neutral_text === lastNeutralRef.current) return;
        lastNeutralRef.current = out.neutral_text;
        setA5Output(out);
        setRunId(job.runId);
        setStatus(`A5 output from run ${job.runId}`);
      });
    }

    return () => {
      ac.abort();
      if (poll) window.clearTimeout(poll);
      unsub?.();
    };
  }, [loadArticles]);

  async function analyze(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let labelled = 0;
      const total = await applyText(text, undefined, (batchSize, p) => {
        labelled += batchSize;
        setStatus(`${labelled.toLocaleString()} words labelled… (${p.processed}/${p.total} paragraphs)`);
      });
      setSource('custom');
      setA5Output(null);
      setStatus(`${total.toLocaleString()} words labelled`);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  const ready = words.length > 0 && !error;
  const neutralPct = words.length
    ? Math.round((words.filter((w) => w.l !== 'e').length / words.length) * 100)
    : 0;

  return (
    <main className={styles.workspace}>
      <header className={styles.topBar}>
        <div className={styles.left}>
          <span className={styles.stageLabel}>A5 <span>/</span> NEUTRALIZATION</span>
          <span className={styles.sourceBadge}>
            <i className={styles.statusDot} />
            {source === 'custom' ? 'CUSTOM TEXT' : runId ? `A3 ARTICLES · RUN ${runId}` : 'A3 ARTICLES'}
          </span>
        </div>
        <div className={styles.center}>
          <span className={`${styles.statusDot} ${ready ? styles.statusDotReady : ''}`} />
          <span className={styles.statusText}>
            {error ? 'BACKEND ERROR' : animDone ? 'DONE' : status}
          </span>
        </div>
        <div className={styles.navActions}>
          <button type="button" className={styles.navButton} onClick={() => router.push('/a4')}>← A4</button>
          <button
            type="button"
            className={styles.navButton}
            onClick={() => setReplayNonce((n) => n + 1)}
            disabled={!words.length}
          >
            Replay
          </button>
          <button type="button" className={styles.navButton} onClick={() => router.push('/a7')}>A7 →</button>
        </div>
      </header>

      <section className={styles.stageWrap}>
        <div className={styles.stage}>
          <Stage words={words} replayNonce={replayNonce} onDone={handleDone} />
          {!words.length && (
            <div className={styles.stagePlaceholder}>
              {error
                ? `Backend error: ${error}`
                : busy ? 'Loading labelled words…' : 'No words to label — enter text and click Analyze'}
            </div>
          )}
        </div>
      </section>

      <section className={styles.controls}>
        <form className={styles.controlForm} onSubmit={analyze}>
          <div className={styles.controlHeading}>
            <span>ARTICLE TEXT (A3 EXTRACTION)</span>
            <span className={styles.legend}>
              <i data-label="n" /> neutral {neutralPct}%
              <i data-label="e" /> emotional
            </span>
          </div>
          <div className={styles.inputRow}>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Full text of all A3-extracted articles appears here…"
              rows={3}
              aria-label="Article text"
              disabled={busy}
            />
            <button type="submit" className={styles.navButton} disabled={busy || !text.trim()}>
              {busy ? 'Analyzing…' : 'Analyze'}
            </button>
          </div>
          {included.length > 0 && (
            <div className={styles.articleList}>
              <span className={styles.outputLabel}>
                SOURCE ARTICLES ({included.length} of {articleCount} extracted)
              </span>
              {included.map((a) => (
                <a key={a.url} href={a.url} target="_blank" rel="noopener noreferrer">{a.title || a.url}</a>
              ))}
            </div>
          )}
          {error && <p role="alert" className={styles.errorText}>{error}</p>}
        </form>

        {a5Output && (
          <div className={styles.pipelineOutput}>
            <div>
              <span className={styles.outputLabel}>A5 NEUTRAL TEXT</span>
              <p>{a5Output.neutral_text || '—'}</p>
            </div>
            <div>
              <span className={styles.outputLabel}>REMOVED SPANS</span>
              <div className={styles.spans}>
                {a5Output.removed_spans?.length
                  ? a5Output.removed_spans.map((s, i) => <span key={`${s}-${i}`}>{s}</span>)
                  : <span>None detected</span>}
              </div>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}