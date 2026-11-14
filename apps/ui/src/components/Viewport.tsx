import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { createViewerOrbit } from '../viewerControls';
import { captureFov, toRenderQuaternion } from '../scene';
import { DEFAULT_CAPTURE_DISTANCE } from '../captureDistance';
import { applyArcballDrag } from '../poseManipulation';
import { PreviewRotationClock } from '../previewRotation';
import { createClientAxes } from '../renderCoordinates';
import { configureCaptureMaterials } from '../captureMaterials';
import { formalProfile } from '../formalProfile';
import { errorMessage } from '../api';
import type { ModelInfo, QuaternionTuple, SceneSettings, ViewMode } from '../types';
import {
  createViewerDisplay,
  fitViewerCamera,
  getViewerModelStats,
  viewerPresetDirection,
} from '../viewer';
import type { ViewerModelStats, ViewerOptions } from '../viewer';

interface Props {
  model: ModelInfo | undefined;
  scene: SceneSettings;
  mode: ViewMode;
  axes: boolean;
  rotating: boolean;
  onStopRotation: () => void;
  reset: number;
  dragEnabled: boolean;
  previewOnly: boolean;
  onBeginPoseDrag: () => void;
  poseEditEpoch: number;
  poseEditHint: string;
  distanceEditable: boolean;
  automaticDistance: boolean;
  onDistanceWheel: (deltaY: number, deltaMode: number, pageHeight: number) => void;
  onPoseChange: (quaternion: QuaternionTuple) => void;
  onReady: (modelId: string | null) => void;
  viewer?: ViewerOptions;
  onModelStats?: (stats: ViewerModelStats | null) => void;
}

function disposeObject(root: THREE.Object3D) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((object) => {
    if (object instanceof THREE.Mesh || object instanceof THREE.Line) {
      geometries.add(object.geometry);
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        materials.add(material);
        for (const value of Object.values(material))
          if (value instanceof THREE.Texture) textures.add(value);
      }
    }
  });
  textures.forEach((texture) => {
    const image: unknown = texture.source.data;
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
    texture.dispose();
  });
  materials.forEach((material) => material.dispose());
  geometries.forEach((geometry) => geometry.dispose());
}

export default function Viewport(props: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [detail, setDetail] = useState('正在准备三维视口…');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    const model = props.model;
    props.onReady(null);
    props.onModelStats?.(null);
    if (!host || !model) return;
    setStatus('loading');
    setDetail('正在加载本地模型…');
    const abort = new AbortController();
    let stopped = false;
    let animation = 0;
    let modelLoaded = false;
    let renderer: THREE.WebGLRenderer;
    try {
      captureFov(model.radius_m);
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
    } catch (error) {
      setStatus('error');
      setDetail(`无法创建三维视口，请检查显卡与 WebGL 支持。${errorMessage(error)}`);
      return;
    }
    const targetPixelRatio = () => Math.min(Math.max(window.devicePixelRatio || 1, 2), 2.5);
    renderer.setPixelRatio(targetPixelRatio());
    renderer.setClearColor(0x030609);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = formalProfile.exposure;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    host.appendChild(renderer.domElement);
    const world = new THREE.Scene();
    const room = new RoomEnvironment();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const inspectionEnvironment = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();
    world.environment = inspectionEnvironment.texture;
    world.environmentIntensity = 0.5;
    const target = new THREE.Group();
    const captureGray = { value: props.mode === 'capture' ? 1 : 0 };
    world.add(target);
    const radius = model.radius_m;
    const axisHelper = createClientAxes(radius * 0.85);
    target.add(axisHelper);
    const captureCamera = new THREE.PerspectiveCamera();
    captureCamera.up.set(0, 1, 0);
    // Observation is deliberately separate from the calibrated capture camera.
    // Its position, target and projection never leave this component.
    const viewerCamera = new THREE.PerspectiveCamera(45, 1, 0.001, radius * 1000);
    const viewerTarget = new THREE.Vector3();
    let viewerBounds = new THREE.Sphere(new THREE.Vector3(), radius);
    let display: ReturnType<typeof createViewerDisplay> | undefined;
    let orbit: ReturnType<typeof createViewerOrbit> | undefined;
    let lastCommand = props.viewer?.command.sequence;
    let lastViewerAction = props.viewer?.command.action ?? 'home';
    let drag: {
      pointer: number;
      start: [number, number];
      quaternion: QuaternionTuple;
      width: number;
      height: number;
      left: number;
      top: number;
      epoch: number;
    } | null = null;
    const canvas = renderer.domElement;
    canvas.style.touchAction = 'none';
    if (props.viewer) {
      canvas.tabIndex = 0;
      canvas.setAttribute(
        'aria-label',
        '卫星模型画布；自由观察时方向键平移，工具栏可切换视角与缩放',
      );
    }
    const endDrag = () => {
      const pointer = drag?.pointer;
      drag = null;
      canvas.classList.remove('is-dragging');
      if (pointer !== undefined && canvas.hasPointerCapture(pointer))
        canvas.releasePointerCapture(pointer);
    };
    const canEdit = () => !stopped && modelLoaded && latest.current.dragEnabled;
    const observing = () => latest.current.mode === 'inspect' && !!latest.current.viewer?.enabled;
    const syncOrbit = () => {
      if (observing() && modelLoaded && !stopped) {
        if (!orbit) {
          orbit = createViewerOrbit(viewerCamera, canvas, viewerBounds.radius, viewerTarget);
        }
      } else if (orbit) {
        viewerTarget.copy(orbit.target);
        orbit.dispose();
        orbit = undefined;
        // OrbitControls.disconnect restores `auto`; pose editing also owns
        // touch gestures, so retain its no-scroll policy after switching modes.
        canvas.style.touchAction = 'none';
      }
    };
    const onObservationStart = () => {
      // Capture-phase gating prevents a just-changed mode from routing a gesture
      // to the previous mode before the next animation frame.
      syncOrbit();
      if (observing()) canvas.focus({ preventScroll: true });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!canEdit() || drag || !event.isPrimary || event.button !== 0) return;
      if (observing()) event.stopImmediatePropagation();
      // Pointer capture prevents the normal focus change. Commit a pending
      // number edit before taking the starting pose for this gesture.
      const focused = document.activeElement;
      if (focused instanceof HTMLInputElement) flushSync(() => focused.blur());
      // Resume editing the configured pose, never the temporary preview offset.
      if (latest.current.rotating) flushSync(() => latest.current.onStopRotation());
      // A trajectory frame may be playing or paused. Adopt that visible frame
      // as the manual draft before starting the gesture; endpoints stay intact.
      flushSync(() => latest.current.onBeginPoseDrag());
      if (!canEdit()) return;
      const bounds = canvas.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const { W, X, Y, Z } = latest.current.scene.sat_quat;
      drag = {
        pointer: event.pointerId,
        start: [event.clientX - bounds.left, event.clientY - bounds.top],
        quaternion: [X, Y, Z, W],
        width: bounds.width,
        height: bounds.height,
        left: bounds.left,
        top: bounds.top,
        epoch: latest.current.poseEditEpoch,
      };
      canvas.setPointerCapture(event.pointerId);
      canvas.classList.add('is-dragging');
      event.preventDefault();
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointer) return;
      if (!canEdit() || latest.current.poseEditEpoch !== drag.epoch) {
        endDrag();
        return;
      }
      const point: [number, number] = [event.clientX - drag.left, event.clientY - drag.top];
      const next = applyArcballDrag(drag.quaternion, drag.start, point, drag.width, drag.height);
      // Follow the pointer path incrementally, keeping rotation and its sign
      // continuous through long gestures instead of returning to the initial anchor.
      drag.start = point;
      drag.quaternion = next;
      latest.current.onPoseChange(next);
      event.preventDefault();
    };
    const onPointerUp = (event: PointerEvent) => {
      if (drag?.pointer !== event.pointerId) return;
      onPointerMove(event);
      endDrag();
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (drag?.pointer === event.pointerId) endDrag();
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (stopped || !modelLoaded || !latest.current.distanceEditable) return;
      if (observing()) event.stopImmediatePropagation();
      // A wheel event does not normally leave an input. Apply its draft before
      // the functional distance update so a just-typed value is not lost.
      const focused = document.activeElement;
      if (focused instanceof HTMLInputElement) flushSync(() => focused.blur());
      if (!latest.current.distanceEditable) return;
      latest.current.onDistanceWheel(event.deltaY, event.deltaMode, Math.max(1, host.clientHeight));
    };
    canvas.addEventListener('pointerdown', onObservationStart, true);
    canvas.addEventListener('pointerdown', onPointerDown, true);
    canvas.addEventListener('wheel', syncOrbit, true);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('lostpointercapture', onPointerCancel);
    canvas.addEventListener('wheel', onWheel, { passive: false, capture: true });
    window.addEventListener('blur', endDrag);
    const sun = new THREE.DirectionalLight(0xffffff, 4);
    sun.castShadow = true;
    sun.shadow.mapSize.set(formalProfile.shadow_map_size, formalProfile.shadow_map_size);
    sun.shadow.bias = formalProfile.shadow_bias;
    sun.shadow.normalBias = radius * formalProfile.shadow_normal_bias_radius;
    const shadowExtent = radius * formalProfile.shadow_extent_radius;
    Object.assign(sun.shadow.camera, {
      left: -shadowExtent,
      right: shadowExtent,
      top: shadowExtent,
      bottom: -shadowExtent,
      near: Math.max(0.001, radius * 0.001),
      far: radius * formalProfile.shadow_far_radius,
    });
    sun.shadow.camera.updateProjectionMatrix();
    const ambient = new THREE.HemisphereLight(0xdceaff, 0x4e535c, 0.28);
    const fill = new THREE.DirectionalLight(0xffffff, formalProfile.fill_intensity);
    fill.position.fromArray([...formalProfile.fill_position_radius]).multiplyScalar(radius);
    world.add(sun, sun.target, ambient, fill);
    let size = { width: 1, height: 1 };
    let baseObservationDistance = radius * 2.5;
    const fitObservation = (direction?: THREE.Vector3) => {
      const center = viewerBounds.center.clone().applyQuaternion(target.quaternion);
      const facing = direction ?? viewerCamera.position.clone().sub(orbit?.target ?? viewerTarget);
      fitViewerCamera(viewerCamera, center, viewerBounds.radius, size.width / size.height, facing);
      baseObservationDistance = viewerCamera.position.distanceTo(center);
      const distanceScale = latest.current.scene.distance_m / DEFAULT_CAPTURE_DISTANCE;
      const offset = viewerCamera.position
        .clone()
        .sub(center)
        .setLength(
          THREE.MathUtils.clamp(
            baseObservationDistance * distanceScale,
            viewerBounds.radius * 1.05,
            viewerBounds.radius * 100,
          ),
        );
      viewerCamera.position.copy(center).add(offset);
      viewerTarget.copy(center);
      if (orbit) {
        orbit.target.copy(center);
        orbit.update();
      }
    };
    const resize = () => {
      endDrag();
      if (orbit) {
        viewerTarget.copy(orbit.target);
        orbit.dispose();
        orbit = undefined;
      }
      size = { width: Math.max(host.clientWidth, 1), height: Math.max(host.clientHeight, 1) };
      renderer.setPixelRatio(targetPixelRatio());
      renderer.setSize(size.width, size.height, false);
      if (props.viewer && modelLoaded) fitObservation();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();
    const onLost = (event: Event) => {
      event.preventDefault();
      modelLoaded = false;
      endDrag();
      setStatus('error');
      setDetail('显卡上下文已丢失，请重新加载视口。');
      latest.current.onReady(null);
      latest.current.onModelStats?.(null);
    };
    renderer.domElement.addEventListener('webglcontextlost', onLost);
    let lastReset = props.reset;
    const rotationClock = new PreviewRotationClock();
    const previewOffset = new THREE.Quaternion();
    const verticalAxis = new THREE.Vector3(0, 1, 0);
    const animate = (timestamp: number) => {
      if (stopped) return;
      const current = latest.current;
      const inspect = current.mode === 'inspect';
      syncOrbit();
      captureGray.value = inspect ? 0 : 1;
      const { W, X, Y, Z } = current.scene.sat_quat;
      target.quaternion.fromArray(toRenderQuaternion([X, Y, Z, W]));
      const previewAngle = rotationClock.step(
        timestamp,
        inspect && current.rotating && modelLoaded && !document.hidden,
      );
      // Positive render-world Y is counterclockwise viewed from above.
      // Apply only to this viewport object. Capture settings and the separate
      // formal renderer never receive this temporary quaternion.
      target.quaternion.premultiply(previewOffset.setFromAxisAngle(verticalAxis, previewAngle));
      axisHelper.visible = current.axes;
      display?.setStyle(inspect ? (current.viewer?.style ?? 'solid') : 'solid');
      if (current.viewer && current.viewer.command.sequence !== lastCommand) {
        lastCommand = current.viewer.command.sequence;
        lastViewerAction = current.viewer.command.action;
        if (observing() && modelLoaded) {
          if (lastViewerAction === 'zoomIn' || lastViewerAction === 'zoomOut') {
            const center = orbit?.target ?? viewerTarget;
            const offset = viewerCamera.position.clone().sub(center);
            const nextDistance = THREE.MathUtils.clamp(
              offset.length() * (lastViewerAction === 'zoomIn' ? 0.8 : 1.25),
              viewerBounds.radius * 1.05,
              viewerBounds.radius * 100,
            );
            viewerCamera.position.copy(center).add(offset.setLength(nextDistance));
            orbit?.update();
          } else {
            fitObservation(
              lastViewerAction === 'fit' ? undefined : viewerPresetDirection(lastViewerAction),
            );
          }
        }
      }
      if (drag && (!canEdit() || drag.epoch !== current.poseEditEpoch)) endDrag();
      if (current.reset !== lastReset) {
        endDrag();
        lastReset = current.reset;
      }
      ambient.visible = inspect;
      fill.visible = true;
      world.environment = inspectionEnvironment.texture;
      world.environmentIntensity = inspect ? 0.5 : formalProfile.environment_intensity;
      const azimuth = THREE.MathUtils.degToRad(current.scene.lighting.azimuth_deg);
      const elevation = THREE.MathUtils.degToRad(current.scene.lighting.elevation_deg);
      sun.position
        .set(
          Math.cos(elevation) * Math.sin(azimuth),
          Math.sin(elevation),
          Math.cos(elevation) * Math.cos(azimuth),
        )
        .multiplyScalar(radius * formalProfile.shadow_distance_radius);
      sun.intensity = inspect
        ? Math.max(current.scene.lighting.energy, 1.5)
        : current.scene.lighting.energy;
      const distance = current.scene.distance_m;
      captureCamera.position.set(0, 0, distance);
      captureCamera.lookAt(0, 0, 0);
      captureCamera.aspect = size.width / size.height;
      const fov = captureFov(radius);
      captureCamera.fov = THREE.MathUtils.radToDeg(
        2 * Math.atan(Math.tan(fov / 2) / Math.min(captureCamera.aspect, 1)),
      );
      captureCamera.near = Math.max(0.001, distance - radius * 2);
      captureCamera.far = distance + radius * 2 + 1;
      captureCamera.updateProjectionMatrix();
      // Both preview styles share the physical capture distance and fixed FOV.
      // Inspection lighting and optional display-only rotation are local here.
      if (observing()) {
        const center = orbit?.target ?? viewerTarget;
        const offset = viewerCamera.position.clone().sub(center);
        if (offset.lengthSq() > 0) {
          const distanceScale = current.scene.distance_m / DEFAULT_CAPTURE_DISTANCE;
          const desiredDistance = THREE.MathUtils.clamp(
            baseObservationDistance * distanceScale,
            viewerBounds.radius * 1.05,
            viewerBounds.radius * 100,
          );
          viewerCamera.position.copy(center).add(offset.setLength(desiredDistance));
        }
        orbit?.update();
        renderer.render(world, viewerCamera);
      } else {
        renderer.render(world, captureCamera);
      }
      animation = requestAnimationFrame(animate);
    };
    animation = requestAnimationFrame(animate);

    void (async () => {
      try {
        const response = await fetch(model.preview_url, { signal: abort.signal });
        if (!response.ok) throw new Error(`模型文件读取失败（HTTP ${response.status}）`);
        const buffer = await response.arrayBuffer();
        if (stopped) return;
        const manager = new THREE.LoadingManager();
        let resourceFailed = false;
        manager.onError = () => {
          resourceFailed = true;
        };
        const gltf = await new GLTFLoader(manager).parseAsync(
          buffer,
          new URL('.', new URL(model.preview_url, window.location.href)).href,
        );
        if (stopped) {
          disposeObject(gltf.scene);
          return;
        }
        if (resourceFailed) {
          disposeObject(gltf.scene);
          throw new Error('模型纹理加载失败，请检查模型资源和本机服务的资源访问策略。');
        }
        let meshCount = 0;
        const maxAnisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 16);
        gltf.scene.traverse((object) => {
          if (object instanceof THREE.Mesh) {
            meshCount++;
            object.castShadow = true;
            object.receiveShadow = true;
            for (const material of Array.isArray(object.material)
              ? object.material
              : [object.material]) {
              for (const value of Object.values(material)) {
                if (value instanceof THREE.Texture) {
                  value.anisotropy = Math.max(value.anisotropy, maxAnisotropy);
                  value.needsUpdate = true;
                }
              }
            }
          }
        });
        if (meshCount === 0) {
          disposeObject(gltf.scene);
          throw new Error('模型未包含可显示的网格。');
        }
        // Keep the existing engine-basis geometry, meters and origin unchanged.
        configureCaptureMaterials(gltf.scene, captureGray);
        if (props.viewer) {
          const box = new THREE.Box3().setFromObject(gltf.scene, true);
          viewerBounds = box.getBoundingSphere(new THREE.Sphere());
          display = createViewerDisplay(gltf.scene);
          latest.current.onModelStats?.(getViewerModelStats(gltf.scene));
        }
        target.add(gltf.scene);
        modelLoaded = true;
        if (props.viewer) {
          const { W, X, Y, Z } = latest.current.scene.sat_quat;
          target.quaternion.fromArray(toRenderQuaternion([X, Y, Z, W]));
          // Fit a newly selected model independently of its capture distance.
          fitObservation(viewerPresetDirection('front'));
          syncOrbit();
        }
        setStatus('ready');
        latest.current.onReady(model.id);
      } catch (error) {
        if (stopped || abort.signal.aborted) return;
        modelLoaded = false;
        syncOrbit();
        latest.current.onModelStats?.(null);
        setStatus('error');
        setDetail(errorMessage(error));
        latest.current.onReady(null);
      }
    })();

    return () => {
      stopped = true;
      abort.abort();
      cancelAnimationFrame(animation);
      observer.disconnect();
      endDrag();
      orbit?.dispose();
      display?.dispose();
      canvas.removeEventListener('pointerdown', onObservationStart, true);
      canvas.removeEventListener('pointerdown', onPointerDown, true);
      canvas.removeEventListener('wheel', syncOrbit, true);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('lostpointercapture', onPointerCancel);
      canvas.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('blur', endDrag);
      renderer.domElement.removeEventListener('webglcontextlost', onLost);
      disposeObject(world);
      inspectionEnvironment.dispose();
      sun.shadow.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [props.model?.id, props.model?.preview_url, retry]);

  return (
    <div
      className={`viewport ${props.mode}${props.dragEnabled || props.viewer?.enabled ? ' pose-editable' : ''}`}
      aria-label="交互式卫星三维预览"
    >
      <div className="canvas-host" ref={hostRef} />
      <div className="viewport-top">
        <span className="view-badge">
          {props.mode === 'capture'
            ? '采集相机'
            : props.viewer?.enabled
              ? '自由观察 · 不影响拍照'
              : props.rotating
                ? '旋转预览 · 不影响出图'
                : props.previewOnly
                  ? '拖动查看 · 不影响出图'
                  : '拖动调姿'}
        </span>
        <span className="mono">
          {props.viewer?.enabled ? '拍照距离 ' : props.automaticDistance ? '参考距离 ' : ''}
          {Number((props.scene.distance_m / 1000).toFixed(2))} km
          {props.mode === 'capture' ? ' · 1024 × 1024' : ''}
        </span>
      </div>
      {status !== 'ready' && (
        <div className="viewport-message" role={status === 'error' ? 'alert' : 'status'}>
          {status === 'loading' && <span className="spinner" />}
          <strong>
            {!props.model ? '等待模型清单' : status === 'error' ? '模型预览不可用' : '载入模型'}
          </strong>
          <p>{props.model ? detail : '本机服务连接成功后自动加载。'}</p>
          {status === 'error' && (
            <button className="button" onClick={() => setRetry((value) => value + 1)}>
              重新加载
            </button>
          )}
        </div>
      )}
      {status === 'ready' && (
        <div className="viewport-bottom">
          <span>
            {props.mode === 'inspect'
              ? props.rotating
                ? '自动旋转仅用于观察 · 关闭后恢复设定姿态'
                : props.poseEditHint
              : props.automaticDistance
                ? '自动变距 · 预览仅参考，采集距离按规则生成'
                : props.distanceEditable
                  ? '滚轮调整拍摄距离 · 与右侧数值及正式出图同步'
                  : '正式拍摄预览 · 请在右侧设置拍照距离'}
          </span>
          {props.axes && (
            <span className="axis-key">
              <b>X</b>
              <b>Y</b>
              <b>Z</b>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
