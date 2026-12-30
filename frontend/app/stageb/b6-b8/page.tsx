'use client';

import StageView, { type Out } from '../../lib/StageView';

const STEPS = [
  { id: 'b6', label: 'B6 retrieval' },
  { id: 'b7', label: 'B7 NLI and numbers' },
  { id: 'b8', label: 'B8 trigger words' },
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
  return <StageView title="Checking the reduction claim" steps={STEPS} bars={bars} />;
}
