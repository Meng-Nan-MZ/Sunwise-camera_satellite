import { useCallback, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type {
  LiveTelemetry,
  ManualCameraState,
  SatelliteModel,
  SensorColorMode,
} from '../types.ts';
import {
  configureCalibratedCamera,
  configureSolarLighting,
  loadCachedSatelliteModel,
  releaseCachedSatelliteModel,
  type LoadedSatelliteAsset,
} from '../core/captureEngine.ts';
import { computeSolarPhaseAngleDeg, projectTargetAnnotations } from '../core/projection.ts';
import { computeSixSphericalAngles } from '../core/poseTruth.ts';
import { viewfinderFrameKey } from '../core/viewfinder.ts';
import { CAPTURE_LIMITS } from '../core/validation.ts';
import {
  drawOpticalStrayLight,
  drawSpaceBackdrop,
  ensureSpaceBackdropLoaded,
} from '../core/spaceBackdrop.ts';
import { syncPopoverFallbackPosition, useRovingFocusGroupFallback } from '../utils/dom.ts';

export const OBB_EDGES: readonly [number, number][] = [
  [1, 2],
  [2, 4],
  [4, 3],
  [3, 1],
  [5, 6],
  [6, 8],
  [8, 7],
  [7, 5],
  [1, 5],
  [2, 6],
  [3, 7],
  [4, 8],
];

interface ContentVisibilityAutoStateChangeEvent extends Event {
  readonly skipped: boolean;
}

interface Props {
  model: SatelliteModel | null;
  classIndex: number;
  manual: ManualCameraState;
  backdropSeed: number;
  isActive?: boolean;
  isCapturing: boolean;
  autoTurntable: boolean;
  setAutoTurntable: (enabled: boolean) => void;
  isPreviewingTrajectory: boolean;
  isBatchRunning: boolean;
  redrawRevision: number;
  isRecordingTrajectory?: boolean;
  recordedWaypointCount?: number;
  onRecordWaypoint?: (
    eulerDeg: [number, number, number],
    distanceKm: number,
    shiftX: number,
    shiftY: number,
  ) => void;
  onManualChange: (patch: Partial<ManualCameraState>) => void;
  onShutter: () => void;
  onRandomizeFrame: () => void;
  onTelemetry: (telemetry: LiveTelemetry) => void;
}

const PRESET_EULERS: { label: string; euler: [number, number, number]; key: string; hint: string }[] = [
  { label: '等轴测', euler: [22, -36, 8], key: 'Digit1', hint: '1' },
  { label: '正前 (归零)', euler: [0, 0, 0], key: 'Digit2', hint: '2' },
  { label: '正后', euler: [0, 180, 0], key: 'Digit3', hint: '3' },
  { label: '左侧', euler: [0, -90, 0], key: 'Digit4', hint: '4' },
  { label: '右侧', euler: [0, 90, 0], key: 'Digit5', hint: '5' },
  { label: '俯视', euler: [90, 0, 0], key: 'Digit6', hint: '6' },
  { label: '仰视', euler: [-90, 0, 0], key: 'Digit7', hint: '7' },
];

const INITIAL_SAT_QUAT = { W: 1, X: 0, Y: 0, Z: 0 };
const INITIAL_CAM_QUAT = { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 };
const INITIAL_SIX_ANGLES = computeSixSphericalAngles(INITIAL_SAT_QUAT, INITIAL_CAM_QUAT);

export default function OpticalViewfinder({
  model,
  classIndex,
  manual,
  backdropSeed,
  isActive = true,
  isCapturing,
  autoTurntable,
  setAutoTurntable,
  isPreviewingTrajectory,
  isBatchRunning,
  redrawRevision,
  isRecordingTrajectory = false,
  recordedWaypointCount = 0,
  onRecordWaypoint,
  onManualChange,
  onShutter,
  onRandomizeFrame,
  onTelemetry,
}: Props) {
  const shellRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const backdropCanvasRef = useRef<HTMLCanvasElement>(null);
  const glareCanvasRef = useRef<HTMLCanvasElement>(null);
  const webglHostRef = useRef<HTMLDivElement>(null);

  const [stageSize, setStageSize] = useState({ width: 960, height: 640 });
  const [loadingState, setLoadingState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorText, setErrorText] = useState('');

  // Viewfinder live model display color defaults to 'rgb' (彩色), decoupled from captured output (`manual.colorMode`)
  const [previewColorMode, setPreviewColorMode] = useState<SensorColorMode>('rgb');
  // Content-first defaults: clean 2D detection frame on; secondary wireframes on demand via popover
  const [showBBox, setShowBBox] = useState(true);
  const [showRotOBB, setShowRotOBB] = useState(false);
  const [showOBB3D, setShowOBB3D] = useState(false);
  const [showCaptureFrame, setShowCaptureFrame] = useState(false);
  const [showReticle, setShowReticle] = useState(false);
  const [showAxes, setShowAxes] = useState(false);
  const [shutterFlash, setShutterFlash] = useState(false);
  const [overlay, setOverlay] = useState<LiveTelemetry>({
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

  useRovingFocusGroupFallback(toolbarRef, {
    selector: '.vf-toolbar-btn',
    wrap: true,
  });

  const latestManual = useRef(manual);
  latestManual.current = manual;
  const latestStageSize = useRef(stageSize);
  latestStageSize.current = stageSize;
  const latestOnManualChange = useRef(onManualChange);
  latestOnManualChange.current = onManualChange;
  const latestOnTelemetry = useRef(onTelemetry);
  latestOnTelemetry.current = onTelemetry;
  const latestShowAxes = useRef(showAxes);
  latestShowAxes.current = showAxes;
  const latestAutoTurntable = useRef(autoTurntable);
  latestAutoTurntable.current = autoTurntable && !isBatchRunning;
  const isBatchRunningRef = useRef(isBatchRunning);
  isBatchRunningRef.current = isBatchRunning;
  const latestRedrawRevision = useRef(redrawRevision);
  latestRedrawRevision.current = redrawRevision;
  const latestIsActive = useRef(isActive);
  latestIsActive.current = isActive;
  const latestIsRecording = useRef(isRecordingTrajectory);
  latestIsRecording.current = isRecordingTrajectory;
  const latestRecordedCount = useRef(recordedWaypointCount);
  latestRecordedCount.current = recordedWaypointCount;
  const latestOnRecordWaypoint = useRef(onRecordWaypoint);
  latestOnRecordWaypoint.current = onRecordWaypoint;

  const lastRecordedPoseRef = useRef<{
    eulerDeg: [number, number, number];
    distanceKm: number;
    shiftX: number;
    shiftY: number;
  } | null>(null);

  useEffect(() => {
    if (!isRecordingTrajectory || recordedWaypointCount === 0) {
      lastRecordedPoseRef.current = null;
    }
  }, [isRecordingTrajectory, recordedWaypointCount]);

  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const targetGroupRef = useRef<THREE.Group | null>(null);
  const axesHelperRef = useRef<THREE.AxesHelper | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const sunLightRef = useRef<THREE.DirectionalLight | null>(null);
  const fillLightRef = useRef<THREE.DirectionalLight | null>(null);
  const activeAssetRef = useRef<LoadedSatelliteAsset | null>(null);
  const loopControlRef = useRef<{ sync: () => void } | null>(null);

  const triggerShutter = useCallback(() => {
    if (!isActive || isCapturing || isBatchRunning || !model) return;
    setShutterFlash(true);
    window.setTimeout(() => setShutterFlash(false), 150);
    onShutter();
  }, [isActive, isCapturing, isBatchRunning, model, onShutter]);

  // Studio keyboard shortcuts: Space = Shutter, R = Randomize, 1-7 = Presets, 0 = Center
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        tag === 'BUTTON' ||
        tag === 'SUMMARY' ||
        target?.closest('dialog[open]')
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        triggerShutter();
      } else if (e.code === 'KeyR' && !isBatchRunning) {
        e.preventDefault();
        onRandomizeFrame();
      } else if (e.code === 'Digit0') {
        e.preventDefault();
        onManualChange({ shiftX: 0, shiftY: 0, distanceKm: 20 });
      } else {
        const preset = PRESET_EULERS.find((p) => p.key === e.code);
        if (preset) {
          e.preventDefault();
          setAutoTurntable(false);
          onManualChange({ eulerDeg: preset.euler });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, triggerShutter, isBatchRunning, onRandomizeFrame, onManualChange]);

  // Expand space display viewport across the full available center stage
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const updateSize = () => {
      const rect = stage.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;
      const w = Math.max(280, Math.floor(rect.width - 12));
      const h = Math.max(240, Math.floor(rect.height - 10));
      setStageSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h },
      );
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [isActive]);

  // Redraw photographic / procedural space backdrop canvas across full wide stage.
  // Photos load lazily on first selection (no eager preload of unused ~10–30 MB decoded images).
  useEffect(() => {
    let cancelled = false;
    const renderBackdrop = () => {
      const canvas = backdropCanvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(1, Math.round(stageSize.width * dpr));
      const ch = Math.max(1, Math.round(stageSize.height * dpr));
      // Unconditionally reset canvas backing dimensions to force DirectComposition layer repaint in Edge
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      drawSpaceBackdrop(ctx, cw, ch, manual.backdrop, backdropSeed);
    };

    renderBackdrop();
    if (manual.backdrop !== 'black') {
      void ensureSpaceBackdropLoaded(manual.backdrop).then((asset) => {
        if (!cancelled && asset) {
          renderBackdrop();
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [stageSize.width, stageSize.height, manual.backdrop, backdropSeed]);

  // Redraw stray-light lens glare overlay canvas when strayLight > 0
  useEffect(() => {
    const canvas = glareCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(stageSize.width * dpr);
    const ch = Math.round(stageSize.height * dpr);
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);
    if (manual.strayLight > 0.01) {
      drawOpticalStrayLight(
        ctx,
        cw,
        ch,
        manual.sunAzimuthDeg,
        manual.sunElevationDeg,
        manual.strayLight,
        backdropSeed,
      );
    }
  }, [
    stageSize.width,
    stageSize.height,
    manual.strayLight,
    manual.sunAzimuthDeg,
    manual.sunElevationDeg,
    backdropSeed,
  ]);

  // Initialize persistent WebGL context once and pause rAF when hidden/offscreen (`efficient-background-processing`)
  useEffect(() => {
    const host = webglHostRef.current;
    const shell = shellRef.current;
    if (!host || !shell) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch (err) {
      setLoadingState('error');
      setErrorText(err instanceof Error ? err.message : String(err));
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const room = new RoomEnvironment();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTarget = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();
    scene.environment = envTarget.texture;
    scene.environmentIntensity = 0.08;

    const sunLight = new THREE.DirectionalLight(0xfffcf5, 3.2);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(2048, 2048);
    sunLight.shadow.bias = -0.00035;
    sunLight.shadow.normalBias = 0.015;
    scene.add(sunLight);
    scene.add(sunLight.target);

    const fillLight = new THREE.DirectionalLight(0x8cb8ff, 0.12);
    scene.add(fillLight);

    const targetGroup = new THREE.Group();
    scene.add(targetGroup);

    const camera = new THREE.PerspectiveCamera(20, 1, 1, 50000);

    rendererRef.current = renderer;
    sceneRef.current = scene;
    targetGroupRef.current = targetGroup;
    cameraRef.current = camera;
    sunLightRef.current = sunLight;
    fillLightRef.current = fillLight;

    let rafId = 0;
    let isSkippedByContentVisibility = false;
    let lastTime = performance.now();
    let lastOverlayPush = 0;
    // Render-on-demand state: the WebGL frame and live telemetry are only recomputed when an
    // input that affects them changes (pose, optics, lighting, viewport, model, axes visibility).
    const renderSize = new THREE.Vector2();
    let lastFrameKey = '';
    let lastAsset: LoadedSatelliteAsset | null = null;
    let lastFovDeg = 0;
    let telemetryPending = false;

    const shouldRunLoop = () =>
      latestIsActive.current && !isSkippedByContentVisibility && !document.hidden;

    const animate = (now: number) => {
      if (!shouldRunLoop()) {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.1, (now - lastTime) / 1000);
      lastTime = now;

      const asset = activeAssetRef.current;
      if (!asset) return;

      const cur = latestManual.current;
      let [ex, ey, ez] = cur.eulerDeg;
      const turntable = latestAutoTurntable.current;

      if (turntable) {
        ey = Number((((ey + dt * 24 + 180) % 360) - 180).toFixed(2));
        latestOnManualChange.current({ eulerDeg: [ex, ey, ez] });
      }

      const sw = Math.max(1, latestStageSize.current.width);
      const sh = Math.max(1, latestStageSize.current.height);

      // Turntable yaw is advanced locally before React receives the new angles.
      const frameKey = turntable ? '' : viewfinderFrameKey(
        cur, sw, sh, latestShowAxes.current, latestRedrawRevision.current, isBatchRunningRef.current,
      );

      if (turntable || frameKey !== lastFrameKey || asset !== lastAsset) {
        // setSize clears the drawing buffer. Resize and draw together so a delayed
        // React effect cannot erase a frame whose key is already cached.
        renderer.getSize(renderSize);
        if (renderSize.x !== sw || renderSize.y !== sh) renderer.setSize(sw, sh, false);

        const eulerRad = new THREE.Euler(
          THREE.MathUtils.degToRad(ex),
          THREE.MathUtils.degToRad(ey),
          THREE.MathUtils.degToRad(ez),
          'XYZ',
        );
        const quat = new THREE.Quaternion().setFromEuler(eulerRad);
        targetGroup.quaternion.copy(quat);
        targetGroup.updateMatrixWorld(true);

        if (axesHelperRef.current) {
          axesHelperRef.current.visible = latestShowAxes.current;
        }

        const aspect = sw / sh;
        const fovDeg = configureCalibratedCamera(
          camera,
          asset.geometry,
          quat,
          asset.effectiveRadiusM,
          cur.distanceKm,
          cur.shiftX,
          cur.shiftY,
          aspect,
          {
            opticsMode: cur.opticsMode,
            focalLengthMm: cur.focalLengthMm,
            sensorSizeMm: cur.sensorSizeMm,
          },
        );

        // Keep the centered 1:1 capture square uncropped even on narrow portrait viewports
        if (aspect < 1) {
          const halfRad = THREE.MathUtils.degToRad(fovDeg) * 0.5;
          camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(halfRad) / aspect));
          camera.updateProjectionMatrix();
        }

        configureSolarLighting(
          sunLight,
          fillLight,
          cur.sunAzimuthDeg,
          cur.sunElevationDeg,
          cur.sunIntensity,
          asset.effectiveRadiusM,
          cur.backdrop,
          scene,
        );

        renderer.render(scene, camera);
        lastFrameKey = frameKey;
        lastAsset = asset;
        lastFovDeg = fovDeg;
        telemetryPending = true;
      }

      // Throttled to ~30 Hz while moving; the final resting pose is always pushed once.
      if (telemetryPending && now - lastOverlayPush >= 32) {
        lastOverlayPush = now;
        telemetryPending = false;
        const captureSidePx = Math.max(1, Math.min(sw, sh));
        const hudW = Math.max(1, Math.round(cur.resolution * (sw / captureSidePx)));
        const hudH = Math.max(1, Math.round(cur.resolution * (sh / captureSidePx)));
        const stride = asset.geometry.vertexCount > 12000 ? 3 : 1;
        const proj = projectTargetAnnotations(
          asset.geometry,
          targetGroup,
          camera,
          hudW,
          hudH,
          stride,
        );
        const solarPhaseDeg = computeSolarPhaseAngleDeg(
          cur.sunAzimuthDeg,
          cur.sunElevationDeg,
        );
        const nextTelemetry: LiveTelemetry = {
          bbox: proj.bbox,
          obb: proj.obb,
          keypoints: proj.keypoints,
          viewDirectionBody: proj.viewDirectionBody,
          satQuatWXYZ: proj.satQuatWXYZ,
          camQuatWXYZ: proj.camQuatWXYZ,
          sixAngles: proj.sixAngles,
          solarPhaseDeg,
          fovDeg: lastFovDeg,
          vertexCount: asset.geometry.vertexCount,
          triangleCount: asset.geometry.triangleCount,
          dimensionsM: asset.geometry.dimensionsM,
        };
        setOverlay(nextTelemetry);
        latestOnTelemetry.current(nextTelemetry);
      }
    };

    const syncLoop = () => {
      if (shouldRunLoop()) {
        if (!rafId) {
          lastTime = performance.now();
          // The compositor may have discarded the drawing buffer while hidden — redraw once on resume.
          lastFrameKey = '';
          rafId = requestAnimationFrame(animate);
        }
      } else if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    loopControlRef.current = { sync: syncLoop };

    // Attach directly on the target element (event does not bubble in some browsers)
    const onContentVisibilityAutoStateChange = (evt: Event) => {
      const cvEvt = evt as ContentVisibilityAutoStateChangeEvent;
      isSkippedByContentVisibility = Boolean(cvEvt.skipped);
      syncLoop();
    };
    const onVisibilityChange = () => syncLoop();
    const onContextRestored = () => { lastFrameKey = ''; };
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    shell.addEventListener(
      'contentvisibilityautostatechange',
      onContentVisibilityAutoStateChange,
    );
    document.addEventListener('visibilitychange', onVisibilityChange);
    syncLoop();

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      shell.removeEventListener(
        'contentvisibilityautostatechange',
        onContentVisibilityAutoStateChange,
      );
      document.removeEventListener('visibilitychange', onVisibilityChange);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      loopControlRef.current = null;
      targetGroup.clear();
      envTarget.dispose();
      sunLight.shadow.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    loopControlRef.current?.sync();
  }, [isActive]);

  useEffect(() => {
    if (!model) return;
    let cancelled = false;
    setLoadingState('loading');
    setErrorText('');

    const maxAniso = rendererRef.current?.capabilities.getMaxAnisotropy() ?? 16;
    loadCachedSatelliteModel(model, maxAniso)
      .then((asset) => {
        const targetGroup = targetGroupRef.current;
        if (cancelled || !targetGroup) {
          releaseCachedSatelliteModel(asset);
          return;
        }
        activeAssetRef.current = asset;
        targetGroup.clear();
        targetGroup.add(asset.templateScene.clone(true));

        const axes = new THREE.AxesHelper(asset.effectiveRadiusM * 1.35);
        axes.visible = latestShowAxes.current;
        targetGroup.add(axes);
        axesHelperRef.current = axes;

        setLoadingState('ready');
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadingState('error');
        setErrorText(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      targetGroupRef.current?.clear();
      axesHelperRef.current?.dispose();
      axesHelperRef.current = null;
      if (activeAssetRef.current) releaseCachedSatelliteModel(activeAssetRef.current);
      activeAssetRef.current = null;
    };
  }, [model]);

  // Pointer gestures + Drag-Trajectory Recording (Phase 2 Priority 3)
  useEffect(() => {
    const host = webglHostRef.current;
    if (!host) return;

    let dragState: {
      pointerId: number;
      mode: 'rotate' | 'shift' | 'sun';
      lastX: number;
      lastY: number;
    } | null = null;

    const maybeRecordPose = (
      eulerDeg: [number, number, number],
      distanceKm: number,
      shiftX: number,
      shiftY: number,
      force = false,
    ) => {
      if (!latestIsRecording.current || !latestOnRecordWaypoint.current) return;
      const prev = lastRecordedPoseRef.current;
      if (!prev) {
        lastRecordedPoseRef.current = { eulerDeg: [...eulerDeg], distanceKm, shiftX, shiftY };
        latestOnRecordWaypoint.current(eulerDeg, distanceKm, shiftX, shiftY);
        return;
      }
      const angDelta = Math.hypot(
        eulerDeg[0] - prev.eulerDeg[0],
        eulerDeg[1] - prev.eulerDeg[1],
        eulerDeg[2] - prev.eulerDeg[2],
      );
      const distDelta = Math.abs(distanceKm - prev.distanceKm);
      const shiftDelta = Math.hypot(shiftX - prev.shiftX, shiftY - prev.shiftY);
      const minAng = force ? 1.5 : 8;
      const minDist = force ? 0.2 : 0.8;
      const minShift = force ? 0.02 : 0.08;
      if (angDelta >= minAng || distDelta >= minDist || shiftDelta >= minShift) {
        lastRecordedPoseRef.current = { eulerDeg: [...eulerDeg], distanceKm, shiftX, shiftY };
        latestOnRecordWaypoint.current(eulerDeg, distanceKm, shiftX, shiftY);
      }
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    const onPointerDown = (e: PointerEvent) => {
      if (loadingState !== 'ready') return;
      let mode: 'rotate' | 'shift' | 'sun' = 'rotate';
      if (e.button === 2 || (e.button === 0 && e.altKey)) {
        mode = 'shift';
      } else if (e.button === 0 && e.shiftKey) {
        mode = 'sun';
      } else if (e.button !== 0) {
        return;
      }

      if (mode === 'rotate' && latestAutoTurntable.current) {
        setAutoTurntable(false);
      }

      if ((mode === 'rotate' || mode === 'shift') && latestIsRecording.current) {
        const cur = latestManual.current;
        if (latestRecordedCount.current === 0 || !lastRecordedPoseRef.current) {
          maybeRecordPose(cur.eulerDeg, cur.distanceKm, cur.shiftX, cur.shiftY, true);
        }
      }

      dragState = {
        pointerId: e.pointerId,
        mode,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      host.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragState || e.pointerId !== dragState.pointerId) return;
      const dx = e.clientX - dragState.lastX;
      const dy = e.clientY - dragState.lastY;
      dragState.lastX = e.clientX;
      dragState.lastY = e.clientY;

      const cur = latestManual.current;

      if (dragState.mode === 'rotate') {
        const curEuler = new THREE.Euler(
          THREE.MathUtils.degToRad(cur.eulerDeg[0]),
          THREE.MathUtils.degToRad(cur.eulerDeg[1]),
          THREE.MathUtils.degToRad(cur.eulerDeg[2]),
          'XYZ',
        );
        const curQuat = new THREE.Quaternion().setFromEuler(curEuler);
        const rotSpeed = 0.0075;
        const qYaw = new THREE.Quaternion().setFromAxisAngle(
          new THREE.Vector3(0, 1, 0),
          dx * rotSpeed,
        );
        const qPitch = new THREE.Quaternion().setFromAxisAngle(
          new THREE.Vector3(1, 0, 0),
          dy * rotSpeed,
        );
        const nextQuat = qYaw.multiply(qPitch).multiply(curQuat).normalize();
        const nextEuler = new THREE.Euler().setFromQuaternion(nextQuat, 'XYZ');
        const nextEulerDeg: [number, number, number] = [
          Number(THREE.MathUtils.radToDeg(nextEuler.x).toFixed(1)),
          Number(THREE.MathUtils.radToDeg(nextEuler.y).toFixed(1)),
          Number(THREE.MathUtils.radToDeg(nextEuler.z).toFixed(1)),
        ];
        latestOnManualChange.current({ eulerDeg: nextEulerDeg });
        maybeRecordPose(nextEulerDeg, cur.distanceKm, cur.shiftX, cur.shiftY, false);
      } else if (dragState.mode === 'shift') {
        const refSide = Math.max(240, Math.min(stageSize.width, stageSize.height));
        const scale = 2.0 / refSide;
        const nextX = Number(THREE.MathUtils.clamp(cur.shiftX + dx * scale, ...CAPTURE_LIMITS.shift).toFixed(3));
        const nextY = Number(THREE.MathUtils.clamp(cur.shiftY + dy * scale, ...CAPTURE_LIMITS.shift).toFixed(3));
        latestOnManualChange.current({ shiftX: nextX, shiftY: nextY });
        maybeRecordPose(cur.eulerDeg, cur.distanceKm, nextX, nextY, false);
      } else if (dragState.mode === 'sun') {
        const nextAz = (((cur.sunAzimuthDeg + dx * 0.6 + 180) % 360) + 360) % 360 - 180;
        const nextEl = Math.max(-85, Math.min(85, cur.sunElevationDeg - dy * 0.5));
        latestOnManualChange.current({
          sunAzimuthDeg: Number(nextAz.toFixed(1)),
          sunElevationDeg: Number(nextEl.toFixed(1)),
        });
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (dragState && e.pointerId === dragState.pointerId) {
        if ((dragState.mode === 'rotate' || dragState.mode === 'shift') && latestIsRecording.current) {
          const cur = latestManual.current;
          maybeRecordPose(cur.eulerDeg, cur.distanceKm, cur.shiftX, cur.shiftY, true);
        }
        if (host.hasPointerCapture(e.pointerId)) {
          host.releasePointerCapture(e.pointerId);
        }
        dragState = null;
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const cur = latestManual.current;
      const factor = Math.exp(e.deltaY * 0.0012);
      const nextDist = Number(THREE.MathUtils.clamp(cur.distanceKm * factor, ...CAPTURE_LIMITS.distanceKm).toFixed(2));
      latestOnManualChange.current({ distanceKm: nextDist });
      maybeRecordPose(cur.eulerDeg, nextDist, cur.shiftX, cur.shiftY, false);
    };

    host.addEventListener('contextmenu', onContextMenu);
    host.addEventListener('pointerdown', onPointerDown);
    host.addEventListener('pointermove', onPointerMove);
    host.addEventListener('pointerup', onPointerUp);
    host.addEventListener('pointercancel', onPointerUp);
    host.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      host.removeEventListener('contextmenu', onContextMenu);
      host.removeEventListener('pointerdown', onPointerDown);
      host.removeEventListener('pointermove', onPointerMove);
      host.removeEventListener('pointerup', onPointerUp);
      host.removeEventListener('pointercancel', onPointerUp);
      host.removeEventListener('wheel', onWheel);
    };
  }, [loadingState, stageSize.width, stageSize.height]);

  const res = manual.resolution;
  const captureSide = Math.max(1, Math.min(stageSize.width, stageSize.height));
  const hudW = Math.max(1, Math.round(res * (stageSize.width / captureSide)));
  const hudH = Math.max(1, Math.round(res * (stageSize.height / captureSide)));
  const cropX = (hudW - res) * 0.5;
  const cropY = (hudH - res) * 0.5;

  const previewBlurPx = manual.psfBlurPx * (captureSide / res);
  const filterCss = [
    previewColorMode === 'mono' ? 'grayscale(1)' : '',
    previewBlurPx > 0.05 ? `blur(${previewBlurPx.toFixed(2)}px)` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const closeAnglesPopover = () => {
    const el = document.getElementById('vf-angles-pop') as
      | (HTMLElement & { hidePopover?: () => void })
      | null;
    el?.hidePopover?.();
  };

  const activeLayerCount = [
    showBBox,
    showRotOBB,
    showOBB3D,
    showCaptureFrame,
    showReticle,
    showAxes,
  ].filter(Boolean).length;

  return (
    <div ref={shellRef} className="viewfinder-shell">
      {/* Minimalist Single-Line HUD Bar */}
      <div className="viewfinder-topbar">
        <div className="vf-telemetry-inline">
          <strong className="vf-target-name">{model ? model.name : '未选择目标'}</strong>
          <span className="vf-telemetry-meta mono">
            {manual.resolution}px · {manual.distanceKm.toFixed(1)} km · FOV{' '}
            {overlay.fovDeg.toFixed(2)}° · 相角 {overlay.solarPhaseDeg.toFixed(0)}° · 展示:
            {previewColorMode === 'rgb' ? '彩色' : '灰度'}
          </span>
        </div>

        <div
          ref={toolbarRef}
          role="toolbar"
          aria-label="取景器工具栏"
          className="vf-popover-bar"
          {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
        >
          <div role="group" aria-label="标注与标准视角" className="vf-toolbar-group">
            <button
              type="button"
              className="btn-ghost-sm anchor-vf-layers vf-toolbar-btn"
              popoverTarget="vf-layers-pop"
              {...({ focusgroupstart: '' } as Record<string, string>)}
              onPointerDown={(e) => syncPopoverFallbackPosition(e.currentTarget, 'vf-layers-pop')}
            >
              标注{activeLayerCount > 0 ? ` (${activeLayerCount})` : ''} ▾
            </button>
            <div id="vf-layers-pop" popover="auto" className="mwg-popover pop-vf-layers" data-align="right">
              <fieldset className="popover-color-fieldset">
                <legend className="popover-section-title">
                  模型展示色彩（成片默认{manual.colorMode === 'mono' ? '灰度' : '彩色'}）
                </legend>
                <div className="popover-radio-seg">
                  <label
                    className={`popover-seg-option ${previewColorMode === 'rgb' ? 'active' : ''}`}
                  >
                    <input
                      type="radio"
                      name="vf-preview-color"
                      value="rgb"
                      checked={previewColorMode === 'rgb'}
                      onChange={() => setPreviewColorMode('rgb')}
                    />
                    <span>彩色</span>
                  </label>
                  <label
                    className={`popover-seg-option ${previewColorMode === 'mono' ? 'active' : ''}`}
                  >
                    <input
                      type="radio"
                      name="vf-preview-color"
                      value="mono"
                      checked={previewColorMode === 'mono'}
                      onChange={() => setPreviewColorMode('mono')}
                    />
                    <span>灰度</span>
                  </label>
                </div>
              </fieldset>
              <div className="popover-divider" />
              <div className="popover-section-title">取景辅助与标注</div>
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={showBBox}
                  onChange={(e) => setShowBBox(e.target.checked)}
                />
                <span>2D 水平检测框</span>
              </label>
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={showRotOBB}
                  onChange={(e) => setShowRotOBB(e.target.checked)}
                />
                <span>2D 旋转包围盒 (OBB)</span>
              </label>
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={showOBB3D}
                  onChange={(e) => setShowOBB3D(e.target.checked)}
                />
                <span>3D 姿态关键点 (9点)</span>
              </label>
              <div className="popover-divider" />
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={showCaptureFrame}
                  onChange={(e) => setShowCaptureFrame(e.target.checked)}
                />
                <span>1:1 拍照画幅框</span>
              </label>
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={showReticle}
                  onChange={(e) => setShowReticle(e.target.checked)}
                />
                <span>三分构图网格</span>
              </label>
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={showAxes}
                  onChange={(e) => setShowAxes(e.target.checked)}
                />
                <span>卫星本体坐标轴</span>
              </label>
              <label className="popover-check">
                <input
                  type="checkbox"
                  checked={autoTurntable}
                  disabled={isPreviewingTrajectory || isBatchRunning}
                  onChange={(e) => setAutoTurntable(e.target.checked)}
                />
                <span>自动旋转巡航</span>
              </label>
            </div>

            <button
              type="button"
              className="btn-ghost-sm anchor-vf-angles vf-toolbar-btn"
              popoverTarget="vf-angles-pop"
              onPointerDown={(e) => syncPopoverFallbackPosition(e.currentTarget, 'vf-angles-pop')}
            >
              视角 ▾
            </button>
            <div id="vf-angles-pop" popover="auto" className="mwg-popover pop-vf-angles" data-align="right">
              <div className="popover-section-title">标准相机视角</div>
              <div className="popover-angle-grid">
                {PRESET_EULERS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className="popover-grid-btn"
                    onClick={() => {
                      setAutoTurntable(false);
                      onManualChange({ eulerDeg: p.euler });
                      closeAnglesPopover();
                    }}
                  >
                    <span>{p.label}</span>
                    <kbd>{p.hint}</kbd>
                  </button>
                ))}
                <button
                  type="button"
                  className="popover-grid-btn"
                  onClick={() => {
                    onManualChange({ shiftX: 0, shiftY: 0, distanceKm: 20 });
                    closeAnglesPopover();
                  }}
                >
                  <span>居中归位</span>
                  <kbd>0</kbd>
                </button>
              </div>
            </div>
          </div>

          <div role="separator" aria-orientation="vertical" className="toolbar-sep" />

          <button
            type="button"
            className="btn-icon-ghost anchor-vf-help vf-toolbar-btn"
            popoverTarget="vf-help-pop"
            aria-label="交互手势与快捷键说明"
            title="交互手势与快捷键"
            onPointerDown={(e) => syncPopoverFallbackPosition(e.currentTarget, 'vf-help-pop')}
          >
            ?
          </button>
          <div id="vf-help-pop" popover="auto" className="mwg-popover pop-vf-help" data-align="right">
            <div className="popover-section-title">交互手势与快捷键</div>
            <div className="shortcut-list">
              <div><span>旋转姿态</span><kbd>左键拖拽</kbd></div>
              <div><span>偏心平移</span><kbd>右键拖拽</kbd></div>
              <div><span>太阳方向</span><kbd>Shift + 左键</kbd></div>
              <div><span>拍摄距离</span><kbd>滚轮缩放</kbd></div>
              <div><span>快门抓拍</span><kbd>Space</kbd></div>
              <div><span>随机姿态</span><kbd>R</kbd></div>
            </div>
          </div>
        </div>
      </div>

      {/* Full-Width Wide Space Optical Stage */}
      <div className="viewfinder-stage" ref={stageRef}>
        <div
          className="sensor-frame"
          style={{ width: `${stageSize.width}px`, height: `${stageSize.height}px` }}
        >
          <div
            className="sensor-optical-layers"
            style={{ filter: filterCss || undefined }}
          >
            <canvas ref={backdropCanvasRef} className="sensor-backdrop-canvas" />
            <div ref={webglHostRef} className="sensor-webgl-host" />
            <canvas
              ref={glareCanvasRef}
              className="sensor-glare-canvas"
              style={{ pointerEvents: 'none' }}
            />
          </div>

          {isRecordingTrajectory && (
            <div className="vf-recording-badge">
              <span className="vf-rec-dot" />
              <span>
                轨迹录制中 · 已采 <strong className="mono">{recordedWaypointCount}</strong> 节点（拖拽旋转或滚轮缩放）
              </span>
            </div>
          )}

          <svg
            className="sensor-hud-svg"
            viewBox={`0 0 ${hudW} ${hudH}`}
            preserveAspectRatio="none"
          >
            {showCaptureFrame && (
              <g className="hud-capture-frame">
                <rect
                  x={cropX}
                  y={cropY}
                  width={res}
                  height={res}
                  className="hud-capture-rect"
                />
                <text x={cropX + 8} y={cropY + 18} className="hud-capture-label">
                  {`1:1 成片画幅 (${res}×${res})`}
                </text>
              </g>
            )}

            {showReticle && (
              <g className="hud-reticle">
                <line x1={hudW / 3} y1={0} x2={hudW / 3} y2={hudH} />
                <line x1={(hudW * 2) / 3} y1={0} x2={(hudW * 2) / 3} y2={hudH} />
                <line x1={0} y1={hudH / 3} x2={hudW} y2={hudH / 3} />
                <line x1={0} y1={(hudH * 2) / 3} x2={hudW} y2={(hudH * 2) / 3} />
                <line
                  x1={hudW / 2 - 12}
                  y1={hudH / 2}
                  x2={hudW / 2 + 12}
                  y2={hudH / 2}
                  className="hud-cross"
                />
                <line
                  x1={hudW / 2}
                  y1={hudH / 2 - 12}
                  x2={hudW / 2}
                  y2={hudH / 2 + 12}
                  className="hud-cross"
                />
              </g>
            )}

            {showOBB3D && overlay.keypoints.length === 9 && (
              <g className="hud-obb">
                {OBB_EDGES.map(([a, b], idx) => {
                  const ka = overlay.keypoints[a];
                  const kb = overlay.keypoints[b];
                  if (!ka || !kb) return null;
                  return (
                    <line
                      key={idx}
                      x1={ka.u}
                      y1={ka.v}
                      x2={kb.u}
                      y2={kb.v}
                      className="obb-edge"
                    />
                  );
                })}
                {overlay.keypoints.map((kp, idx) => (
                  <circle
                    key={kp.name}
                    cx={kp.u}
                    cy={kp.v}
                    r={idx === 0 ? 4 : 2.8}
                    className={idx === 0 ? 'obb-centroid' : 'obb-corner'}
                  />
                ))}
              </g>
            )}

            {showRotOBB && overlay.obb && (
              <polygon
                points={overlay.obb.corners.map(([x, y]) => `${x},${y}`).join(' ')}
                className="rot-obb-poly"
              />
            )}

            {showBBox && overlay.bbox && (
              <g className="hud-bbox">
                <rect
                  x={overlay.bbox.xmin}
                  y={overlay.bbox.ymin}
                  width={overlay.bbox.xmax - overlay.bbox.xmin}
                  height={overlay.bbox.ymax - overlay.bbox.ymin}
                  className="bbox-rect"
                />
                <text
                  x={overlay.bbox.xmin}
                  y={Math.max(13, overlay.bbox.ymin - 6)}
                  className="bbox-tag-text"
                >
                  {`${classIndex}:${model?.isCustom ? model.name : model?.id ?? ''}`}
                </text>
              </g>
            )}
          </svg>

          {shutterFlash && <div className="shutter-flash" />}

          {loadingState !== 'ready' && (
            <div className="sensor-status-mask">
              {loadingState === 'loading' ? (
                <>
                  <span className="vf-spinner" />
                  <span>载入模型…</span>
                </>
              ) : (
                <span className="vf-error">载入失败：{errorText}</span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Centered Minimalist 2-Button Shutter Dock */}
      <div className="viewfinder-bottombar">
        <button
          type="button"
          className="btn-secondary-pill"
          onClick={onRandomizeFrame}
          disabled={isBatchRunning}
        >
          <span>随机姿态</span>
          <kbd>R</kbd>
        </button>
        <button
          type="button"
          className="btn-primary-pill"
          onClick={triggerShutter}
          disabled={isCapturing || isBatchRunning || loadingState !== 'ready'}
        >
          <span>快门抓拍</span>
          <kbd>Space</kbd>
        </button>
      </div>
    </div>
  );
}
