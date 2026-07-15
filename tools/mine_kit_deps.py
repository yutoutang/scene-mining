"""Mine HarmonyOS/ArkTS kit & sdk dependencies per file -> JSON.

Scans an ArkTS project (.ets/.ts), parses every import, classifies each
imported module as ``kit`` (``@kit.*``), ``sdk`` (any other external package)
or local (the project's own HAR modules + relative imports), and emits a JSON
map of ``relative/file/path.ets -> [{module, type, symbols}, ...]``.

Local HAR module names are auto-discovered from every ``oh-package.json5`` so
the script works on any HarmonyOS project. Files with no kit/sdk dependency are
omitted from the output.

Pure stdlib. Style mirrors ``mapping/analyze_imports.py``.
"""
from __future__ import annotations

import argparse
import json
import logging
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Optional

log = logging.getLogger("mine_kit_deps")

DEFAULT_ROOT = Path(__file__).resolve().parents[1] / "template" / "ComprehensiveNews"
DEFAULT_OUT = Path(__file__).resolve().parent / "output" / "kit_deps.json"
DEFAULT_EXCLUDE_DIRS: tuple[str, ...] = (
    "oh_modules",
    "node_modules",
    ".hvigor",
    "build",
    ".git",
    ".cxx",
    "ohosTest",
    "test",
)
SOURCE_SUFFIXES: tuple[str, ...] = (".ets", ".ts")

# --- JSON5 stripping --------------------------------------------------------

_BLOCK_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_LINE_COMMENT_RE = re.compile(r"//[^\n]*")
_SINGLE_QUOTE_RE = re.compile(r"'((?:\\.|[^'\\])*)'")
_TRAILING_COMMA_RE = re.compile(r",(\s*[}\]])")


def _single_to_double(match: re.Match[str]) -> str:
    """Convert a single-quoted JSON5 string to a double-quoted JSON string."""
    inner = match.group(1).replace(r"\'", "'").replace('"', '\\"')
    return '"' + inner + '"'


def strip_json5(text: str) -> str:
    """Normalize JSON5 text so stdlib ``json`` can parse it.

    Handles block comments, line comments, single-quoted strings and trailing
    commas. Order matters: comments first (so ``//`` inside strings is safe
    only if we strip comments before re-quoting — single-quote strings here
    never contain ``//``, but we run comments first regardless).
    """
    text = _BLOCK_COMMENT_RE.sub("", text)
    text = _LINE_COMMENT_RE.sub("", text)
    text = _SINGLE_QUOTE_RE.sub(_single_to_double, text)
    text = _TRAILING_COMMA_RE.sub(r"\1", text)
    return text


# --- import parsing ---------------------------------------------------------

# One import per source line typically. ``body`` is non-greedy and crosses
# newlines (DOTALL) to support multi-line brace lists; the trailing
# ``[^\n]*$`` consumes an optional ``;`` and/or trailing comment to EOL.
_IMPORT_RE = re.compile(
    r"""^[ \t]*import\b(?P<body>.*?)\bfrom\s*['"](?P<module>[^'"]+)['"][^\n]*$""",
    re.MULTILINE | re.DOTALL,
)
_SIDE_EFFECT_RE = re.compile(
    r"""^[ \t]*import\s+['"](?P<module>[^'"]+)['"][^\n]*$""",
    re.MULTILINE,
)
_ALIAS_RE = re.compile(r"^\s*(\w+)\s*(?:as\s+\w+)?\s*$")
_NAMESPACE_RE = re.compile(r"^\*\s*as\s+(\w+)\s*$")
_DEFAULT_RE = re.compile(r"^\s*\w+\s*$")


@dataclass(frozen=True)
class ImportStmt:
    """A parsed import statement."""

    module: str
    kind: str  # named | namespace | default | sideeffect
    symbols: tuple[str, ...]


def _extract_named_symbols(body: str) -> tuple[str, ...]:
    """Pull pre-alias symbol names from a ``{ a, b as c }`` clause."""
    start, end = body.find("{"), body.find("}")
    if start == -1 or end == -1 or end < start:
        return ()
    clause = body[start + 1 : end]
    symbols: list[str] = []
    for token in clause.split(","):
        token = token.strip()
        if not token:
            continue
        m = _ALIAS_RE.match(token)
        symbols.append(m.group(1) if m else token)
    return tuple(symbols)


def parse_imports(source: str) -> list[ImportStmt]:
    """Parse all import statements from ArkTS/TS source.

    Supports named, multi-symbol, aliased, namespace, default and side-effect
    imports, including multi-line brace lists and missing semicolons.
    Limitation: assumes one import statement per line (standard ArkTS style).
    """
    body_to_kind: tuple[tuple[re.Pattern[str], str, str], ...] = (
        (_NAMESPACE_RE, "namespace", "*"),
        (_DEFAULT_RE, "default", "default"),
    )

    stmts: list[ImportStmt] = []
    for m in _IMPORT_RE.finditer(source):
        module = m.group("module")
        body = m.group("body").strip()
        if body.startswith("type "):
            body = body[5:].strip()

        if "{" in body:
            symbols = _extract_named_symbols(body)
            stmts.append(ImportStmt(module, "named", symbols))
            continue

        matched = False
        for pattern, kind, marker in body_to_kind:
            if pattern.match(body):
                stmts.append(ImportStmt(module, kind, (marker,)))
                matched = True
                break
        if not matched:
            stmts.append(ImportStmt(module, "sideeffect", ()))

    for m in _SIDE_EFFECT_RE.finditer(source):
        stmts.append(ImportStmt(m.group("module"), "sideeffect", ()))

    return stmts


# --- classification ---------------------------------------------------------

# Build-time / tooling modules that are not runtime deps. They only appear in
# hvigorfile.ts build scripts, never in app source, so skip them.
IGNORE_MODULES: frozenset[str] = frozenset(
    {
        "@ohos/hvigor-ohos-plugin",
        "@ohos/hvigor",
        "@kit.ArkUI",
        "@kit.ArkTS",
        "@kit.BasicServicesKit",
        "@hw-agconnect/axios-mock-adapter",
        "@ohos/axios"
    }
)


def classify(module: str, local_names: frozenset[str]) -> Optional[str]:
    """Return ``'kit'`` / ``'sdk'`` for an external dep, else ``None`` (local)."""
    if not module or module in local_names or module.startswith("."):
        return None
    if module in IGNORE_MODULES:
        return None
    if module.startswith("@kit."):
        return "kit"
    return "sdk"


# --- aggregation ------------------------------------------------------------


@dataclass(frozen=True)
class DepRef:
    """An external (kit/sdk) dependency referenced by a file."""

    module: str
    type: str
    symbols: tuple[str, ...] = field(default_factory=tuple)


def analyze_imports(stmts: Iterable[ImportStmt], local_names: frozenset[str]) -> list[DepRef]:
    """Classify imports and merge duplicates per module (union symbols)."""
    merged: dict[str, DepRef] = {}
    order: list[str] = []
    seen_sym: dict[str, list[str]] = {}

    for stmt in stmts:
        kind = classify(stmt.module, local_names)
        if kind is None:
            continue
        module = stmt.module
        if module not in merged:
            merged[module] = DepRef(module=module, type=kind, symbols=())
            order.append(module)
            seen_sym[module] = []
        for sym in stmt.symbols:
            if sym and sym not in seen_sym[module]:
                seen_sym[module].append(sym)

    return [
        DepRef(module=m, type=merged[m].type, symbols=tuple(seen_sym[m])) for m in order
    ]


# --- project discovery ------------------------------------------------------


def _is_excluded(path: Path, exclude_dirs: tuple[str, ...]) -> bool:
    return any(part in exclude_dirs for part in path.parts)


def load_local_module_names(root: Path, exclude_dirs: tuple[str, ...]) -> frozenset[str]:
    """Discover local HAR module import names from every ``oh-package.json5``."""
    names: set[str] = set()
    for manifest in root.rglob("oh-package.json5"):
        if _is_excluded(manifest, exclude_dirs):
            continue
        try:
            raw = manifest.read_text(encoding="utf-8")
            data = json.loads(strip_json5(raw))
        except (OSError, ValueError) as exc:
            log.warning("skipping manifest %s: %s", manifest, exc)
            continue
        name = data.get("name")
        if isinstance(name, str):
            names.add(name)
    log.info("discovered %d local module names", len(names))
    return frozenset(names)


def iter_source_files(
    root: Path, exclude_dirs: tuple[str, ...]
) -> Iterable[Path]:
    """Yield .ets/.ts files, skipping excluded directories."""
    for path in root.rglob("*"):
        if path.is_dir():
            continue
        if _is_excluded(path, exclude_dirs):
            continue
        if path.suffix in SOURCE_SUFFIXES:
            yield path


def _read_source(path: Path) -> Optional[str]:
    """Read source text with BOM tolerance; warn+skip on failure."""
    for encoding in ("utf-8", "utf-8-sig"):
        try:
            return path.read_text(encoding=encoding)
        except UnicodeDecodeError:
            continue
        except OSError as exc:
            log.warning("cannot read %s: %s", path, exc)
            return None
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        log.warning("cannot read %s: %s", path, exc)
        return None


def analyze_file(path: Path, local_names: frozenset[str]) -> list[DepRef]:
    """Return the kit/sdk deps referenced by a single source file."""
    source = _read_source(path)
    if source is None:
        return []
    return analyze_imports(parse_imports(source), local_names)


# --- serialization ----------------------------------------------------------


def build_result(
    root: Path,
    exclude_dirs: tuple[str, ...],
    local_names: frozenset[str],
) -> tuple[dict[str, list[dict[str, object]]], dict[str, int]]:
    """Walk the project, returning (per-file deps JSON, summary stats)."""
    result: dict[str, list[dict[str, object]]] = {}
    scanned = 0
    kit_edges = sdk_edges = 0
    kit_modules: set[str] = set()
    sdk_modules: set[str] = set()

    for path in iter_source_files(root, exclude_dirs):
        scanned += 1
        deps = analyze_file(path, local_names)
        if not deps:
            continue
        rel = path.relative_to(root).as_posix()
        rows: list[dict[str, object]] = []
        for dep in deps:
            rows.append(
                {"module": dep.module, "type": dep.type, "symbols": list(dep.symbols)}
            )
            if dep.type == "kit":
                kit_edges += 1
                kit_modules.add(dep.module)
            else:
                sdk_edges += 1
                sdk_modules.add(dep.module)
        result[rel] = rows

    stats = {
        "files_scanned": scanned,
        "files_with_deps": len(result),
        "kit_modules": len(kit_modules),
        "kit_edges": kit_edges,
        "sdk_modules": len(sdk_modules),
        "sdk_edges": sdk_edges,
    }
    return result, stats


def print_summary(out: Path, stats: dict[str, int]) -> None:
    """Print a one-block summary to stdout."""
    print(
        f"Scanned {stats['files_scanned']} files; "
        f"{stats['files_with_deps']} have kit/sdk deps.\n"
        f"Distinct kit modules: {stats['kit_modules']} "
        f"({stats['kit_edges']} edges). "
        f"Distinct sdk modules: {stats['sdk_modules']} "
        f"({stats['sdk_edges']} edges).\n"
        f"Wrote {out}"
    )


# --- CLI --------------------------------------------------------------------


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT, help="project root")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="output JSON path")
    parser.add_argument(
        "--include-tests",
        action="store_true",
        help="include ohosTest/test directories",
    )
    parser.add_argument(
        "--exclude-dirs",
        default=",".join(DEFAULT_EXCLUDE_DIRS),
        help="comma-separated dir names to exclude",
    )
    parser.add_argument("--compact", action="store_true", help="compact JSON output")
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(message)s",
    )

    exclude = tuple(
        d.strip() for d in args.exclude_dirs.split(",") if d.strip()
    )
    if args.include_tests:
        exclude = tuple(d for d in exclude if d not in ("ohosTest", "test"))

    root: Path = args.root
    if not root.is_dir():
        log.error("root not found: %s", root)
        return 2

    local_names = load_local_module_names(root, exclude)
    result, stats = build_result(root, exclude, local_names)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    indent = None if args.compact else 2
    args.out.write_text(
        json.dumps(result, indent=indent, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print_summary(args.out, stats)
    return 0


if __name__ == "__main__":
    sys.exit(main())
