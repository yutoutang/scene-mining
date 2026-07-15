"""Self-checks for merge_scenes."""
from __future__ import annotations

import json
import sys
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))

import merge_scenes as ms  # noqa: E402


# --- merge_scenes ----------------------------------------------------------


def test_union_keeps_files_from_both_inputs() -> None:
    kit_deps = {
        "a.ets": [{"module": "@kit.ArkUI", "type": "kit", "symbols": ["window"]}],
        "b.ets": [{"module": "@kit.MediaKit", "type": "kit", "symbols": []}],
    }
    file_deps = {
        "b.ets": {"upstream": ["c.ets"], "downstream": ["a.ets"]},
        "c.ets": {"upstream": ["b.ets"], "downstream": []},
    }
    merged = ms.merge_scenes(kit_deps, file_deps)
    assert set(merged) == {"a.ets", "b.ets", "c.ets"}


def test_join_wires_both_halves() -> None:
    kit_deps = {"a.ets": [{"module": "@kit.ArkUI", "type": "kit", "symbols": ["window"]}]}
    file_deps = {"a.ets": {"upstream": ["z.ets"], "downstream": ["y.ets"]}}
    merged = ms.merge_scenes(kit_deps, file_deps)
    assert merged["a.ets"]["kit_deps"] == kit_deps["a.ets"]
    assert merged["a.ets"]["upstream"] == ["z.ets"]
    assert merged["a.ets"]["downstream"] == ["y.ets"]


def test_kit_only_file_gets_empty_graph() -> None:
    kit_deps = {"a.ets": [{"module": "@kit.ArkUI", "type": "kit", "symbols": []}]}
    merged = ms.merge_scenes(kit_deps, {})
    assert merged["a.ets"]["upstream"] == []
    assert merged["a.ets"]["downstream"] == []


def test_graph_only_file_gets_empty_kit_deps() -> None:
    file_deps = {"c.ets": {"upstream": ["b.ets"], "downstream": []}}
    merged = ms.merge_scenes({}, file_deps)
    assert merged["c.ets"]["kit_deps"] == []


def test_kit_files_come_first() -> None:
    kit_deps = {"a.ets": []}
    file_deps = {"a.ets": {"upstream": [], "downstream": []}, "b.ets": {"upstream": [], "downstream": []}}
    merged = ms.merge_scenes(kit_deps, file_deps)
    # a.ets is a kit-dep file -> ordered before b.ets (graph-only)
    assert list(merged)[0] == "a.ets"


# --- summarize -------------------------------------------------------------


def test_summarize_counts() -> None:
    merged = {
        "both.ets": {"kit_deps": [1], "upstream": ["x"], "downstream": []},
        "kit.ets": {"kit_deps": [1], "upstream": [], "downstream": []},
        "graph.ets": {"kit_deps": [], "upstream": ["x"], "downstream": []},
    }
    stats = ms.summarize(merged)
    assert stats == {"files": 3, "kit_and_graph": 1, "kit_only": 1, "graph_only": 1}


# --- scene_filename --------------------------------------------------------


def test_scene_filename_default_is_basename() -> None:
    assert ms.scene_filename("commons/lib_x/src/Foo.ets", None) == "Foo.json"


def test_scene_filename_override_used_verbatim() -> None:
    assert ms.scene_filename("a/b/Foo.ets", "scene.json") == "scene.json"


# --- write_scenes ----------------------------------------------------------


def test_write_scenes_one_dir_per_file(tmp_path: Path) -> None:
    merged = {
        "a.ets": {"kit_deps": [{"module": "@kit.ArkUI", "type": "kit", "symbols": []}], "upstream": [], "downstream": ["b.ets"]},
        "b.ets": {"kit_deps": [], "upstream": ["a.ets"], "downstream": []},
    }
    template_dir = ms.write_scenes(merged, tmp_path, "Tmpl", "scene", None, "index.json", False)
    dirs = sorted(p.name for p in template_dir.iterdir() if p.is_dir())
    assert dirs == ["scene-001", "scene-002"]
    # each scene embeds its source file path
    a = json.loads((template_dir / "scene-001" / "a.json").read_text(encoding="utf-8"))
    assert a["file"] == "a.ets"
    assert a["downstream"] == ["b.ets"]
    # index maps scene-N -> source
    index = json.loads((template_dir / "index.json").read_text(encoding="utf-8"))
    assert index["count"] == 2
    assert index["scenes"]["scene-001"] == "a.ets"


def test_write_scenes_fixed_filename_override(tmp_path: Path) -> None:
    merged = {"a.ets": {"kit_deps": [], "upstream": [], "downstream": []}}
    ms.write_scenes(merged, tmp_path, "Tmpl", "scene", "scene.json", "index.json", True)
    assert (tmp_path / "Tmpl" / "scene-001" / "scene.json").is_file()


# --- integration -----------------------------------------------------------


def test_end_to_end_golden_outputs_exist() -> None:
    """The real merge run produces one scene-N dir per candidate + index."""
    template_dir = ms.REPO_ROOT / "scenes" / ms.DEFAULT_TEMPLATE_NAME
    if not template_dir.is_dir():
        import pytest

        pytest.skip("scene output not generated yet")
    index = json.loads((template_dir / ms.DEFAULT_INDEX_NAME).read_text(encoding="utf-8"))
    assert index["count"] > 0
    first_scene, first_file = next(iter(index["scenes"].items()))
    scene_json = template_dir / first_scene / (Path(first_file).stem + ".json")
    payload = json.loads(scene_json.read_text(encoding="utf-8"))
    assert payload["file"] == first_file
    assert set(payload) == {"file", "kit_deps", "upstream", "downstream"}
