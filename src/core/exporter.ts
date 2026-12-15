import type { CapturedSample, NoisePreset } from '../types.ts';
export { withConciseManifest, verifyIncrementalTarget } from './noiseManifest.ts';
import { buildPoseJsonRecord, MULTITASK_POSE_CONVENTIONS, POSE_SCHEMA_VERSION } from './poseTruth.ts';
import { utf8, type FileData, type VirtualFileEntry } from './zip.ts';

export {
  buildZipArchive,
  buildZipBlobAsync,
  buildZipChunks,
  crc32,
  type FileData,
  type VirtualFileEntry,
} from './zip.ts';

export interface DatasetSplitPlan {
  classes: { id: number; modelId: string; name: string }[];
  classIndexByModelId: Map<string, number>;
  sampleCountByModel: Map<string, number>;
  trainSamples: CapturedSample[];
  valSamples: CapturedSample[];
}
/**
 * Stratified per-class split into train and val subsets (preserving background-only negative samples without polluting class IDs).
 */
export function planDatasetSplit(
  samples: CapturedSample[],
  trainSplitRatio: number,
): DatasetSplitPlan {
  const ratio = Number.isFinite(trainSplitRatio) ? Math.max(0.5, Math.min(0.95, trainSplitRatio)) : 0.8;
  const byModel = new Map<string, CapturedSample[]>();
  const sampleCountByModel = new Map<string, number>();
  const negativeSamples: CapturedSample[] = [];

  for (const sample of samples) {
    sampleCountByModel.set(sample.modelId, (sampleCountByModel.get(sample.modelId) ?? 0) + 1);
    if (sample.isNegative) {
      negativeSamples.push(sample);
      continue;
    }
    let list = byModel.get(sample.modelId);
    if (!list) {
      list = [];
      byModel.set(sample.modelId, list);
    }
    list.push(sample);
  }

  const sortedModelIds = [...byModel.keys()].sort();
  const classes = sortedModelIds.map((modelId, id) => ({
    id,
    modelId,
    name: byModel.get(modelId)![0].modelName ?? modelId,
  }));
  const classIndexByModelId = new Map(classes.map((c) => [c.modelId, c.id]));

  const trainSamples: CapturedSample[] = [];
  const valSamples: CapturedSample[] = [];

  // Content hashes disperse sequential trajectory frames and keep repeated captures together.
  // Legacy in-memory samples without a hash still have a stable identity across UI/exports.
  const key = (s: CapturedSample) => s.cleanSha256 ?? 'id:' + s.id;
  const ownership = new Map<string, string | null>();
  for (const s of samples) {
    const owner = s.isNegative ? 'negative' : 'model:' + s.modelId;
    const previous = ownership.get(key(s));
    ownership.set(key(s), previous === undefined || previous === owner ? owner : null);
  }
  const splitGroup = (group: CapturedSample[]) => {
    const keys = new Set(group.map(key));
    // An image with conflicting class assignments must never straddle the two sets.
    const eligible = [...keys].filter(k => ownership.get(k) !== null).sort();
    const count = Math.min(keys.size - 1, Math.max(1, Math.round(keys.size * (1 - ratio))));
    const validation = new Set(eligible.slice(0, count));
    for (const sample of group) {
      (validation.has(key(sample)) ? valSamples : trainSamples).push(sample);
    }
  };
  for (const modelId of sortedModelIds) splitGroup(byModel.get(modelId)!);
  if (negativeSamples.length) splitGroup(negativeSamples);

  return { classes, classIndexByModelId, sampleCountByModel, trainSamples, valSamples };
}

// Explicit lists also exclude stale files left in a previously used export directory.
function splitFiles(train: string[], val: string[]): VirtualFileEntry[] {
  const list = (paths: string[]) => utf8(paths.map(path => './' + path + '\n').join(''));
  return [
    { path: 'train.txt', bytes: list(train) },
    { path: 'val.txt', bytes: list(val) },
  ];
}

function splitConfig(plan: DatasetSplitPlan): string[] {
  return [
    'path: .',
    'train: train.txt',
    'val: val.txt',
    ...(plan.valSamples.length ? [] : ['# 验证集为空。请补充不同样本并重新导出后再训练。']),
  ];
}

export function serializeYoloPoseKeypoints({
  keypoints, resolution,
}: Pick<CapturedSample, 'keypoints' | 'resolution'>): string {
  return keypoints.map(({ inFrame, u, v, uNorm, vNorm, depthM }) => {
    if (
      !inFrame || !Number.isFinite(depthM) || depthM <= 0 ||
      !Number.isFinite(u) || u < 0 || u > resolution ||
      !Number.isFinite(v) || v < 0 || v > resolution ||
      !Number.isFinite(uNorm) || uNorm < 0 || uNorm > 1 ||
      !Number.isFinite(vNorm) || vNorm < 0 || vNorm > 1
    ) return '0 0 0';
    return `${uNorm.toFixed(6)} ${vNorm.toFixed(6)} 2`;
  }).join(' ');
}

function cocoPolygonArea(coords: number[]): number {
  let twiceArea = 0;
  for (let i = 0, j = coords.length - 2; i < coords.length; j = i, i += 2) {
    twiceArea += coords[j] * coords[i + 1] - coords[i] * coords[j + 1];
  }
  // Vertices are rounded to hundredths of a pixel, so half-products need five decimals.
  return Number((Math.abs(twiceArea) / 2).toFixed(5));
}

function buildCocoAnnotations(
  subset: CapturedSample[],
  classes: DatasetSplitPlan['classes'],
  classIndexByModelId: Map<string, number>,
  split: 'train' | 'val',
) {
  const images = subset.map((s, idx) => {
    const ext = s.imageFormat === 'jpeg' ? 'jpg' : 'png';
    const stem = `${s.modelId}_${String(idx + 1).padStart(5, '0')}`;
    return {
      id: idx + 1,
      file_name: `images/${split}/${stem}.${ext}`,
      width: s.resolution,
      height: s.resolution,
      date_captured: s.createdAt,
      is_negative: Boolean(s.isNegative),
    };
  });

  const annotations: unknown[] = [];
  let annId = 1;
  subset.forEach((s, idx) => {
    if (s.isNegative) return; // MS-COCO standard: negative images appear in `images` with 0 `annotations`
    const w = Number((s.bbox.xmax - s.bbox.xmin).toFixed(2));
    const h = Number((s.bbox.ymax - s.bbox.ymin).toFixed(2));
    const keypointsFlat: number[] = [];
    let numKeypoints = 0;
    for (const kp of s.keypoints) {
      const vis = kp.inFrame ? 2 : 0;
      if (vis > 0) numKeypoints++;
      keypointsFlat.push(kp.u, kp.v, vis);
    }

    const segPx: number[] = [];
    for (let i = 0; i < s.segmentationNorm.length; i += 2) {
      segPx.push(
        Number((s.segmentationNorm[i] * s.resolution).toFixed(2)),
        Number((s.segmentationNorm[i + 1] * s.resolution).toFixed(2)),
      );
    }

    annotations.push({
      id: annId++,
      image_id: idx + 1,
      category_id: (classIndexByModelId.get(s.modelId) ?? 0) + 1,
      bbox: [s.bbox.xmin, s.bbox.ymin, w, h],
      is_truncated: s.isTruncated,
      obb_corners: s.obb.corners,
      segmentation: segPx.length >= 6 ? [segPx] : [],
      area: segPx.length >= 6 ? cocoPolygonArea(segPx) : Number((w * h).toFixed(2)),
      iscrowd: 0,
      num_keypoints: numKeypoints,
      keypoints: keypointsFlat,
    });
  });

  const categories = classes.map((c) => ({
    id: c.id + 1,
    name: c.modelId,
    display_name: c.name,
    supercategory: 'spacecraft',
    keypoints: [
      'centroid',
      'obb_lbn',
      'obb_rbn',
      'obb_ltn',
      'obb_rtn',
      'obb_lbf',
      'obb_rbf',
      'obb_ltf',
      'obb_rtf',
    ],
  }));

  return {
    info: {
      description: 'OrbitalLens Studio Multi-Task Synthetic Spacecraft Dataset',
      version: '1.0.2',
      year: new Date().getFullYear(),
    },
    images,
    annotations,
    categories,
  };
}

function buildTrainPythonScript(): string {
  return String.raw`#!/usr/bin/env python3
"""
OrbitalLens Studio — Turnkey Ultralytics YOLO11 Training Launcher
Supports all 4 tasks out-of-the-box without manual folder renaming:
  python scripts/train_yolo.py --task detect  --model yolo11n.pt      --epochs 100
  python scripts/train_yolo.py --task obb     --model yolo11n-obb.pt  --epochs 100
  python scripts/train_yolo.py --task segment --model yolo11n-seg.pt  --epochs 100
  python scripts/train_yolo.py --task pose    --model yolo11n-pose.pt --epochs 120
"""
import argparse
import json
import shutil
from tempfile import TemporaryDirectory
from pathlib import Path

TASK_MAP = {
    "detect": ("data.yaml", "labels", "yolo11n.pt"),
    "obb": ("data_obb.yaml", "labels_obb", "yolo11n-obb.pt"),
    "segment": ("data_seg.yaml", "labels_seg", "yolo11n-seg.pt"),
    "pose": ("data_pose.yaml", "labels_pose", "yolo11n-pose.pt"),
}


def task_directory(root):
    # Prefer the dataset volume. Read-only exports use system temp.
    try:
        return TemporaryDirectory(prefix=".orbitallens-", dir=root)
    except OSError:
        return TemporaryDirectory(prefix="orbitallens-")


def prepare_view(root, view, yaml_name, label_dir):
    config = (root / yaml_name).read_text(encoding="utf-8-sig").splitlines()
    if not (root / label_dir).is_dir():
        raise ValueError(f"Missing label directory: {label_dir}")
    # Bind the generated split lists to this private view, even when launched from another cwd.
    for field, expected in (("path", "."), ("train", "train.txt"), ("val", "val.txt")):
        values = [line for line in config if line.startswith(field + ":")]
        if values != [f"{field}: {expected}"]:
            raise ValueError(f"Invalid {field} in {yaml_name}. Check the exported dataset configuration.")
    config[config.index("path: .")] = "path: " + json.dumps(view.as_posix(), ensure_ascii=False)

    splits = {}
    for split, title in (("train", "Training"), ("val", "Validation")):
        text = (root / f"{split}.txt").read_text(encoding="utf-8-sig")
        rows = [line.strip() for line in text.splitlines() if line.strip()]
        if not rows:
            raise ValueError(f"{title} set is empty. Capture distinct samples and export again.")
        for row in rows:
            path = Path(row)
            if len(path.parts) != 3 or path.parts[:2] != ("images", split) or path.suffix not in (".png", ".jpg"):
                raise ValueError(f"Invalid image path in {split}.txt: {row}")
            if not (root / path).is_file():
                raise ValueError(f"Missing image: {path}")
            label = Path(label_dir, split, path.stem + ".txt")
            # Empty label files are valid background samples.
            if not (root / label).is_file():
                raise ValueError(f"Missing label: {label}")
        splits[split] = rows

    for split, rows in splits.items():
        images = view / "images" / split
        labels = view / "labels" / split
        images.mkdir(parents=True)
        labels.mkdir(parents=True)
        with (view / f"{split}.txt").open("w", encoding="utf-8") as output:
            for row in rows:
                image = root / row
                # Some trainers repair JPEGs in place. A hard link would modify the original.
                shutil.copyfile(image, images / image.name)
                name = image.stem + ".txt"
                shutil.copyfile(root / label_dir / split / name, labels / name)
                output.write(f"./images/{split}/{image.name}\n")

    data = view / yaml_name
    data.write_text("\n".join(config) + "\n", encoding="utf-8")
    return data


def main() -> None:
    parser = argparse.ArgumentParser(description="Train YOLO11 on OrbitalLens dataset")
    parser.add_argument("--task", choices=list(TASK_MAP.keys()), default="detect")
    parser.add_argument("--model", type=str, default=None)
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--batch", type=int, default=16)
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    yaml_name, label_dir, weights = TASK_MAP[args.task]
    with task_directory(root) as folder:
        try:
            data = prepare_view(root, Path(folder).resolve(), yaml_name, label_dir)
        except (OSError, ValueError) as error:
            parser.error(str(error))

        from ultralytics import YOLO
        model = YOLO(args.model or weights)
        model.train(data=str(data), epochs=args.epochs, imgsz=args.imgsz, batch=args.batch)


if __name__ == "__main__":
    main()
`;
}

function buildVisualizePythonScript(): string {
  return [
    '#!/usr/bin/env python3',
    '"""',
    'OrbitalLens Studio — Ground Truth Visual Verification Script',
    'Draws 2D BBox, 2D Rotated OBB, Segmentation Contour, and 3D OBB Keypoints onto samples.',
    'Usage: python scripts/visualize_gt.py',
    '"""',
    'import json',
    'from pathlib import Path',
    'import cv2',
    'import numpy as np',
    '',
    'def main() -> None:',
    '    root = Path(__file__).resolve().parent.parent',
    '    poses_path = root / "annotations" / "poses_6dof.json"',
    '    records = json.loads(poses_path.read_text(encoding="utf-8"))[:16]',
    '    tiles = []',
    '    for rec in records:',
    '        img = cv2.imread(str(root / rec["filename"]))',
    '        if img is None:',
    '            continue',
    '        img = cv2.resize(img, (320, 320))',
    '        scale = 320.0 / float(rec["resolution"])',
    '        # Draw Segmentation Polygon (amber)',
    '        seg = rec.get("segmentation_norm", [])',
    '        if len(seg) >= 6:',
    '            pts = np.array([[seg[i] * 320, seg[i + 1] * 320] for i in range(0, len(seg), 2)], np.int32)',
    '            cv2.polylines(img, [pts], True, (0, 190, 255), 1, cv2.LINE_AA)',
    '        # Draw 2D Oriented Bounding Box (cyan)',
    '        obb = rec.get("obb_corners_px")',
    '        if obb:',
    '            obb_pts = np.array([[p[0] * scale, p[1] * scale] for p in obb], np.int32)',
    '            cv2.polylines(img, [obb_pts], True, (248, 189, 56), 1, cv2.LINE_AA)',
    '        # Draw 2D AABB (emerald)',
    '        x1, y1, x2, y2 = [int(v * scale) for v in rec["bbox_xyxy_px"]]',
    '        cv2.rectangle(img, (x1, y1), (x2, y2), (129, 185, 16), 2)',
    '        cv2.putText(img, f"cls:{rec[\'class_id\']} {rec[\'model_id\']}", (8, 20),',
    '                    cv2.FONT_HERSHEY_SIMPLEX, 0.45, (180, 255, 180), 1, cv2.LINE_AA)',
    '        tiles.append(img)',
    '    if not tiles:',
    '        return',
    '    cols = min(4, len(tiles))',
    '    rows = (len(tiles) + cols - 1) // cols',
    '    while len(tiles) < rows * cols:',
    '        tiles.append(np.zeros_like(tiles[0]))',
    '    grid = np.vstack([np.hstack(tiles[r * cols:(r + 1) * cols]) for r in range(rows)])',
    '    out_file = root / "gt_verification_grid.png"',
    '    cv2.imwrite(str(out_file), grid)',
    '    print(f"[OrbitalLens] Saved verification grid -> {out_file}")',
    '',
    'if __name__ == "__main__":',
    '    main()',
    '',
  ].join('\n');
}

/**
 * Compiles all captured samples into a turnkey, ready-to-train 5-task dataset file tree:
 * 1. Ultralytics YOLO Detection (`data.yaml` + `labels/{train,val}/*.txt`)
 * 2. Ultralytics YOLO 2D Oriented Box (`data_obb.yaml` + `labels_obb/{train,val}/*.txt`)
 * 3. Ultralytics YOLO Instance Segmentation (`data_seg.yaml` + `labels_seg/{train,val}/*.txt` + `masks/`)
 * 4. Ultralytics YOLO 9-Keypoint 3D OBB Pose (`data_pose.yaml` + `labels_pose/{train,val}/*.txt`)
 * 5. MS-COCO JSON (`annotations/instances_{train,val}.json`) & SPEED+ 6-DoF (`annotations/poses_6dof.json`)
 */
export function buildDatasetFiles(
  samples: CapturedSample[],
  trainSplitRatio = 0.8,
): VirtualFileEntry[] {
  if (samples.length === 0) {
    throw new Error('当前数据集为空，请先快门拍摄或批量合成样本。');
  }

  const plan = planDatasetSplit(samples, trainSplitRatio);
  const files: VirtualFileEntry[] = [];
  const poses6DoF: unknown[] = [];

  const effectiveClasses =
    plan.classes.length > 0
      ? plan.classes
      : [{ id: 0, modelId: 'spacecraft', name: '空间目标' }];

  const namesYaml = effectiveClasses
    .map((c) => `  ${c.id}: ${c.modelId} # ${c.name}`)
    .join('\n');

  const paths: Record<'train' | 'val', string[]> = { train: [], val: [] };

  const makeYaml = (headerComment: string, extraLines: string[] = []) =>
    [
      headerComment,
      ...splitConfig(plan),
      ...extraLines,
      `nc: ${effectiveClasses.length}`,
      'names:',
      namesYaml,
      '',
    ].join('\n');

  files.push({
    path: 'data.yaml',
    bytes: utf8(
      makeYaml(
        '# OrbitalLens Studio — YOLO Object Detection (python scripts/train_yolo.py --task detect)',
      ),
    ),
  });
  files.push({
    path: 'data_obb.yaml',
    bytes: utf8(
      makeYaml(
        '# OrbitalLens Studio — YOLO 2D Oriented Bounding Box (python scripts/train_yolo.py --task obb)',
      ),
    ),
  });
  files.push({
    path: 'data_seg.yaml',
    bytes: utf8(
      makeYaml(
        '# OrbitalLens Studio — YOLO Instance Segmentation (python scripts/train_yolo.py --task segment)',
      ),
    ),
  });
  files.push({
    path: 'data_pose.yaml',
    bytes: utf8(
      makeYaml(
        '# OrbitalLens Studio — YOLO 9-Keypoint 3D-OBB Pose (python scripts/train_yolo.py --task pose)',
        ['kpt_shape: [9, 3]'],
      ),
    ),
  });

  files.push({
    path: 'classes.txt',
    bytes: utf8(effectiveClasses.map((c) => c.modelId).join('\n') + '\n'),
  });

  const emitSubset = (subset: CapturedSample[], split: 'train' | 'val') => {
    subset.forEach((sample, idx) => {
      const classId = plan.classIndexByModelId.get(sample.modelId) ?? 0;
      const ext = sample.imageFormat === 'jpeg' ? 'jpg' : 'png';
      const stem = `${sample.modelId}_${String(idx + 1).padStart(5, '0')}`;
      const imgPath = `images/${split}/${stem}.${ext}`;
      paths[split].push(imgPath);

      files.push({ path: imgPath, bytes: sample.cleanBlob });
      if (sample.noisePreset !== 'none' && sample.noisyBlob) {
        files.push({
          path: `images_noisy/${split}/${stem}.${ext}`,
          bytes: sample.noisyBlob,
        });
      }

      if (sample.maskBlob) {
        files.push({ path: `masks/${split}/${stem}.png`, bytes: sample.maskBlob });
      }

      const poseRecord = buildPoseJsonRecord(sample.pose, sample);
      files.push({
        path: `poses/${split}/${stem}.json`,
        bytes: utf8(JSON.stringify(poseRecord, null, 2) + '\n'),
      });

      if (sample.isNegative) {
        // Ultralytics YOLO standard: empty .txt file indicates a background-only negative image (0 instances)
        const emptyBytes = utf8('');
        files.push({ path: `labels/${split}/${stem}.txt`, bytes: emptyBytes });
        files.push({ path: `labels_obb/${split}/${stem}.txt`, bytes: emptyBytes });
        files.push({ path: `labels_seg/${split}/${stem}.txt`, bytes: emptyBytes });
        files.push({ path: `labels_pose/${split}/${stem}.txt`, bytes: emptyBytes });
        return;
      }

      // 1. YOLO Detection: class_id cx cy w h
      const yoloDetLine = `${classId} ${sample.bbox.cxNorm.toFixed(6)} ${sample.bbox.cyNorm.toFixed(6)} ${sample.bbox.wNorm.toFixed(6)} ${sample.bbox.hNorm.toFixed(6)}\n`;
      files.push({ path: `labels/${split}/${stem}.txt`, bytes: utf8(yoloDetLine) });

      // 2. YOLO-OBB: class_id x1 y1 x2 y2 x3 y3 x4 y4
      const obbCoords = sample.obb.cornersNorm.map((v) => v.toFixed(6)).join(' ');
      files.push({
        path: `labels_obb/${split}/${stem}.txt`,
        bytes: utf8(`${classId} ${obbCoords}\n`),
      });

      // 3. YOLO-Seg: class_id x1 y1 x2 y2 ... xn yn
      const segTokens =
        sample.segmentationNorm.length >= 6
          ? sample.segmentationNorm.map((v) => v.toFixed(6)).join(' ')
          : obbCoords;
      files.push({
        path: `labels_seg/${split}/${stem}.txt`,
        bytes: utf8(`${classId} ${segTokens}\n`),
      });

      // 4. YOLO-Pose 9-keypoint: class_id cx cy w h (kp_x kp_y vis) * 9
      const kpTokens = serializeYoloPoseKeypoints(sample);
      files.push({
        path: `labels_pose/${split}/${stem}.txt`,
        bytes: utf8(`${yoloDetLine.trim()} ${kpTokens}\n`),
      });

      const { Location, OpenCV } = poseRecord;
      poses6DoF.push({
        schema_version: poseRecord.schema_version,
        pose_valid: poseRecord.pose_valid,
        PoseConventions: MULTITASK_POSE_CONVENTIONS,
        filename: imgPath,
        split,
        class_id: classId,
        model_id: sample.modelId,
        model_name: sample.modelName,
        resolution: sample.resolution,
        color_mode: sample.colorMode,
        backdrop: sample.backdropUsed,
        optics_mode: sample.pose.opticsMode,
        CoordinateInfo: poseRecord.CoordinateInfo,
        CameraCoordInfo: poseRecord.CameraCoordInfo,
        Location,
        OpenCV,
        six_spherical_angles: sample.pose.sixAngles,
        // Preserve the flat SPEED+ fields for existing consumers of the array.
        q_xyzw: OpenCV.q_xyzw,
        euler_xyz_deg: OpenCV.euler_xyz_deg,
        r_Vo2To_vbs_true_m: OpenCV.translation_m,
        distance_km: Location.DistanceKm,
        camera_intrinsics_K: OpenCV.camera_intrinsics_K,
        fov_deg: sample.pose.fovDeg,
        sun_azimuth_deg: sample.pose.sunAzimuthDeg,
        sun_elevation_deg: sample.pose.sunElevationDeg,
        solar_phase_deg: sample.pose.solarPhaseDeg,
        foreground_ratio: sample.foregroundRatio,
        is_truncated: sample.isTruncated,
        bbox_xyxy_px: [
          sample.bbox.xmin,
          sample.bbox.ymin,
          sample.bbox.xmax,
          sample.bbox.ymax,
        ],
        obb_corners_px: sample.obb.corners,
        obb_angle_deg: sample.obb.angleDeg,
        segmentation_norm: sample.segmentationNorm,
        keypoints_2d: sample.keypoints,
      });
    });
  };

  emitSubset(plan.trainSamples, 'train');
  emitSubset(plan.valSamples, 'val');
  files.push(...splitFiles(paths.train, paths.val));

  files.push({
    path: 'annotations/instances_train.json',
    bytes: utf8(
      JSON.stringify(
        buildCocoAnnotations(
          plan.trainSamples,
          effectiveClasses,
          plan.classIndexByModelId,
          'train',
        ),
        null,
        2,
      ) + '\n',
    ),
  });

  if (plan.valSamples.length > 0) {
    files.push({
      path: 'annotations/instances_val.json',
      bytes: utf8(
        JSON.stringify(
          buildCocoAnnotations(
            plan.valSamples,
            effectiveClasses,
            plan.classIndexByModelId,
            'val',
          ),
          null,
          2,
        ) + '\n',
      ),
    });
  }

  files.push({
    path: 'annotations/poses_6dof.json',
    bytes: utf8(JSON.stringify(poses6DoF, null, 2) + '\n'),
  });

  const summary = {
    generator: 'OrbitalLens Studio v1.0.2',
    pose_schema_version: POSE_SCHEMA_VERSION,
    exported_at: new Date().toISOString(),
    total_samples: samples.length,
    train_samples: plan.trainSamples.length,
    val_samples: plan.valSamples.length,
    classes: plan.classes,
    tasks_supported: ['detect', 'obb', 'segment', 'pose', 'coco', 'speed_plus_6dof'],
    includes_masks: samples.some((s) => Boolean(s.maskBlob)),
  };

  files.push({ path: 'scripts/train_yolo.py', bytes: utf8(buildTrainPythonScript()) });
  files.push({ path: 'scripts/visualize_gt.py', bytes: utf8(buildVisualizePythonScript()) });

  const quickstartMd = [
    '# OrbitalLens Studio v1.0.2 — 五合一空间目标视觉训练集指南',
    '',
    `- **样本总数**: ${samples.length} 张 (Train: ${plan.trainSamples.length} / Val: ${plan.valSamples.length})`,
    `- **目标类别数**: ${plan.classes.length} 类 (${plan.classes.map((c) => c.name).join('、')})`,
    '',
    '## 一键启动训练 (支持水平检测 / 旋转框 OBB / 实例分割 Seg / 9点三维姿态 Pose)',
    '请在数据集根目录运行 `scripts/train_yolo.py`。脚本按任务读取 `labels`、`labels_obb`、`labels_seg` 或 `labels_pose`。每次训练都将本次标签复制到独立临时目录，使用独立缓存，退出时清理临时目录。原标签及已有缓存保持不变。',
    '',
    '训练前会检查 `train.txt` 和 `val.txt` 中的每张图像及对应标签。负样本允许空标签文件。验证集为空时请补充不同画面并重新导出。请为全部训练和验证图像、所选标签的独立副本以及训练缓存预留磁盘空间。',
    '',
    '```bash',
    'pip install ultralytics opencv-python',
    '',
    '# 1) 标准 2D 目标检测 (YOLO-Detect)',
    'python scripts/train_yolo.py --task detect --model yolo11n.pt --epochs 100',
    '',
    '# 2) 旋转有向包围盒检测 (YOLO-OBB，对倾斜长太阳翼卫星紧致度极高)',
    'python scripts/train_yolo.py --task obb --model yolo11n-obb.pt --epochs 100',
    '',
    '# 3) 像素级轮廓实例分割 (YOLO-Seg)',
    'python scripts/train_yolo.py --task segment --model yolo11n-seg.pt --epochs 100',
    '',
    '# 4) 质心 + 8角点三维包围盒姿态估计 (YOLO-Pose)',
    'python scripts/train_yolo.py --task pose --model yolo11n-pose.pt --epochs 120',
    '```',
    '',
    '## 真值可视化校验',
    '```bash',
    'python scripts/visualize_gt.py  # 自动生成四合一真值拼图 gt_verification_grid.png',
    '```',
    '',
    '## 6-DoF 航天器位姿真值 (SPEED+ 兼容格式)',
    '位姿格式 v2 的每条记录都在 `PoseConventions` 中声明坐标系。`Location` 使用左手系，`TranslationCamM` 按相机的上、左、前排列。旧版该字段按右、下、前排列。',
    '重投影请使用 `OpenCV` 中的 `q_xyzw`、`translation_m` 和 `camera_intrinsics_K`。旋转从模型局部系到相机系（右、下、前），`euler_xyz_deg` 按内禀 XYZ 表示同一旋转。',
    '`annotations/poses_6dof.json` 仍为数组，顶层 `r_Vo2To_vbs_true_m` 等于 `OpenCV.translation_m`。旧版 `euler_xyz_deg` 表示世界系姿态。',
    '',
  ].join('\n');
  files.push({ path: 'README_TRAIN.md', bytes: utf8(quickstartMd) });
  // Commit the summary only after all files it describes have been written.
  files.push({
    path: 'dataset_summary.json',
    bytes: utf8(JSON.stringify(summary, null, 2) + '\n'),
  });

  return files;
}

export interface ConciseExportOptions {
  trainSplitRatio?: number;
  /** Additional decoupled noise packs synthesized from cleanBlob, keyed by tier ('low' | 'medium' | 'high') */
  extraNoisePacks?: Partial<Record<Exclude<NoisePreset, 'none'>, FileData[]>>;
}

/**
 * Default Concise Dataset Exporter (`'concise'`, Phase 1 & Phase 2 canonical layout):
 * - `images/000000.png`        — Clean lossless images (`cleanBytes`)
 * - `images_noisy/000000.png`  — Present ONLY when noise is enabled (`noisePreset !== 'none'`); omitted completely when noise is off
 * - `labels/000000.txt`        — 1-to-1 YOLO bounding box (`class_id cx cy w h`)
 * - `poses/000000.json`        — left-handed Location, OpenCV pose and 6 spherical angles
 * - `classes.txt`, `data.yaml`, and optional `masks/000000.png`
 */
export function buildConciseDatasetFiles(
  samples: CapturedSample[],
  options: ConciseExportOptions = {},
): VirtualFileEntry[] {
  if (samples.length === 0) {
    throw new Error('当前数据集为空，请先快门拍摄或批量合成样本。');
  }

  const plan = planDatasetSplit(samples, options.trainSplitRatio ?? 0.8);
  const effectiveClasses =
    plan.classes.length > 0
      ? plan.classes
      : [{ id: 0, modelId: 'spacecraft', name: '空间目标' }];

  const files: VirtualFileEntry[] = [];

  const valIds = new Set(plan.valSamples.map(s => s.id));
  const trainPaths: string[] = [];
  const valPaths: string[] = [];

  const namesYaml = effectiveClasses
    .map((c) => `  ${c.id}: ${c.modelId} # ${c.name}`)
    .join('\n');

  files.push({
    path: 'data.yaml',
    bytes: utf8(
      [
        '# OrbitalLens Studio — 简洁标准目录结构 (images / labels / poses 一一对应)',
        ...splitConfig(plan),
        `nc: ${effectiveClasses.length}`,
        'names:',
        namesYaml,
        '',
      ].join('\n'),
    ),
  });

  files.push({
    path: 'classes.txt',
    bytes: utf8(effectiveClasses.map((c) => c.modelId).join('\n') + '\n'),
  });

  const extraTiers = Object.entries(options.extraNoisePacks ?? {});
  for (const [tier, pack] of extraTiers) validateNoisePack(tier, pack, samples.length);

  samples.forEach((sample, idx) => {
    const stem = String(idx).padStart(6, '0');
    const ext = sample.imageFormat === 'jpeg' ? 'jpg' : 'png';
    const classId = plan.classIndexByModelId.get(sample.modelId) ?? 0;

    // 1. Clean reference image (`images/000000.png`)
    const imagePath = `images/${stem}.${ext}`;
    (valIds.has(sample.id) ? valPaths : trainPaths).push(imagePath);
    files.push({
      path: imagePath,
      bytes: sample.cleanBlob,
    });

    // 2. Active noisy image (`images_noisy/000000.png`) — ONLY emitted when noise is enabled!
    if (sample.noisePreset !== 'none' && sample.noisyBlob) {
      files.push({
        path: `images_noisy/${stem}.${ext}`,
        bytes: sample.noisyBlob,
      });
    }

    // 3. Optional multi-tier noise packs reusing the exact same clean image (`images_noisy_low/`, etc.)
    for (const [tier, pack] of extraTiers) {
      files.push({
        path: `images_noisy_${tier}/${stem}.${ext}`,
        bytes: pack[idx],
      });
    }

    // 4. Optional binary silhouette mask
    if (sample.maskBlob) {
      files.push({
        path: `masks/${stem}.png`,
        bytes: sample.maskBlob,
      });
    }

    // 5. 1-to-1 YOLO label (`labels/000000.txt`)
    if (sample.isNegative) {
      files.push({ path: `labels/${stem}.txt`, bytes: utf8('') });
    } else {
      const yoloLine = `${classId} ${sample.bbox.cxNorm.toFixed(6)} ${sample.bbox.cyNorm.toFixed(6)} ${sample.bbox.wNorm.toFixed(6)} ${sample.bbox.hNorm.toFixed(6)}\n`;
      files.push({ path: `labels/${stem}.txt`, bytes: utf8(yoloLine) });
    }

    // 6. One pose record per frame, shared with the multitask layout.
    const poseRecord = buildPoseJsonRecord(sample.pose, sample);
    files.push({
      path: `poses/${stem}.json`,
      bytes: utf8(JSON.stringify(poseRecord, null, 2) + '\n'),
    });
  });

  files.push(...splitFiles(trainPaths, valPaths));
  return files;
}

function validateNoisePack(tier: string, pack: FileData[], count: number) {
  if (!['low', 'medium', 'high'].includes(tier) || !Array.isArray(pack) || pack.length !== count)
    throw new Error('附加噪声档位或图片数量不正确，请重新生成。');
  for (const data of pack) {
    const size = data instanceof Blob ? data.size : data instanceof Uint8Array ? data.byteLength : 0;
    if (!size) throw new Error('存在缺失的噪声图片，请重新生成。');
  }
}

/**
 * Incremental Noise-Only Exporter (Phase 2 Priority 4):
 * Emits ONLY `images_noisy_<tier>/000000.png ...` reusing existing clean images,
 * without re-writing `images/`, `labels/`, or `poses/` on disk.
 */
export function buildIncrementalNoiseFiles(
  samples: CapturedSample[],
  tier: Exclude<NoisePreset, 'none'>,
  noisyBytesList: FileData[],
  targets: ReadonlyMap<string, string>,
): VirtualFileEntry[] {
  validateNoisePack(tier, noisyBytesList, samples.length);
  const used = new Set<string>();
  return samples.map((sample, idx) => {
    const name = targets?.get(sample.id);
    if (!name || !/^\d{6,}\.(png|jpg)$/.test(name) || used.has(name) ||
        !name.endsWith(sample.imageFormat === 'jpeg' ? '.jpg' : '.png'))
      throw new Error('未能唯一匹配原图文件名，请先核对简洁版样本清单。');
    used.add(name);
    return {
      path: `images_noisy_${tier}/${name}`,
      bytes: noisyBytesList[idx],
    };
  });
}

export { writeDatasetToDirectory, type DirectoryPickerHandle } from './directoryWriter.ts';
