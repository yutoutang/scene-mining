"""Self-checks for finalize_results."""
from __future__ import annotations

import json
import sys
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))

import finalize_results as fr  # noqa: E402


# --- validate_result -------------------------------------------------------


def test_valid_result_no_errors() -> None:
    parsed, errors = fr.validate_result(
        {"requirement": "查询账号登录状态", "solution": "使用 @kit.ArkUI kit 实现 登录态持久化 功能"},
        ["@kit.ArkUI"],
    )
    assert errors == []
    assert parsed["solution"].startswith("使用")


def test_solution_format_rejected() -> None:
    _, errors = fr.validate_result(
        {"requirement": "x", "solution": "用ArkUI做持久化"}, ["@kit.ArkUI"]
    )
    assert any("使用 ... 实现 ... 功能" in e for e in errors)


def test_over_100_chars_rejected() -> None:
    long_req = "需求" * 60  # 120 chars
    _, errors = fr.validate_result({"requirement": long_req, "solution": "使用 @kit.ArkUI kit 实现 a 功能"}, [])
    assert any("over 100" in e for e in errors)


def test_missing_field_rejected() -> None:
    _, errors = fr.validate_result({"requirement": "x"}, [])
    assert any("solution" in e for e in errors)


def test_solution_must_name_a_real_kit() -> None:
    _, errors = fr.validate_result(
        {"requirement": "x", "solution": "使用 @kit.Fake kit 实现 a 功能"},
        ["@kit.ArkUI"],
    )
    assert any("names no kit" in e for e in errors)


def test_not_an_object_rejected() -> None:
    _, errors = fr.validate_result(["requirement"], [])
    assert errors and "not a JSON object" in errors[0]


# --- collect_scenes (filesystem) -------------------------------------------


def _make_scene(root: Path, scene_id: str, file_path: str, kit: str, result: object) -> Path:
    d = root / scene_id
    d.mkdir(parents=True)
    (d / "Foo.json").write_text(
        json.dumps({"file": file_path, "kit_deps": [{"module": kit, "type": "kit", "symbols": []}],
                    "upstream": [], "downstream": []}),
        encoding="utf-8",
    )
    (d / "result.json").write_text(json.dumps(result), encoding="utf-8")
    return d


def test_collect_scenes_validates_and_aggregates(tmp_path: Path) -> None:
    tmpl = tmp_path / "Tmpl"
    _make_scene(tmpl, "scene-001", "a/Foo.ets", "@kit.ArkUI",
                {"requirement": "登录", "solution": "使用 @kit.ArkUI kit 实现 登录 功能"})
    # invalid: bad solution + missing result
    _make_scene(tmpl, "scene-002", "b/Foo.ets", "@kit.ArkUI",
                {"requirement": "x", "solution": "nope"})
    (tmpl / "scene-002" / "result.json").unlink()  # force missing-result path

    scenes = fr.collect_scenes(tmpl)
    by_id = {s.scene_id: s for s in scenes}
    assert by_id["scene-001"].valid is True
    assert by_id["scene-002"].valid is False
    assert any("missing" in e for e in by_id["scene-002"].errors)


def test_build_results_counts(tmp_path: Path) -> None:
    tmpl = tmp_path / "Tmpl"
    _make_scene(tmpl, "scene-001", "a/Foo.ets", "@kit.ArkUI",
                {"requirement": "登录", "solution": "使用 @kit.ArkUI kit 实现 登录 功能"})
    scenes = fr.collect_scenes(tmpl)
    payload, stats = fr.build_results(scenes)
    assert stats == {"scenes": 1, "valid": 1, "invalid": 0}
    assert payload["scene-001"]["file"] == "a/Foo.ets"
