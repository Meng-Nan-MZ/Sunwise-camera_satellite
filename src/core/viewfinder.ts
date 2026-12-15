import type { ManualCameraState } from '../types.ts';

/** Restore only the pose so unrelated changes to the preview survive the batch. */
export async function withViewfinderPose<T>(
  { eulerDeg, distanceKm, shiftX, shiftY }: ManualCameraState,
  restore: (pose: Partial<ManualCameraState>) => void,
  redraw: () => void,
  run: () => Promise<T>,
): Promise<T> {
  const angles: ManualCameraState['eulerDeg'] = [...eulerDeg];
  try {
    return await run();
  } finally {
    restore({ eulerDeg: angles, distanceKm, shiftX, shiftY });
    // Fast failures may finish before React ever displays the running state.
    redraw();
  }
}

// The frame can be invalidated without changing the pose (e.g. after offscreen work).
export function viewfinderFrameKey(
  camera: ManualCameraState,
  width: number,
  height: number,
  showAxes: boolean,
  redrawRevision: number,
  isBatchRunning: boolean,
) {
  return [
    ...camera.eulerDeg, camera.distanceKm, camera.shiftX, camera.shiftY,
    camera.opticsMode, camera.focalLengthMm, camera.sensorSizeMm,
    camera.sunAzimuthDeg, camera.sunElevationDeg, camera.sunIntensity,
    camera.backdrop, camera.resolution, width, height, showAxes, redrawRevision, isBatchRunning,
  ].join('|');
}
