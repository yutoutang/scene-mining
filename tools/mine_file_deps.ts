/**
 * Build a file-level dependency graph (upstream/downstream) from CodeGraph. (TS port)
 *
 * Companion to `mine_kit_deps.ts`. Run it *after* kit mining: it ensures the
 * HarmonyOS project has a CodeGraph index, then asks the index for, per file,
 * the files that depend on it (upstream = importers/callers) and the files it
 * depends on (downstream = imported/called). Result is `file -> {upstream, downstream}`.
 *
 * Two dependency notions, selected via `--imports-only`:
 *
 * * default (semantic edges: imports + calls + references + instantiates +
 *   extends + implements) — matches the `codegraph node --file` "used by N"
 *   count; a real "depends on" graph.
 * * `--imports-only` — strict `import` statements only.
 *
 * CodeGraph's index (`.codegraph/codegraph.db`) is read directly via bun:sqlite:
 * one query yields the full bidirectional graph, far cheaper than per-file CLI calls.
 *
 * Runtime: bun. Style mirrors the Python original.
 */
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit } from "node:process";
import { Command } from "commander";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT = join(SCRIPT_DIR, "..", "template", "ComprehensiveNews");
const DEFAULT_KIT_DEPS = join(SCRIPT_DIR, "output", "kit_deps.json");
const DEFAULT_OUT = join(SCRIPT_DIR, "output", "file_deps.json");

// Semantic edges that express "file A depends on file B". `contains` is
// parent/child containment (not a dependency); `decorates` is too noisy here.
const DEPENDENCY_EDGE_KINDS: readonly string[] = [
  "imports",
  "calls",
  "references",
  "instantiates",
  "extends",
  "implements",
];
const IMPORTS_ONLY_KINDS: readonly string[] = ["imports"];

interface FileGraph {
  downstream: Map<string, Set<string>>;
  upstream: Map<string, Set<string>>;
}

// --- codegraph index -------------------------------------------------------

/**
 * Ensure `project` has a fresh CodeGraph index.
 *
 * Initializes when `.codegraph/` is absent, otherwise syncs incremental
 * changes. Returns True on success. The index is what the file graph is read
 * from, so it must exist before mining file deps.
 */
function ensureCodegraphIndex(project: string): boolean {
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    console.error(`[mine_file_deps] ERROR: project not found: ${project}`);
    return false;
  }

  const hasIndex = existsSync(join(project, ".codegraph", "codegraph.db"));
  const action = hasIndex ? "sync" : "init";
  const cmd = ["codegraph", action, project];
  console.error(`[mine_file_deps] codegraph ${action} -> ${project}`);
  let proc;
  try {
    proc = spawnSync(cmd[0]!, cmd.slice(1), {
      encoding: "utf-8",
      timeout: 600000,
    });
  } catch (exc) {
    console.error(`[mine_file_deps] ERROR: \`codegraph\` CLI not found; cannot ${action} index: ${String(exc)}`);
    return false;
  }

  if (proc.status !== 0) {
    console.error(
      `[mine_file_deps] ERROR: codegraph ${action} failed (rc=${proc.status}): ${(proc.stderr || "").trim()}`,
    );
    return false;
  }
  return true;
}

// --- graph build -----------------------------------------------------------

function placeholders(kinds: readonly string[]): string {
  return kinds.map(() => "?").join(",");
}

/**
 * Read the CodeGraph DB and return the bidirectional file dependency graph.
 *
 * An edge `source --(kind)--> target` where both endpoints resolve to distinct
 * files means the source file depends on the target file. We record that as
 * `downstream[source] += target` and `upstream[target] += source`.
 */
function buildFileGraph(dbPath: string, kinds: readonly string[]): FileGraph {
  const downstream = new Map<string, Set<string>>();
  const upstream = new Map<string, Set<string>>();

  const db = new Database(dbPath, { readonly: true });
  try {
    const stmt = db.prepare(
      `SELECT DISTINCT s.file_path AS src, t.file_path AS tgt
       FROM edges e
       JOIN nodes s ON s.id = e.source
       JOIN nodes t ON t.id = e.target
       WHERE e.kind IN (${placeholders(kinds)})
         AND s.file_path != t.file_path`,
    );
    const rows = stmt.all(...kinds) as { src: string; tgt: string }[];
    for (const { src, tgt } of rows) {
      if (!src || !tgt) continue;
      if (!downstream.has(src)) downstream.set(src, new Set());
      if (!upstream.has(tgt)) upstream.set(tgt, new Set());
      downstream.get(src)!.add(tgt);
      upstream.get(tgt)!.add(src);
    }
  } finally {
    db.close();
  }

  return { downstream, upstream };
}

/** Load the file set to report on from a `kit_deps.json` (its keys). */
async function loadFileSet(kitDepsPath: string | null): Promise<string[] | null> {
  if (kitDepsPath === null) return null;
  if (!existsSync(kitDepsPath)) {
    console.warn(`[mine_file_deps] WARN: kit deps not found, reporting all indexed files: ${kitDepsPath}`);
    return null;
  }
  const data = JSON.parse(await readFile(kitDepsPath, "utf-8"));
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    console.warn("[mine_file_deps] WARN: kit deps not a JSON object; reporting all indexed files");
    return null;
  }
  return Object.keys(data as Record<string, unknown>);
}

/** All source files known to the index (fallback file set). */
function listIndexedFiles(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT path FROM files ORDER BY path").all() as { path: string }[];
    return rows.map((r) => r.path);
  } finally {
    db.close();
  }
}

interface FileDepsResult {
  upstream: string[];
  downstream: string[];
}

interface FileDepsStats {
  files_in_set: number;
  files_with_deps: number;
  upstream_edges: number;
  downstream_edges: number;
}

/** Project the graph onto `fileSet`, returning (JSON, summary stats). */
function buildResult(
  graph: FileGraph,
  fileSet: readonly string[],
): [Record<string, FileDepsResult>, FileDepsStats] {
  const result: Record<string, FileDepsResult> = {};
  const missing = fileSet.filter(
    (f) => !graph.upstream.has(f) && !graph.downstream.has(f),
  );
  if (missing.length > 0) {
    console.warn(
      `[mine_file_deps] WARN: ${missing.length} file(s) in set have no recorded deps in the index`,
    );
  }

  let upEdges = 0;
  let downEdges = 0;
  for (const f of fileSet) {
    const ups = [...(graph.upstream.get(f) ?? new Set<string>())].sort();
    const downs = [...(graph.downstream.get(f) ?? new Set<string>())].sort();
    if (ups.length === 0 && downs.length === 0) continue;
    result[f] = { upstream: ups, downstream: downs };
    upEdges += ups.length;
    downEdges += downs.length;
  }

  const stats: FileDepsStats = {
    files_in_set: fileSet.length,
    files_with_deps: Object.keys(result).length,
    upstream_edges: upEdges,
    downstream_edges: downEdges,
  };
  return [result, stats];
}

/** Print a one-block summary to stdout. */
function printSummary(out: string, stats: FileDepsStats): void {
  const avg =
    stats.files_with_deps > 0
      ? (stats.upstream_edges + stats.downstream_edges) / stats.files_with_deps
      : 0;
  console.log(
    `File set: ${stats.files_in_set}; ${stats.files_with_deps} have deps.\n` +
      `Upstream edges: ${stats.upstream_edges}, ` +
      `downstream edges: ${stats.downstream_edges} ` +
      `(avg ${avg.toFixed(1)} per file).\n` +
      `Wrote ${out}`,
  );
}

// --- CLI -------------------------------------------------------------------

async function main(a: string[]): Promise<number> {
  const program = new Command();
  program
    .description("Build a file-level dependency graph from the CodeGraph index.")
    .option("--project <path>", "HarmonyOS project root", DEFAULT_PROJECT)
    .option("--kit-deps <path>", "kit_deps.json to derive the file set from", DEFAULT_KIT_DEPS)
    .option("--out <path>", "output JSON path", DEFAULT_OUT)
    .option("--imports-only", "strict import edges only (no calls/references)", false)
    .option("--no-index", "skip codegraph init/sync; assume index exists", false)
    .option("--all-files", "report on all indexed files, ignore --kit-deps", false)
    .option("--compact", "compact JSON output", false)
    .option("-v, --verbose", "debug logging", false);
  program.parse(a, { from: "user" });
  const o = program.opts() as Record<string, unknown>;
  const opts = {
    project: String(o.project),
    kitDeps: String(o.kitDeps),
    out: String(o.out),
    importsOnly: Boolean(o.importsOnly),
    noIndex: o.index === false, // --no-index sets index:false
    allFiles: Boolean(o.allFiles),
    compact: Boolean(o.compact),
    verbose: Boolean(o.verbose),
  };

  if (!existsSync(opts.project) || !statSync(opts.project).isDirectory()) {
    console.error(`[mine_file_deps] ERROR: project not found: ${opts.project}`);
    return 2;
  }

  if (!opts.noIndex && !ensureCodegraphIndex(opts.project)) {
    console.error(
      "[mine_file_deps] ERROR: cannot proceed without a CodeGraph index; pass --no-index to use an existing one",
    );
    return 3;
  }

  const dbPath = join(opts.project, ".codegraph", "codegraph.db");
  if (!existsSync(dbPath)) {
    console.error(`[mine_file_deps] ERROR: no index DB at ${dbPath}`);
    return 3;
  }

  const kinds = opts.importsOnly ? IMPORTS_ONLY_KINDS : DEPENDENCY_EDGE_KINDS;
  const graph = buildFileGraph(dbPath, kinds);

  let fileSet: string[];
  if (opts.allFiles) {
    fileSet = listIndexedFiles(dbPath);
  } else {
    fileSet = (await loadFileSet(opts.kitDeps)) ?? listIndexedFiles(dbPath);
  }

  const [result, stats] = buildResult(graph, fileSet);

  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(dirname(opts.out), { recursive: true });
  const indent = opts.compact ? 0 : 2;
  await writeFile(opts.out, JSON.stringify(result, null, indent) + "\n", "utf-8");
  printSummary(opts.out, stats);
  return 0;
}

const isMain =
  (import.meta as { main?: boolean }).main ??
  import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(argv).then((rc) => exit(rc));
}

export {
  ensureCodegraphIndex,
  buildFileGraph,
  loadFileSet,
  listIndexedFiles,
  buildResult,
  printSummary,
  main,
  DEPENDENCY_EDGE_KINDS,
  IMPORTS_ONLY_KINDS,
  DEFAULT_PROJECT,
  DEFAULT_KIT_DEPS,
  DEFAULT_OUT,
};
export type { FileGraph, FileDepsResult, FileDepsStats };
