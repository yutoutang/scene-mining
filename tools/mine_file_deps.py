"""Build a file-level dependency graph (upstream/downstream) from CodeGraph.

Companion to ``mine_kit_deps.py``. Run it *after* kit mining: it ensures the
HarmonyOS project has a CodeGraph index, then asks the index for, per file, the
files that depend on it (upstream = importers/callers) and the files it depends
on (downstream = imported/called). Result is ``file -> {upstream, downstream}``.

Two dependency notions, selected via ``--imports-only``:

* default (semantic edges: imports + calls + references + instantiates +
  extends + implements) — matches the ``codegraph node --file`` "used by N"
  count; a real "depends on" graph.
* ``--imports-only`` — strict ``import`` statements only.

CodeGraph's index (``.codegraph/codegraph.db``) is read directly: one query
yields the full bidirectional graph, far cheaper than per-file CLI calls.

Pure stdlib. Style mirrors ``mine_kit_deps.py``.
"""
from __future__ import annotations

import argparse
import json
import logging
import sqlite3
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

log = logging.getLogger("mine_file_deps")

DEFAULT_PROJECT = Path(__file__).resolve().parents[1] / "template" / "ComprehensiveNews"
DEFAULT_KIT_DEPS = Path(__file__).resolve().parent / "output" / "kit_deps.json"
DEFAULT_OUT = Path(__file__).resolve().parent / "output" / "file_deps.json"

# Semantic edges that express "file A depends on file B". ``contains`` is
# parent/child containment (not a dependency); ``decorates`` is too noisy here.
DEPENDENCY_EDGE_KINDS: tuple[str, ...] = (
    "imports",
    "calls",
    "references",
    "instantiates",
    "extends",
    "implements",
)
IMPORTS_ONLY_KINDS: tuple[str, ...] = ("imports",)


@dataclass(frozen=True)
class FileGraph:
    """Bidirectional file dependency graph over the whole project."""

    downstream: dict[str, frozenset[str]] = field(default_factory=dict)
    upstream: dict[str, frozenset[str]] = field(default_factory=dict)


# --- codegraph index --------------------------------------------------------


def ensure_codegraph_index(project: Path) -> bool:
    """Ensure ``project`` has a fresh CodeGraph index.

    Initializes when ``.codegraph/`` is absent, otherwise syncs incremental
    changes. Returns True on success. The index is what the file graph is read
    from, so it must exist before mining file deps.
    """
    if not project.is_dir():
        log.error("project not found: %s", project)
        return False

    has_index = (project / ".codegraph" / "codegraph.db").is_file()
    action = "sync" if has_index else "init"
    # init/sync take the project path as a positional arg (the ``-p/--path``
    # flag is only for query subcommands).
    cmd = ["codegraph", action, str(project)]
    log.info("codegraph %s -> %s", action, project)
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, check=False, timeout=600
        )
    except FileNotFoundError:
        log.error("`codegraph` CLI not found on PATH; cannot %s index", action)
        return False
    except subprocess.TimeoutExpired:
        log.error("codegraph %s timed out", action)
        return False

    if proc.returncode != 0:
        log.error("codegraph %s failed (rc=%s): %s", action, proc.returncode, proc.stderr.strip())
        return False
    log.debug("codegraph %s ok: %s", action, proc.stdout.strip().splitlines()[-1:] if proc.stdout.strip() else "")
    return True


# --- graph build ------------------------------------------------------------


def _placeholders(kinds: tuple[str, ...]) -> str:
    return ",".join("?" for _ in kinds)


def build_file_graph(db_path: Path, kinds: tuple[str, ...]) -> FileGraph:
    """Read the CodeGraph DB and return the bidirectional file dependency graph.

    An edge ``source --(kind)--> target`` where both endpoints resolve to
    distinct files means the source file depends on the target file. We record
    that as ``downstream[source] += target`` and ``upstream[target] += source``.
    """
    downstream: dict[str, set[str]] = {}
    upstream: dict[str, set[str]] = {}

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            f"""
            SELECT DISTINCT s.file_path AS src, t.file_path AS tgt
            FROM edges e
            JOIN nodes s ON s.id = e.source
            JOIN nodes t ON t.id = e.target
            WHERE e.kind IN ({_placeholders(kinds)})
              AND s.file_path != t.file_path
            """,
            kinds,
        ).fetchall()
    finally:
        conn.close()

    for src, tgt in rows:
        if not src or not tgt:
            continue
        downstream.setdefault(src, set()).add(tgt)
        upstream.setdefault(tgt, set()).add(src)

    return FileGraph(
        downstream={f: frozenset(s) for f, s in downstream.items()},
        upstream={f: frozenset(s) for f, s in upstream.items()},
    )


def load_file_set(kit_deps_path: Optional[Path]) -> Optional[list[str]]:
    """Load the file set to report on from a ``kit_deps.json`` (its keys)."""
    if kit_deps_path is None:
        return None
    if not kit_deps_path.is_file():
        log.warning("kit deps not found, reporting all indexed files: %s", kit_deps_path)
        return None
    data = json.loads(kit_deps_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        log.warning("kit deps not a JSON object; reporting all indexed files")
        return None
    return list(data.keys())


def list_indexed_files(db_path: Path) -> list[str]:
    """All source files known to the index (fallback file set)."""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = conn.execute("SELECT path FROM files ORDER BY path").fetchall()
    finally:
        conn.close()
    return [r[0] for r in rows]


def build_result(
    graph: FileGraph,
    file_set: list[str],
) -> tuple[dict[str, dict[str, list[str]]], dict[str, int]]:
    """Project the graph onto ``file_set``, returning (JSON, summary stats)."""
    result: dict[str, dict[str, list[str]]] = {}
    missing = [f for f in file_set if f not in graph.upstream and f not in graph.downstream]
    if missing:
        log.warning("%d file(s) in set have no recorded deps in the index", len(missing))

    up_edges = down_edges = 0
    for f in file_set:
        ups = sorted(graph.upstream.get(f, frozenset()))
        downs = sorted(graph.downstream.get(f, frozenset()))
        if not ups and not downs:
            continue
        result[f] = {"upstream": ups, "downstream": downs}
        up_edges += len(ups)
        down_edges += len(downs)

    stats = {
        "files_in_set": len(file_set),
        "files_with_deps": len(result),
        "upstream_edges": up_edges,
        "downstream_edges": down_edges,
    }
    return result, stats


def print_summary(out: Path, stats: dict[str, int]) -> None:
    """Print a one-block summary to stdout."""
    avg = (stats["upstream_edges"] + stats["downstream_edges"]) / stats["files_with_deps"] if stats["files_with_deps"] else 0
    print(
        f"File set: {stats['files_in_set']}; {stats['files_with_deps']} have deps.\n"
        f"Upstream edges: {stats['upstream_edges']}, "
        f"downstream edges: {stats['downstream_edges']} "
        f"(avg {avg:.1f} per file).\n"
        f"Wrote {out}"
    )


# --- CLI --------------------------------------------------------------------


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--project", type=Path, default=DEFAULT_PROJECT, help="HarmonyOS project root")
    parser.add_argument("--kit-deps", type=Path, default=DEFAULT_KIT_DEPS, help="kit_deps.json to derive the file set from")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="output JSON path")
    parser.add_argument("--imports-only", action="store_true", help="strict import edges only (no calls/references)")
    parser.add_argument("--no-index", action="store_true", help="skip codegraph init/sync; assume index exists")
    parser.add_argument("--all-files", action="store_true", help="report on all indexed files, ignore --kit-deps")
    parser.add_argument("--compact", action="store_true", help="compact JSON output")
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    return parser.parse_args(argv)


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(message)s",
    )

    project: Path = args.project
    if not project.is_dir():
        log.error("project not found: %s", project)
        return 2

    if not args.no_index and not ensure_codegraph_index(project):
        log.error("cannot proceed without a CodeGraph index; pass --no-index to use an existing one")
        return 3

    db_path = project / ".codegraph" / "codegraph.db"
    if not db_path.is_file():
        log.error("no index DB at %s", db_path)
        return 3

    kinds = IMPORTS_ONLY_KINDS if args.imports_only else DEPENDENCY_EDGE_KINDS
    graph = build_file_graph(db_path, kinds)

    if args.all_files:
        file_set = list_indexed_files(db_path)
    else:
        file_set = load_file_set(args.kit_deps) or list_indexed_files(db_path)

    result, stats = build_result(graph, file_set)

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
