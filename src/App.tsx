import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import type {
  BackdropMode,
  BatchSynthConfig,
  CapturedSample,
  ConcreteBackdrop,
  ExportStructureMode,
  LiveTelemetry,
  ManualCameraState,
  NoisePreset,
  OpticsMode,
  ResolutionOption,
  SamplingStrategy,
  SatelliteModel,
  SensorColorMode,
  ThemeMode,
  TrajectoryWaypoint,
} from './types.ts';
import {
  OrbitalCaptureEngine,
  regenerateSamplesNoise,
  sampleBlobBytes,
  revokeSampleUrls,
  type BatchProgressInfo,
} from './core/captureEngine.ts';
import { planDatasetSplit, writeDatasetToDirectory } from './core/exporter.ts';
import { CustomModelRegistry } from './core/customModels.ts';
import { buildZipInBackground } from './core/workerClient.ts';
import {
  CAPTURE_LIMITS, validateManualCamera, validateBatchConfig, validateOptics, validateTrajectory,
} from './core/validation.ts';
import { StudioTasks, type TaskProgress, isCancelled, describeError } from './core/studioTasks.ts';
import { prepareExport, previewExport, type ExportTarget, MIB, formatSize } from './core/prepareExport.ts';
import { ZIP_MAX_ENTRIES } from './core/zip.ts';
import {
  computeSixSphericalAngles,
  interpolateTrajectoryWaypoints,
} from './core/poseTruth.ts';
import { SeededRandom, sampleUniformQuaternion } from './core/prng.ts';
import {
  THEME_STORAGE_KEY,
  applyThemeMode,
  readStoredThemeMode,
  resolveEffectiveTheme,
  runViewTransition,
  syncPopoverFallbackPosition,
  useRovingFocusGroupFallback,
} from './utils/dom.ts';
import OpticalViewfinder, { OBB_EDGES } from './components/OpticalViewfinder.tsx';
import CoverageSphere, { computeSphereCoveragePct } from './components/CoverageSphere.tsx';
import DatasetInspectorModal from './components/DatasetInspectorModal.tsx';
import DatasetAnalyticsView from './components/DatasetAnalyticsView.tsx';

const CONFIG_LABELS: Record<string, string> = {
  all: '全部构型',
  single_panel: '单帆板',
  double_panel: '双帆板',
  multi_panel: '多帆板',
  no_panel: '无帆板',
  custom: '自定义',
};

const CONFIG_BADGE_SHORT: Record<string, string> = {
  single_panel: '单帆板',
  double_panel: '双帆板',
  multi_panel: '多帆板',
  no_panel: '无帆板',
  custom: '导入',
};

const STRATEGY_SHORT: Record<SamplingStrategy, string> = {
  fibonacci_sphere: '球面均匀',
  random_so3: 'SO(3)随机',
  flyby_sequence: '交会轨迹',
  custom_trajectory: '自定义轨迹',
};

const BACKDROP_SHORT: Record<BackdropMode, string> = {
  black: '纯净深空',
  mixed: '四域混合',
  starfield: '深空星场',
  earth_limb: '大气边缘',
  earth_nadir: '低轨云海',
};

const DEFAULT_TRAJECTORY_WAYPOINTS: TrajectoryWaypoint[] = [
  { id: 'wp_start', label: '起点', eulerDeg: [0, -180, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
  { id: 'wp_end', label: '终点', eulerDeg: [0, 180, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
];

const TRAJECTORY_TEMPLATES: {
  id: string;
  label: string;
  waypoints: TrajectoryWaypoint[];
}[] = [
  {
    id: 'yaw_360',
    label: '偏航 360° 环扫',
    waypoints: [
      { id: 't_yaw_0', eulerDeg: [0, -180, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
      { id: 't_yaw_1', eulerDeg: [0, 180, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
    ],
  },
  {
    id: 'pitch_sweep',
    label: '俯仰 -80°→+80°',
    waypoints: [
      { id: 't_pit_0', eulerDeg: [-80, -25, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
      { id: 't_pit_1', eulerDeg: [80, -25, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
    ],
  },
  {
    id: 'approach_30_10',
    label: '30→10km 定姿逼近',
    waypoints: [
      { id: 't_app_0', eulerDeg: [18, -35, 6], distanceKm: 30, shiftX: 0, shiftY: 0 },
      { id: 't_app_1', eulerDeg: [18, -35, 6], distanceKm: 10, shiftX: 0, shiftY: 0 },
    ],
  },
  {
    id: 'tumble_flyby',
    label: '复合翻滚逼近',
    waypoints: [
      { id: 't_tum_0', eulerDeg: [-45, -120, -25], distanceKm: 28, shiftX: -0.15, shiftY: 0.1 },
      { id: 't_tum_1', eulerDeg: [0, 0, 0], distanceKm: 18, shiftX: 0, shiftY: 0 },
      { id: 't_tum_2', eulerDeg: [55, 135, 35], distanceKm: 10, shiftX: 0.15, shiftY: -0.1 },
    ],
  },
];

interface RecipePreset {
  id: string;
  label: string;
  sub: string;
  patch: Partial<BatchSynthConfig>;
}

const DATASET_RECIPES: RecipePreset[] = [
  {
    id: 'pose_benchmark',
    label: '位姿真值基准',
    sub: '20 张/款 · 1024 纯黑无噪',
    patch: {
      opticsMode: 'auto_fit',
      strategy: 'fibonacci_sphere',
      samplesPerModel: 20,
      resolution: 1024,
      colorMode: 'mono',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0,
      allowEdgeTruncation: false,
      negativeRatio: 0,
      backdrop: 'black',
      randomizeSun: true,
      psfBlurPx: 0,
      strayLightProb: 0,
      maxMotionBlurPx: 0,
      noise: 'none',
      exposureJitter: 0,
    },
  },
  {
    id: 'custom_sweep',
    label: '自定义轨迹扫描',
    sub: '24 张/款 · 可控姿态/距离',
    patch: {
      opticsMode: 'auto_fit',
      strategy: 'custom_trajectory',
      samplesPerModel: 24,
      resolution: 1024,
      colorMode: 'mono',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0,
      allowEdgeTruncation: false,
      negativeRatio: 0,
      backdrop: 'black',
      randomizeSun: false,
      psfBlurPx: 0,
      strayLightProb: 0,
      maxMotionBlurPx: 0,
      noise: 'none',
      exposureJitter: 0,
    },
  },
  {
    id: 'yolo_pro',
    label: 'YOLO 泛化检测',
    sub: '40 张/款 · 混合域抗干扰',
    patch: {
      opticsMode: 'auto_fit',
      strategy: 'fibonacci_sphere',
      samplesPerModel: 40,
      resolution: 1024,
      colorMode: 'mono',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0.82,
      allowEdgeTruncation: false,
      negativeRatio: 0.08,
      backdrop: 'mixed',
      randomizeSun: true,
      psfBlurPx: 0.3,
      strayLightProb: 0.15,
      maxMotionBlurPx: 0.8,
      noise: 'low',
      exposureJitter: 0.1,
    },
  },
  {
    id: 'speed_6dof',
    label: '固定内参位姿',
    sub: '60 张/款 · 恒定矩阵 K',
    patch: {
      opticsMode: 'physical_fixed',
      focalLengthMm: 1200,
      sensorSizeMm: 7.06,
      strategy: 'fibonacci_sphere',
      samplesPerModel: 60,
      resolution: 1024,
      colorMode: 'mono',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0.45,
      allowEdgeTruncation: false,
      negativeRatio: 0,
      backdrop: 'black',
      randomizeSun: true,
      psfBlurPx: 0,
      strayLightProb: 0,
      maxMotionBlurPx: 0,
      noise: 'none',
      exposureJitter: 0,
    },
  },
];

const INITIAL_SAT_QUAT = { W: 1, X: 0, Y: 0, Z: 0 };
const INITIAL_CAM_QUAT = { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 };
const INITIAL_SIX_ANGLES = computeSixSphericalAngles(INITIAL_SAT_QUAT, INITIAL_CAM_QUAT);

function inputNumber(value: number) {
  return Number.isFinite(value) ? value : '';
}

function validationIssue(validate: () => void) {
  try {
    validate();
    return '';
  } catch (error) {
    return describeError(error);
  }
}

type BoundDirHandle = Parameters<typeof writeDatasetToDirectory>[0] & { name?: string };

export default function App() {
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readStoredThemeMode());
  const [effectiveTheme, setEffectiveTheme] = useState<'light' | 'dark'>(() =>
    resolveEffectiveTheme(readStoredThemeMode()),
  );

  const [catalog, setCatalog] = useState<SatelliteModel[]>([]);
  const [customModels, setCustomModels] = useState<CustomModelRegistry | null>(null);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [checkedModelIds, setCheckedModelIds] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  const [workspaceTab, setWorkspaceTab] = useState<'viewfinder' | 'gallery' | 'analytics'>(
    'viewfinder',
  );
  const [rightTab, setRightTab] = useState<'batch' | 'manual'>('batch');
  const [activeRecipeId, setActiveRecipeId] = useState<string>('pose_benchmark');

  const [exportStructureMode, setExportStructureMode] =
    useState<ExportStructureMode>('concise');
  const [boundDirHandle, setBoundDirHandle] = useState<BoundDirHandle | null>(null);
  const [extraNoiseTiers, setExtraNoiseTiers] = useState<
    Record<Exclude<NoisePreset, 'none'>, boolean>
  >({
    low: false,
    medium: false,
    high: false,
  });

  const [isRecordingTrajectory, setIsRecordingTrajectory] = useState(false);
  const [isPreviewingTrajectory, setIsPreviewingTrajectory] = useState(false);
  const [autoTurntable, setAutoTurntable] = useState(false);
  const [trajectoryProgress, setTrajectoryProgress] = useState(0);

  const [manual, setManual] = useState<ManualCameraState>({
    opticsMode: 'auto_fit',
    focalLengthMm: 1200,
    sensorSizeMm: 7.06,
    eulerDeg: [22, -36, 8],
    distanceKm: 20,
    shiftX: 0,
    shiftY: 0,
    sunAzimuthDeg: 42,
    sunElevationDeg: 28,
    sunIntensity: 3.2,
    backdrop: 'black',
    colorMode: 'mono',
    resolution: 1024,
    psfBlurPx: 0,
    motionBlurPx: 0,
    motionBlurAngleDeg: 25,
    strayLight: 0,
    noise: 'none',
    includeMask: true,
    payloadMountEulerDeg: [0, 0, 0],
  });
  const [backdropSeed, setBackdropSeed] = useState(202611);

  const [batchConfig, setBatchConfig] = useState<BatchSynthConfig>({
    opticsMode: 'auto_fit',
    focalLengthMm: 1200,
    sensorSizeMm: 7.06,
    strategy: 'fibonacci_sphere',
    samplesPerModel: 20,
    resolution: 1024,
    colorMode: 'mono',
    imageFormat: 'png',
    includeMasks: true,
    distanceRangeKm: [10, 30],
    trajectoryWaypoints: DEFAULT_TRAJECTORY_WAYPOINTS,
    maxShiftRatio: 0,
    allowEdgeTruncation: false,
    negativeRatio: 0,
    randomizeSun: true,
    sunElevationRange: [-40, 65],
    sunIntensityRange: [2.0, 4.4],
    backdrop: 'black',
    psfBlurPx: 0,
    maxMotionBlurPx: 0,
    strayLightProb: 0,
    noise: 'none',
    exposureJitter: 0,
    trainSplitRatio: 0.8,
    seed: 42,
    payloadMountEulerDeg: [0, 0, 0],
  });

  const [samples, setSamples] = useState<CapturedSample[]>([]);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [galleryClassFilter, setGalleryClassFilter] = useState<string>('all');
  const [gallerySplitFilter, setGallerySplitFilter] = useState<'all' | 'train' | 'val'>('all');
  const [galleryBackdropFilter, setGalleryBackdropFilter] = useState<string>('all');
  const [galleryShowBBox, setGalleryShowBBox] = useState(true);
  const [galleryShowRotOBB, setGalleryShowRotOBB] = useState(false);
  const [galleryShowSeg, setGalleryShowSeg] = useState(false);
  const [galleryShowOBB, setGalleryShowOBB] = useState(false);

  const [telemetry, setTelemetry] = useState<LiveTelemetry>({
    bbox: null,
    obb: null,
    keypoints: [],
    viewDirectionBody: [0, 0, 1],
    satQuatWXYZ: INITIAL_SAT_QUAT,
    camQuatWXYZ: INITIAL_CAM_QUAT,
    sixAngles: INITIAL_SIX_ANGLES,
    solarPhaseDeg: 48,
    fovDeg: 0.4,
    vertexCount: 0,
    triangleCount: 0,
    dimensionsM: [0, 0, 0],
  });

  const [task, setTask] = useState<TaskProgress | null>(null);
  const tasks = useMemo(() => new StudioTasks(setTask), []);
  const busy = task !== null;
  const [taskError, setTaskError] = useState('');
  const [budgetMiB, setBudgetMiB] = useState(1024);
  const usedBytes = useMemo(() => samples.reduce((sum, s) => sum + sampleBlobBytes(s), 0), [samples]);
  const availableBytes = Math.max(0, budgetMiB * MIB - usedBytes);
  const latestSamples = useRef(samples);
  latestSamples.current = samples;
  const batchIssue = useMemo(() => validationIssue(() => validateBatchConfig(batchConfig)), [batchConfig]);
  const opticsIssue = useMemo(() => validationIssue(() => validateOptics(batchConfig)), [batchConfig]);
  const trajectoryIssue = useMemo(
    () => validationIssue(() => validateTrajectory(batchConfig.trajectoryWaypoints)),
    [batchConfig.trajectoryWaypoints],
  );
  const [batchProgress, setBatchProgress] = useState<BatchProgressInfo | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const engineRef = useRef<OrbitalCaptureEngine | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mainStageRef = useRef<HTMLElement>(null);
  const toastRef = useRef<HTMLDivElement>(null);
  const rightTabsRef = useRef<HTMLDivElement>(null);
  const confirmClearDialogRef = useRef<HTMLDialogElement>(null);

  useRovingFocusGroupFallback(rightTabsRef, {
    selector: '[role="tab"]',
    wrap: true,
    activateOnFocus: true,
  });

  // Sync theme mode with `<meta name="color-scheme">`, OS media query, and cross-tab `storage`
  useEffect(() => {
    applyThemeMode(themeMode);
    setEffectiveTheme(resolveEffectiveTheme(themeMode));

    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onMqChange = () => {
      if (themeMode === 'system') {
        setEffectiveTheme(resolveEffectiveTheme('system'));
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY) {
        const next = readStoredThemeMode();
        setThemeMode(next);
        applyThemeMode(next);
        setEffectiveTheme(resolveEffectiveTheme(next));
      }
    };

    mq?.addEventListener?.('change', onMqChange);
    window.addEventListener('storage', onStorage);
    return () => {
      mq?.removeEventListener?.('change', onMqChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [themeMode]);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    window.setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3400);
  }, []);

  // Promote toast notifications into the browser top layer via native `popover="manual"`
  useEffect(() => {
    const el = toastRef.current as
      | (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!el) return;
    try {
      if (toastMessage) {
        el.showPopover?.();
      } else {
        el.hidePopover?.();
      }
    } catch {
      // Ignore if already in target popover state
    }
  }, [toastMessage]);

  const switchWorkspace = useCallback(
    (next: 'viewfinder' | 'gallery' | 'analytics') => {
      if (next === workspaceTab) return;
      if (next !== 'viewfinder') {
        setIsRecordingTrajectory(false);
        setIsPreviewingTrajectory(false);
      }
      runViewTransition(() => setWorkspaceTab(next), mainStageRef.current);
    },
    [workspaceTab],
  );

  useEffect(() => {
    engineRef.current = new OrbitalCaptureEngine();
    return () => {
      tasks.cancel();
      engineRef.current?.dispose();
      engineRef.current = null;
      for (const s of latestSamples.current) revokeSampleUrls(s);
    };
  }, [tasks]);

  useEffect(() => {
    let cancelled = false;
    let registry: CustomModelRegistry | undefined;
    fetch('./catalog.json')
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const items = await r.json();
        if (!Array.isArray(items)) throw new Error('模型目录格式错误');
        return items;
      })
      .catch((err) => {
        if (!cancelled) showToast(`加载模型目录失败: ${describeError(err)}`);
        return [];
      })
      .then((items: SatelliteModel[]) => {
        if (cancelled) return;
        registry = new CustomModelRegistry(items);
        setCustomModels(registry);
        setCatalog(items);
        if (items.length > 0) {
          const defaultModel = items.find((m) => m.id === 'hubble') ?? items[0];
          setActiveModelId(defaultModel.id);
          setCheckedModelIds(new Set<string>([defaultModel.id]));
        }
      });
    return () => {
      cancelled = true;
      registry?.dispose();
    };
  }, [showToast]);

  // Live 3D Trajectory Preview playback loop
  useEffect(() => {
    if (!isPreviewingTrajectory) return;
    if (trajectoryIssue) {
      setIsPreviewingTrajectory(false);
      return;
    }
    let raf = 0;
    let last = performance.now();
    let curT = trajectoryProgress >= 0.99 ? 0 : trajectoryProgress;

    const tick = (now: number) => {
      const dt = Math.min(0.08, (now - last) / 1000);
      last = now;
      curT += dt * 0.24; // ~4.2 sec full sweep
      if (curT >= 1) {
        curT = 1;
        setTrajectoryProgress(1);
        const pose = interpolateTrajectoryWaypoints(batchConfig.trajectoryWaypoints, 1);
        setManual((prev) => ({
          ...prev,
          eulerDeg: pose.eulerDeg,
          distanceKm: pose.distanceKm,
          shiftX: pose.shiftX,
          shiftY: pose.shiftY,
        }));
        setIsPreviewingTrajectory(false);
        return;
      }
      setTrajectoryProgress(Number(curT.toFixed(3)));
      const pose = interpolateTrajectoryWaypoints(batchConfig.trajectoryWaypoints, curT);
      setManual((prev) => ({
        ...prev,
        eulerDeg: pose.eulerDeg,
        distanceKm: pose.distanceKm,
        shiftX: pose.shiftX,
        shiftY: pose.shiftY,
      }));
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPreviewingTrajectory, batchConfig.trajectoryWaypoints, trajectoryIssue]);

  const activeModel = useMemo(
    () => catalog.find((m) => m.id === activeModelId) ?? null,
    [catalog, activeModelId],
  );

  const configCounts = useMemo(() => {
    const counts: Record<string, number> = { all: catalog.length };
    for (const m of catalog) {
      counts[m.configuration] = (counts[m.configuration] ?? 0) + 1;
    }
    return counts;
  }, [catalog]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((m) => {
      if (categoryFilter !== 'all' && m.configuration !== categoryFilter) return false;
      if (!q) return true;
      return m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q);
    });
  }, [catalog, searchQuery, categoryFilter]);

  const splitPlan = useMemo(
    () => planDatasetSplit(samples, batchConfig.trainSplitRatio),
    [samples, batchConfig.trainSplitRatio],
  );
  const { sampleCountByModel } = splitPlan;

  const valIdSet = useMemo(
    () => new Set(splitPlan.valSamples.map((s) => s.id)),
    [splitPlan.valSamples],
  );

  const sphereCoveragePct = useMemo(
    () => computeSphereCoveragePct(samples, activeModelId),
    [samples, activeModelId],
  );

  const handleManualChange = useCallback((patch: Partial<ManualCameraState>) => {
    setManual((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleRecordWaypoint = useCallback(
    (
      eulerDeg: [number, number, number],
      distanceKm: number,
      shiftX: number,
      shiftY: number,
    ) => {
      setBatchConfig((prev) => {
        const nextWp: TrajectoryWaypoint = {
          id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          eulerDeg: [...eulerDeg],
          distanceKm,
          shiftX,
          shiftY,
        };
        const list =
          prev.trajectoryWaypoints.length <= 48
            ? [...prev.trajectoryWaypoints, nextWp]
            : [...prev.trajectoryWaypoints.slice(1), nextWp];
        return {
          ...prev,
          strategy: 'custom_trajectory',
          trajectoryWaypoints: list,
        };
      });
    },
    [],
  );

  const handleScrubTrajectory = useCallback(
    (tNorm: number) => {
      if (trajectoryIssue) return;
      setAutoTurntable(false);
      setIsPreviewingTrajectory(false);
      setTrajectoryProgress(tNorm);
      const pose = interpolateTrajectoryWaypoints(batchConfig.trajectoryWaypoints, tNorm);
      setManual((prev) => ({
        ...prev,
        eulerDeg: pose.eulerDeg,
        distanceKm: pose.distanceKm,
        shiftX: pose.shiftX,
        shiftY: pose.shiftY,
      }));
    },
    [batchConfig.trajectoryWaypoints, trajectoryIssue],
  );

  const handleRandomizeFrame = useCallback(() => {
    const rng = new SeededRandom(Date.now() ^ Math.floor(Math.random() * 1e9));
    const q = sampleUniformQuaternion(rng);
    const euler = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(...q), 'XYZ');
    setBackdropSeed(rng.int(1, 999999));
    setManual((prev) => ({
      ...prev,
      eulerDeg: [
        Number(THREE.MathUtils.radToDeg(euler.x).toFixed(1)),
        Number(THREE.MathUtils.radToDeg(euler.y).toFixed(1)),
        Number(THREE.MathUtils.radToDeg(euler.z).toFixed(1)),
      ],
      distanceKm: Number(rng.range(10, 30).toFixed(1)),
      shiftX: 0,
      shiftY: 0,
      sunAzimuthDeg: Number(rng.range(-175, 175).toFixed(1)),
      sunElevationDeg: Number(rng.range(-35, 65).toFixed(1)),
    }));
  }, []);

  const handleShutter = useCallback(async () => {
    if (!activeModel || !engineRef.current) return;
    const job = tasks.begin('shutter', '抓拍中');
    if (!job) return;
    setTaskError('');
    try {
      validateManualCamera(manual);
      const eulerRad = new THREE.Euler(
        THREE.MathUtils.degToRad(manual.eulerDeg[0]),
        THREE.MathUtils.degToRad(manual.eulerDeg[1]),
        THREE.MathUtils.degToRad(manual.eulerDeg[2]),
        'XYZ',
      );
      const q = new THREE.Quaternion().setFromEuler(eulerRad);
      const sample = await engineRef.current.captureFrame({
        model: activeModel,
        index: samples.length + 1,
        opticsMode: manual.opticsMode,
        focalLengthMm: manual.focalLengthMm,
        sensorSizeMm: manual.sensorSizeMm,
        allowEdgeTruncation: false,
        quaternionXYZW: [q.x, q.y, q.z, q.w],
        distanceKm: manual.distanceKm,
        shiftX: manual.shiftX,
        shiftY: manual.shiftY,
        sunAzimuthDeg: manual.sunAzimuthDeg,
        sunElevationDeg: manual.sunElevationDeg,
        sunIntensity: manual.sunIntensity,
        backdrop: manual.backdrop,
        colorMode: manual.colorMode,
        resolution: manual.resolution,
        imageFormat: batchConfig.imageFormat,
        psfBlurPx: manual.psfBlurPx,
        motionBlurPx: manual.motionBlurPx,
        motionBlurAngleDeg: manual.motionBlurAngleDeg,
        strayLight: manual.strayLight,
        noise: manual.noise,
        exposureScale: 1,
        includeMask: manual.includeMask,
        payloadMountEulerDeg: manual.payloadMountEulerDeg,
        seed: backdropSeed,
        source: 'shutter',
      }, availableBytes);
      if (job.signal.aborted) {
        revokeSampleUrls(sample);
        return;
      }
      setSamples((prev) => [sample, ...prev]);
      showToast(`已抓拍 #${sample.index} · ${activeModel.name}`);
    } catch (err) {
      setTaskError('抓拍失败。' + describeError(err));
    } finally {
      job.finish();
    }
  }, [
    activeModel,
    tasks,
    availableBytes,
    manual,
    samples.length,
    batchConfig.imageFormat,
    backdropSeed,
    showToast,
  ]);

  const checkedModels = useMemo(
    () => catalog.filter((m) => checkedModelIds.has(m.id)),
    [catalog, checkedModelIds],
  );

  const runBatchWithConfig = useCallback(
    async (effectiveConfig: BatchSynthConfig) => {
      if (!engineRef.current || tasks.busy) return;
      setIsRecordingTrajectory(false);
      setIsPreviewingTrajectory(false);
      const targets =
        checkedModels.length > 0 ? checkedModels : activeModel ? [activeModel] : [];
      if (targets.length === 0) {
        showToast('请先在左侧选择至少 1 款卫星');
        return;
      }

      const job = tasks.begin('batch', '批量合成');
      if (!job) return;
      setTaskError('');
      try {
        validateBatchConfig(effectiveConfig, samples.length);
        const positive = targets.length * effectiveConfig.samplesPerModel;
        setBatchProgress({
          completed: 0,
          skipped: 0,
          total: positive + Math.round(positive * effectiveConfig.negativeRatio),
          currentModelName: targets[0].name,
          samplesPerSec: 0,
        });
        const { captured, skipped } = await engineRef.current.runBatchSynthesis(
          targets,
          effectiveConfig,
          samples.length,
          job.signal,
          (newBatch) => {
            if (!engineRef.current) {
              newBatch.forEach(revokeSampleUrls);
              return;
            }
            const reversed = [...newBatch].reverse();
            setSamples((prev) => [...reversed, ...prev]);
          },
          setBatchProgress,
          availableBytes,
        );
        const status = job.signal.aborted ? '已停止合成' : '合成完成';
        const warning = skipped ? `，跳过 ${skipped} 帧（目标未入画、过小或截断不符合设置），请检查距离、焦距和构图` : '';
        showToast(`${status} · 新增 ${captured} 张样本${warning}`);
      } catch (err) {
        setTaskError('合成未完成。' + describeError(err));
      } finally {
        setBatchProgress(null);
        job.finish();
      }
    },
    [tasks, availableBytes, checkedModels, activeModel, samples.length, showToast],
  );

  const handleStartBatch = useCallback(() => {
    void runBatchWithConfig(batchConfig);
  }, [runBatchWithConfig, batchConfig]);

  const handleAutoSupplement = useCallback(() => {
    if (tasks.busy) return;
    if (!Number.isSafeInteger(batchConfig.seed) || batchConfig.seed < 0 || batchConfig.seed > CAPTURE_LIMITS.seed[1]) {
      setTaskError('请先修正随机种子。');
      return;
    }
    const balancedConfig: BatchSynthConfig = {
      ...batchConfig,
      strategy: 'fibonacci_sphere',
      samplesPerModel: Math.max(8, batchConfig.samplesPerModel),
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0.85,
      allowEdgeTruncation: false,
      negativeRatio: 0.08,
      randomizeSun: true,
      backdrop: 'mixed',
      strayLightProb: 0.18,
      seed: (batchConfig.seed + samples.length + 7) >>> 0,
    };
    setBatchConfig(balancedConfig);
    void runBatchWithConfig(balancedConfig);
  }, [tasks, batchConfig, samples.length, runBatchWithConfig]);

  const handleStopBatch = useCallback(() => tasks.cancel(), [tasks]);

  /**
   * Decoupled Clean/Noisy Switcher (Phase 2 Priority 4):
   * Re-applies noise to all existing samples directly from `cleanBytes` without 3D re-rendering.
   */
  const handleSwitchDatasetNoise = useCallback(
    async (targetNoise: NoisePreset) => {
      const job = tasks.begin('noise', '切换噪声');
      if (!job) return;
      setTaskError('');
      try {
        const updated = await regenerateSamplesNoise(
          samples, targetNoise, (done, total) => job.report('切换噪声', done, total),
          job.signal, availableBytes,
        );
        if (!engineRef.current) {
          updated.forEach(revokeSampleUrls);
          return;
        }
        setBatchConfig((p) => ({ ...p, noise: targetNoise }));
        setManual((p) => ({ ...p, noise: targetNoise }));
        if (samples.length === 0) return;
        setSamples(updated);
        const label =
          targetNoise === 'none'
            ? '无噪（导出将不包含噪声图）'
            : targetNoise === 'low'
              ? '轻度噪声'
              : targetNoise === 'medium'
                ? '中度噪声'
                : '强噪';
        showToast(`已复用干净原图完成 ${updated.length} 张样本切换：${label}`);
      } catch (err) {
        if (isCancelled(err)) showToast('已取消切换，保留原噪声图像');
        else setTaskError('噪声切换失败。' + describeError(err));
      } finally {
        job.finish();
      }
    },
    [tasks, availableBytes, samples, showToast],
  );

  const handleImportGlb = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !customModels) return;
      try {
        const { model, duplicate } = await customModels.importFile(file);
        if (!duplicate) setCatalog((prev) => [model, ...prev]);
        setActiveModelId(model.id);
        setCheckedModelIds((prev) => new Set(prev).add(model.id));
        showToast(duplicate
          ? `${file.name} 已导入，已选中已有模型「${model.name}」`
          : `已导入模型：${file.name}`);
      } catch (err) {
        if (!isCancelled(err)) setTaskError('导入模型失败。' + describeError(err));
      }
    },
    [customModels, showToast],
  );

  const handleDeleteSample = useCallback((id: string) => {
    if (tasks.busy) return;
    const sample = samples.find((s) => s.id === id);
    if (!sample) return;
    revokeSampleUrls(sample);
    setSamples((prev) => prev.filter((s) => s.id !== id));
    setTaskError('');
  }, [tasks, samples]);

  const closePopoverById = (id: string) => {
    const el = document.getElementById(id) as
      | (HTMLElement & { hidePopover?: () => void })
      | null;
    el?.hidePopover?.();
  };

  const openConfirmClearDialog = useCallback(() => {
    closePopoverById('header-export-pop');
    if (samples.length === 0 || tasks.busy) return;
    const dialog = confirmClearDialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, [samples.length, tasks]);

  const handleConfirmClearClose = useCallback(() => {
    const dialog = confirmClearDialogRef.current;
    if (!dialog) return;
    const outcome = dialog.returnValue;
    dialog.returnValue = '';
    if (outcome === 'confirm' && !tasks.busy) {
      setTaskError('');
      for (const s of samples) revokeSampleUrls(s);
      setSamples([]);
      setInspectingId(null);
      showToast('已清空当前数据集');
    }
  }, [samples, tasks, showToast]);

  const selectedTiers = useMemo(() => (['low', 'medium', 'high'] as const).filter(
    (tier) => exportStructureMode === 'concise' && extraNoiseTiers[tier],
  ), [exportStructureMode, extraNoiseTiers]);
  const estimate = useMemo(() => previewExport(
    samples, exportStructureMode, selectedTiers, splitPlan.valSamples.length > 0,
  ), [samples, exportStructureMode, selectedTiers, splitPlan.valSamples.length]);

  async function pickSaveDirectory() {
    const win = window as Window & {
      showDirectoryPicker?: (opts?: { mode?: 'readwrite' }) => Promise<BoundDirHandle>;
    };
    if (!win.showDirectoryPicker) {
      setTaskError('当前浏览器不支持选择本地文件夹。请在 Edge 或 Chrome 中打开，或分批导出 ZIP。');
      return null;
    }
    try {
      const handle = await win.showDirectoryPicker({ mode: 'readwrite' });
      setBoundDirHandle(handle);
      showToast(`已绑定保存路径：${handle.name ?? '本地目录'}`);
      return handle;
    } catch (err) {
      if (!isCancelled(err)) setTaskError('选择保存路径失败。' + describeError(err));
      return null;
    }
  }

  async function handlePickSaveDirectory() {
    const job = tasks.begin('picker', '选择保存路径');
    if (!job) return;
    setTaskError('');
    try {
      await pickSaveDirectory();
    } finally {
      job.finish();
    }
  }

  async function runExport(target: ExportTarget) {
    if (!samples.length) return;
    const job = tasks.begin(target, '准备导出');
    if (!job) return;
    setTaskError('');
    closePopoverById('header-export-pop');
    try {
      const directory = target === 'zip' ? null : boundDirHandle ?? await pickSaveDirectory();
      if (target !== 'zip' && !directory) return;
      const tiers: Exclude<NoisePreset, 'none'>[] = target === 'incremental' && !selectedTiers.length
        ? [batchConfig.noise === 'none' ? 'low' : batchConfig.noise]
        : selectedTiers;
      const files = await prepareExport({
        target,
        samples: [...samples].reverse(),
        mode: exportStructureMode,
        trainSplitRatio: batchConfig.trainSplitRatio,
        tiers,
        directory: directory ?? undefined,
        maxAdditionalBytes: availableBytes,
        signal: job.signal,
        report: job.report,
      });
      job.signal.throwIfAborted();
      if (directory) {
        const result = await writeDatasetToDirectory(directory, files, (done, total, phase) => {
          job.report(phase === 'checking' ? '检查目录冲突' : '写入文件', done, total);
        }, job.signal);
        showToast(`已写入 ${result.written} 个文件，跳过 ${result.skipped} 个相同文件`);
        return;
      }

      job.report('打包 ZIP', 0, files.length);
      const blob = await buildZipInBackground(
        files, (done, total) => job.report('打包 ZIP', done, total), job.signal,
      );
      job.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const suffix = exportStructureMode === 'concise' ? 'concise' : 'multitask';
      a.href = url;
      a.download = `OrbitalLens_${suffix}_${stamp}_${samples.length}imgs.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 8000);
      showToast(`已发起 ZIP 下载 · ${files.length} 个文件 · ${formatSize(blob.size)}`);
    } catch (err) {
      if (isCancelled(err)) {
        showToast(target === 'zip' ? '已取消打包' : '已取消导出，保留已写文件，可按原设置重试');
      } else {
        setTaskError('导出未完成。' + describeError(err));
      }
    } finally {
      job.finish();
    }
  }

  const handleExportToBoundOrPickFolder = () => void runExport('folder');
  const handleExportIncrementalNoiseOnly = () => void runExport('incremental');
  const handleExportZip = () => void runExport('zip');

  const toggleCheckedModel = (id: string) => {
    setCheckedModelIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const gallerySamples = useMemo(() => {
    return samples.filter((s) => {
      if (galleryClassFilter !== 'all' && s.modelId !== galleryClassFilter) return false;
      if (galleryBackdropFilter !== 'all' && s.backdropUsed !== galleryBackdropFilter)
        return false;
      if (gallerySplitFilter === 'val' && !valIdSet.has(s.id)) return false;
      if (gallerySplitFilter === 'train' && valIdSet.has(s.id)) return false;
      return true;
    });
  }, [samples, galleryClassFilter, galleryBackdropFilter, gallerySplitFilter, valIdSet]);

  const inspectingSample = useMemo(
    () => samples.find((s) => s.id === inspectingId) ?? null,
    [samples, inspectingId],
  );

  const navigateInspector = useCallback(
    (delta: -1 | 1) => {
      const pool = workspaceTab === 'gallery' ? gallerySamples : samples;
      if (!inspectingId || pool.length === 0) return;
      const idx = pool.findIndex((s) => s.id === inspectingId);
      if (idx < 0) return;
      const nextIdx = (idx + delta + pool.length) % pool.length;
      setInspectingId(pool[nextIdx].id);
    },
    [inspectingId, workspaceTab, gallerySamples, samples],
  );

  const activeClassIndex = activeModel
    ? (splitPlan.classIndexByModelId.get(activeModel.id) ?? 0)
    : 0;

  const targetModelCount = checkedModels.length || (activeModel ? 1 : 0);
  const expectedPositiveCount = batchIssue ? 0 : targetModelCount * batchConfig.samplesPerModel;
  const expectedTotalCount =
    expectedPositiveCount + Math.round(expectedPositiveCount * batchConfig.negativeRatio);
  const filesPerFrame = (exportStructureMode === 'concise' ? 3 + selectedTiers.length : 6)
    + Number(batchConfig.includeMasks) + Number(batchConfig.noise !== 'none');
  const mayExceedZip = estimate.count + expectedTotalCount * filesPerFrame > ZIP_MAX_ENTRIES;

  const activeSampleNoise: NoisePreset =
    samples.length > 0 ? samples[0].noisePreset : batchConfig.noise;

  return (
    <div className="studio-app">
      {/* Studio Header */}
      <header className="studio-header">
        <div className="brand-block">
          <svg
            className="brand-mark"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.75" />
            <ellipse
              cx="12"
              cy="12"
              rx="11"
              ry="4.2"
              transform="rotate(-24 12 12)"
              stroke="currentColor"
              strokeWidth="1.4"
              opacity="0.7"
            />
            <circle cx="12" cy="12" r="2.5" fill="currentColor" />
          </svg>
          <h1>OrbitalLens</h1>
        </div>

        <nav className="workspace-switcher" aria-label="主视图">
          <button
            type="button"
            className={`ws-tab ${workspaceTab === 'viewfinder' ? 'active' : ''}`}
            onClick={() => switchWorkspace('viewfinder')}
          >
            取景
          </button>
          <button
            type="button"
            className={`ws-tab ${workspaceTab === 'gallery' ? 'active' : ''}`}
            onClick={() => switchWorkspace('gallery')}
          >
            图库
            {samples.length > 0 && <span className="ws-count mono">{samples.length}</span>}
          </button>
          <button
            type="button"
            className={`ws-tab ${workspaceTab === 'analytics' ? 'active' : ''}`}
            onClick={() => switchWorkspace('analytics')}
          >
            诊断
          </button>
        </nav>

        <div className="export-bar">
          {/* Theme Switcher (`Light` default, `浅色 / 深色 / 系统`) */}
          <div className="seg-group theme-seg" role="group" aria-label="界面主题切换">
            {(
              [
                ['light', '浅色'],
                ['dark', '深色'],
                ['system', '系统'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`seg-btn ${themeMode === mode ? 'active' : ''}`}
                aria-pressed={themeMode === mode}
                onClick={() => setThemeMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Prominent Local Save Path Picker (Phase 2 Priority 5) */}
          <button
            type="button"
            className={`btn-ghost-sm path-picker-btn ${boundDirHandle ? 'bound' : ''}`}
            disabled={busy}
            onClick={handlePickSaveDirectory}
            title={
              boundDirHandle
                ? `当前保存路径：${boundDirHandle.name ?? '本地目录'}（点击可更换）`
                : '选择本地数据集保存目录（直接落盘免解压）'
            }
          >
            {boundDirHandle
              ? `📁 路径: ${boundDirHandle.name ?? '已选目录'}`
              : '📁 选择保存路径'}
          </button>

          <div className="split-btn-group">
            <button
              type="button"
              className="btn-primary-sm split-main"
              disabled={!samples.length || busy}
              onClick={boundDirHandle || estimate.warning ? handleExportToBoundOrPickFolder : handleExportZip}
            >
              {boundDirHandle ? '写入该目录' : estimate.warning ? '写入文件夹' : '导出 ZIP'}
            </button>
            <button
              type="button"
              className="btn-primary-sm split-caret anchor-header-export"
              disabled={busy}
              popoverTarget="header-export-pop"
              aria-label="导出结构与更多数据集操作"
              onPointerDown={(e) =>
                syncPopoverFallbackPosition(e.currentTarget, 'header-export-pop')
              }
            >
              ▾
            </button>
          </div>

          <div
            id="header-export-pop"
            popover="auto"
            className="mwg-popover pop-header-export"
            data-align="right"
          >
            <div className="popover-section-title">导出目录结构</div>
            <label className="popover-check">
              <input
                type="radio"
                name="export_structure"
                checked={exportStructureMode === 'concise'}
                onChange={() => setExportStructureMode('concise')}
              />
              <span>简洁结构 (images / labels / poses)</span>
            </label>
            <label className="popover-check">
              <input
                type="radio"
                name="export_structure"
                checked={exportStructureMode === 'multitask'}
                onChange={() => setExportStructureMode('multitask')}
              />
              <span>五合一多任务 (OBB / Seg / COCO)</span>
            </label>

            <div className="popover-divider" />
            {samples.length > 0 && !splitPlan.valSamples.length && (
              <div className="popover-section-title" role="status">
                验证集为空。请为同一类别补充不同画面后再训练。
              </div>
            )}
            <div className="popover-section-title">附加噪声包（仅简洁结构）</div>
            {(
              [
                ['low', '轻度噪声 (images_noisy_low)'],
                ['medium', '中度噪声 (images_noisy_medium)'],
                ['high', '强噪 (images_noisy_high)'],
              ] as const
            ).map(([tier, text]) => (
              <label key={tier} className="popover-check">
                <input
                  type="checkbox"
                  disabled={exportStructureMode !== 'concise'}
                  checked={exportStructureMode === 'concise' && extraNoiseTiers[tier]}
                  onChange={(e) =>
                    setExtraNoiseTiers((p) => ({ ...p, [tier]: e.target.checked }))
                  }
                />
                <span>{text}</span>
              </label>
            ))}

            <div className="popover-divider" />
            {samples.length > 0 && (
              <div className="export-estimate" role="status">
                <span className="mono">{estimate.count.toLocaleString()} 个文件 · 至少 {formatSize(estimate.knownBytes)}</span>
                {estimate.warning && <div className="input-warning">{estimate.warning} 请写入文件夹或分批导出。</div>}
              </div>
            )}
            <button
              type="button"
              className="popover-menu-item"
              disabled={samples.length === 0 || busy}
              onClick={handleExportToBoundOrPickFolder}
            >
              {boundDirHandle
                ? `直接写入「${boundDirHandle.name ?? '已选目录'}」`
                : '选择本地文件夹并直接写入…'}
            </button>
            <button
              type="button"
              className="popover-menu-item"
              disabled={samples.length === 0 || busy || exportStructureMode !== 'concise'}
              onClick={handleExportIncrementalNoiseOnly}
            >
              仅增量写入噪声图像（简洁结构）…
            </button>
            <button
              type="button"
              className="popover-menu-item"
              disabled={!samples.length || busy || Boolean(estimate.warning)}
              onClick={handleExportZip}
            >
              下载 ZIP 压缩包
            </button>
            <div className="popover-divider" />
            <button
              type="button"
              className="popover-menu-item danger"
              disabled={!samples.length || busy}
              onClick={openConfirmClearDialog}
            >
              清空当前数据集…
            </button>
          </div>
        </div>
      </header>

      {/* Main Workstation */}
      <div className={`studio-body ${workspaceTab !== 'viewfinder' ? 'full-stage' : ''}`}>
        {/* Left Target Catalog Rail */}
        {workspaceTab === 'viewfinder' && (
          <aside className="catalog-rail" aria-label="卫星目标库">
            <search className="rail-section-head" aria-label="搜索与构型筛选">
              <div className="rail-search-row">
                <input
                  type="search"
                  className="catalog-search"
                  placeholder="搜索卫星型号…"
                  aria-label="搜索卫星型号"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                <button
                  type="button"
                  className="btn-ghost-sm"
                  disabled={!customModels}
                  onClick={() => fileInputRef.current?.click()}
                  title="导入本地 GLB / GLTF 模型"
                >
                  + 导入
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".glb,.gltf"
                  style={{ display: 'none' }}
                  onChange={handleImportGlb}
                />
              </div>

              <div className="rail-filter-row">
                <select
                  className="auto-select"
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  aria-label="按构型筛选"
                >
                  {Object.entries(CONFIG_LABELS).map(([key, label]) => {
                    const cnt = configCounts[key] ?? 0;
                    if (key !== 'all' && cnt === 0) return null;
                    return (
                      <option key={key} value={key}>
                        {label} ({cnt})
                      </option>
                    );
                  })}
                </select>

                <div className="batch-select-links">
                  <button
                    type="button"
                    onClick={() =>
                      setCheckedModelIds(new Set(filteredCatalog.map((m) => m.id)))
                    }
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setCheckedModelIds(activeModelId ? new Set([activeModelId]) : new Set())
                    }
                  >
                    仅当前
                  </button>
                </div>
              </div>

              {/* Quick 1-click Single-Panel / Double-Panel filter pills (Phase 2 Priority 2) */}
              <div className="config-quick-pills">
                {(
                  [
                    ['all', `全部 (${configCounts.all ?? 0})`],
                    ['single_panel', `单帆板 (${configCounts.single_panel ?? 0})`],
                    ['double_panel', `双帆板 (${configCounts.double_panel ?? 0})`],
                  ] as const
                ).map(([cfg, text]) => (
                  <button
                    key={cfg}
                    type="button"
                    className={`cfg-pill ${
                      cfg === 'single_panel'
                        ? 'single'
                        : cfg === 'double_panel'
                          ? 'double'
                          : ''
                    } ${categoryFilter === cfg ? 'active' : ''}`}
                    onClick={() => setCategoryFilter(cfg)}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </search>

            <div className="catalog-list">
              {filteredCatalog.map((m) => {
                const isSelected = m.id === activeModelId;
                const isChecked = checkedModelIds.has(m.id);
                const capturedCount = sampleCountByModel.get(m.id) ?? 0;
                return (
                  <div
                    key={m.id}
                    className={`catalog-item ${isSelected ? 'selected' : ''}`}
                    onClick={() => setActiveModelId(m.id)}
                  >
                    <label
                      className="catalog-check-wrap"
                      onClick={(e) => e.stopPropagation()}
                      title="纳入批量合成"
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleCheckedModel(m.id)}
                      />
                    </label>
                    <span className="catalog-item-name" title={m.isCustom ? `${m.name} · ${m.id}` : m.name}>
                      {m.isCustom ? `${m.name} · ${m.id.slice(-8)}` : m.name}
                    </span>
                    <span
                      className={`config-tag ${
                        m.configuration === 'single_panel'
                          ? 'single'
                          : m.configuration === 'double_panel'
                            ? 'double'
                            : ''
                      }`}
                    >
                      {CONFIG_BADGE_SHORT[m.configuration] ?? m.configuration}
                    </span>
                    {capturedCount > 0 && (
                      <span className="captured-count-badge mono">{capturedCount}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>
        )}

        {/* Center Content-First Stage */}
        <main ref={mainStageRef} tabIndex={-1} className="center-stage">
          {task && ['zip', 'folder', 'incremental', 'noise'].includes(task.kind) && (
            <div className="global-batch-bar task-status" role="status">
              <span>{task.cancelling ? '正在停止…' : task.phase}</span>
              <progress
                aria-label={task.phase}
                max={task.total || 1}
                value={task.total ? task.done : undefined}
              />
              {task.total > 0 && <span className="mono">{task.done}/{task.total}</span>}
              <button type="button" className="btn-danger-ghost" disabled={task.cancelling}
                onClick={() => tasks.cancel()}>
                取消
              </button>
            </div>
          )}
          {taskError && (
            <div className="global-batch-bar task-error" role="alert">
              <span>{taskError}</span>
              <button type="button" className="btn-ghost-sm" onClick={() => setTaskError('')}>关闭</button>
            </div>
          )}
          {batchProgress && (workspaceTab !== 'viewfinder' || rightTab !== 'batch') && (
            <div className="global-batch-bar">
              <div className="global-batch-info">
                <span className="vf-spinner" style={{ width: '13px', height: '13px' }} />
                <span>
                  {batchProgress.currentModelName} ({batchProgress.completed}/{batchProgress.total})
                  {batchProgress.skipped > 0 && ` · 已跳过 ${batchProgress.skipped} 张`}
                </span>
                <span className="mono">{batchProgress.samplesPerSec}/s</span>
              </div>
              <div className="global-batch-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${Math.round((batchProgress.completed / Math.max(1, batchProgress.total)) * 100)}%`,
                  }}
                />
              </div>
              <button type="button" className="btn-danger-ghost" disabled={task?.cancelling} onClick={handleStopBatch}>
                {task?.cancelling ? '正在停止…' : '停止'}
              </button>
            </div>
          )}

          {/* Persistent WebGL Viewfinder (rAF pauses automatically when hidden) */}
          <div
            className="stage-viewfinder-pane"
            hidden={workspaceTab !== 'viewfinder'}
          >
            <OpticalViewfinder
              model={activeModel}
              classIndex={activeClassIndex}
              manual={manual}
              backdropSeed={backdropSeed}
              isActive={workspaceTab === 'viewfinder'}
              isCapturing={busy}
              autoTurntable={autoTurntable}
              setAutoTurntable={setAutoTurntable}
              isPreviewingTrajectory={isPreviewingTrajectory}
              isBatchRunning={Boolean(batchProgress)}
              isRecordingTrajectory={isRecordingTrajectory}
              recordedWaypointCount={batchConfig.trajectoryWaypoints.length}
              onRecordWaypoint={handleRecordWaypoint}
              onManualChange={handleManualChange}
              onShutter={handleShutter}
              onRandomizeFrame={handleRandomizeFrame}
              onTelemetry={setTelemetry}
            />
          </div>

          {workspaceTab === 'viewfinder' && samples.length > 0 && (
            <div className="filmstrip-pane">
              <div className="filmstrip-scroll">
                {samples.slice(0, 36).map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="film-thumb"
                    onClick={() => setInspectingId(s.id)}
                    title={`#${s.index} ${s.modelName}`}
                  >
                    <img src={s.thumbUrl} alt={s.modelName} loading="lazy" />
                    {!s.isNegative && (
                      <svg
                        className="thumb-svg"
                        viewBox={`0 0 ${s.resolution} ${s.resolution}`}
                        preserveAspectRatio="none"
                      >
                        <rect
                          x={s.bbox.xmin}
                          y={s.bbox.ymin}
                          width={s.bbox.xmax - s.bbox.xmin}
                          height={s.bbox.ymax - s.bbox.ymin}
                          className="bbox-rect-mini"
                        />
                      </svg>
                    )}
                    <span className="film-thumb-tag mono">
                      {s.isNegative ? 'NEG' : s.index}
                    </span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="filmstrip-more-btn"
                onClick={() => switchWorkspace('gallery')}
              >
                图库 ({samples.length}) →
              </button>
            </div>
          )}

          {workspaceTab === 'gallery' && (
            <div className="gallery-workspace">
              <div className="gallery-toolbar">
                <search className="gallery-filters" aria-label="图库筛选">
                  <select
                    value={galleryClassFilter}
                    onChange={(e) => setGalleryClassFilter(e.target.value)}
                    className="auto-select"
                    aria-label="类别筛选"
                  >
                    <option value="all">全部类别 ({samples.length})</option>
                    {splitPlan.classes.map((c) => (
                      <option key={c.modelId} value={c.modelId}>
                        {c.id}: {c.name} ({sampleCountByModel.get(c.modelId) ?? 0})
                      </option>
                    ))}
                    {(sampleCountByModel.get('bg_negative') ?? 0) > 0 && (
                      <option value="bg_negative">
                        纯背景负样本 ({sampleCountByModel.get('bg_negative')})
                      </option>
                    )}
                  </select>

                  <select
                    value={gallerySplitFilter}
                    onChange={(e) =>
                      setGallerySplitFilter(e.target.value as 'all' | 'train' | 'val')
                    }
                    className="auto-select"
                    aria-label="数据集划分筛选"
                  >
                    <option value="all">全部划分</option>
                    <option value="train">Train ({splitPlan.trainSamples.length})</option>
                    <option value="val">Val ({splitPlan.valSamples.length})</option>
                  </select>

                  <select
                    value={galleryBackdropFilter}
                    onChange={(e) => setGalleryBackdropFilter(e.target.value)}
                    className="auto-select"
                    aria-label="背景域筛选"
                  >
                    <option value="all">全部背景</option>
                    <option value="black">纯净深空</option>
                    <option value="starfield">深空星场</option>
                    <option value="earth_limb">大气边缘</option>
                    <option value="earth_nadir">低轨云海</option>
                  </select>

                  <button
                    type="button"
                    className="btn-ghost-sm anchor-gallery-layers"
                    popoverTarget="gallery-layers-pop"
                    onPointerDown={(e) =>
                      syncPopoverFallbackPosition(e.currentTarget, 'gallery-layers-pop', 'left')
                    }
                  >
                    标注层 ▾
                  </button>
                  <div
                    id="gallery-layers-pop"
                    popover="auto"
                    className="mwg-popover pop-gallery-layers"
                    data-align="left"
                  >
                    <label className="popover-check">
                      <input
                        type="checkbox"
                        checked={galleryShowBBox}
                        onChange={(e) => setGalleryShowBBox(e.target.checked)}
                      />
                      <span>2D 水平框</span>
                    </label>
                    <label className="popover-check">
                      <input
                        type="checkbox"
                        checked={galleryShowRotOBB}
                        onChange={(e) => setGalleryShowRotOBB(e.target.checked)}
                      />
                      <span>2D 旋转框 (OBB)</span>
                    </label>
                    <label className="popover-check">
                      <input
                        type="checkbox"
                        checked={galleryShowSeg}
                        onChange={(e) => setGalleryShowSeg(e.target.checked)}
                      />
                      <span>分割轮廓 (Seg)</span>
                    </label>
                    <label className="popover-check">
                      <input
                        type="checkbox"
                        checked={galleryShowOBB}
                        onChange={(e) => setGalleryShowOBB(e.target.checked)}
                      />
                      <span>3D 姿态盒</span>
                    </label>
                  </div>
                </search>

                <div className="gallery-toolbar-right">
                  {samples.length > 0 && (
                    <>
                      <div className="seg-group" role="group" aria-label="复用原图切换噪声">
                        {(
                          [
                            ['none', '无噪'],
                            ['low', '轻噪'],
                            ['medium', '中噪'],
                            ['high', '强噪'],
                          ] as const
                        ).map(([np, lbl]) => (
                          <button
                            key={np}
                            type="button"
                            disabled={busy}
                            className={`seg-btn ${activeSampleNoise === np ? 'active' : ''}`}
                            onClick={() => void handleSwitchDatasetNoise(np)}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="btn-danger-ghost"
                        disabled={busy}
                        onClick={openConfirmClearDialog}
                      >
                        清空
                      </button>
                    </>
                  )}
                </div>
              </div>

              {samples.length === 0 ? (
                <div className="gallery-empty">
                  <h3>暂无样本</h3>
                  <div className="empty-actions">
                    <button
                      type="button"
                      className="btn-secondary-pill"
                      onClick={() => switchWorkspace('viewfinder')}
                    >
                      前往取景
                    </button>
                    <button
                      type="button"
                      className="btn-primary-pill"
                      disabled={busy}
                      onClick={handleStartBatch}
                    >
                      快速合成样本
                    </button>
                  </div>
                </div>
              ) : gallerySamples.length === 0 ? (
                <div className="gallery-empty">
                  <h3>无匹配样本</h3>
                  <button
                    type="button"
                    className="btn-ghost-sm"
                    onClick={() => {
                      setGalleryClassFilter('all');
                      setGallerySplitFilter('all');
                      setGalleryBackdropFilter('all');
                    }}
                  >
                    重置筛选
                  </button>
                </div>
              ) : (
                <div className="gallery-grid">
                  {gallerySamples.map((s) => {
                    const clsId = splitPlan.classIndexByModelId.get(s.modelId) ?? 0;
                    const isVal = valIdSet.has(s.id);
                    let segPointsStr = '';
                    if (galleryShowSeg && s.segmentationNorm.length >= 6) {
                      const pts: string[] = [];
                      for (let i = 0; i < s.segmentationNorm.length; i += 2) {
                        pts.push(
                          `${(s.segmentationNorm[i] * s.resolution).toFixed(1)},${(s.segmentationNorm[i + 1] * s.resolution).toFixed(1)}`,
                        );
                      }
                      segPointsStr = pts.join(' ');
                    }
                    return (
                      <div
                        key={s.id}
                        className="gallery-card"
                        tabIndex={0}
                        onClick={() => setInspectingId(s.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setInspectingId(s.id);
                          }
                        }}
                      >
                        <div className="gallery-card-img">
                          <img src={s.thumbUrl} alt={s.modelName} loading="lazy" />
                          {!s.isNegative && (
                            <svg
                              className="thumb-svg"
                              viewBox={`0 0 ${s.resolution} ${s.resolution}`}
                              preserveAspectRatio="none"
                            >
                              {segPointsStr && (
                                <polygon points={segPointsStr} className="seg-poly-mini" />
                              )}
                              {galleryShowOBB && s.keypoints.length === 9 && (
                                <g className="hud-obb">
                                  {OBB_EDGES.map(([a, b], idx) => (
                                    <line
                                      key={idx}
                                      x1={s.keypoints[a].u}
                                      y1={s.keypoints[a].v}
                                      x2={s.keypoints[b].u}
                                      y2={s.keypoints[b].v}
                                      className="obb-edge"
                                    />
                                  ))}
                                </g>
                              )}
                              {galleryShowRotOBB && (
                                <polygon
                                  points={s.obb.corners.map(([x, y]) => `${x},${y}`).join(' ')}
                                  className="rot-obb-mini"
                                />
                              )}
                              {galleryShowBBox && (
                                <rect
                                  x={s.bbox.xmin}
                                  y={s.bbox.ymin}
                                  width={s.bbox.xmax - s.bbox.xmin}
                                  height={s.bbox.ymax - s.bbox.ymin}
                                  className="bbox-rect-mini"
                                />
                              )}
                            </svg>
                          )}
                          <span className={`split-badge ${isVal ? 'val' : 'train'}`}>
                            {isVal ? 'VAL' : 'TRAIN'}
                          </span>
                          <button
                            type="button"
                            className="card-del-btn"
                            disabled={busy}
                            aria-label="删除样本"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteSample(s.id);
                            }}
                          >
                            ✕
                          </button>
                        </div>
                        <div className="gallery-card-foot">
                          <span className="card-model-name" title={s.modelId}>
                            {s.isNegative ? '纯背景负样本' : `${clsId}: ${s.modelId.startsWith('custom_') ? s.modelName : s.modelId}`}
                          </span>
                          <span className="card-dist mono">
                            {s.isNegative ? 'NEG' : `${s.pose.distanceKm.toFixed(1)} km`}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {workspaceTab === 'analytics' && (
            <DatasetAnalyticsView
              samples={samples}
              splitPlan={splitPlan}
              onGoCapture={() => switchWorkspace('viewfinder')}
              onRunAutoSupplement={handleAutoSupplement}
              isBatchRunning={busy}
              theme={effectiveTheme}
            />
          )}
        </main>

        {/* Progressive-Disclosure Right Panel */}
        {workspaceTab === 'viewfinder' && (
          <aside className="inspector-rail" aria-label="合成与光学参数">
            <div
              ref={rightTabsRef}
              role="tablist"
              aria-label="控制面板模式"
              className="inspector-tabs"
              {...({ focusgroup: 'tablist nomemory' } as Record<string, string>)}
            >
              <button
                id="tab-batch"
                type="button"
                role="tab"
                aria-selected={rightTab === 'batch'}
                aria-controls="panel-batch"
                className="insp-tab"
                {...(rightTab === 'batch'
                  ? ({ focusgroupstart: '' } as Record<string, string>)
                  : {})}
                onClick={() => setRightTab('batch')}
              >
                批量合成
              </button>
              <button
                id="tab-manual"
                type="button"
                role="tab"
                aria-selected={rightTab === 'manual'}
                aria-controls="panel-manual"
                className="insp-tab"
                {...(rightTab === 'manual'
                  ? ({ focusgroupstart: '' } as Record<string, string>)
                  : {})}
                onClick={() => setRightTab('manual')}
              >
                手动调参
              </button>
            </div>

            <div
              id={rightTab === 'batch' ? 'panel-batch' : 'panel-manual'}
              role="tabpanel"
              aria-labelledby={rightTab === 'batch' ? 'tab-batch' : 'tab-manual'}
              className="inspector-scroll"
            >
              {rightTab === 'batch' ? (
                <div className="control-stack">
                  {/* 1. Scenario Presets */}
                  <div className="recipe-grid">
                    {DATASET_RECIPES.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        className={`recipe-card ${activeRecipeId === r.id ? 'active' : ''}`}
                        disabled={busy}
                        onClick={() => {
                          setActiveRecipeId(r.id);
                          setBatchConfig((prev) => ({ ...prev, ...r.patch }));
                          setManual((m) => ({
                            ...m,
                            ...(r.patch.noise !== undefined ? { noise: r.patch.noise } : {}),
                            ...(r.patch.backdrop !== undefined
                              ? {
                                  backdrop:
                                    r.patch.backdrop === 'mixed'
                                      ? 'earth_limb'
                                      : r.patch.backdrop,
                                }
                              : {}),
                          }));
                        }}
                      >
                        <strong>{r.label}</strong>
                        <span>{r.sub}</span>
                      </button>
                    ))}
                  </div>

                  {/* 2. Primary Count & Trigger Surface */}
                  <div className="batch-action-card">
                    <div className="field-row">
                      <span>姿态采样模式</span>
                      <select
                        className="auto-select"
                        value={batchConfig.strategy}
                        onChange={(e) =>
                          setBatchConfig((p) => ({
                            ...p,
                            strategy: e.target.value as SamplingStrategy,
                          }))
                        }
                      >
                        <option value="fibonacci_sphere">Fibonacci 球面均匀</option>
                        <option value="custom_trajectory">自定义姿态/距离轨迹</option>
                        <option value="flyby_sequence">随机交会连续轨迹</option>
                        <option value="random_so3">SO(3) 全姿态随机</option>
                      </select>
                    </div>

                    <div className="field-row">
                      <span>每款采集张数</span>
                      <input
                        type="number"
                        min={CAPTURE_LIMITS.samplesPerModel[0]}
                        max={CAPTURE_LIMITS.samplesPerModel[1]}
                        className="num-input mono"
                        value={inputNumber(batchConfig.samplesPerModel)}
                        onChange={(e) =>
                          setBatchConfig((p) => ({
                            ...p,
                              samplesPerModel: e.target.valueAsNumber,
                          }))
                        }
                      />
                    </div>

                    <div className="batch-scope-row">
                      <span>
                        已选 <strong className="mono">{targetModelCount}</strong> 款 · 预计{' '}
                        <strong className="mono">{batchIssue ? '—' : expectedTotalCount}</strong> 张
                      </span>
                      <div className="batch-select-links">
                        <button
                          type="button"
                          onClick={() =>
                            setCheckedModelIds(new Set(catalog.map((m) => m.id)))
                          }
                        >
                          全部{catalog.length}款
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCheckedModelIds(
                              activeModelId ? new Set([activeModelId]) : new Set(),
                            )
                          }
                        >
                          仅当前
                        </button>
                      </div>
                    </div>

                    <label className="field-row cache-meter" title="仅统计原图、噪声图、掩膜和缩略图的 Blob 大小，不含画布和显存">
                      <span>图像缓存 <strong className="mono">{formatSize(usedBytes)}</strong></span>
                      <select
                        className="auto-select mono"
                        aria-label="图像缓存预算"
                        value={budgetMiB}
                        disabled={busy}
                        onChange={(e) => setBudgetMiB(Number(e.target.value))}
                      >
                        {[512, 1024, 2048, 4096].map((size) => (
                          <option key={size} value={size} disabled={usedBytes > size * MIB}>
                            {size < 1024 ? '512 MiB' : size / 1024 + ' GiB'}
                          </option>
                        ))}
                      </select>
                    </label>
                    {!batchProgress && batchIssue && <div role="alert" className="input-warning">{batchIssue}</div>}
                    {!batchProgress && !batchIssue && (mayExceedZip || estimate.warning) && (
                      <div className="input-warning">预计超出 ZIP 容量，请分批合成或直接写入文件夹。</div>
                    )}
                    {batchProgress ? (
                      <div className="batch-progress-box">
                        <div className="progress-meta">
                          <span>
                            {batchProgress.currentModelName} ({batchProgress.completed}/
                            {batchProgress.total})
                            {batchProgress.skipped > 0 && ` · 已跳过 ${batchProgress.skipped} 张`}
                          </span>
                          <span className="mono">{batchProgress.samplesPerSec}/s</span>
                        </div>
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{
                              width: `${Math.round((batchProgress.completed / Math.max(1, batchProgress.total)) * 100)}%`,
                            }}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn-stop-batch"
                          disabled={task?.cancelling}
                          onClick={handleStopBatch}
                        >
                          {task?.cancelling ? '正在停止…' : '停止合成'}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn-run-batch"
                        disabled={busy || !!batchIssue || !targetModelCount}
                        onClick={handleStartBatch}
                      >
                        {batchIssue ? '请修正参数' : `开始合成 (${expectedTotalCount} 张)`}
                      </button>
                    )}
                  </div>

                  {/* 3. Controllable Trajectory & Sweep Studio (Phase 2 Priority 3) */}
                  {batchConfig.strategy === 'custom_trajectory' && (
                    <div className="trajectory-studio-card">
                      <div className="traj-head">
                        <strong>可控姿态与距离轨迹工作台</strong>
                        <span className="mono">{batchConfig.trajectoryWaypoints.length} 节点</span>
                      </div>

                      <div className="traj-template-grid">
                        {TRAJECTORY_TEMPLATES.map((tpl) => (
                          <button
                            key={tpl.id}
                            type="button"
                            className="traj-tpl-btn"
                            onClick={() => {
                              setIsRecordingTrajectory(false);
                              setBatchConfig((p) => ({
                                ...p,
                                trajectoryWaypoints: tpl.waypoints.map((w) => ({
                                  ...w,
                                  eulerDeg: [...w.eulerDeg],
                                })),
                              }));
                              const first = tpl.waypoints[0];
                              handleManualChange({
                                eulerDeg: [...first.eulerDeg],
                                distanceKm: first.distanceKm,
                                shiftX: first.shiftX ?? 0,
                                shiftY: first.shiftY ?? 0,
                              });
                              setTrajectoryProgress(0);
                            }}
                          >
                            {tpl.label}
                          </button>
                        ))}
                      </div>

                      <div className="traj-record-row">
                        <button
                          type="button"
                          className={`btn-ghost-sm ${isRecordingTrajectory ? 'rec-active' : ''}`}
                          onClick={() => {
                            if (!isRecordingTrajectory) {
                              setIsPreviewingTrajectory(false);
                              setBatchConfig((p) => ({
                                ...p,
                                trajectoryWaypoints: [
                                  {
                                    id: `rec_init_${Date.now()}`,
                                    eulerDeg: [...manual.eulerDeg],
                                    distanceKm: manual.distanceKm,
                                    shiftX: manual.shiftX,
                                    shiftY: manual.shiftY,
                                  },
                                ],
                              }));
                              setIsRecordingTrajectory(true);
                              showToast('已开启视口轨迹录制：在取景器拖拽旋转或滚轮缩放即可采样');
                            } else {
                              setIsRecordingTrajectory(false);
                              showToast(
                                `轨迹录制完成，共记录 ${batchConfig.trajectoryWaypoints.length} 个关键节点`,
                              );
                            }
                          }}
                        >
                          {isRecordingTrajectory ? '■ 停止录制' : '● 视口拖拽录制'}
                        </button>

                        <button
                          type="button"
                          className="btn-ghost-sm"
                          disabled={!!trajectoryIssue || busy}
                          onClick={() => {
                            setIsRecordingTrajectory(false);
                            setAutoTurntable(false);
                            setIsPreviewingTrajectory((v) => !v);
                          }}
                        >
                          {isPreviewingTrajectory ? '⏸ 暂停预览' : '▶ 预览轨迹'}
                        </button>
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>轨迹时间轴进度</span>
                          <strong className="mono">{Math.round(trajectoryProgress * 100)}%</strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={1}
                          step={0.01}
                          value={trajectoryProgress}
                          disabled={!!trajectoryIssue || busy}
                          onChange={(e) => handleScrubTrajectory(Number(e.target.value))}
                        />
                      </div>

                      <div className="traj-waypoint-list">
                        {batchConfig.trajectoryWaypoints.map((wp, idx) => (
                          <div key={wp.id} className="traj-wp-item">
                            <div className="traj-wp-head">
                              <span className="mono">#{idx + 1}</span>
                              <div className="traj-wp-actions">
                                <button
                                  type="button"
                                  className="traj-mini-btn"
                                  title="取当前 3D 视口姿态与距离"
                                  onClick={() =>
                                    setBatchConfig((p) => {
                                      const next = [...p.trajectoryWaypoints];
                                      next[idx] = {
                                        ...next[idx],
                                        eulerDeg: [...manual.eulerDeg],
                                        distanceKm: manual.distanceKm,
                                        shiftX: manual.shiftX,
                                        shiftY: manual.shiftY,
                                      };
                                      return { ...p, trajectoryWaypoints: next };
                                    })
                                  }
                                >
                                  ⌖ 取当前
                                </button>
                                {batchConfig.trajectoryWaypoints.length > 2 && (
                                  <button
                                    type="button"
                                    className="traj-mini-btn danger"
                                    title="移除该节点"
                                    onClick={() =>
                                      setBatchConfig((p) => ({
                                        ...p,
                                        trajectoryWaypoints: p.trajectoryWaypoints.filter(
                                          (_, k) => k !== idx,
                                        ),
                                      }))
                                    }
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>
                            <div className="traj-wp-inputs">
                              {(['X', 'Y', 'Z'] as const).map((ax, aIdx) => (
                                <label key={ax}>
                                  <span>{ax}°</span>
                                  <input
                                    type="number"
                                    step={5}
                                    className="mono"
                                    value={inputNumber(wp.eulerDeg[aIdx])}
                                    onChange={(e) => {
                                      const val = e.target.valueAsNumber;
                                      setBatchConfig((p) => {
                                        const next = [...p.trajectoryWaypoints];
                                        const nextEuler: [number, number, number] = [
                                          ...next[idx].eulerDeg,
                                        ];
                                        nextEuler[aIdx] = val;
                                        next[idx] = { ...next[idx], eulerDeg: nextEuler };
                                        return { ...p, trajectoryWaypoints: next };
                                      });
                                    }}
                                  />
                                </label>
                              ))}
                              <label>
                                <span>km</span>
                                <input
                                  type="number"
                                  min={CAPTURE_LIMITS.distanceKm[0]}
                                  max={CAPTURE_LIMITS.distanceKm[1]}
                                  step={0.1}
                                  className="mono"
                                  value={inputNumber(wp.distanceKm)}
                                  onChange={(e) => {
                                    const val = e.target.valueAsNumber;
                                    setBatchConfig((p) => {
                                      const next = [...p.trajectoryWaypoints];
                                      next[idx] = { ...next[idx], distanceKm: val };
                                      return { ...p, trajectoryWaypoints: next };
                                    });
                                  }}
                                />
                              </label>
                            </div>
                          </div>
                        ))}
                      </div>

                      <button
                        type="button"
                        className="btn-ghost-sm full-width"
                        onClick={() =>
                          setBatchConfig((p) => ({
                            ...p,
                            trajectoryWaypoints: [
                              ...p.trajectoryWaypoints,
                              {
                                id: `wp_${Date.now()}`,
                                eulerDeg: [...manual.eulerDeg],
                                distanceKm: manual.distanceKm,
                                shiftX: manual.shiftX,
                                shiftY: manual.shiftY,
                              },
                            ],
                          }))
                        }
                      >
                        + 添加当前视口为轨迹节点
                      </button>
                    </div>
                  )}

                  {/* 4. Decoupled Clean & Noisy Instant Switcher (Phase 2 Priority 4) */}
                  {samples.length > 0 && (
                    <div className="decoupled-noise-card">
                      <div className="field-row">
                        <span>复用原图 · 实时噪声解耦</span>
                        <span className="summary-meta">免重渲染</span>
                      </div>
                      <div className="seg-group full-seg">
                        {(
                          [
                            ['none', '无噪'],
                            ['low', '轻度'],
                            ['medium', '中度'],
                            ['high', '强噪'],
                          ] as const
                        ).map(([np, lbl]) => (
                          <button
                            key={np}
                            type="button"
                            disabled={busy}
                            className={`seg-btn ${activeSampleNoise === np ? 'active' : ''}`}
                            onClick={() => void handleSwitchDatasetNoise(np)}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* 5. Native <details> Progressive Disclosure for Advanced Controls */}
                  <details className="mwg-accordion">
                    <summary>
                      <span>采样与相机光学</span>
                      <span className="summary-meta">
                        {STRATEGY_SHORT[batchConfig.strategy]} · {batchConfig.resolution}px
                      </span>
                    </summary>
                    <div className="accordion-body">
                      <div className="field-row">
                        <span>镜头模式</span>
                        <div className="seg-group">
                          <button
                            type="button"
                            className={`seg-btn ${batchConfig.opticsMode === 'auto_fit' ? 'active' : ''}`}
                            onClick={() =>
                              setBatchConfig((p) => ({
                                ...p,
                                opticsMode: 'auto_fit' as OpticsMode,
                              }))
                            }
                          >
                            自适应
                          </button>
                          <button
                            type="button"
                            className={`seg-btn ${batchConfig.opticsMode === 'physical_fixed' ? 'active' : ''}`}
                            onClick={() =>
                              setBatchConfig((p) => ({
                                ...p,
                                opticsMode: 'physical_fixed' as OpticsMode,
                              }))
                            }
                          >
                            固定镜头
                          </button>
                        </div>
                      </div>

                      {(batchConfig.opticsMode === 'physical_fixed' || opticsIssue) && (
                        <div className="field-row">
                          <span>焦距 / 靶面 (mm)</span>
                          <div className="dual-num">
                            <input
                              type="number"
                              min={CAPTURE_LIMITS.focalLengthMm[0]}
                              max={CAPTURE_LIMITS.focalLengthMm[1]}
                              className="num-input mono"
                              value={inputNumber(batchConfig.focalLengthMm)}
                              onChange={(e) =>
                                setBatchConfig((p) => ({
                                  ...p,
                                  focalLengthMm: e.target.valueAsNumber,
                                }))
                              }
                            />
                            <span>/</span>
                            <input
                              type="number"
                              min={CAPTURE_LIMITS.sensorSizeMm[0]}
                              max={CAPTURE_LIMITS.sensorSizeMm[1]}
                              step={0.1}
                              className="num-input mono"
                              value={inputNumber(batchConfig.sensorSizeMm)}
                              onChange={(e) =>
                                setBatchConfig((p) => ({
                                  ...p,
                                  sensorSizeMm: e.target.valueAsNumber,
                                }))
                              }
                            />
                          </div>
                        </div>
                      )}

                      <div className="field-row">
                        <span>分辨率</span>
                        <div className="seg-group">
                          {([512, 640, 1024] as ResolutionOption[]).map((r) => (
                            <button
                              key={r}
                              type="button"
                              className={`seg-btn ${batchConfig.resolution === r ? 'active' : ''}`}
                              onClick={() => setBatchConfig((p) => ({ ...p, resolution: r }))}
                            >
                              {r}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="field-row">
                        <span>色彩通道</span>
                        <div className="seg-group">
                          <button
                            type="button"
                            className={`seg-btn ${batchConfig.colorMode === 'mono' ? 'active' : ''}`}
                            onClick={() => setBatchConfig((p) => ({ ...p, colorMode: 'mono' }))}
                          >
                            灰度
                          </button>
                          <button
                            type="button"
                            className={`seg-btn ${batchConfig.colorMode === 'rgb' ? 'active' : ''}`}
                            onClick={() => setBatchConfig((p) => ({ ...p, colorMode: 'rgb' }))}
                          >
                            RGB
                          </button>
                        </div>
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>Train 比例</span>
                          <strong className="mono">
                            {Math.round(batchConfig.trainSplitRatio * 100)}%
                          </strong>
                        </div>
                        <input
                          type="range"
                          min={0.6}
                          max={0.95}
                          step={0.05}
                          value={batchConfig.trainSplitRatio}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              trainSplitRatio: Number(e.target.value),
                            }))
                          }
                        />
                      </div>

                      <label className="check-row">
                        <input
                          type="checkbox"
                          checked={batchConfig.includeMasks}
                          onChange={(e) =>
                            setBatchConfig((p) => ({ ...p, includeMasks: e.target.checked }))
                          }
                        />
                        <span>导出 PNG 分割掩码</span>
                      </label>

                      <div className="field-row">
                        <span>随机种子</span>
                        <input
                          type="number"
                          min={CAPTURE_LIMITS.seed[0]}
                          max={CAPTURE_LIMITS.seed[1]}
                          className="num-input mono seed-input"
                          value={inputNumber(batchConfig.seed)}
                          onChange={(e) =>
                            setBatchConfig((p) => ({ ...p, seed: e.target.valueAsNumber }))
                          }
                        />
                      </div>
                    </div>
                  </details>

                  <details className="mwg-accordion">
                    <summary>
                      <span>背景域与传感器噪声</span>
                      <span className="summary-meta">
                        {BACKDROP_SHORT[batchConfig.backdrop]} ·{' '}
                        {batchConfig.noise === 'none' ? '无噪' : batchConfig.noise}
                      </span>
                    </summary>
                    <div className="accordion-body">
                      <div className="field-row">
                        <span>距离范围 (km)</span>
                        <div className="dual-num">
                          <input
                            type="number"
                            min={CAPTURE_LIMITS.batchDistanceKm[0]}
                            max={CAPTURE_LIMITS.batchDistanceKm[1]}
                            className="num-input mono"
                            value={inputNumber(batchConfig.distanceRangeKm[0])}
                            onChange={(e) =>
                              setBatchConfig((p) => ({
                                ...p,
                                distanceRangeKm: [
                                  e.target.valueAsNumber,
                                  p.distanceRangeKm[1],
                                ],
                              }))
                            }
                          />
                          <span>~</span>
                          <input
                            type="number"
                            min={CAPTURE_LIMITS.batchDistanceKm[0]}
                            max={CAPTURE_LIMITS.batchDistanceKm[1]}
                            className="num-input mono"
                            value={inputNumber(batchConfig.distanceRangeKm[1])}
                            onChange={(e) =>
                              setBatchConfig((p) => ({
                                ...p,
                                distanceRangeKm: [
                                  p.distanceRangeKm[0],
                                  e.target.valueAsNumber,
                                ],
                              }))
                            }
                          />
                        </div>
                      </div>

                      <div className="field-row">
                        <span>背景域</span>
                        <select
                          className="auto-select"
                          value={batchConfig.backdrop}
                          onChange={(e) => {
                            const nextMode = e.target.value as BackdropMode;
                            setBatchConfig((p) => ({
                              ...p,
                              backdrop: nextMode,
                            }));
                            handleManualChange({
                              backdrop:
                                nextMode === 'mixed'
                                  ? manual.backdrop === 'black'
                                    ? 'earth_limb'
                                    : manual.backdrop
                                  : nextMode,
                            });
                          }}
                        >
                          <option value="black">纯净深空 (#000000)</option>
                          <option value="starfield">深空星场</option>
                          <option value="earth_limb">大气边缘</option>
                          <option value="earth_nadir">低轨云海</option>
                          <option value="mixed">四域混合</option>
                        </select>
                      </div>

                      {batchConfig.backdrop !== 'black' && (
                        <button
                          type="button"
                          className="btn-ghost-sm full-width"
                          onClick={() => {
                            setBackdropSeed((s) => s + 137);
                            if (batchConfig.backdrop === 'mixed') {
                              const cycle: ConcreteBackdrop[] = [
                                'starfield',
                                'earth_limb',
                                'earth_nadir',
                              ];
                              const curIdx = cycle.indexOf(manual.backdrop);
                              handleManualChange({
                                backdrop: cycle[(curIdx + 1) % cycle.length],
                              });
                            }
                          }}
                        >
                          {batchConfig.backdrop === 'mixed'
                            ? '切换混合背景预览与纹理种子'
                            : '切换背景纹理种子'}
                        </button>
                      )}

                      <div className="field-row">
                        <span>传感器噪声</span>
                        <select
                          className="auto-select"
                          value={batchConfig.noise}
                          disabled={task?.kind === 'noise'}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              noise: e.target.value as NoisePreset,
                            }))
                          }
                        >
                          <option value="none">无噪 (不输出噪声图)</option>
                          <option value="low">轻度 (高斯+泊松)</option>
                          <option value="medium">中度 (高斯+泊松)</option>
                          <option value="high">强噪 (低照度极限)</option>
                        </select>
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>全画幅偏心幅度</span>
                          <strong className="mono">
                            {Math.round(batchConfig.maxShiftRatio * 100)}%
                          </strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={CAPTURE_LIMITS.shift[1]}
                          step={0.01}
                          value={batchConfig.maxShiftRatio}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              maxShiftRatio: Number(e.target.value),
                            }))
                          }
                        />
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>纯背景负样本比例</span>
                          <strong className="mono">
                            {Math.round(batchConfig.negativeRatio * 100)}%
                          </strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={0.25}
                          step={0.01}
                          value={batchConfig.negativeRatio}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              negativeRatio: Number(e.target.value),
                            }))
                          }
                        />
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>杂散光概率</span>
                          <strong className="mono">
                            {Math.round(batchConfig.strayLightProb * 100)}%
                          </strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={0.8}
                          step={0.05}
                          value={batchConfig.strayLightProb}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              strayLightProb: Number(e.target.value),
                            }))
                          }
                        />
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>运动拖尾上限</span>
                          <strong className="mono">
                            {batchConfig.maxMotionBlurPx.toFixed(1)} px
                          </strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={4}
                          step={0.2}
                          value={batchConfig.maxMotionBlurPx}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              maxMotionBlurPx: Number(e.target.value),
                            }))
                          }
                        />
                      </div>

                      <label className="check-row">
                        <input
                          type="checkbox"
                          checked={batchConfig.randomizeSun}
                          onChange={(e) =>
                            setBatchConfig((p) => ({ ...p, randomizeSun: e.target.checked }))
                          }
                        />
                        <span>随机太阳光照相角</span>
                      </label>

                      <label className="check-row">
                        <input
                          type="checkbox"
                          checked={batchConfig.allowEdgeTruncation}
                          onChange={(e) =>
                            setBatchConfig((p) => ({
                              ...p,
                              allowEdgeTruncation: e.target.checked,
                            }))
                          }
                        />
                        <span>允许边缘部分截断（默认关闭，跳过目标超出画面的帧）</span>
                      </label>
                    </div>
                  </details>

                  <details className="mwg-accordion">
                    <summary>
                      <span>姿态球面覆盖</span>
                      <span className="summary-meta mono">{sphereCoveragePct}%</span>
                    </summary>
                    <div className="accordion-body">
                      <CoverageSphere
                        samples={samples}
                        activeModelId={activeModelId}
                        liveViewDirection={telemetry.viewDirectionBody}
                        theme={effectiveTheme}
                      />
                      {activeModel && telemetry.vertexCount > 0 && (
                        <div className="mesh-telemetry-foot mono">
                          {telemetry.vertexCount.toLocaleString()} 顶点 ·{' '}
                          {telemetry.dimensionsM.join('×')} m
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              ) : (
                /* Manual Single-Frame Controls + Live Left-Handed Pose Verification */
                <div className="control-stack">
                  <div className="batch-action-card">
                    <div className="field-row">
                      <strong>单帧姿态与距离控制</strong>
                      <button
                        type="button"
                        className="btn-ghost-sm"
                        title="姿态归零并正对目标，验收左手系 SatQuat={1,0,0,0} 与 CamQuat={0.5,0.5,-0.5,0.5}"
                        onClick={() =>
                          handleManualChange({
                            eulerDeg: [0, 0, 0],
                            shiftX: 0,
                            shiftY: 0,
                            distanceKm: 20,
                          })
                        }
                      >
                        归零验收自测
                      </button>
                    </div>

                    {(['俯仰 X', '偏航 Y', '滚转 Z'] as const).map((axisLabel, idx) => (
                      <div className="slider-block" key={axisLabel}>
                        <div className="field-row">
                          <span>{axisLabel} (°)</span>
                          <input
                            type="number"
                            min={-180}
                            max={180}
                            step={1}
                            className="num-input mono"
                            value={Number(manual.eulerDeg[idx].toFixed(6))}
                            onChange={(e) => {
                              const next: [number, number, number] = [...manual.eulerDeg];
                              next[idx] = Number(e.target.value) || 0;
                              handleManualChange({ eulerDeg: next });
                            }}
                          />
                        </div>
                        <input
                          type="range"
                          min={-180}
                          max={180}
                          step={0.5}
                          value={manual.eulerDeg[idx]}
                          onChange={(e) => {
                            const next: [number, number, number] = [...manual.eulerDeg];
                            next[idx] = Number(e.target.value);
                            handleManualChange({ eulerDeg: next });
                          }}
                        />
                      </div>
                    ))}

                    <div className="slider-block">
                      <div className="field-row">
                        <span>拍摄距离</span>
                        <strong className="mono">{manual.distanceKm.toFixed(1)} km</strong>
                      </div>
                      <input
                        type="range"
                        min={CAPTURE_LIMITS.distanceKm[0]}
                        max={CAPTURE_LIMITS.distanceKm[1]}
                        step={0.5}
                        value={manual.distanceKm}
                        onChange={(e) =>
                          handleManualChange({ distanceKm: Number(e.target.value) })
                        }
                      />
                    </div>

                    <div className="slider-block">
                      <div className="field-row">
                        <span>偏心 X / Y</span>
                        <strong className="mono">
                          {manual.shiftX.toFixed(2)}, {manual.shiftY.toFixed(2)}
                        </strong>
                      </div>
                      <div className="dual-range-row">
                        <input
                          type="range"
                          min={CAPTURE_LIMITS.shift[0]}
                          max={CAPTURE_LIMITS.shift[1]}
                          step={0.01}
                          aria-label="水平偏心"
                          value={manual.shiftX}
                          onChange={(e) =>
                            handleManualChange({ shiftX: Number(e.target.value) })
                          }
                        />
                        <input
                          type="range"
                          min={CAPTURE_LIMITS.shift[0]}
                          max={CAPTURE_LIMITS.shift[1]}
                          step={0.01}
                          aria-label="垂直偏心"
                          value={manual.shiftY}
                          onChange={(e) =>
                            handleManualChange({ shiftY: Number(e.target.value) })
                          }
                        />
                      </div>
                    </div>
                  </div>

                  {/* Live Left-Handed Pose & Phase 1 Six-Angle Readout Card */}
                  <details className="mwg-accordion" open>
                    <summary>
                      <span>左手系四元数与 6 球面角</span>
                      <span className="summary-meta mono">W, X, Y, Z</span>
                    </summary>
                    <div className="accordion-body">
                      <div className="pose-readout-grid mono">
                        <div>
                          <label>SatQuat (W, X, Y, Z)</label>
                          <strong>
                            {telemetry.satQuatWXYZ.W}, {telemetry.satQuatWXYZ.X},{' '}
                            {telemetry.satQuatWXYZ.Y}, {telemetry.satQuatWXYZ.Z}
                          </strong>
                        </div>
                        <div>
                          <label>CamQuat (W, X, Y, Z)</label>
                          <strong>
                            {telemetry.camQuatWXYZ.W}, {telemetry.camQuatWXYZ.X},{' '}
                            {telemetry.camQuatWXYZ.Y}, {telemetry.camQuatWXYZ.Z}
                          </strong>
                        </div>
                        <div>
                          <label>平面投影角 αx,y,z (°)</label>
                          <strong>
                            {telemetry.sixAngles.alphaDeg.map((v) => v.toFixed(1)).join(', ')}
                          </strong>
                        </div>
                        <div>
                          <label>空间极角 βx,y,z (°)</label>
                          <strong>
                            {telemetry.sixAngles.betaDeg.map((v) => v.toFixed(1)).join(', ')}
                          </strong>
                        </div>
                      </div>

                      <div className="field-row">
                        <span>载荷相机安装角 (°)</span>
                        <div className="dual-num">
                          {([0, 1, 2] as const).map((idx) => (
                            <input
                              key={idx}
                              type="number"
                              step={5}
                              aria-label={`载荷相机安装角轴 ${idx + 1}`}
                              className="num-input mono"
                              style={{ width: '44px' }}
                              value={manual.payloadMountEulerDeg[idx]}
                              onChange={(e) => {
                                const next: [number, number, number] = [
                                  ...manual.payloadMountEulerDeg,
                                ];
                                next[idx] = Number(e.target.value) || 0;
                                handleManualChange({ payloadMountEulerDeg: next });
                                setBatchConfig((p) => ({ ...p, payloadMountEulerDeg: next }));
                              }}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  </details>

                  <details className="mwg-accordion">
                    <summary>
                      <span>光照与太空背景</span>
                      <span className="summary-meta">{BACKDROP_SHORT[manual.backdrop]}</span>
                    </summary>
                    <div className="accordion-body">
                      <div className="field-row">
                        <span>背景域</span>
                        <select
                          className="auto-select"
                          value={manual.backdrop}
                          onChange={(e) =>
                            // Preview/shutter only: never silently rewrites the batch recipe's backdrop
                            handleManualChange({ backdrop: e.target.value as ConcreteBackdrop })
                          }
                        >
                          <option value="black">纯净深空 (#000000)</option>
                          <option value="starfield">深空星场</option>
                          <option value="earth_limb">大气边缘</option>
                          <option value="earth_nadir">低轨云海</option>
                        </select>
                      </div>

                      {manual.backdrop !== 'black' && (
                        <button
                          type="button"
                          className="btn-ghost-sm full-width"
                          onClick={() => setBackdropSeed((s) => s + 137)}
                        >
                          切换背景纹理种子
                        </button>
                      )}

                      <div className="slider-block">
                        <div className="field-row">
                          <span>太阳方位角</span>
                          <strong className="mono">{manual.sunAzimuthDeg.toFixed(0)}°</strong>
                        </div>
                        <input
                          type="range"
                          min={-180}
                          max={180}
                          step={1}
                          value={manual.sunAzimuthDeg}
                          onChange={(e) =>
                            handleManualChange({ sunAzimuthDeg: Number(e.target.value) })
                          }
                        />
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>太阳高度角</span>
                          <strong className="mono">{manual.sunElevationDeg.toFixed(0)}°</strong>
                        </div>
                        <input
                          type="range"
                          min={-85}
                          max={85}
                          step={1}
                          value={manual.sunElevationDeg}
                          onChange={(e) =>
                            handleManualChange({ sunElevationDeg: Number(e.target.value) })
                          }
                        />
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>杂散光耀斑</span>
                          <strong className="mono">{Math.round(manual.strayLight * 100)}%</strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={0.85}
                          step={0.05}
                          value={manual.strayLight}
                          onChange={(e) =>
                            handleManualChange({ strayLight: Number(e.target.value) })
                          }
                        />
                      </div>
                    </div>
                  </details>

                  <details className="mwg-accordion">
                    <summary>
                      <span>镜头与传感器噪声</span>
                      <span className="summary-meta">
                        {manual.resolution}px · {manual.noise === 'none' ? '无噪' : manual.noise}
                      </span>
                    </summary>
                    <div className="accordion-body">
                      <div className="field-row">
                        <span>镜头模式</span>
                        <div className="seg-group">
                          <button
                            type="button"
                            className={`seg-btn ${manual.opticsMode === 'auto_fit' ? 'active' : ''}`}
                            onClick={() => handleManualChange({ opticsMode: 'auto_fit' })}
                          >
                            自适应
                          </button>
                          <button
                            type="button"
                            className={`seg-btn ${manual.opticsMode === 'physical_fixed' ? 'active' : ''}`}
                            onClick={() => handleManualChange({ opticsMode: 'physical_fixed' })}
                          >
                            固定镜头
                          </button>
                        </div>
                      </div>

                      <div className="field-row">
                        <span>分辨率</span>
                        <div className="seg-group">
                          {([512, 640, 1024] as ResolutionOption[]).map((r) => (
                            <button
                              key={r}
                              type="button"
                              className={`seg-btn ${manual.resolution === r ? 'active' : ''}`}
                              onClick={() => handleManualChange({ resolution: r })}
                            >
                              {r}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="field-row">
                        <span>拍照成片色彩</span>
                        <div className="seg-group">
                          <button
                            type="button"
                            className={`seg-btn ${manual.colorMode === 'mono' ? 'active' : ''}`}
                            onClick={() =>
                              handleManualChange({ colorMode: 'mono' as SensorColorMode })
                            }
                          >
                            灰度
                          </button>
                          <button
                            type="button"
                            className={`seg-btn ${manual.colorMode === 'rgb' ? 'active' : ''}`}
                            onClick={() =>
                              handleManualChange({ colorMode: 'rgb' as SensorColorMode })
                            }
                          >
                            彩色
                          </button>
                        </div>
                      </div>

                      <div className="field-row">
                        <span>抓拍噪声档位</span>
                        <select
                          className="auto-select"
                          value={manual.noise}
                          disabled={task?.kind === 'noise'}
                          onChange={(e) =>
                            handleManualChange({ noise: e.target.value as NoisePreset })
                          }
                        >
                          <option value="none">无噪</option>
                          <option value="low">轻度</option>
                          <option value="medium">中度</option>
                          <option value="high">强噪</option>
                        </select>
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>光学弥散 (PSF)</span>
                          <strong className="mono">{manual.psfBlurPx.toFixed(1)} px</strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={2.5}
                          step={0.1}
                          value={manual.psfBlurPx}
                          onChange={(e) =>
                            handleManualChange({ psfBlurPx: Number(e.target.value) })
                          }
                        />
                      </div>

                      <div className="slider-block">
                        <div className="field-row">
                          <span>运动拖尾</span>
                          <strong className="mono">{manual.motionBlurPx.toFixed(1)} px</strong>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={4}
                          step={0.2}
                          value={manual.motionBlurPx}
                          onChange={(e) =>
                            handleManualChange({ motionBlurPx: Number(e.target.value) })
                          }
                        />
                      </div>
                    </div>
                  </details>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      <DatasetInspectorModal
        sample={inspectingSample}
        classId={
          inspectingSample
            ? (splitPlan.classIndexByModelId.get(inspectingSample.modelId) ?? 0)
            : 0
        }
        onClose={() => setInspectingId(null)}
        deleteDisabled={busy}
        onDelete={handleDeleteSample}
        onNavigate={navigateInspector}
      />

      {/* Native Modal Confirmation `<dialog>` (`dialog` guide) */}
      <dialog
        ref={confirmClearDialogRef}
        className="confirm-dialog"
        aria-labelledby="confirm-clear-title"
        onClose={handleConfirmClearClose}
      >
        <form method="dialog" className="confirm-dialog-form">
          <h2 id="confirm-clear-title">清空当前数据集？</h2>
          <p>
            当前工作区共有 <strong className="mono">{samples.length}</strong> 张已采集样本，清空后不可撤销。
          </p>
          <div className="confirm-dialog-actions">
            <button type="submit" value="cancel" className="btn-ghost-sm" autoFocus>
              取消
            </button>
            <button type="submit" value="confirm" className="btn-danger-solid">
              确认清空
            </button>
          </div>
        </form>
      </dialog>

      {/* Top-Layer Manual Popover Toast */}
      <div ref={toastRef} popover="manual" className="studio-toast" role="status">
        {toastMessage}
      </div>
    </div>
  );
}
