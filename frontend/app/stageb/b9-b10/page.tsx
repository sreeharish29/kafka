'use client';

import StageView, { type Out } from '../../lib/StageView';

const STEPS = [
  { id: 'b9', label: 'B9 retrieval' },
  { id: 'b10', label: 'B10 stance and verdict' },
];

const bars = (r: Out | undefined) => {
  const d = r?.stance_distribution ?? {};
  return [
    { label: 'Supporting', value: d.supporting ?? 0, color: '#4ade80' },
    { label: 'Neutral', value: d.neutral ?? 0, color: '#aab2d5' },
    { label: 'Opposing', value: d.opposing ?? 0, color: '#fb7185' },
  ];
};

export default function Page() {
  return <StageView title="Checking the influence claim" steps={STEPS} bars={bars} />;
}
