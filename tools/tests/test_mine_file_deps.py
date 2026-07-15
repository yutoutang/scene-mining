"""Self-checks for mine_file_deps.

Unit tests for the graph projection + DB query (in-memory), and one
integration golden check against the indexed template project (guarded so the
suite runs anywhere).
"""
from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOLS))

import mine_file_deps as fd  # noqa: E402

TEMPLATE_ROOT = TOOLS.parents[0] / "template" / "ComprehensiveNews"
TEMPLATE_DB = TEMPLATE_ROOT / ".codegraph" / "codegraph.db"
HAS_INDEX = TEMPLATE_DB.is_file()


def _make_db(tmp_path: Path) -> Path:
    """Build a minimal nodes/edges DB matching the CodeGraph schema we read."""
    db = tmp_path / "codegraph.db"
    conn = sqlite3.connect(db)
    conn.executescript(
        """
        CREATE TABLE nodes (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            file_path TEXT NOT NULL,
            start_line INTEGER,
            end_line INTEGER
        );
        CREATE TABLE edges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            kind TEXT NOT NULL
        );
        """
    )
    # Files: a.ets imports & calls into b.ets; b.ets imports c.ets.
    # a -> b (imports + calls), b -> c (imports). A self-call in a is ignored.
    conn.executemany(
        "INSERT INTO nodes(id, kind, name, file_path) VALUES (?,?,?,?)",
        [
            ("file_a", "file", "a", "a.ets"),
            ("file_b", "file", "b", "b.ets"),
            ("file_c", "file", "c", "c.ets"),
            ("sym_b", "class", "B", "b.ets"),
            ("sym_c", "class", "C", "c.ets"),
        ],
    )
    conn.executemany(
        "INSERT INTO edges(source, target, kind) VALUES (?,?,?)",
        [
            ("file_a", "sym_b", "imports"),   # a depends on b
            ("file_a", "sym_b", "calls"),     # still a -> b (deduped)
            ("file_b", "sym_c", "imports"),   # b depends on c
            ("file_a", "file_a", "calls"),    # self edge -> ignored
        ],
    )
    conn.commit()
    conn.close()
    return db


# --- build_file_graph (DB query) -------------------------------------------


def test_build_graph_bidirectional(tmp_path: Path) -> None:
    db = _make_db(tmp_path)
    graph = fd.build_file_graph(db, fd.DEPENDENCY_EDGE_KINDS)

    assert set(graph.downstream["a.ets"]) == {"b.ets"}
    assert set(graph.downstream["b.ets"]) == {"c.ets"}
    assert set(graph.upstream["b.ets"]) == {"a.ets"}
    assert set(graph.upstream["c.ets"]) == {"b.ets"}
    # self-edge dropped, so a has no self-dependency either direction
    assert "a.ets" not in graph.downstream.get("a.ets", frozenset())


def test_build_graph_imports_only(tmp_path: Path) -> None:
    db = _make_db(tmp_path)
    graph = fd.build_file_graph(db, fd.IMPORTS_ONLY_KINDS)
    # the calls edge from a->b is excluded, but imports still connects a->b
    assert set(graph.downstream["a.ets"]) == {"b.ets"}
    assert set(graph.downstream["b.ets"]) == {"c.ets"}


def test_build_graph_excludes_non_dependency_kinds(tmp_path: Path) -> None:
    db = tmp_path / "codegraph.db"
    conn = sqlite3.connect(db)
    conn.executescript(
        """
        CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, file_path TEXT);
        CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT);
        """
    )
    conn.executemany(
        "INSERT INTO nodes(id, kind, name, file_path) VALUES (?,?,?,?)",
        [("fa", "file", "a", "a.ets"), ("fb", "file", "b", "b.ets")],
    )
    # contains edge between two files must NOT count as a dependency
    conn.execute("INSERT INTO edges(source, target, kind) VALUES ('fa','fb','contains')")
    conn.commit()
    conn.close()
    graph = fd.build_file_graph(db, fd.DEPENDENCY_EDGE_KINDS)
    assert not graph.downstream
    assert not graph.upstream


# --- build_result (projection) ---------------------------------------------


def test_build_result_projects_set_and_stats() -> None:
    graph = fd.FileGraph(
        downstream={"a.ets": frozenset({"b.ets"}), "b.ets": frozenset({"c.ets"})},
        upstream={"b.ets": frozenset({"a.ets"}), "c.ets": frozenset({"b.ets"})},
    )
    result, stats = fd.build_result(graph, ["a.ets", "b.ets", "z.ets"])
    # z.ets has no deps -> omitted
    assert set(result) == {"a.ets", "b.ets"}
    assert result["a.ets"]["downstream"] == ["b.ets"]
    assert result["a.ets"]["upstream"] == []
    assert result["b.ets"]["upstream"] == ["a.ets"]
    assert stats["files_in_set"] == 3
    assert stats["files_with_deps"] == 2
    assert stats["upstream_edges"] == 1
    assert stats["downstream_edges"] == 2


# --- integration -----------------------------------------------------------


@pytest.mark.skipif(not HAS_INDEX, reason="codegraph index not present")
def test_golden_routerutils_matches_codegraph_used_by() -> None:
    """Script's upstream count == codegraph's own 'used by N files' semantic."""
    graph = fd.build_file_graph(TEMPLATE_DB, fd.DEPENDENCY_EDGE_KINDS)
    r = "commons/lib_common/src/main/ets/utils/RouterUtils.ets"
    assert len(graph.upstream.get(r, frozenset())) == 64
    assert len(graph.downstream.get(r, frozenset())) == 3


@pytest.mark.skipif(not HAS_INDEX, reason="codegraph index not present")
def test_golden_bidirectional_consistency() -> None:
    """For all files: F in downstream[G]  <=>  G in upstream[F]."""
    graph = fd.build_file_graph(TEMPLATE_DB, fd.DEPENDENCY_EDGE_KINDS)
    for src, tgts in graph.downstream.items():
        for tgt in tgts:
            assert src in graph.upstream.get(tgt, frozenset())
