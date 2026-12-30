'use client';

import { useMemo, useRef } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import * as THREE from 'three';

export type Node3 = { id: string; label: string; done: boolean };
export type Bar = { label: string; value: number; color: string };

function Label({ text, y }: { text: string; y: number }) {
  const map = useMemo(() => {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 96;
    const g = c.getContext('2d')!;
    g.fillStyle = '#e8ecff';
    g.font = '600 40px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, 256, 48, 500);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }, [text]);
  return (
    <sprite position={[0, y, 0]} scale={[2.6, 0.49, 1]}>
      <spriteMaterial map={map} transparent />
    </sprite>
  );
}

function Step({ node, x, active, onPick }: { node: Node3; x: number; active: boolean; onPick: () => void }) {
  const ref = useRef<THREE.Mesh>(null);
  useFrame((_, d) => { if (ref.current && active) ref.current.rotation.y += d; });
  return (
    <group position={[x, 1.6, 0]}>
      <mesh ref={ref} onClick={onPick} scale={active ? 1.2 : 1}>
        <octahedronGeometry args={[0.55]} />
        <meshStandardMaterial color={node.done ? '#7c9cff' : '#3a4266'} flatShading />
      </mesh>
      <Label text={node.label} y={1} />
    </group>
  );
}

function Flow({ from, to, live }: { from: number; to: number; live: boolean }) {
  const ref = useRef<THREE.Mesh>(null);
  useFrame(({ clock }) => {
    if (ref.current) ref.current.position.x = from + (to - from) * ((clock.elapsedTime * 0.6) % 1);
  });
  return (
    <group>
      <mesh position={[(from + to) / 2, 1.6, 0]}>
        <boxGeometry args={[to - from - 1.4, 0.03, 0.03]} />
        <meshBasicMaterial color="#3a4266" />
      </mesh>
      {live && (
        <mesh ref={ref} position={[from, 1.6, 0]}>
          <sphereGeometry args={[0.1]} />
          <meshBasicMaterial color="#ffd166" />
        </mesh>
      )}
    </group>
  );
}

export default function StageScene({ nodes, bars, selected, onPick }: {
  nodes: Node3[]; bars: Bar[]; selected: string; onPick: (id: string) => void;
}) {
  const x = (i: number, n: number) => (i - (n - 1) / 2) * 3.2;
  const max = Math.max(1, ...bars.map((b) => b.value));
  return (
    <Canvas camera={{ position: [0, 0.8, 10], fov: 48 }} dpr={[1, 2]}>
      <ambientLight intensity={0.7} />
      <directionalLight position={[4, 6, 8]} intensity={1.8} />
      {nodes.map((n, i) => (
        <Step key={n.id} node={n} x={x(i, nodes.length)} active={selected === n.id} onPick={() => onPick(n.id)} />
      ))}
      {nodes.slice(1).map((n, i) => (
        <Flow key={n.id} from={x(i, nodes.length)} to={x(i + 1, nodes.length)} live={nodes[i].done} />
      ))}
      {bars.map((b, i) => {
        const h = Math.max(0.05, (b.value / max) * 1.8);
        return (
          <group key={b.label} position={[x(i, bars.length) * 0.8, -2.2, 0]}>
            <mesh position={[0, h / 2, 0]} rotation={[0, 0.5, 0]}>
              <boxGeometry args={[0.8, h, 0.8]} />
              <meshStandardMaterial color={b.color} />
            </mesh>
            <Label text={`${b.label}: ${b.value}`} y={-0.4} />
          </group>
        );
      })}
    </Canvas>
  );
}
