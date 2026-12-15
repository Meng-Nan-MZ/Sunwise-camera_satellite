import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDatasetFiles } from '../src/core/exporter.ts';
import type { CapturedSample } from '../src/types.ts';

// Exercise the actual exported filenames, YAML, split lists, negative labels and Python source.
const frames = [0, 1, 2].map(i => ({
  id: String(i), modelId: i === 2 ? 'background' : 'hubble', modelName: 'Hubble',
  isNegative: i === 2, resolution: 512, imageFormat: i === 1 ? 'jpeg' : 'png',
  cleanBlob: new Blob([String(i)]), pose: { sixAngles: {} },
  bbox: { xmin: 1, xmax: 3, ymin: 1, ymax: 3, cxNorm: 0.5, cyNorm: 0.5, wNorm: 0.1, hNorm: 0.1 },
  obb: { cornersNorm: [0.4, 0.4, 0.6, 0.4, 0.6, 0.6, 0.4, 0.6] },
  segmentationNorm: [0.4, 0.4, 0.6, 0.4, 0.5, 0.6], keypoints: [],
})) as CapturedSample[];
const files = buildDatasetFiles(frames);
const script = files.find(f => f.path === 'scripts/train_yolo.py')!;

test('generated trainer never activates a task by replacing the original labels', () => {
  const source = new TextDecoder().decode(script.bytes as Uint8Array);
  assert.doesNotMatch(source, /shutil\.rmtree|labels_det|os\.link\(/);
  assert.match(source, /TemporaryDirectory/);
});

const commands = process.env.PYTHON ? [[process.env.PYTHON]] :
  process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3'], ['python']];
const python = commands.find(([cmd, ...args]) =>
  spawnSync(cmd, [...args, '-c', 'import sys; sys.exit(sys.version_info < (3, 8))'], { stdio: 'ignore' }).status === 0,
);

test('real Python launcher isolates four label sets, repeated runs, training errors and missing inputs',
  { skip: !python && 'Set PYTHON to a Python 3.8+ interpreter to run this integration test' },
  async t => {
    const entries = await Promise.all(files.map(async ({ path, bytes }) => {
      const data = bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
      return [path, Buffer.from(data).toString('base64')];
    }));
    const [cmd, ...args] = python!;
    // A restricted child-process pipe may never deliver EOF to Python's json.load.
    const dir = mkdtempSync(join(tmpdir(), 'orbital-training-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = join(dir, 'dataset.json');
    writeFileSync(fixture, JSON.stringify(Object.fromEntries(entries)));
    const run = spawnSync(cmd, [...args, '-X', 'utf8', '-c', mockTraining, fixture], {
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 20000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stdout + run.stderr);
  },
);

const mockTraining = String.raw`
import base64, contextlib, io, json, runpy, sys, tempfile, types
from pathlib import Path

tasks = {
    'detect': ('labels', 'yolo11n.pt'),
    'obb': ('labels_obb', 'yolo11n-obb.pt'),
    'segment': ('labels_seg', 'yolo11n-seg.pt'),
    'pose': ('labels_pose', 'yolo11n-pose.pt'),
}
views = set()

class MockYOLO:
    def __init__(self, weights):
        assert weights == tasks[task][1]

    def train(self, data, epochs, imgsz, batch):
        assert (epochs, imgsz, batch) == (3, 512, 2)
        view = Path(data).parent
        config = Path(data).read_text(encoding='utf8')
        assert view.is_absolute() and view != root and view not in views
        views.add(view)
        path = next(line[6:] for line in config.splitlines() if line.startswith('path: '))
        assert Path(json.loads(path)) == view
        assert ('kpt_shape: [9, 3]' in config) == (task == 'pose')
        assert not list(view.rglob('*.cache'))
        for split in ('train', 'val'):
            name = split + '.txt'
            assert f'{split}: {name}' in config
            rows = (view / name).read_text().splitlines()
            assert rows == (root / name).read_text().splitlines()
            for row in rows:
                assert (view / row).read_bytes() == (root / row).read_bytes()
                (view / row).write_bytes(b'image repaired by trainer')
                rel = Path(split, Path(row).stem + '.txt')
                label = view / 'labels' / rel
                assert label.read_bytes() == (root / tasks[task][0] / rel).read_bytes()
                label.write_bytes(b'edited by trainer')
        (view / 'labels' / 'train.cache').write_bytes(b'new cache')
        if fail:
            raise RuntimeError('training aborted')

sys.modules['ultralytics'] = types.SimpleNamespace(YOLO=MockYOLO)

def snapshot():
    return {p.relative_to(root): p.read_bytes() for p in root.rglob('*') if p.is_file()}

def launch(error=None):
    before = snapshot()
    previous = len(views)
    sys.argv = [str(root / 'scripts/train_yolo.py'), '--task', task, '--epochs', '3', '--imgsz', '512', '--batch', '2']
    output = io.StringIO()
    try:
        with contextlib.redirect_stderr(output):
            runpy.run_path(sys.argv[0], run_name='__main__')
        assert not fail and error is None
    except SystemExit as exc:
        assert exc.code == 2 and error and error in output.getvalue(), output.getvalue()
    except RuntimeError as exc:
        assert fail and str(exc) == 'training aborted'
    assert snapshot() == before
    assert len(views) == previous + (error is None)
    assert not any(view.exists() for view in views)

with tempfile.TemporaryDirectory() as base:
    root = Path(base).resolve() / '数据集 #1'
    for name, data in json.loads(Path(sys.argv[1]).read_text(encoding='utf8')).items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(base64.b64decode(data))
    (root / 'labels/train.cache').write_bytes(b'stale')
    (root / 'labels_det').mkdir()
    (root / 'labels_det/stale.txt').write_text('stale')
    fail = False
    for task in tasks:
        launch()
    task = 'detect'
    next((root / 'labels/val').glob('*.txt')).write_bytes(b'manual revision')
    launch()
    fail = True
    launch()
    fail = False
    task = 'pose'
    (root / 'val.txt').write_text('\n')
    launch('Validation set is empty')
    (root / 'val.txt').write_text('./images/val/../../outside.jpg\n')
    launch('Invalid')
    val = next((root / 'images/val').glob('*'))
    (root / 'val.txt').write_text('./images/val/' + val.name + '\n')
    next((root / 'labels_pose/val').glob('*.txt')).unlink()
    launch('Missing label')
    task = 'segment'
    (root / 'labels_seg').rename(root / 'missing')
    launch('labels_seg')
    task = 'detect'
    val.unlink()
    launch('Missing image')
`;
