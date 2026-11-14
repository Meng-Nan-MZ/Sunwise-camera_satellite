"""Prepare local browser models and generate apps/ui/public/catalog.json.

Python counterpart of prepare-web-assets.mjs for systems without Node.js in PATH.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import sys

def main() -> int:
    root = Path(__file__).resolve().parent.parent
    public_root = root / "apps" / "ui" / "public"
    index_file = root / "assets" / "models" / "index.json"

    if not index_file.exists():
        print(f"Error: Missing model index file {index_file}", file=sys.stderr)
        return 1

    content = index_file.read_text(encoding="utf-8").lstrip("\ufeff")
    catalog = json.loads(content)

    models = []
    fields = [
        "id", "name", "configuration", "radius_m", "sha256", "preview_sha256",
        "installation_source", "physical_scale_calibrated", "scale_note",
        "source_provider", "source_page", "license", "license_url",
        "source_model_id", "source_sha256", "source_scale", "source_scale_basis",
        "collection_id", "source_coordinate_system", "body_axes_source",
    ]

    for model in catalog:
        if model.get("selectable") is False:
            continue
        model_id = model["id"]
        source = (root / model["preview_file"]).resolve()
        models_dir = (root / "assets" / "models").resolve()

        if not str(source).startswith(str(models_dir) + "\\") and not str(source).startswith(str(models_dir) + "/"):
            raise ValueError(f"Asset outside model directory: {source}")

        if not source.exists():
            raise FileNotFoundError(f"Missing model asset: {model['preview_file']}. Run tools/sync-local-models.ps1 first.")

        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest != model["preview_sha256"]:
            raise ValueError(f"Model hash mismatch for {model_id}: expected {model['preview_sha256']}, got {digest}")

        destination = public_root / "models" / model_id
        destination.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination / "preview.glb")

        item = {k: model[k] for k in fields if k in model}
        s2b = model["source_to_body"]
        item["source_to_body"] = [s2b[0], s2b[2], s2b[1], s2b[3]]
        item["preview_url"] = f"./models/{model_id}/preview.glb?v={digest}"
        models.append(item)

    public_root.mkdir(parents=True, exist_ok=True)
    catalog_path = public_root / "catalog.json"
    catalog_path.write_text(json.dumps(models, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Prepared {len(models)} verified local browser models. No upload performed.")
    return 0

if __name__ == "__main__":
    sys.exit(main())
