import { useEffect, useMemo, useRef } from 'react';
import type { CapturedSample } from '../types.ts';

interface Props {
  samples: CapturedSample[];
  activeModelId: string | null;
  liveViewDirection: [number, number, number];
  theme?: 'light' | 'dark';
}

const BIN_COUNT = 36;
const FIBONACCI_BINS: [number, number, number][] = (() => {
  const bins: [number, number, number][] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < BIN_COUNT; i++) {
    const y = 1 - (2 * (i + 0.5)) / BIN_COUNT;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    bins.push([Math.cos(theta) * r, y, Math.sin(theta) * r]);
  }
  return bins;
})();

export function getRelevantPositiveSamples(
  samples: CapturedSample[],
  activeModelId: string | null,
): CapturedSample[] {
  const positives = samples.filter((s) => !s.isNegative);
  if (!activeModelId) return positives;
  const modelMatches = positives.filter((s) => s.modelId === activeModelId);
  return modelMatches.length > 0 ? modelMatches : positives;
}

export function computeSphereCoveragePct(
  samples: CapturedSample[],
  activeModelId: string | null,
): number {
  const relevant = getRelevantPositiveSamples(samples, activeModelId);
  if (relevant.length === 0) return 0;
  const cosThreshold = Math.cos((27 * Math.PI) / 180);
  let covered = 0;
  for (const [bx, by, bz] of FIBONACCI_BINS) {
    let hit = false;
    for (const s of relevant) {
      const [vx, vy, vz] = s.pose.viewDirectionBody;
      if (bx * vx + by * vy + bz * vz >= cosThreshold) {
        hit = true;
        break;
      }
    }
    if (hit) covered++;
  }
  return Math.round((covered / BIN_COUNT) * 100);
}

export default function CoverageSphere({
  samples,
  activeModelId,
  liveViewDirection,
  theme = 'light',
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const relevantSamples = useMemo(
    () => getRelevantPositiveSamples(samples, activeModelId),
    [samples, activeModelId],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = 256;
    const height = 124;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isLight = theme === 'light';

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const radius = 45;
    const centers = [
      { cx: 64, cy: 68, label: '+Z 半球' },
      { cx: 192, cy: 68, label: '-Z 半球' },
    ];

    for (const { cx, cy, label } of centers) {
      const grad = ctx.createRadialGradient(cx - 12, cy - 12, 4, cx, cy, radius);
      if (isLight) {
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(0.75, '#f1f5f9');
        grad.addColorStop(1, '#e2e8f0');
      } else {
        grad.addColorStop(0, 'rgba(42, 50, 66, 0.55)');
        grad.addColorStop(0.8, 'rgba(18, 21, 28, 0.85)');
        grad.addColorStop(1, 'rgba(11, 13, 18, 0.96)');
      }
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(226, 232, 240, 0.1)';
      ctx.lineWidth = 1;
      for (const ring of [0.5, 0.866]) {
        ctx.beginPath();
        ctx.arc(cx, cy, radius * ring, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(cx - radius, cy);
      ctx.lineTo(cx + radius, cy);
      ctx.moveTo(cx, cy - radius);
      ctx.lineTo(cx, cy + radius);
      ctx.stroke();

      ctx.strokeStyle = isLight ? 'rgba(29, 78, 216, 0.32)' : 'rgba(168, 199, 250, 0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = isLight ? '#6e6e73' : '#8b95a7';
      ctx.font =
        '500 10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro SC", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, cx, 13);
    }

    for (const s of relevantSamples) {
      const [vx, vy, vz] = s.pose.viewDirectionBody;
      const hemi = vz >= 0 ? centers[0] : centers[1];
      const px = hemi.cx + vx * radius * 0.96;
      const py = hemi.cy - vy * radius * 0.96;

      ctx.fillStyle = isLight ? 'rgba(21, 128, 61, 0.18)' : 'rgba(109, 213, 140, 0.22)';
      ctx.beginPath();
      ctx.arc(px, py, 3.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = isLight ? '#15803d' : '#6dd58c';
      ctx.beginPath();
      ctx.arc(px, py, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }

    const [lx, ly, lz] = liveViewDirection;
    const activeHemi = lz >= 0 ? centers[0] : centers[1];
    const lpx = activeHemi.cx + lx * radius * 0.96;
    const lpy = activeHemi.cy - ly * radius * 0.96;

    ctx.strokeStyle = isLight ? '#1d4ed8' : '#a8c7fa';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(lpx, lpy, 4.8, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = isLight ? '#1d4ed8' : '#f8fafc';
    ctx.beginPath();
    ctx.arc(lpx, lpy, 2, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }, [relevantSamples, liveViewDirection, theme]);

  return (
    <div className="coverage-inline">
      <canvas
        ref={canvasRef}
        className="coverage-canvas"
        style={{ width: '100%', height: 'auto', aspectRatio: '256 / 124' }}
      />
      <div className="coverage-legend">
        <span>
          <i className="dot dot-live" /> 当前视角
        </span>
        <span>
          <i className="dot dot-sample" /> 已采样本 ({relevantSamples.length})
        </span>
      </div>
    </div>
  );
}
