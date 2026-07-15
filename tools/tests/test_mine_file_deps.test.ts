/** Self-checks for mine_file_deps.ts (bun:test).

Unit tests for the graph projection + DB query (temp-file sqlite via bun:sqlite),
and integration golden checks against the indexed template project.
*/
import { test, describe, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import {
  buildFileGraph,
  buildResult,
  DEPENDENCY_EDGE_KINDS,
  IMPORTS_ONLY_KINDS,
} from "../mine_file_deps.ts";

const SCRIPT_DIR = join(import.meta.dir, "..");
const TEMPLATE_ROOT = join(SCRIPT_DIR, "..", "template", "ComprehensiveNews");
const TEMPLATE_DB = join(TEMPLATE_ROOT, ".codegraph", "codegraph.db");
const HAS_INDEX = existsSync(TEMPLATE_DB);

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "sm-fd-"));
});
afterAll(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

let dbCounter = 0;
/** Build a minimal nodes/edges DB matching the CodeGraph schema we read. */
function makeDb(): string {
  const dbPath = join(tmp, `codegraph-${dbCounter++}.db`);
  const db = new Database(dbPath);
  db.exec(`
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
  `);
  const insNode = db.prepare("INSERT INTO nodes(id, kind, name, file_path) VALUES (?,?,?,?)");
  insNode.run("file_a", "file", "a", "a.ets");
  insNode.run("file_b", "file", "b", "b.ets");
  insNode.run("file_c", "file", "c", "c.ets");
  insNode.run("sym_b", "class", "B", "b.ets");
  insNode.run("sym_c", "class", "C", "c.ets");
  const insEdge = db.prepare("INSERT INTO edges(source, target, kind) VALUES (?,?,?)");
  insEdge.run("file_a", "sym_b", "imports");
  insEdge.run("file_a", "sym_b", "calls");
  insEdge.run("file_b", "sym_c", "imports");
  insEdge.run("file_a", "file_a", "calls"); // self edge -> ignored
  db.close();
  return dbPath;
}

// --- buildFileGraph --------------------------------------------------------

describe("buildFileGraph", () => {
  test("bidirectional, self-edge dropped", () => {
    const graph = buildFileGraph(makeDb(), DEPENDENCY_EDGE_KINDS);
    expect(new Set(graph.downstream.get("a.ets")!)).toEqual(new Set(["b.ets"]));
    expect(new Set(graph.downstream.get("b.ets")!)).toEqual(new Set(["c.ets"]));
    expect(new Set(graph.upstream.get("b.ets")!)).toEqual(new Set(["a.ets"]));
    expect(new Set(graph.upstream.get("c.ets")!)).toEqual(new Set(["b.ets"]));
    expect(new Set(graph.downstream.get("a.ets") ?? new Set())).not.toContain("a.ets");
  });

  test("imports-only still connects a->b, b->c", () => {
    const graph = buildFileGraph(makeDb(), IMPORTS_ONLY_KINDS);
    expect(new Set(graph.downstream.get("a.ets")!)).toEqual(new Set(["b.ets"]));
    expect(new Set(graph.downstream.get("b.ets")!)).toEqual(new Set(["c.ets"]));
  });

  test("excludes non-dependency kinds (contains)", () => {
    const dbPath = join(tmp, "contains.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT, name TEXT, file_path TEXT);
      CREATE TABLE edges (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, target TEXT, kind TEXT);
    `);
    db.prepare("INSERT INTO nodes(id, kind, name, file_path) VALUES (?,?,?,?)").run("fa", "file", "a", "a.ets");
    db.prepare("INSERT INTO nodes(id, kind, name, file_path) VALUES (?,?,?,?)").run("fb", "file", "b", "b.ets");
    db.prepare("INSERT INTO edges(source, target, kind) VALUES (?,?,?)").run("fa", "fb", "contains");
    db.close();
    const graph = buildFileGraph(dbPath, DEPENDENCY_EDGE_KINDS);
    expect(graph.downstream.size).toBe(0);
    expect(graph.upstream.size).toBe(0);
  });
});

// --- buildResult (projection) ---------------------------------------------

describe("buildResult", () => {
  test("projects set and stats", () => {
    const graph = {
      downstream: new Map([
        ["a.ets", new Set(["b.ets"])],
        ["b.ets", new Set(["c.ets"])],
      ]),
      upstream: new Map([
        ["b.ets", new Set(["a.ets"])],
        ["c.ets", new Set(["b.ets"])],
      ]),
    };
    const [result, stats] = buildResult(graph, ["a.ets", "b.ets", "z.ets"]);
    expect(new Set(Object.keys(result))).toEqual(new Set(["a.ets", "b.ets"]));
    expect(result["a.ets"]!.downstream).toEqual(["b.ets"]);
    expect(result["a.ets"]!.upstream).toEqual([]);
    expect(result["b.ets"]!.upstream).toEqual(["a.ets"]);
    expect(stats).toEqual({
      files_in_set: 3,
      files_with_deps: 2,
      upstream_edges: 1,
      downstream_edges: 2,
    });
  });
});

// --- integration -----------------------------------------------------------

describe("integration", () => {
  test.skipIf(!HAS_INDEX)("golden RouterUtils matches codegraph used-by", () => {
    const graph = buildFileGraph(TEMPLATE_DB, DEPENDENCY_EDGE_KINDS);
    const r = "commons/lib_common/src/main/ets/utils/RouterUtils.ets";
    expect((graph.upstream.get(r) ?? new Set()).size).toBe(64);
    expect((graph.downstream.get(r) ?? new Set()).size).toBe(3);
  });

  test.skipIf(!HAS_INDEX)("bidirectional consistency: F in downstream[G] <=> G in upstream[F]", () => {
    const graph = buildFileGraph(TEMPLATE_DB, DEPENDENCY_EDGE_KINDS);
    for (const [src, tgts] of graph.downstream.entries()) {
      for (const tgt of tgts) {
        expect(new Set(graph.upstream.get(tgt) ?? new Set()).has(src)).toBe(true);
      }
    }
  });
});
