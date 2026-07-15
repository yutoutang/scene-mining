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
import {
  main as fileMain,
  DEFAULT_PROJECT as FILE_DEFAULT_PROJECT,
  DEFAULT_KIT_DEPS as FILE_DEFAULT_KIT_DEPS,
} from "./mine_file_deps.ts";
import {
  main as mergeMain,
  DEFAULT_KIT_DEPS as MERGE_DEFAULT_KIT_DEPS,
  DEFAULT_FILE_DEPS as MERGE_DEFAULT_FILE_DEPS,
  DEFAULT_SCENES_ROOT as MERGE_DEFAULT_SCENES_ROOT,
} from "./merge_scenes.ts";
import { main as finalizeMain } from "./finalize_results.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(SCRIPT_DIR, "output");
const DEFAULT_PROJECT = KIT_DEFAULT_ROOT;
const DEFAULT_TEMPLATE_NAME = "ComprehensiveNews";
const KIT_OUT = join(OUT_DIR, "kit_deps.json");
const FILE_OUT = join(OUT_DIR, "file_deps.json");

interface GlobalOpts {
  project: string;
  templateName: string;
  scenesRoot: string;
  out: string | null;
  usage: string;
  importsOnly: boolean;
  noIndex: boolean;
  compact: boolean;
  verbose: boolean;
}

/** Attach the options shared across subcommands. */
function withCommon(cmd: Command): Command {
  return cmd
    .option("--project <path>", "HarmonyOS project root", DEFAULT_PROJECT)
    .option("--template-name <name>", "template name (dir segment)", DEFAULT_TEMPLATE_NAME)
    .option("--scenes-root <path>", "scenes output root", MERGE_DEFAULT_SCENES_ROOT)
    .option("--compact", "compact JSON output", false)
    .option("-v, --verbose", "debug logging", false);
}

function optsOf(cmd: Command): Record<string, unknown> {
  return cmd.opts() as Record<string, unknown>;
}

async function runKit(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = ["--root", o.project, "--out", o.out ?? KIT_OUT, "--usage", o.usage];
  if (o.compact) args.push("--compact");
  if (o.verbose) args.push("--verbose");
  return kitMain([...args, ...extra]);
}

async function runFile(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = ["--project", o.project, "--kit-deps", KIT_OUT, "--out", FILE_OUT];
  if (o.importsOnly) args.push("--imports-only");
  if (o.noIndex) args.push("--no-index");
  if (o.compact) args.push("--compact");
  if (o.verbose) args.push("--verbose");
  return fileMain([...args, ...extra]);
}

async function runMerge(o: GlobalOpts, extra: string[] = []): Promise<number> {
  const args = [
    "--kit-deps",
    KIT_OUT,
    "--file-deps",
    FILE_OUT,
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
    out: o.out ? String(o.out) : null,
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
    .description("Mine HarmonyOS ArkTS kit-driven scenes (unified pipeline CLI).");

  // Default subcommand: full deterministic pipeline.
  withCommon(program.command("all", { isDefault: true }))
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
    .option("--out <path>", "output JSON path", KIT_OUT)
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

  program.parse(a, { from: "user" });
  return 0;
}

main(argv);
