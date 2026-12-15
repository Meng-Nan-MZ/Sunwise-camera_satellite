import { useCallback, useEffect, useRef, useState } from 'react';
import type { CapturedSample } from '../types.ts';
import { serializeYoloPoseKeypoints } from '../core/exporter.ts';
import { buildPoseJsonRecord } from '../core/poseTruth.ts';
import { OBB_EDGES } from './OpticalViewfinder.tsx';
import { KEYPOINT_DESCRIPTION, KEYPOINT_LEGEND } from './keypointLegend.ts';

interface Props {
  sample: CapturedSample | null;
  classId: number;
  onClose: () => void;
  deleteDisabled: boolean;
  onDelete: (id: string) => void;
  onNavigate: (delta: -1 | 1) => void;
}

const BACKDROP_LABELS: Record<CapturedSample['backdropUsed'], string> = {
  starfield: '深空星场',
  earth_limb: '大气边缘',
  earth_nadir: '低轨云海',
  black: '纯净深空',
};

const NOISE_LABELS: Record<CapturedSample['noisePreset'], string> = {
  none: '无噪',
  low: '轻度噪声',
  medium: '中度噪声',
  high: '强噪',
};

function isPointOutsideDialog(dialog: HTMLDialogElement, clientX: number, clientY: number): boolean {
  const rect = dialog.getBoundingClientRect();
  return (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  );
}

export default function DatasetInspectorModal({
  sample,
  classId,
  onClose,
  deleteDisabled,
  onDelete,
  onNavigate,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressedOutsideRef = useRef(false);
  const [viewLayer, setViewLayer] = useState<
    'annotated' | 'seg_poly' | 'clean' | 'noisy' | 'mask'
  >('annotated');
  const [labelTab, setLabelTab] = useState<
    'detect' | 'pose_json' | 'obb' | 'seg' | 'pose'
  >('detect');
  const [copied, setCopied] = useState(false);

  const requestClose = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    } else {
      onClose();
    }
  }, [onClose]);

  // Synchronize native top-layer <dialog>.showModal() / .close() with React state
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (sample && !dialog.open) {
      dialog.showModal();
    } else if (!sample && dialog.open) {
      dialog.close();
    }
  }, [sample]);

  // Arrow navigation (Escape, focus trap, and focus restoration are handled natively by <dialog>)
  useEffect(() => {
    if (!sample) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        onNavigate(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        onNavigate(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sample, onNavigate]);

  useEffect(() => {
    if (!sample) return;
    if (viewLayer === 'mask' && !sample.maskUrl) {
      setViewLayer('annotated');
    } else if (viewLayer === 'noisy' && !sample.noisyUrl) {
      setViewLayer('annotated');
    }
  }, [sample, viewLayer]);

  // Progressive-enhancement light-dismiss fallback (`dialog` & `light-dismiss-a-dialog` guides):
  // Require BOTH press and release outside the dialog rect so a text-selection drag onto backdrop never dismisses.
  const handleBackdropPointerDown = (e: React.PointerEvent<HTMLDialogElement>) => {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const dialog = dialogRef.current;
    if (!dialog || e.target !== dialog) {
      pressedOutsideRef.current = false;
      return;
    }
    pressedOutsideRef.current = isPointOutsideDialog(dialog, e.clientX, e.clientY);
  };

  const handleBackdropPointerUp = (e: React.PointerEvent<HTMLDialogElement>) => {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const dialog = dialogRef.current;
    const wasPressedOutside = pressedOutsideRef.current;
    pressedOutsideRef.current = false;
    if (!wasPressedOutside || !dialog || e.target !== dialog) return;
    if (isPointOutsideDialog(dialog, e.clientX, e.clientY)) {
      dialog.close();
    }
  };

  const res = sample?.resolution ?? 1024;
  const isNeg = Boolean(sample?.isNegative);

  const yoloDetLine =
    !sample || isNeg
      ? ''
      : `${classId} ${sample.bbox.cxNorm.toFixed(6)} ${sample.bbox.cyNorm.toFixed(6)} ${sample.bbox.wNorm.toFixed(6)} ${sample.bbox.hNorm.toFixed(6)}`;
  const yoloObbLine =
    !sample || isNeg
      ? ''
      : `${classId} ${sample.obb.cornersNorm.map((v) => v.toFixed(6)).join(' ')}`;
  const yoloSegLine =
    !sample || isNeg
      ? ''
      : `${classId} ${sample.segmentationNorm.map((v) => v.toFixed(6)).join(' ')}`;
  const yoloPoseLine =
    !sample || isNeg
      ? ''
      : `${yoloDetLine} ${serializeYoloPoseKeypoints(sample)}`;
  const poseJsonText = sample
    ? JSON.stringify(buildPoseJsonRecord(sample.pose, sample), null, 2)
    : '';

  const activeLabelText =
    labelTab === 'pose_json'
      ? poseJsonText
      : labelTab === 'detect'
        ? yoloDetLine
        : labelTab === 'obb'
          ? yoloObbLine
          : labelTab === 'seg'
            ? yoloSegLine
            : yoloPoseLine;

  const copyLabel = () => {
    navigator.clipboard?.writeText(activeLabelText);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const segPointsAttr = (() => {
    if (!sample) return '';
    const pairs: string[] = [];
    for (let i = 0; i < sample.segmentationNorm.length; i += 2) {
      pairs.push(
        `${(sample.segmentationNorm[i] * res).toFixed(1)},${(sample.segmentationNorm[i + 1] * res).toFixed(1)}`,
      );
    }
    return pairs.join(' ');
  })();

  const obbTightnessGain =
    sample && sample.bbox.areaRatio > 1e-5
      ? Math.max(0, (1 - sample.obb.areaRatio / sample.bbox.areaRatio) * 100)
      : 0;

  const activeImgSrc = !sample
    ? ''
    : viewLayer === 'mask' && sample.maskUrl
      ? sample.maskUrl
      : viewLayer === 'clean'
        ? sample.cleanUrl
        : viewLayer === 'noisy' && sample.noisyUrl
          ? sample.noisyUrl
          : sample.imageUrl;

  return (
    <dialog
      ref={dialogRef}
      className="inspector-dialog"
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="inspector-dialog-title"
      onClose={onClose}
      onPointerDown={handleBackdropPointerDown}
      onPointerUp={handleBackdropPointerUp}
    >
      {sample && (
        <div className="inspector-modal-surface">
          <div className="inspector-header">
            <div>
              <h2 id="inspector-dialog-title">
                #{String(sample.index).padStart(4, '0')} · {sample.modelName}
              </h2>
              <span className="inspector-sub">
                {sample.resolution}px · {sample.colorMode === 'mono' ? '灰度' : 'RGB'} ·{' '}
                {BACKDROP_LABELS[sample.backdropUsed]} · {NOISE_LABELS[sample.noisePreset]}
              </span>
            </div>
            <div className="inspector-header-actions">
              <button
                type="button"
                className="btn-ghost-sm"
                onClick={() => onNavigate(-1)}
                title="上一张 (←)"
              >
                ←
              </button>
              <button
                type="button"
                className="btn-ghost-sm"
                onClick={() => onNavigate(1)}
                title="下一张 (→)"
              >
                →
              </button>
              <button
                type="button"
                className="btn-danger-ghost"
                disabled={deleteDisabled}
                onClick={() => {
                  onDelete(sample.id);
                  requestClose();
                }}
              >
                删除
              </button>
              <button
                type="button"
                className="btn-icon-ghost"
                onClick={requestClose}
                aria-label="关闭检视窗口"
              >
                ✕
              </button>
            </div>
          </div>

          <div className="inspector-body">
            <div className="inspector-preview-col">
              <div className="inspector-image-wrap">
                <img src={activeImgSrc} alt={sample.modelName} />
                {!isNeg && (viewLayer === 'annotated' || viewLayer === 'seg_poly') && (
                  <svg
                    className="sensor-hud-svg"
                    viewBox={`0 0 ${res} ${res}`}
                    preserveAspectRatio="none"
                  >
                    {viewLayer === 'seg_poly' && segPointsAttr && (
                      <polygon points={segPointsAttr} className="seg-poly-overlay" />
                    )}

                    {viewLayer === 'annotated' && (
                      <>
                        {sample.keypoints.length === 9 && (
                          <g className="hud-obb">
                            {OBB_EDGES.map(([a, b], idx) => (
                              <line
                                key={idx}
                                x1={sample.keypoints[a].u}
                                y1={sample.keypoints[a].v}
                                x2={sample.keypoints[b].u}
                                y2={sample.keypoints[b].v}
                                className="obb-edge"
                              />
                            ))}
                            {sample.keypoints.map((kp, idx) => (
                              <circle
                                key={kp.name}
                                cx={kp.u}
                                cy={kp.v}
                                r={idx === 0 ? 4.5 : 3}
                                className={idx === 0 ? 'obb-centroid' : 'obb-corner'}
                              />
                            ))}
                          </g>
                        )}
                        <polygon
                          points={sample.obb.corners.map(([x, y]) => `${x},${y}`).join(' ')}
                          className="rot-obb-poly"
                        />
                        <rect
                          x={sample.bbox.xmin}
                          y={sample.bbox.ymin}
                          width={sample.bbox.xmax - sample.bbox.xmin}
                          height={sample.bbox.ymax - sample.bbox.ymin}
                          className="bbox-rect"
                        />
                      </>
                    )}
                  </svg>
                )}
              </div>

              <div className="seg-group full-seg">
                <button
                  type="button"
                  className={`seg-btn ${viewLayer === 'annotated' ? 'active' : ''}`}
                  onClick={() => setViewLayer('annotated')}
                >
                  标注叠加
                </button>
                <button
                  type="button"
                  className={`seg-btn ${viewLayer === 'seg_poly' ? 'active' : ''}`}
                  onClick={() => setViewLayer('seg_poly')}
                >
                  分割轮廓
                </button>
                <button
                  type="button"
                  className={`seg-btn ${viewLayer === 'clean' ? 'active' : ''}`}
                  onClick={() => setViewLayer('clean')}
                >
                  干净原图
                </button>
                {sample.noisyUrl && (
                  <button
                    type="button"
                    className={`seg-btn ${viewLayer === 'noisy' ? 'active' : ''}`}
                    onClick={() => setViewLayer('noisy')}
                  >
                    带噪图
                  </button>
                )}
                {sample.maskUrl && (
                  <button
                    type="button"
                    className={`seg-btn ${viewLayer === 'mask' ? 'active' : ''}`}
                    onClick={() => setViewLayer('mask')}
                  >
                    掩码
                  </button>
                )}
              </div>
            </div>

            <div className="inspector-meta-col">
              <div className="meta-section">
                <div className="meta-title-row">
                  <div className="seg-group">
                    {(
                      [
                        ['detect', 'YOLO 框'],
                        ['pose_json', 'Pose JSON'],
                        ['obb', 'OBB'],
                        ['seg', 'Seg'],
                        ['pose', '9点'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={`seg-btn ${labelTab === key ? 'active' : ''}`}
                        onClick={() => setLabelTab(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button type="button" className="btn-ghost-sm" onClick={copyLabel}>
                    {copied ? '已复制' : '复制'}
                  </button>
                </div>
                {labelTab === 'pose' && (
                  <div className="keypoint-guide">
                    {KEYPOINT_DESCRIPTION}
                    <div>方向按模型局部坐标命名，图例顺序与标注一致。</div>
                    <ol>
                      {KEYPOINT_LEGEND.map(({ name, label }) => (
                        <li key={name}><span className="mono">{name}</span> {label}</li>
                      ))}
                    </ol>
                  </div>
                )}
                {labelTab === 'pose_json' ? (
                  <pre
                    key="pose_json"
                    className="code-block mono"
                    style={{ maxHeight: '154px', overflowY: 'auto', whiteSpace: 'pre' }}
                  >
                    {poseJsonText}
                  </pre>
                ) : (
                  <code
                    key={labelTab}
                    className="code-block mono"
                    style={{ maxHeight: '76px', overflowY: 'auto' }}
                  >
                    {isNeg ? '# 空标签文件 (纯背景负样本)' : activeLabelText}
                  </code>
                )}
              </div>

              <div className="meta-section">
                <div className="meta-kv-grid">
                  <div>
                    <label>水平框 XYXY</label>
                    <strong className="mono">
                      [{Math.round(sample.bbox.xmin)}, {Math.round(sample.bbox.ymin)},{' '}
                      {Math.round(sample.bbox.xmax)}, {Math.round(sample.bbox.ymax)}]
                    </strong>
                  </div>
                  <div>
                    <label>旋转框 / 紧致增益</label>
                    <strong className="mono">
                      {sample.obb.angleDeg.toFixed(1)}° · +{obbTightnessGain.toFixed(1)}%
                    </strong>
                  </div>
                  <div>
                    <label>距离 / 视场角</label>
                    <strong className="mono">
                      {sample.pose.distanceKm} km · {sample.pose.fovDeg.toFixed(2)}°
                    </strong>
                  </div>
                  <div>
                    <label>前景占比 / 太阳相角</label>
                    <strong className="mono">
                      {(sample.foregroundRatio * 100).toFixed(2)}% · {sample.pose.solarPhaseDeg}°
                    </strong>
                  </div>
                </div>
              </div>

              <details className="mwg-accordion" open>
                <summary>
                  <span>左手系四元数与 6 球面角真值</span>
                  <span className="summary-meta mono">W, X, Y, Z</span>
                </summary>
                <div className="accordion-body">
                  <div className="meta-kv-grid">
                    <div>
                      <label>SatQuat (W, X, Y, Z)</label>
                      <strong className="mono">
                        [{sample.pose.satQuatWXYZ.W}, {sample.pose.satQuatWXYZ.X},{' '}
                        {sample.pose.satQuatWXYZ.Y}, {sample.pose.satQuatWXYZ.Z}]
                      </strong>
                    </div>
                    <div>
                      <label>CamQuat (W, X, Y, Z)</label>
                      <strong className="mono">
                        [{sample.pose.camQuatWXYZ.W}, {sample.pose.camQuatWXYZ.X},{' '}
                        {sample.pose.camQuatWXYZ.Y}, {sample.pose.camQuatWXYZ.Z}]
                      </strong>
                    </div>
                    <div>
                      <label>投影角 αx,y,z (°)</label>
                      <strong className="mono">
                        [{sample.pose.sixAngles.alphaDeg.map((n) => n.toFixed(1)).join(', ')}]
                      </strong>
                    </div>
                    <div>
                      <label>极角 βx,y,z (°)</label>
                      <strong className="mono">
                        [{sample.pose.sixAngles.betaDeg.map((n) => n.toFixed(1)).join(', ')}]
                      </strong>
                    </div>
                    <div>
                      <label>相机系平移 r_cam (m)</label>
                      <strong className="mono">
                        [{sample.pose.translationCamM.map((n) => n.toFixed(1)).join(', ')}]
                      </strong>
                    </div>
                    <div>
                      <label>焦距 fx = fy (px)</label>
                      <strong className="mono">
                        {sample.pose.cameraIntrinsicsK[0][0].toFixed(1)} (
                        {sample.pose.opticsMode === 'physical_fixed' ? '固定镜头' : '自适应'})
                      </strong>
                    </div>
                  </div>
                </div>
              </details>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}
