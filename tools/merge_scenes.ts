/**
 * Merge kit_deps.json + file_deps.json into one per-file "potential scene" JSON. (TS port)
 *
 * For each ArkTS file appearing in EITHER input, emit:
 *
 *     file -> {
 *         "kit_deps":   [{module, type, symbols}],  // external capabilities
 *         "upstream":   [...],                       // files that depend on it
 *         "downstream": [...],                       // files it depends on
 *     }
 *
 * This join is the raw material for scene analysis: per file, what HarmonyOS
 * kits/SDKs it uses (its capabilities) plus how it is wired into the project
 * graph (its context). Each candidate file becomes its own numbered scene:
 *
 *     {scenes_root}/{template_name}/{scene-N}/{filename}.json
 *
 * e.g. `scenes/ComprehensiveNews/scene-001/NewsSearchViewModel.json`. A sibling
 * `index.json` maps every `scene-N` to its source file for easy traversal.
 *
 * Runtime: bun. Style mirrors the Python original.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit } from "node:process";
import { Command } from "commander";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPT_DIR, "..");
const DEFAULT_KIT_DEPS = join(SCRIPT_DIR, "output", "kit_deps.json");
const DEFAULT_FILE_DEPS = join(SCRIPT_DIR, "output", "file_deps.json");
const DEFAULT_SCENES_ROOT = join(REPO_ROOT, "scenes");
const DEFAULT_TEMPLATE_NAME = "ComprehensiveNews";
const DEFAULT_SCENE_PREFIX = "scene";
const DEFAULT_INDEX_NAME = "index.json";

interface KitDep {
  module: string;
  type: string;
  symbols: string[];
}
interface FileGraphEntry {
  upstream?: string[];
  downstream?: string[];
}
interface MergedEntry {
  kit_deps: KitDep[];
  upstream: string[];
  downstream: string[];
}
type Merged = Record<string, MergedEntry>;

/** Per-file union join of kit deps and the file dependency graph. */
function mergeScenes(
  kitDeps: Record<string, KitDep[]>,
  fileDeps: Record<string, FileGraphEntry>,
): Merged {
  const merged: Merged = {};

  for (const path of Object.keys(kitDeps)) {
    const graph = fileDeps[path] ?? {};
    merged[path] = {
      kit_deps: kitDeps[path],
      upstream: graph.upstream ?? [],
      downstream: graph.downstream ?? [],
    };
  }

  for (const [path, graph] of Object.entries(fileDeps)) {
    if (path in merged) continue;
    merged[path] = {
      kit_deps: [],
      upstream: graph.upstream ?? [],
      downstream: graph.downstream ?? [],
    };
  }

  return merged;
}

interface MergeStats {
  files: number;
  kit_and_graph: number;
  kit_only: number;
  graph_only: number;
}

/** Count files by which halves contributed, for the stdout summary. */
function summarize(merged: Merged): MergeStats {
  let kitOnly = 0;
  let graphOnly = 0;
  let both = 0;
  for (const entry of Object.values(merged)) {
    const hasKit = entry.kit_deps.length > 0;
    const hasGraph = entry.upstream.length > 0 || entry.downstream.length > 0;
    if (hasKit && hasGraph) both++;
    else if (hasKit) kitOnly++;
    else if (hasGraph) graphOnly++;
  }
  return { files: Object.keys(merged).length, kit_and_graph: both, kit_only: kitOnly, graph_only: graphOnly };
}

/** Filename for one scene's JSON: override literal, else the source basename. */
function sceneFilename(sourcePath: string, override: string | null): string {
  if (override) return override;
  const base = basename(sourcePath);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}.json`;
}

/**
 * Write one `scene-N` dir per candidate file; return the template dir.
 *
 * Scene numbers are zero-padded to the count's width so directory listings sort
 * numerically. Each scene JSON embeds its source `file` path so the payload is
 * self-describing regardless of the on-disk filename. A sibling `index.json`
 * records the scene-N -> source file mapping.
 */
async function writeScenes(
  merged: Merged,
  scenesRoot: string,
  templateName: string,
  scenePrefix: string,
  filenameOverride: string | null,
  indexName: string,
  compact: boolean,
): Promise<string> {
  const templateDir = join(scenesRoot, templateName);
  await mkdir(templateDir, { recursive: true });
  const indent = compact ? 0 : 2;
  const width = Math.max(3, String(Object.keys(merged).length).length);

  const index: Record<string, string> = {};
  const paths = Object.keys(merged).sort();
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const n = i + 1;
    const sceneId = `${scenePrefix}-${String(n).padStart(width, "0")}`;
    const sceneDir = join(templateDir, sceneId);
    await mkdir(sceneDir, { recursive: true });
    const payload = { file: path, ...merged[path] };
    const out = join(sceneDir, sceneFilename(path, filenameOverride));
    await writeFile(out, JSON.stringify(payload, null, indent) + "\n", "utf-8");
    index[sceneId] = path;
  }

  const indexPath = join(templateDir, indexName);
  await writeFile(
    indexPath,
    JSON.stringify({ template: templateName, count: Object.keys(index).length, scenes: index }, null, indent) + "\n",
    "utf-8",
  );
  return templateDir;
}

/** Print a one-block summary to stdout. */
function printSummary(templateDir: string, stats: MergeStats): void {
  console.log(
    `Merged ${stats.files} files into ${stats.files} scenes ` +
      `(${stats.kit_and_graph} kit+graph, ` +
      `${stats.kit_only} kit-only, ` +
      `${stats.graph_only} graph-only).\n` +
      `Wrote ${templateDir}/<scene-N>/ + ${basename(templateDir)}/${DEFAULT_INDEX_NAME}`,
  );
}

// --- CLI -------------------------------------------------------------------

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf-8")) as T;
}

async function main(a: string[]): Promise<number> {
  const program = new Command();
  program
    .description("Merge kit_deps.json + file_deps.json into per-file scenes.")
    .option("--kit-deps <path>", "kit_deps.json", DEFAULT_KIT_DEPS)
    .option("--file-deps <path>", "file_deps.json", DEFAULT_FILE_DEPS)
    .option("--scenes-root <path>", "scenes output root", DEFAULT_SCENES_ROOT)
    .option("--template-name <name>", "parsed template name (dir segment)", DEFAULT_TEMPLATE_NAME)
    .option("--scene-prefix <prefix>", "scene dir prefix (-> {prefix}-N)", DEFAULT_SCENE_PREFIX)
    .option("--filename <name>", "fixed json filename in each scene dir (default: source basename)")
    .option("--index-name <name>", "scene index filename", DEFAULT_INDEX_NAME)
    .option("--compact", "compact JSON output", false)
    .option("-v, --verbose", "debug logging", false);
  program.parse(a, { from: "user" });
  const o = program.opts() as Record<string, unknown>;
  const opts = {
    kitDeps: String(o.kitDeps),
    fileDeps: String(o.fileDeps),
    scenesRoot: String(o.scenesRoot),
    templateName: String(o.templateName),
    scenePrefix: String(o.scenePrefix),
    filename: o.filename ? String(o.filename) : null,
    indexName: String(o.indexName),
    compact: Boolean(o.compact),
    verbose: Boolean(o.verbose),
  };

  for (const [label, path] of [["kit deps", opts.kitDeps], ["file deps", opts.fileDeps]] as const) {
    if (!existsSync(path)) {
      console.error(`[merge_scenes] ERROR: ${label} not found: ${path}`);
      return 2;
    }
  }

  const kitDeps = await readJson<Record<string, KitDep[]>>(opts.kitDeps);
  const fileDeps = await readJson<Record<string, FileGraphEntry>>(opts.fileDeps);

  const merged = mergeScenes(kitDeps, fileDeps);
  const templateDir = await writeScenes(
    merged,
    opts.scenesRoot,
    opts.templateName,
    opts.scenePrefix,
    opts.filename,
    opts.indexName,
    opts.compact,
  );
  printSummary(templateDir, summarize(merged));
  return 0;
}

const isMain =
  (import.meta as { main?: boolean }).main ??
  import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(argv).then((rc) => exit(rc));
}

export {
  mergeScenes,
  summarize,
  sceneFilename,
  writeScenes,
  printSummary,
  main,
  REPO_ROOT,
  DEFAULT_KIT_DEPS,
  DEFAULT_FILE_DEPS,
  DEFAULT_SCENES_ROOT,
  DEFAULT_TEMPLATE_NAME,
  DEFAULT_SCENE_PREFIX,
  DEFAULT_INDEX_NAME,
};
export type { KitDep, FileGraphEntry, MergedEntry, Merged, MergeStats };
