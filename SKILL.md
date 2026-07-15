---
name: scene-mining
description: Mine a HarmonyOS (ArkTS) project for kit-driven feature "scenes". Runs a TypeScript/bun unified CLI (kit deps, file dependency graph, per-file scene split), then analyzes each scene's source to produce a requirement + solution pair (使用 xxx kit 实现 yyy 功能). Use when the user asks to mine scenes, extract HarmonyOS kit features, or build a scene requirement/solution corpus from a HarmonyOS template.
---

# scene-mining

Extract kit-implemented feature **scenes** from a HarmonyOS ArkTS project and
write a requirement + solution per scene. Two phases: a deterministic
**TypeScript/bun** pipeline (one unified CLI), then a semantic analysis pass.

## Runtime

All tools are TypeScript, run with **bun** from `tools/`:

```bash
cd tools && bun install        # first time only (commander, json5, web-tree-sitter, bun-types)
```

## Conventions

- Template name: directory under `template/` (default `ComprehensiveNews`).
- Project root: repo root. Tools live in `tools/`; scenes write to `scenes/`.
- Scene dir layout: `scenes/<template>/scene-NNN/<basename>.json` (scene data) +
  `scene-NNN/result.json` (analysis output). `scenes/<template>/index.json` maps
  `scene-NNN -> source file`.

## Unified CLI

One entrypoint, `scene_mining.ts`, with subcommands. No subcommand = full
deterministic pipeline (stages 1-3):

```bash
cd tools
bun run scene_mining.ts                 # default = "all": kit -> file -> merge
bun run scene_mining.ts kit             # stage 1 only -> output/kit_deps.json
bun run scene_mining.ts file            # stage 2 only -> output/file_deps.json
bun run scene_mining.ts merge           # stage 3 only -> scenes/<template>/
bun run scene_mining.ts finalize        # validate result.json + aggregate
bun run scene_mining.ts --help
```

## Phase 1 — deterministic pipeline (the `all` subcommand)

Idempotent; re-running refreshes outputs.

```bash
cd tools
bun run scene_mining.ts                 # full pipeline (kit -> file -> merge)
```

Stages, also runnable individually via subcommands:

1. **kit** (`tools/output/kit_deps.json`) — mine kit/sdk deps per file.
   `--usage function` (default) keeps only symbols used as a function call
   (`sym(...)` or `sym.x(...)`); drops class (`new sym()`), type-only, unused.
   `--usage off` = raw import set; `--annotate` tags each symbol.
2. **file** (`tools/output/file_deps.json`) — file dependency graph from the
   CodeGraph index (`.codegraph/codegraph.db`, read via `bun:sqlite`).
   `--imports-only` for strict import edges; `--no-index` to skip codegraph sync.
3. **merge** (`scenes/<template>/scene-NNN/`) — one scene dir per source file.

Path flags (all stages): `--project <path>` (project to mine, input),
`--out-dir <path>` (where `kit_deps.json` + `file_deps.json` land),
`--scenes-root <path>` (scene tree root), `--template-name <name>`. Example:

```bash
bun run scene_mining.ts \
  --project ../template/ComprehensiveNews \
  --out-dir ./output --scenes-root ../scenes
```

`--out-dir` threads through kit -> file -> merge so merge reads the right inputs.

Each `scene-NNN/<basename>.json` holds:
```json
{ "file": "rel/path.ets", "kit_deps": [{"module":"@kit.MediaKit","type":"kit","symbols":["media"]}],
  "upstream": [...], "downstream": [...] }
```

## Phase 2 — Semantic analysis (per scene)

For **every** scene dir, produce `scene-NNN/result.json`:

```json
{ "requirement": "<user-facing need, ≤100 chars>",
  "solution": "使用 <kit> kit 实现 <feature> 功能" }
```

### Procedure per scene

1. Read `scene-NNN/<basename>.json` → source `file` path + `kit_deps`.
2. Read the ArkTS source at `template/<template>/<file>`. Use the file's
   docstrings, class/method names, and how the imported kit symbols are called
   to infer what the file actually does.
3. Write:
   - **requirement** — the user-facing need this file serves (Chinese, ≤100 chars).
     Prefer concrete behavior over the class name.
   - **solution** — `使用 <kit> kit 实现 <feature> 功能`. `<kit>` = the primary kit
     from `kit_deps` driving the core feature (e.g. `@kit.ArkUI`). If a second kit
     is essential, join with `、`. `<feature>` = the concrete capability. ≤100 chars.

### Rules
- Output is **Chinese** unless the source is English-only.
- Both fields **≤100 characters** (CJK chars count as one each).
- `solution` MUST match the pattern `使用 … 实现 … 功能` and name a real kit from
  `kit_deps`. Never invent a kit not in the file's imports.
- If a file has no kit usage (kit-only-edge cases, mock data), still write a
  result describing what it provides; `solution` names the kit its data feeds.

### Scaling
277+ scenes is too many to analyze serially in one pass. **Batch via parallel
subagents**: split `index.json` into groups of ~20 scene ids, launch one Agent
(subagent_type `general-purpose`) per group, each writing its scenes'
`result.json`. Agents write disjoint scene dirs, so no conflicts.

Example agent task (per batch):
> For each scene id in <list>, read `scenes/ComprehensiveNews/<id>/<basename>.json`
> and the ArkTS source at `template/ComprehensiveNews/<file>`, then write
> `scenes/ComprehensiveNews/<id>/result.json` as `{"requirement","solution"}`
> per the scene-mining spec (Chinese, ≤100 chars, solution = 使用 <kit> kit 实现 <feature> 功能).

## Phase 3 — Finalize

Validate every `result.json` and aggregate:

```bash
cd tools
bun run scene_mining.ts finalize
```

Writes `scenes/<template>/results.json` (`scene-NNN -> {file, requirement, solution}`)
and reports any scenes failing the schema (missing fields, >100 chars, bad solution
format, solution naming no real kit). Stderr lists each invalid scene.

## Notes
- `mine_kit_deps.ts` parses ArkTS with the vendored tree-sitter grammar
  `tools/wasm/tree-sitter-arkts.wasm` (via `web-tree-sitter`) for the
  function-usage check. The grammar skips method-body contents, so the tool
  re-parses each body to recover call sites.
- Per-stage scripts (`mine_kit_deps.ts`, `mine_file_deps.ts`, `merge_scenes.ts`,
  `finalize_results.ts`) remain runnable directly; the unified CLI just forwards
  to their `main()`.
- Tests: `cd tools && bun test` (51 checks across the four tools).
