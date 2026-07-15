"""Merge kit_deps.json + file_deps.json into one per-file "potential scene" JSON.

For each ArkTS file appearing in EITHER input, emit::

    file -> {
        "kit_deps":   [{module, type, symbols}],  # external capabilities
        "upstream":   [...],                       # files that depend on it
        "downstream": [...],                       # files it depends on
    }

This join is the raw material for scene analysis: per file, what HarmonyOS
kits/SDKs it uses (its capabilities) plus how it is wired into the project
graph (its context). Each candidate file becomes its own numbered scene::

    {scenes_root}/{template_name}/{scene-N}/{filename}.json

e.g. ``scenes/ComprehensiveNews/scene-001/NewsSearchViewModel.json``. A sibling
``index.json`` maps every ``scene-N`` to its source file for easy traversal.

Pure stdlib. Style mirrors ``mine_kit_deps.py``.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path
from typing import Optional

log = logging.getLogger("merge_scenes")

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_KIT_DEPS = Path(__file__).resolve().parent / "output" / "kit_deps.json"
DEFAULT_FILE_DEPS = Path(__file__).resolve().parent / "output" / "file_deps.json"
DEFAULT_SCENES_ROOT = REPO_ROOT / "scenes"
DEFAULT_TEMPLATE_NAME = "ComprehensiveNews"
DEFAULT_SCENE_PREFIX = "scene"
DEFAULT_INDEX_NAME = "index.json"


def merge_scenes(kit_deps: dict[str, list], file_deps: dict[str, dict]) -> dict[str, dict]:
    """Per-file union join of kit deps and the file dependency graph.

    Files present in either input are kept; missing halves default to empty.
    Insertion order: kit-dep files first (they are the primary scene candidates),
    then files seen only in the graph.
    """
    merged: dict[str, dict] = {}

    for path in kit_deps:
        merged[path] = {
            "kit_deps": kit_deps[path],
            "upstream": file_deps.get(path, {}).get("upstream", []),
            "downstream": file_deps.get(path, {}).get("downstream", []),
        }

    for path, graph in file_deps.items():
        if path in merged:
            continue
        merged[path] = {
            "kit_deps": [],
            "upstream": graph.get("upstream", []),
            "downstream": graph.get("downstream", []),
        }

    return merged


def summarize(merged: dict[str, dict]) -> dict[str, int]:
    """Count files by which halves contributed, for the stdout summary."""
    kit_only = graph_only = both = 0
    for entry in merged.values():
        has_kit = bool(entry["kit_deps"])
        has_graph = bool(entry["upstream"]) or bool(entry["downstream"])
        if has_kit and has_graph:
            both += 1
        elif has_kit:
            kit_only += 1
        elif has_graph:
            graph_only += 1
    return {
        "files": len(merged),
        "kit_and_graph": both,
        "kit_only": kit_only,
        "graph_only": graph_only,
    }


def scene_filename(source_path: str, override: Optional[str]) -> str:
    """Filename for one scene's JSON: override literal, else the source basename."""
    if override:
        return override
    base = Path(source_path).name
    stem = base.rsplit(".", 1)[0] if "." in base else base
    return f"{stem}.json"


def write_scenes(
    merged: dict[str, dict],
    scenes_root: Path,
    template_name: str,
    scene_prefix: str,
    filename_override: Optional[str],
    index_name: str,
    compact: bool,
) -> Path:
    """Write one ``scene-N`` dir per candidate file; return the template dir.

    Scene numbers are zero-padded to the count's width so directory listings
    sort numerically. Each scene JSON embeds its source ``file`` path so the
    payload is self-describing regardless of the on-disk filename. A sibling
    ``index.json`` records the scene-N -> source file mapping.
    """
    template_dir = scenes_root / template_name
    template_dir.mkdir(parents=True, exist_ok=True)
    indent = None if compact else 2
    width = max(3, len(str(len(merged))))

    index: dict[str, str] = {}
    for n, (path, entry) in enumerate(sorted(merged.items()), start=1):
        scene_id = f"{scene_prefix}-{n:0{width}d}"
        scene_dir = template_dir / scene_id
        scene_dir.mkdir(parents=True, exist_ok=True)
        payload = {"file": path, **entry}
        out = scene_dir / scene_filename(path, filename_override)
        out.write_text(json.dumps(payload, indent=indent, ensure_ascii=False) + "\n", encoding="utf-8")
        index[scene_id] = path

    index_path = template_dir / index_name
    index_path.write_text(
        json.dumps(
            {"template": template_name, "count": len(index), "scenes": index},
            indent=indent,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )
    return template_dir


def print_summary(template_dir: Path, stats: dict[str, int]) -> None:
    """Print a one-block summary to stdout."""
    print(
        f"Merged {stats['files']} files into {stats['files']} scenes "
        f"({stats['kit_and_graph']} kit+graph, "
        f"{stats['kit_only']} kit-only, "
        f"{stats['graph_only']} graph-only).\n"
        f"Wrote {template_dir}/<scene-N>/ + {template_dir.name}/{DEFAULT_INDEX_NAME}"
    )


# --- CLI --------------------------------------------------------------------


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--kit-deps", type=Path, default=DEFAULT_KIT_DEPS, help="kit_deps.json")
    parser.add_argument("--file-deps", type=Path, default=DEFAULT_FILE_DEPS, help="file_deps.json")
    parser.add_argument("--scenes-root", type=Path, default=DEFAULT_SCENES_ROOT, help="scenes output root")
    parser.add_argument("--template-name", default=DEFAULT_TEMPLATE_NAME, help="parsed template name (dir segment)")
    parser.add_argument("--scene-prefix", default=DEFAULT_SCENE_PREFIX, help="scene dir prefix (-> {prefix}-N)")
    parser.add_argument("--filename", default=None, help="fixed json filename in each scene dir (default: source basename)")
    parser.add_argument("--index-name", default=DEFAULT_INDEX_NAME, help="scene index filename")
    parser.add_argument("--compact", action="store_true", help="compact JSON output")
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(message)s",
    )

    for label, path in (("kit deps", args.kit_deps), ("file deps", args.file_deps)):
        if not path.is_file():
            log.error("%s not found: %s", label, path)
            return 2

    kit_deps = json.loads(args.kit_deps.read_text(encoding="utf-8"))
    file_deps = json.loads(args.file_deps.read_text(encoding="utf-8"))
    if not isinstance(kit_deps, dict) or not isinstance(file_deps, dict):
        log.error("both inputs must be JSON objects (file -> ...)")
        return 2

    merged = merge_scenes(kit_deps, file_deps)
    template_dir = write_scenes(
        merged,
        args.scenes_root,
        args.template_name,
        args.scene_prefix,
        args.filename,
        args.index_name,
        args.compact,
    )

    print_summary(template_dir, summarize(merged))
    return 0


if __name__ == "__main__":
    sys.exit(main())
