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
deterministic pipeline (stages 1–3):

```bash
cd tools
bun run scene_mining.ts                 # default = "all": kit -> file -> merge
bun run scene_mining.ts kit             # stage 1 only -> output/kit_deps.json
bun run scene_mining.ts file            # stage 2 only -> output/file_deps.json
bun run scene_mining.ts merge           # stage 3 only -> scenes/<template>/
bun run scene_mining.ts finalize        # validate result.json + aggregate
bun run scene_mining.ts results         # merge all result.json into flat array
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
   Classification: `@kit.*` → `os-sdk` (HarmonyOS system capability),
   everything else → `third-sdk`. `--usage function` (default) keeps only
   symbols used as a function call; `--usage off` = raw import set; `--annotate`
   tags each symbol with its usage kind. Summary shows distinct OS vs third-party
   counts.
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

Each `scene-NNN/<basename>.json` holds:
```json
{ "file": "rel/path.ets",
  "kit_deps": [{"module":"@kit.MediaKit","type":"os-sdk","symbols":["media"]}],
  "upstream": [...], "downstream": [...] }
```

## Phase 2 — Semantic analysis (per scene)

For **every** scene dir, produce `scene-NNN/result.json`:

```json
{ "requirement": "<Chinese, ≤100 chars>",
  "solution": "使用 <kit> 的 <symbol> 接口实现 <feature> 功能" }
```

### Procedure per scene

1. Read `scene-NNN/<basename>.json` → source `file` path + `kit_deps`.
2. Read the ArkTS source at `template/<template>/<file>`. Infer what the file
   does from docstrings, class/method names, and how the imported symbols are called.
3. Write:
   - **requirement** — the user-facing need this file serves (Chinese, ≤100 chars).
   - **solution** — pick the PRIMARY kit/symbol from `kit_deps[0]`:
     - If the kit has symbols: `使用 <module> 的 <symbol> 接口实现 <feature> 功能`.
       E.g. `使用 @kit.ArkUI 的 PersistenceV2 接口实现登录态持久化功能`.
     - If the kit has no symbols: `使用 <module> kit 实现 <feature> 功能`.
     - **os-sdk**: use the original `@kit.XxxKit` name (with prefix).
     - **third-sdk**: use the **exact original module name** from kit_deps
       (e.g. `@hw-agconnect/util-log`, NOT shorthand `util-log`), and the
       **extracted symbol** (e.g. `UtilLog`). Never abbreviate the module.
     - **SDK-only**: if `kit_deps` has only third-sdk modules (no `@kit.*`),
       describe the SDK-level capability. Do NOT invent a `@kit.*` that is
       not in `kit_deps`.
   - If a second kit/symbol is essential, join with `、`.
   - `<feature>` = concrete capability. ≤100 chars.

### Rules
- Output is **Chinese** unless the source is English-only.
- Both fields **≤100 characters** (CJK chars count as one each).
- `solution` MUST match the pattern `使用 … 实现 … 功能`.
- Kit name + symbol must match `kit_deps` exactly (original coordinates).
- Third-party SDK solutions must use the **original module name** (e.g.
  `@tencent/wechat_open_sdk`, not `wechat_open_sdk`) and include the
  **extracted symbol** (e.g. `WXAPIFactory`).
- Never invent a kit or symbol not in the file's imports.

### Scaling
277+ scenes is too many to analyze serially in one pass. **Batch via parallel
subagents**: split `index.json` into groups of ~20 scene ids, launch one Agent
(subagent_type `general-purpose`) per group, each writing its scenes'
`result.json`.

## Phase 3 — Finalize

Validate every `result.json` and aggregate:

```bash
cd tools
bun run scene_mining.ts finalize
```

Writes `scenes/<template>/results.json` (`scene-NNN -> {file, requirement, solution}`)
and reports invalid scenes to stderr.

### Validation rules

| Rule | Detail |
|------|--------|
| Object shape | Must be a JSON object with string `requirement` + `solution` |
| Length | Both fields ≤100 chars (CJK = 1) |
| Solution format | Must match `使用 … 实现 … 功能` |
| os-sdk kit check | If kit_deps has `@kit.*` modules, solution must name one |
| third-sdk module | Must use **original module name** (not shorthand). `@hw-agconnect/util-log` accepted; `util-log` rejected |
| third-sdk sub-module | `dayjs/plugin/relativeTime` → short name OK, but parent `dayjs` must appear |
| third-sdk symbol | Must name a symbol from the module (unless symbol is `default` or `*`) |

## Merge results

Flatten all `result.json` files into one array:

```bash
cd tools
bun run scene_mining.ts results          # -> output/merged_results.json
```

Output: `[{requirement, solution, type}]` — `type` = `os-sdk` or `third-sdk`
(from `kit_deps[0]`).

## Notes
- `mine_kit_deps.ts` parses ArkTS with the vendored `tools/wasm/tree-sitter-arkts.wasm`
  (via `web-tree-sitter`) for the function-usage check.
- Per-stage scripts (`mine_kit_deps.ts`, `mine_file_deps.ts`, `merge_scenes.ts`,
  `finalize_results.ts`, `merge_results.ts`) remain runnable directly.
- Tests: `cd tools && bun test` (54 checks across the four tools).
