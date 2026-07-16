/**
 * Merge every scene's `result.json` into one flat JSON array. (TS, bun)
 *
 * Walks `scenes/<template>/scene-NNN/`, reads each `result.json` and its
 * companion scene-data json, and writes a single array sorted by scene id:
 *
 *   [
 *     {"scene_id":"scene-001","file":"...","requirement":"...","solution":"..."},
 *     ...
 *   ]
 *
 * Usage:
 *
 *   bun run merge_results.ts
 *   bun run merge_results.ts --template-name ComprehensiveNews --scenes-root ../scenes --out merged.json
 *
 * If `result.json` is missing or malformed for a scene, that scene is
 * skipped with a warning to stderr.
 */
import { readFile, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit } from "node:process";
import { Command } from "commander";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPT_DIR, "..");
const DEFAULT_SCENES_ROOT = join(REPO_ROOT, "scenes");
const DEFAULT_TEMPLATE = "ComprehensiveNews";
const DEFAULT_OUT = join(SCRIPT_DIR, "output", "merged_results.json");

interface SceneRow {
  requirement: string;
  solution: string;
  type: string;
}

async function readJson<T = unknown>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

/** The scene-data json: the first *.json in the dir that is not result.json. */
function sceneDataFile(dir: string, entries: readonly string[]): string | null {
  const jsons = entries.filter((e) => e.endsWith(".json") && e !== "result.json");
  return jsons.length > 0 ? join(dir, jsons[0]!) : null;
}

async function mergeResults(
  scenesRoot: string,
  templateName: string,
): Promise<SceneRow[]> {
  const templateDir = join(scenesRoot, templateName);
  if (!existsSync(templateDir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(templateDir);
  } catch {
    return [];
  }

  const sceneIds = entries
    .filter((e) => {
      const full = join(templateDir, e);
      return statSync(full).isDirectory() && /^scene-\d+$/.test(e);
    })
    .sort();

  const rows: SceneRow[] = [];
  for (const sceneId of sceneIds) {
    const dir = join(templateDir, sceneId);
    const dirEntries = readdirSync(dir);

    const resultPath = join(dir, "result.json");
    if (!existsSync(resultPath)) {
      console.error(`[merge_results] WARN: ${sceneId} has no result.json, skipping`);
      continue;
    }
    const result = await readJson<{ requirement?: unknown; solution?: unknown }>(resultPath);
    if (!result || typeof result.requirement !== "string" || typeof result.solution !== "string") {
      console.error(`[merge_results] WARN: ${sceneId} result.json malformed, skipping`);
      continue;
    }

    let type = "third-sdk"; // default
    const dataPath = sceneDataFile(dir, dirEntries);
    if (dataPath) {
      const data = await readJson<{ kit_deps?: Array<{ type?: string }> }>(dataPath);
      if (data?.kit_deps && data.kit_deps.length > 0 && data.kit_deps[0]!.type) {
        type = data.kit_deps[0]!.type;
      }
    }

    rows.push({
      requirement: result.requirement,
      solution: result.solution,
      type,
    });
  }

  return rows;
}

// --- CLI -------------------------------------------------------------------

const STATUS_TSV = join(SCRIPT_DIR, "output", "sweep_status.tsv");

async function main(a: string[]): Promise<number> {
  const program = new Command();
  program
    .description("Merge all scene result.json files into one flat JSON array.")
    .option("--scenes-root <path>", "scenes root", DEFAULT_SCENES_ROOT)
    .option("--template-name <name>", "template name (ignored when --all)", DEFAULT_TEMPLATE)
    .option("--out <path>", "output JSON path", DEFAULT_OUT)
    .option("--all", "merge ALL templates from sweep_status.tsv", false)
    .option("--status-tsv <path>", "sweep status tsv for --all", STATUS_TSV)
    .option("--compact", "compact JSON output", false);
  program.parse(a, { from: "user" });
  const o = program.opts() as Record<string, unknown>;

  const scenesRoot = String(o.scenesRoot);
  const out = String(o.out);
  const compact = Boolean(o.compact);
  const mergeAll = Boolean(o.all);

  if (mergeAll) {
    const statusTsv = String(o.statusTsv);
    const tsv = readFileSync(statusTsv, "utf-8");
    const templates: string[] = [];
    for (const line of tsv.trim().split("\n")) {
      const [tpl, status] = line.split("\t");
      if (tpl && status === "OK") templates.push(tpl.trim());
    }
    const all: SceneRow[] = [];
    for (const tpl of templates.sort()) {
      const rows = await mergeResults(scenesRoot, tpl);
      all.push(...rows);
      console.error(`  ${tpl}: ${rows.length} scenes`);
    }
    writeFileSync(out, JSON.stringify(all, null, compact ? 0 : 2) + "\n", "utf-8");
    console.log(`Merged ${all.length} scenes from ${templates.length} templates into ${out}`);
  } else {
    const templateName = String(o.templateName);
    const rows = await mergeResults(scenesRoot, templateName);
    await writeFile(out, JSON.stringify(rows, null, compact ? 0 : 2) + "\n", "utf-8");
    console.log(`Merged ${rows.length} scenes (${templateName}) into ${out}`);
  }
  return 0;
}

const isMain =
  (import.meta as { main?: boolean }).main ??
  import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(argv).then((rc) => exit(rc));
}

export { mergeResults, main };
export type { SceneRow };
