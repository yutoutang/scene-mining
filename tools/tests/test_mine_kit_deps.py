"""Self-checks for mine_kit_deps.

Unit tests for the parser/classifier + integration golden checks against the
template project (guarded by template existence so the suite runs anywhere).
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))

import mine_kit_deps as m  # noqa: E402

TEMPLATE_ROOT = TOOLS.parents[0] / "template" / "ComprehensiveNews"
HAS_TEMPLATE = TEMPLATE_ROOT.is_dir()


# --- strip_json5 ------------------------------------------------------------


def test_strip_json5_plain() -> None:
    raw = '{\n  "name": "lib_common",\n  "version": "1.0.0",\n}'
    assert m.json.loads(m.strip_json5(raw))["name"] == "lib_common"


def test_strip_json5_single_quotes() -> None:
    raw = (
        '{"name": "lib_av_details",\n'
        "  'module_share': 'file:../../components/module_share',\n"
        "}"
    )
    data = m.json.loads(m.strip_json5(raw))
    assert data["name"] == "lib_av_details"
    assert data["module_share"] == "file:../../components/module_share"


def test_strip_json5_comments_and_trailing_comma() -> None:
    raw = (
        '{\n  "name": "x", // todo fix\n'  # line comment + trailing comma
        '  "v": "1",\n}'
    )
    assert m.json.loads(m.strip_json5(raw))["name"] == "x"


def test_strip_json5_block_comment() -> None:
    raw = '{\n  /* hi */\n  "name": "y",\n}'
    assert m.json.loads(m.strip_json5(raw))["name"] == "y"


# --- parse_imports ----------------------------------------------------------


def test_parse_named_and_aliased() -> None:
    src = (
        "import { media } from '@kit.MediaKit';\n"
        "import { fileIo as fs } from '@kit.CoreFileKit';\n"
    )
    stmts = {s.module: s for s in m.parse_imports(src)}
    assert stmts["@kit.MediaKit"].symbols == ("media",)
    assert stmts["@kit.CoreFileKit"].symbols == ("fileIo",)
    assert stmts["@kit.CoreFileKit"].kind == "named"


def test_parse_multi_symbol() -> None:
    src = "import { PersistenceV2, window } from '@kit.ArkUI';\n"
    stmts = m.parse_imports(src)
    assert stmts[0].symbols == ("PersistenceV2", "window")


def test_parse_namespace_and_default() -> None:
    src = (
        "import * as wxopensdk from '@tencent/wechat_open_sdk';\n"
        "import axios from '@ohos/axios';\n"
    )
    stmts = {s.module: s for s in m.parse_imports(src)}
    assert stmts["@tencent/wechat_open_sdk"].kind == "namespace"
    assert stmts["@tencent/wechat_open_sdk"].symbols == ("*",)
    assert stmts["@ohos/axios"].kind == "default"
    assert stmts["@ohos/axios"].symbols == ("default",)


def test_parse_multiline_and_missing_semicolon() -> None:
    src = (
        "import {\n"
        "  Foo,\n"
        "  Bar,\n"
        "} from '@kit.ArkUI'\n"  # no semicolon
    )
    stmts = m.parse_imports(src)
    assert len(stmts) == 1
    assert set(stmts[0].symbols) == {"Foo", "Bar"}


def test_parse_type_only() -> None:
    src = "import type { BusinessError } from '@kit.BasicServicesKit';\n"
    stmts = m.parse_imports(src)
    assert stmts[0].symbols == ("BusinessError",)


# --- classify ---------------------------------------------------------------


@pytest.mark.parametrize(
    "module,expected",
    [
        ("@kit.ArkUI", "kit"),
        ("@kit.MediaLibraryKit", "kit"),
        ("@ohos/axios", "sdk"),
        ("@hw-agconnect/util-log", "sdk"),
        ("@tencent/wechat_open_sdk", "sdk"),
        ("lib_common", None),
        ("module_login", None),
        ("./Logger", None),
        ("../models/MediaModel", None),
    ],
)
def test_classify(module: str, expected: str | None) -> None:
    local = frozenset({"lib_common", "module_login"})
    assert m.classify(module, local) == expected


# --- analyze_imports (merge/dedup) -----------------------------------------


def test_merge_duplicates_preserves_order() -> None:
    src = (
        "import { media } from '@kit.MediaKit';\n"
        "import { photoAccessHelper } from '@kit.MediaLibraryKit';\n"
        "import { createAVImageGenerator } from '@kit.MediaKit';\n"
    )
    deps = m.analyze_imports(m.parse_imports(src), frozenset())
    by_mod = {d.module: d for d in deps}
    assert by_mod["@kit.MediaKit"].symbols == ("media", "createAVImageGenerator")
    assert list(by_mod)[0] == "@kit.MediaKit"


# --- integration golden checks ---------------------------------------------


@pytest.mark.skipif(not HAS_TEMPLATE, reason="template project not present")
def test_discover_local_modules() -> None:
    names = m.load_local_module_names(TEMPLATE_ROOT, m.DEFAULT_EXCLUDE_DIRS)
    assert len(names) >= 35
    assert {"lib_common", "module_login", "business_home"} <= names


@pytest.mark.skipif(not HAS_TEMPLATE, reason="template project not present")
def test_golden_media_utils() -> None:
    path = (
        TEMPLATE_ROOT
        / "commons/lib_common/src/main/ets/utils/MediaUtils.ets"
    )
    deps = m.analyze_file(path, frozenset())
    kits = {d.module for d in deps}
    assert len([d for d in deps if d.type == "kit"]) == 6
    assert all(d.type == "kit" for d in deps)
    assert "@kit.CoreFileKit" in kits
    core_file = next(d for d in deps if d.module == "@kit.CoreFileKit")
    assert "fileIo" in core_file.symbols


@pytest.mark.skipif(not HAS_TEMPLATE, reason="template project not present")
def test_golden_aggregated_login_vm() -> None:
    path = (
        TEMPLATE_ROOT
        / "components/module_login/src/main/ets/viewmodel/AggregatedLoginVM.ets"
    )
    deps = {d.module: d for d in m.analyze_file(path, frozenset())}
    assert deps["@tencent/wechat_open_sdk"].type == "sdk"
    assert deps["@tencent/wechat_open_sdk"].symbols == ("*",)
    assert "PersistenceV2" in deps["@kit.ArkUI"].symbols
    assert "window" in deps["@kit.ArkUI"].symbols


@pytest.mark.skipif(not HAS_TEMPLATE, reason="template project not present")
def test_end_to_end_local_excluded() -> None:
    """No local module name or relative path should appear as a dep."""
    local_names = m.load_local_module_names(TEMPLATE_ROOT, m.DEFAULT_EXCLUDE_DIRS)
    result, stats = m.build_result(TEMPLATE_ROOT, m.DEFAULT_EXCLUDE_DIRS, local_names)
    assert stats["files_with_deps"] > 0
    for rows in result.values():
        for row in rows:
            module = row["module"]
            assert module not in local_names
            assert not module.startswith(".")
