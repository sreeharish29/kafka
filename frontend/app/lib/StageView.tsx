'use client';

import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import { API, getJob, type RunEvent } from './verifyClient';
import type { Bar } from './StageScene';

const StageScene = dynamic(() => import('./StageScene'), { ssr: false });

export type Out = Record<string, any>;

/** Latest output per node, from the active job or else the backend's latest run. */
function useOutputs() {
  const [outputs, setOutputs] = useState<Record<string, Out>>({});
  const [status, setStatus] = useState('Loading run…');
  useEffect(() => {
    const ac = new AbortController();
    const take = (ev: RunEvent) => {
      if (ev.type !== 'node_output') return;
      const id = String(ev.node).toLowerCase().match(/b\d+$/)?.[0];
      if (id) setOutputs((o) => ({ ...o, [id]: (ev.output ?? {}) as Out }));
    };
    const job = getJob();
    if (job) {
      setStatus('Following the active run');
      const off = job.subscribeRaw(take);
      return () => off();
    }
    (async () => {
      const opts = { cache: 'no-store' as const, signal: ac.signal };
      const latest = await (await fetch(`${API}/runs/latest`, opts)).json();
      if (!latest.run_id) return setStatus('No runs yet. Start a verification first.');
      const run = await (await fetch(`${API}/runs/${encodeURIComponent(latest.run_id)}`, opts)).json();
      (run.events ?? []).forEach(take);
      setStatus(`Run ${latest.run_id}`);
    })().catch((e) => { if (e.name !== 'AbortError') setStatus(`Can't reach the backend at ${API}`); });
    return () => ac.abort();
  }, []);
  return { outputs, status };
}

export default function StageView({ title, steps, bars }: {
  title: string;
  steps: { id: string; label: string }[];
  bars: (result: Out | undefined) => Bar[];
}) {
  const { outputs, status } = useOutputs();
  const [selected, setSelected] = useState(steps[0].id);
  const result: Out | undefined = [...steps].reverse().map((s) => outputs[s.id]?.result).find(Boolean);
  const current = outputs[selected];
  const queries = current?.queries ?? current?.result?.queries;
  const evidence: Out[] = current?.evidence ?? current?.result?.evidence ?? [];
  const tokens: Out[] = current?.result?.trigger_tokens ?? [];

  return (
    <main style={{ minHeight: '100vh', background: '#141a33', color: '#e8ecff', padding: 24, fontFamily: 'system-ui, sans-serif' }}>
      <h1 style={{ margin: 0 }}>{title}</h1>
      <p style={{ opacity: 0.7 }}>{status}</p>

      <div style={{ height: 460 }}>
        <StageScene
          nodes={steps.map((s) => ({ ...s, done: !!outputs[s.id] }))}
          bars={bars(result)}
          selected={selected}
          onPick={setSelected}
        />
      </div>

      <nav style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {steps.map((s) => (
          <button key={s.id} onClick={() => setSelected(s.id)} aria-pressed={selected === s.id}
            style={{ padding: '8px 14px', cursor: 'pointer', borderRadius: 6, border: '1px solid #7c9cff',
              background: selected === s.id ? '#7c9cff' : 'transparent', color: selected === s.id ? '#141a33' : '#e8ecff' }}>
            {s.label}
          </button>
        ))}
      </nav>

      {result && (
        <section>
          <h2>{result.verdict} ({Math.round((result.confidence ?? 0) * 100)}%)</h2>
          <p>{result.claim_text}</p>
          <p style={{ opacity: 0.8 }}>{result.rationale}</p>
          {result.claimed_value && <p>Claimed {result.claimed_value}, evidence says {result.evidence_value ?? 'nothing clear'}</p>}
          {result.specificity_score != null && <p>Specificity: {JSON.stringify(result.specificity_score)}</p>}
        </section>
      )}

      {!current && <p>No output from this step yet.</p>}
      {queries && (
        <ul>{Object.entries(queries).map(([k, v]) => <li key={k}><b>{k}:</b> {String(v)}</li>)}</ul>
      )}
      {tokens.length > 0 && (
        <p>{tokens.map((t, i) => (
          <mark key={i} style={{ marginRight: 8, padding: '2px 6px', background: `rgba(255,209,102,${0.3 + 0.7 * Math.min(1, t.score)})` }}>
            {t.token} ({t.side})
          </mark>
        ))}</p>
      )}
      {evidence.map((e, i) => (
        <article key={i} style={{ borderTop: '1px solid #3a4266', padding: '10px 0', maxWidth: '75ch' }}>
          <b>{e.source ?? `Chunk ${i + 1}`}</b> {e.nli_label}
          <div style={{ opacity: 0.8 }}>{String(e.text ?? '').slice(0, 300)}</div>
        </article>
      ))}
    </main>
  );
}
