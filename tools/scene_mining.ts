/**
 * Unified CLI for the scene-mining pipeline. (bun)
 *
 * One entrypoint for every stage. Run with no subcommand to execute the full
 * deterministic pipeline (kit deps -> file dependency graph -> scene split):
 *
 *     bun run scene_mining.ts                # full pipeline (kit + file + merge)
 *     bun run scene_mining.ts kit            # just stage 1
 *     bun run scene_mining.ts file           # just stage 2
 *     bun run scene_mining.ts merge          # just stage 3
 *     bun run scene_mining.ts finalize       # validate + aggregate result.json
 *
 * Each subcommand forwards its options to the matching module's `main()`, so
 * behavior is identical to running that tool directly.
 *
 * Phase 2 (semantic analysis -> per-scene result.json) is a separate, agentic
 * pass driven by the scene-mining skill; `finalize` validates its outputs.
 */
import { Command } from "commander";
import { argv, exit } from "node:process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { main as kitMain, DEFAULT_ROOT as KIT_DEFAULT_ROOT } from "./mine_kit_deps.ts";
import { main as fileMain } from "./mine_file_deps.ts";
import {
  main as mergeMain,
  DEFAULT_SCENES_ROOT as MERGE_DEFAULT_SCENES_ROOT,
} from "./merge_scenes.ts";
import { main as finalizeMain } from "./finalize_results.ts";
import { main as resultsMain } from "./merge_results.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(SCRIPT_DIR, "output");
const DEFAULT_PROJECT = KIT_DEFAULT_ROOT;
const DEFAULT_TEMPLATE_NAME = "ComprehensiveNews";

interface GlobalOpts {
  project: string;
  templateName: string;
  scenesRoot: string;
  outDir: string;
  usage: string;
  importsOnly: boolean;
  noIndex: boolean;
  compact: boolean;
  verbose: boolean;
}

/** kit_deps.json + file_deps.json both live in the output dir. */
const kitOutPath = (o: GlobalOpts) => join(o.outDir, "kit_deps.json");
const fileOutPath = (o: GlobalOpts) => join(o.outDir, "file_deps.json");

/** Attach the options shared across subcommands. */
function withCommon(cmd: Command): Command {
  return cmd
    .option("--project <path>", "HarmonyOS project root to mine", DEFAULT_PROJECT)
    .option("--template-name <name>", "template name (dir segment)", DEFAULT_TEMPLATE_NAME)
    .option("--out-dir <path>", "output dir for kit_deps.json + file_deps.json", OUT_DIR)
    .option("--scenes-root <path>", "scenes output root", MERGE_DEFAULT_SCENES_ROOT)
    .option("--compact", "compact JSON output", false)
    .option("-v, --verbose", "debug logging", false);
}

function optsOf(cmd: Command): Record<string, unknown> {
  return cmd.opts() as Record<string, unknown>;
}

async function runKit(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = ["--root", o.project, "--out", kitOutPath(o), "--usage", o.usage];
  if (o.compact) args.push("--compact");
  if (o.verbose) args.push("--verbose");
  return kitMain([...args, ...extra]);
}

async function runFile(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = ["--project", o.project, "--kit-deps", kitOutPath(o), "--out", fileOutPath(o)];
  if (o.importsOnly) args.push("--imports-only");
  if (o.noIndex) args.push("--no-index");
  if (o.compact) args.push("--compact");
  if (o.verbose) args.push("--verbose");
  return fileMain([...args, ...extra]);
}

async function runMerge(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = [
    "--kit-deps",
    kitOutPath(o),
    "--file-deps",
    fileOutPath(o),
    "--scenes-root",
    o.scenesRoot,
    "--template-name",
    o.templateName,
  ];
  if (o.compact) args.push("--compact");
  if (o.verbose) args.push("--verbose");
  return mergeMain([...args, ...extra]);
}

async function runFinalize(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = ["--scenes-root", o.scenesRoot, "--template-name", o.templateName];
  if (o.compact) args.push("--compact");
  return finalizeMain([...args, ...extra]);
}

/** Full deterministic pipeline: kit -> file -> merge. */
async function runAll(o: GlobalOpts): Promise<number> {
  const stages: Array<[string, (o: GlobalOpts) => Promise<number>]> = [
    ["1/3 mine kit deps", runKit],
    ["2/3 mine file deps", runFile],
    ["3/3 merge scenes", runMerge],
  ];
  for (const [label, stage] of stages) {
    console.log(`\n=== ${label} ===`);
    const rc = await stage(o);
    if (rc !== 0) {
      console.error(`[scene-mining] stage failed (${label}), rc=${rc}`);
      return rc;
    }
  }
  console.log("\nPipeline complete. Next: Phase 2 semantic analysis (see scene-mining skill).");
  return 0;
}

function toGlobalOpts(o: Record<string, unknown>): GlobalOpts {
  return {
    project: String(o.project ?? DEFAULT_PROJECT),
    templateName: String(o.templateName ?? DEFAULT_TEMPLATE_NAME),
    scenesRoot: String(o.scenesRoot ?? MERGE_DEFAULT_SCENES_ROOT),
    outDir: String(o.outDir ?? OUT_DIR),
    usage: String(o.usage ?? "function"),
    importsOnly: Boolean(o.importsOnly),
    noIndex: Boolean(o.noIndex),
    compact: Boolean(o.compact),
    verbose: Boolean(o.verbose),
  };
}

async function main(a: string[]): Promise<number> {
  const program = new Command();
  program
    .name("scene-mining")
    .description("Mine HarmonyOS ArkTS kit-driven scenes (unified pipeline CLI).")
    // Shared, top-level options: with no subcommand these drive the full pipeline.
    .option("--project <path>", "HarmonyOS project root to mine", DEFAULT_PROJECT)
    .option("--template-name <name>", "template name (dir segment)", DEFAULT_TEMPLATE_NAME)
    .option("--out-dir <path>", "output dir for kit_deps.json + file_deps.json", OUT_DIR)
    .option("--scenes-root <path>", "scenes output root", MERGE_DEFAULT_SCENES_ROOT)
    .option("--usage <mode>", "kit symbol usage filter (function|strict|off)", "function")
    .option("--imports-only", "file graph: strict import edges only", false)
    .option("--no-index", "file graph: skip codegraph init/sync", false)
    .option("--compact", "compact JSON output", false)
    .option("-v, --verbose", "debug logging", false)
    .action(async () => {
      // No subcommand -> run the full deterministic pipeline.
      const rc = await runAll(toGlobalOpts(optsOf(program)));
      exit(rc);
    });

  // Explicit alias for the default pipeline.
  withCommon(program.command("all"))
    .description("Run the full pipeline: kit -> file -> merge.")
    .option("--usage <mode>", "kit symbol usage filter (function|strict|off)", "function")
    .option("--imports-only", "file graph: strict import edges only", false)
    .option("--no-index", "file graph: skip codegraph init/sync", false)
    .action(async (_arg, cmd) => {
      const rc = await runAll(toGlobalOpts(optsOf(cmd)));
      exit(rc);
    });

  withCommon(program.command("kit"))
    .description("Stage 1: mine kit/sdk deps per file.")
    .option("--usage <mode>", "symbol usage filter (function|strict|off)", "function")
    .action(async (_arg, cmd) => {
      const rc = await runKit(toGlobalOpts(optsOf(cmd)));
      exit(rc);
    });

  withCommon(program.command("file"))
    .description("Stage 2: build file dependency graph.")
    .option("--imports-only", "strict import edges only", false)
    .option("--no-index", "skip codegraph init/sync", false)
    .action(async (_arg, cmd) => {
      const rc = await runFile(toGlobalOpts(optsOf(cmd)));
      exit(rc);
    });

  withCommon(program.command("merge"))
    .description("Stage 3: merge + split into scenes.")
    .action(async (_arg, cmd) => {
      const rc = await runMerge(toGlobalOpts(optsOf(cmd)));
      exit(rc);
    });

  withCommon(program.command("finalize"))
    .description("Validate result.json + aggregate results.json.")
    .action(async (_arg, cmd) => {
      const rc = await runFinalize(toGlobalOpts(optsOf(cmd)));
      exit(rc);
    });

  withCommon(program.command("results"))
    .description("Merge result.json into a flat JSON array -> output/merged_results.json.")
    .option("--all", "merge ALL templates from sweep_status.tsv", false)
    .option("--out <path>", "output JSON path")
    .action(async (_arg, cmd) => {
      const o = toGlobalOpts(optsOf(cmd));
      const extra = optsOf(cmd);
      const args = ["--scenes-root", o.scenesRoot, "--template-name", o.templateName];
      if (extra.all) args.push("--all");
      if (extra.out) args.push("--out", String(extra.out));
      const rc = await resultsMain(args);
      exit(rc);
    });

  program.parse(); // uses process.argv, strips exec + script for us
  return 0;
}

main(argv);
