import { useEffect, useMemo, useRef } from 'react';
import type { CapturedSample, ConcreteBackdrop } from '../types.ts';
import type { DatasetSplitPlan } from '../core/exporter.ts';

interface Props {
  samples: CapturedSample[];
  splitPlan: DatasetSplitPlan;
  onGoCapture: () => void;
  onRunAutoSupplement: () => void;
  isBatchRunning: boolean;
  theme?: 'light' | 'dark';
}

const BACKDROP_NAMES: Record<ConcreteBackdrop, string> = {
  starfield: '深空星场',
  earth_limb: '大气边缘',
  earth_nadir: '低轨云海',
  black: '纯净深空',
};

export default function DatasetAnalyticsView({
  samples,
  splitPlan,
  onGoCapture,
  onRunAutoSupplement,
  isBatchRunning,
  theme = 'light',
}: Props) {
  const spatialCanvasRef = useRef<HTMLCanvasElement>(null);
  const scaleCanvasRef = useRef<HTMLCanvasElement>(null);

  const stats = useMemo(() => {
    if (samples.length === 0) return null;

    const grid4x4 = new Uint32Array(16);
    let cocoSmall = 0;
    let cocoMedium = 0;
    let cocoLarge = 0;

    let phaseFront = 0;
    let phaseSide = 0;
    let phaseBack = 0;

    const backdrops: Record<ConcreteBackdrop, number> = {
      starfield: 0,
      earth_limb: 0,
      earth_nadir: 0,
      black: 0,
    };

    let obbGainSum = 0;
    let fgSum = 0;
    let positiveCount = 0;
    let negativeCount = 0;
    let maxWH = 0.25;

    for (const s of samples) {
      backdrops[s.backdropUsed] = (backdrops[s.backdropUsed] ?? 0) + 1;

      const ph = s.pose.solarPhaseDeg;
      if (ph < 60) phaseFront++;
      else if (ph < 120) phaseSide++;
      else phaseBack++;

      if (s.isNegative) {
        negativeCount++;
        continue;
      }

      positiveCount++;
      const gx = Math.min(3, Math.max(0, Math.floor(s.bbox.cxNorm * 4)));
      const gy = Math.min(3, Math.max(0, Math.floor(s.bbox.cyNorm * 4)));
      grid4x4[gy * 4 + gx]++;

      const boxAreaPx = (s.bbox.xmax - s.bbox.xmin) * (s.bbox.ymax - s.bbox.ymin);
      if (boxAreaPx < 32 * 32) cocoSmall++;
      else if (boxAreaPx < 96 * 96) cocoMedium++;
      else cocoLarge++;

      maxWH = Math.max(maxWH, s.bbox.wNorm, s.bbox.hNorm);

      if (s.bbox.areaRatio > 1e-5) {
        obbGainSum += Math.max(0, 1 - s.obb.areaRatio / s.bbox.areaRatio);
      }
      fgSum += s.foregroundRatio;
    }

    const posDenom = Math.max(1, positiveCount);
    let occupiedCells = 0;
    for (let i = 0; i < 16; i++) {
      if (grid4x4[i] > 0) occupiedCells++;
    }
    const spatialScore = Math.min(100, Math.round((occupiedCells / 12) * 100));

    const nonEmptyScales = [cocoSmall > 0, cocoMedium > 0, cocoLarge > 0].filter(Boolean).length;
    const scaleScore = nonEmptyScales === 3 ? 100 : nonEmptyScales === 2 ? 78 : 45;

    const brightDistractorRatio =
      (backdrops.earth_limb + backdrops.earth_nadir) / samples.length;
    const domainScore = Math.min(
      100,
      Math.round(
        (brightDistractorRatio >= 0.2 ? 55 : brightDistractorRatio * 275) +
          (phaseBack / samples.length >= 0.12 ? 45 : (phaseBack / samples.length) * 350),
      ),
    );

    const volumeScore = Math.min(100, Math.round((samples.length / 26) * 100));
    const healthScore = Math.round(
      spatialScore * 0.3 + scaleScore * 0.25 + domainScore * 0.25 + volumeScore * 0.2,
    );

    const hints: string[] = [];
    if (positiveCount > 0 && occupiedCells < 8) {
      hints.push('定姿基准下目标居中；若训泛化检测可调高偏心幅度');
    }
    if (backdrops.earth_limb + backdrops.earth_nadir === 0) {
      hints.push('当前为深空黑场；复杂场景可开启四域混合背景');
    }
    if (phaseBack === 0) {
      hints.push('缺少 >120° 逆光阴影样本');
    }
    if (positiveCount > 0 && cocoSmall === 0 && cocoMedium === 0) {
      hints.push('建议拉大远距采样上限');
    }

    return {
      healthScore,
      positiveCount,
      negativeCount,
      maxWH,
      occupiedCells,
      grid4x4,
      cocoSmall,
      cocoMedium,
      cocoLarge,
      phaseFront,
      phaseSide,
      phaseBack,
      backdrops,
      avgObbGainPct: Number(((obbGainSum / posDenom) * 100).toFixed(1)),
      avgForegroundPct: Number(((fgSum / posDenom) * 100).toFixed(2)),
      summaryHint: hints.length > 0 ? hints.join(' · ') : '空间、尺度与背景域分布均衡',
    };
  }, [samples]);

  // Spatial 4x4 Heatmap
  useEffect(() => {
    const canvas = spatialCanvasRef.current;
    if (!canvas || !stats) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = 216;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isLight = theme === 'light';

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = isLight ? '#f8fafc' : '#0b0d12';
    ctx.fillRect(0, 0, size, size);

    const maxCell = Math.max(1, ...stats.grid4x4);
    const cellPx = size / 4;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const count = stats.grid4x4[gy * 4 + gx];
        if (count > 0) {
          const alpha = 0.08 + (count / maxCell) * 0.28;
          ctx.fillStyle = isLight
            ? `rgba(29, 78, 216, ${alpha.toFixed(3)})`
            : `rgba(168, 199, 250, ${alpha.toFixed(3)})`;
          ctx.fillRect(gx * cellPx, gy * cellPx, cellPx, cellPx);
        }
        ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(226, 232, 240, 0.08)';
        ctx.strokeRect(gx * cellPx, gy * cellPx, cellPx, cellPx);
      }
    }

    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.22)' : 'rgba(226, 232, 240, 0.18)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(size / 2, 0);
    ctx.lineTo(size / 2, size);
    ctx.moveTo(0, size / 2);
    ctx.lineTo(size, size / 2);
    ctx.stroke();
    ctx.setLineDash([]);

    const positives = samples.filter((s) => !s.isNegative);
    ctx.strokeStyle = isLight ? 'rgba(29, 78, 216, 0.18)' : 'rgba(168, 199, 250, 0.14)';
    ctx.lineWidth = 1;
    for (const s of positives.slice(0, 140)) {
      const w = s.bbox.wNorm * size;
      const h = s.bbox.hNorm * size;
      ctx.strokeRect(s.bbox.cxNorm * size - w / 2, s.bbox.cyNorm * size - h / 2, w, h);
    }

    for (const s of positives) {
      ctx.fillStyle = isLight ? '#15803d' : '#6dd58c';
      ctx.beginPath();
      ctx.arc(s.bbox.cxNorm * size, s.bbox.cyNorm * size, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }, [samples, stats, theme]);

  // Scale Scatter Plot
  useEffect(() => {
    const canvas = scaleCanvasRef.current;
    if (!canvas || !stats) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = 196;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isLight = theme === 'light';

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = isLight ? '#f8fafc' : '#0b0d12';
    ctx.fillRect(0, 0, size, size);

    const padL = 24;
    const padT = 10;
    const plot = size - padL - 12;

    const axisMax = Math.min(1.0, Math.max(0.3, Math.ceil(stats.maxWH * 1.15 * 20) / 20));
    const sampleRes = samples[0]?.resolution ?? 1024;
    const smallThresh = 32 / sampleRes;
    const medThresh = 96 / sampleRes;

    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(226, 232, 240, 0.14)';
    ctx.strokeRect(padL, padT, plot, plot);

    for (const [thresh, color] of [
      [smallThresh, isLight ? 'rgba(29, 78, 216, 0.28)' : 'rgba(168, 199, 250, 0.22)'],
      [medThresh, isLight ? 'rgba(21, 128, 61, 0.28)' : 'rgba(109, 213, 140, 0.22)'],
    ] as const) {
      if (thresh < axisMax) {
        const boxPx = (thresh / axisMax) * plot;
        ctx.strokeStyle = color;
        ctx.setLineDash([2, 3]);
        ctx.strokeRect(padL, padT + plot - boxPx, boxPx, boxPx);
      }
    }

    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(226, 232, 240, 0.14)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, padT + plot);
    ctx.lineTo(padL + plot, padT);
    ctx.stroke();
    ctx.setLineDash([]);

    for (const s of samples) {
      if (s.isNegative) continue;
      const x = padL + Math.min(1, s.bbox.wNorm / axisMax) * plot;
      const y = padT + plot - Math.min(1, s.bbox.hNorm / axisMax) * plot;
      ctx.fillStyle = isLight ? 'rgba(29, 78, 216, 0.85)' : 'rgba(168, 199, 250, 0.85)';
      ctx.beginPath();
      ctx.arc(x, y, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = isLight ? '#6e6e73' : '#737d90';
    ctx.font = '10px "SF Mono", ui-monospace, "JetBrains Mono", "Cascadia Code", monospace';
    ctx.fillText('0', padL - 2, padT + plot + 12);
    ctx.fillText(axisMax.toFixed(2), padL + plot - 22, padT + plot + 12);
    ctx.fillText('w →', padL + plot * 0.44, padT + plot + 12);

    ctx.restore();
  }, [samples, stats, theme]);

  if (!stats) {
    return (
      <div className="gallery-empty">
        <h3>暂无样本数据</h3>
        <div className="empty-actions">
          <button type="button" className="btn-secondary-pill" onClick={onGoCapture}>
            返回取景
          </button>
          <button
            type="button"
            className="btn-primary-pill"
            disabled={isBatchRunning}
            onClick={onRunAutoSupplement}
          >
            生成均衡示范集
          </button>
        </div>
      </div>
    );
  }

  const total = samples.length;
  const posDenom = Math.max(1, stats.positiveCount);
  const isLight = theme === 'light';
  const barAccent = isLight ? '#1d4ed8' : '#a8c7fa';
  const barSuccess = isLight ? '#15803d' : '#6dd58c';
  const barWarn = isLight ? '#b45309' : '#fcc934';

  return (
    <div className="analytics-workspace">
      <div className="analytics-banner">
        <div className="health-score-badge">
          <strong className="mono">{stats.healthScore}</strong>
          <span>均衡分</span>
        </div>

        <div className="health-diagnostics">
          <div className="health-kpi-row">
            <span className="kpi-chip">
              网格覆盖 <strong className="mono">{stats.occupiedCells}/16</strong>
            </span>
            <span className="kpi-chip">
              OBB 增益 <strong className="mono">+{stats.avgObbGainPct}%</strong>
            </span>
            <span className="kpi-chip">
              负样本 <strong className="mono">{stats.negativeCount}</strong>
            </span>
            <span className="kpi-chip">
              前景占比 <strong className="mono">{stats.avgForegroundPct}%</strong>
            </span>
          </div>
          <p className="health-summary-line">{stats.summaryHint}</p>
        </div>

        <div className="analytics-banner-actions">
          <button
            type="button"
            className="btn-primary-sm"
            disabled={isBatchRunning}
            onClick={onRunAutoSupplement}
          >
            补充均衡样本
          </button>
        </div>
      </div>

      <div className="analytics-grid">
        <div className="analytics-card">
          <h4>空间位置分布 (4×4)</h4>
          <div className="canvas-center-wrap">
            <canvas
              ref={spatialCanvasRef}
              className="analytics-canvas"
              style={{ width: '216px', height: '216px', borderRadius: '8px' }}
            />
          </div>
        </div>

        <div className="analytics-card">
          <h4>目标尺度分层 (COCO)</h4>
          <div className="scale-split-row">
            <canvas
              ref={scaleCanvasRef}
              className="analytics-canvas"
              style={{ width: '176px', height: '176px', borderRadius: '8px' }}
            />
            <div className="bar-metrics-col">
              {[
                { label: 'Small (<32²)', count: stats.cocoSmall, color: barAccent },
                { label: 'Medium (32²–96²)', count: stats.cocoMedium, color: barSuccess },
                { label: 'Large (>96²)', count: stats.cocoLarge, color: barWarn },
              ].map((item) => {
                const pct = Math.round((item.count / posDenom) * 100);
                return (
                  <div key={item.label} className="metric-bar-item">
                    <div className="metric-bar-head">
                      <span>{item.label}</span>
                      <strong className="mono">
                        {item.count} ({pct}%)
                      </strong>
                    </div>
                    <div className="metric-bar-bg">
                      <div
                        className="metric-bar-fill"
                        style={{ width: `${pct}%`, background: item.color }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="analytics-card">
          <h4>背景域与太阳相角</h4>
          <div className="bar-metrics-col">
            {(Object.keys(BACKDROP_NAMES) as ConcreteBackdrop[]).map((k) => {
              const cnt = stats.backdrops[k] ?? 0;
              const pct = Math.round((cnt / total) * 100);
              return (
                <div key={k} className="metric-bar-item">
                  <div className="metric-bar-head">
                    <span>{BACKDROP_NAMES[k]}</span>
                    <strong className="mono">
                      {cnt} ({pct}%)
                    </strong>
                  </div>
                  <div className="metric-bar-bg">
                    <div
                      className="metric-bar-fill"
                      style={{ width: `${pct}%`, background: barAccent }}
                    />
                  </div>
                </div>
              );
            })}

            <div className="phase-pills-row">
              <span className="kpi-chip">顺光 {stats.phaseFront}</span>
              <span className="kpi-chip">侧光 {stats.phaseSide}</span>
              <span className="kpi-chip">逆光 {stats.phaseBack}</span>
            </div>
          </div>
        </div>

        <div className="analytics-card">
          <h4>类别与 Train / Val 切分 ({splitPlan.classes.length} 类)</h4>
          <div className="class-table-wrap">
            <table className="class-stat-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>目标型号</th>
                  <th>Train</th>
                  <th>Val</th>
                  <th>合计</th>
                </tr>
              </thead>
              <tbody>
                {splitPlan.classes.map((c) => {
                  const tr = splitPlan.trainSamples.filter((s) => s.modelId === c.modelId).length;
                  const va = splitPlan.valSamples.filter((s) => s.modelId === c.modelId).length;
                  return (
                    <tr key={c.modelId}>
                      <td className="mono">{c.id}</td>
                      <td>{c.name}</td>
                      <td className="mono">{tr}</td>
                      <td className="mono">{va}</td>
                      <td className="mono">
                        <strong>{tr + va}</strong>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
