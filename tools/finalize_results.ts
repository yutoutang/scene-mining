/**
 * Validate every scene's `result.json` and aggregate into one results file. (TS)
 *
 * Rebuilt from the original test contract (`test_finalize_results.py`):
 *  - validateResult(obj, kitList)  -> [parsed, errors]
 *  - collectScenes(templateDir)    -> Scene[]
 *  - buildResults(scenes)          -> [payload, stats]
 *
 * Writes `scenes/<template>/results.json` (`scene-N -> {file, requirement,
 * solution}`) and reports scenes failing the schema (missing fields, >100
 * chars, bad solution format, solution naming no real kit).
 *
 * Runtime: bun.
 */
import { readFile, writeFile } from "node:fs/promises";
import { readdirSync, existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit } from "node:process";
import { Command } from "commander";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPT_DIR, "..");
const DEFAULT_SCENES_ROOT = join(REPO_ROOT, "scenes");
const DEFAULT_TEMPLATE_NAME = "ComprehensiveNews";
const DEFAULT_OUT_NAME = "results.json";

const MAX_LEN = 100;
// solution must read: 使用 <kit...> 实现 <feature...> 功能
const SOLUTION_RE = /^使用 .+ 实现 .+ 功能$/u;

interface KitDep {
  module: string;
  type?: string;
  symbols?: string[];
}
interface ResultObj {
  requirement?: unknown;
  solution?: unknown;
  [k: string]: unknown;
}

/** [parsed | null, error[]]; parsed is the object when structurally an object. */
function validateResult(
  obj: unknown,
  kitList: readonly string[],
): [ResultObj | null, string[]] {
  const errors: string[] = [];
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return [null, ["result is not a JSON object"]];
  }
  const parsed = obj as ResultObj;

  for (const field of ["requirement", "solution"] as const) {
    const v = parsed[field];
    if (typeof v !== "string" || v.length === 0) {
      errors.push(`field "${field}" is missing or not a string`);
      continue;
    }
    if ([...v].length > MAX_LEN) {
      errors.push(`field "${field}" is over ${MAX_LEN} characters`);
    }
  }

  const solution = typeof parsed.solution === "string" ? parsed.solution : "";
  if (!SOLUTION_RE.test(solution)) {
    errors.push('solution must match "使用 ... 实现 ... 功能"');
  } else if (!kitList.some((k) => solution.includes(k))) {
    errors.push("solution names no kit from the file's kit_deps");
  }

  return [parsed, errors];
}

interface Scene {
  scene_id: string;
  file: string;
  kit_modules: string[];
  result: ResultObj | null;
  valid: boolean;
  errors: string[];
}

async function readJsonMaybe(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return null;
  }
}

/** Pick the scene-data json: the first *.json that is not result.json. */
function sceneDataFile(dir: string, entries: readonly string[]): string | null {
  const jsons = entries.filter((e) => e.endsWith(".json") && e !== "result.json");
  return jsons.length > 0 ? join(dir, jsons[0]!) : null;
}

/**
 * Walk the template dir's scene-N subdirs, reading each scene's data json +
 * result.json, validating every result against that scene's kit modules.
 */
async function collectScenes(templateDir: string): Promise<Scene[]> {
  const scenes: Scene[] = [];
  let entries: string[];
  try {
    entries = readdirSync(templateDir);
  } catch {
    return scenes;
  }

  const sceneIds = entries
    .filter((e) => {
      const full = join(templateDir, e);
      return statSync(full).isDirectory() && /^scene-\d+$/.test(e);
    })
    .sort();

  for (const sceneId of sceneIds) {
    const dir = join(templateDir, sceneId);
    const dirEntries = readdirSync(dir);
    const dataPath = sceneDataFile(dir, dirEntries);
    let file = "";
    let kitModules: string[] = [];
    if (dataPath) {
      const data = (await readJsonMaybe(dataPath)) as
        | { file?: string; kit_deps?: KitDep[] }
        | null;
      if (data) {
        file = typeof data.file === "string" ? data.file : "";
        kitModules = Array.isArray(data.kit_deps)
          ? data.kit_deps.map((d) => d.module).filter((m): m is string => typeof m === "string")
          : [];
      }
    }

    const resultPath = join(dir, "result.json");
    let result: ResultObj | null = null;
    let errors: string[] = [];
    if (!existsSync(resultPath)) {
      errors.push("result.json is missing");
    } else {
      const raw = await readJsonMaybe(resultPath);
      const [parsed, errs] = validateResult(raw, kitModules);
      result = parsed;
      errors = errs;
    }

    scenes.push({
      scene_id: sceneId,
      file,
      kit_modules: kitModules,
      result,
      valid: errors.length === 0,
      errors,
    });
  }
  return scenes;
}

interface ResultsStats {
  scenes: number;
  valid: number;
  invalid: number;
}

/**
 * Build the aggregate payload (valid scenes only: scene-N -> {file,
 * requirement, solution}) plus counts.
 */
function buildResults(
  scenes: readonly Scene[],
): [Record<string, { file: string; requirement: string; solution: string }>, ResultsStats] {
  const payload: Record<string, { file: string; requirement: string; solution: string }> = {};
  let valid = 0;
  let invalid = 0;
  for (const s of scenes) {
    if (s.valid && s.result) {
      valid++;
      payload[s.scene_id] = {
        file: s.file,
        requirement: String(s.result.requirement ?? ""),
        solution: String(s.result.solution ?? ""),
      };
    } else {
      invalid++;
    }
  }
  return [payload, { scenes: scenes.length, valid, invalid }];
}

/** Print a one-block summary to stdout. */
function printSummary(out: string, stats: ResultsStats, scenes: readonly Scene[]): void {
  console.log(
    `Validated ${stats.scenes} scenes: ${stats.valid} valid, ${stats.invalid} invalid.\n` +
      `Wrote ${out}`,
  );
  for (const s of scenes) {
    if (!s.valid) console.error(`  ✗ ${s.scene_id} (${s.file || "?"}): ${s.errors.join("; ")}`);
  }
}

// --- CLI -------------------------------------------------------------------

async function main(a: string[]): Promise<number> {
  const program = new Command();
  program
    .description("Validate scene result.json files and aggregate into results.json.")
    .option("--scenes-root <path>", "scenes root", DEFAULT_SCENES_ROOT)
    .option("--template-name <name>", "template name (dir segment)", DEFAULT_TEMPLATE_NAME)
    .option("--out-name <name>", "aggregate output filename", DEFAULT_OUT_NAME)
    .option("--compact", "compact JSON output", false);
  program.parse(a, { from: "user" });
  const o = program.opts() as Record<string, unknown>;
  const scenesRoot = String(o.scenesRoot);
  const templateName = String(o.templateName);
  const outName = String(o.outName);
  const compact = Boolean(o.compact);

  const templateDir = join(scenesRoot, templateName);
  if (!existsSync(templateDir)) {
    console.error(`[finalize_results] ERROR: template dir not found: ${templateDir}`);
    return 2;
  }

  const scenes = await collectScenes(templateDir);
  const [payload, stats] = buildResults(scenes);

  const out = join(templateDir, outName);
  await writeFile(out, JSON.stringify(payload, null, compact ? 0 : 2) + "\n", "utf-8");
  printSummary(out, stats, scenes);
  return 0;
}

const isMain =
  (import.meta as { main?: boolean }).main ??
  import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(argv).then((rc) => exit(rc));
}

export {
  validateResult,
  collectScenes,
  buildResults,
  printSummary,
  main,
  SOLUTION_RE,
  MAX_LEN,
  REPO_ROOT,
  DEFAULT_SCENES_ROOT,
  DEFAULT_TEMPLATE_NAME,
  DEFAULT_OUT_NAME,
};
export type { KitDep, ResultObj, Scene, ResultsStats };
