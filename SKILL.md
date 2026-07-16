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
bun run scene_mining.ts results [--all] # merge result.json into flat array
bun run scene_mining.ts --help
```

**Known bug**: `scene_mining.ts finalize` does not forward `--template-name` /
`--scenes-root` to `finalize_results.ts` (commander.js subcommand option parsing
issue). When running multiple templates, call `finalize_results.ts` directly:

```bash
bun run finalize_results.ts --scenes-root ../scenes --template-name <name>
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
   **IMPORTANT**: codegraph generates SQLite databases in WAL journal mode.
   `bun:sqlite` cannot open WAL databases in read-only mode (SQLITE_CANTOPEN).
   After `codegraph init/sync`, convert the journal mode:
   ```bash
   sqlite3 <project>/.codegraph/codegraph.db "PRAGMA journal_mode=DELETE;"
   ```
   Then pass `--no-index` to skip re-initialization.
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

### Batch sweep (many projects)

When mining dozens of projects, pre-initialize codegraph per project, fix journal
mode, then run with `--no-index` and per-project `--out-dir` to avoid clutter:

```bash
# skeleton (see sweep_p1.sh in repo for production version):
for proj in <roots>; do
  codegraph init "$proj" 2>/dev/null || codegraph sync "$proj" 2>/dev/null
  sqlite3 "$proj/.codegraph/codegraph.db" "PRAGMA journal_mode=DELETE;"
  tpl="<Category>_<Name>"
  bun run scene_mining.ts --project "$proj" --out-dir "./output/$tpl" \
    --template-name "$tpl" --no-index
done
```

Save status (template / OK|FAIL / scene-count) to a TSV for later stages.

## Phase 2 — Semantic analysis (per scene)

For **every** scene dir, produce `scene-NNN/result.json`:

```json
{ "requirement": "<Chinese, ≤100 chars>",
  "solution": "使用 <kit> 的 <symbol> 接口实现 <feature> 功能" }
```

### Procedure per scene

1. Read `scene-NNN/<basename>.json` → source `file` path + `kit_deps`.
2. Read the ArkTS source at `<project>/<file>`. Infer what the file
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

Many scenes (>200): **Batch via parallel subagents**. Generate batch files
(~20 scenes each) from `index.json`, launch one haiku `general-purpose` Agent
per batch, each writing its scenes' `result.json`. Use a shared prompt file
(e.g. `tools/output/batches/PROMPT.md`) to keep agent prompts short.

Resumability: re-generate batches with a script that skips scenes that already
have a `result.json`.

## Phase 3 — Finalize

Validate every `result.json` and aggregate **per template**:

```bash
cd tools
# Per template (use finalize_results.ts directly — see known bug above):
bun run finalize_results.ts --scenes-root ../scenes --template-name <tpl>
```

Writes `scenes/<template>/results.json` (`scene-NNN -> {file, requirement, solution}`)
and reports invalid scenes to stderr.

Then merge **all templates** into one global file:

```bash
cd tools
bun run merge_results.ts --all            # -> output/merged_results.json
```

Output: `[{requirement, solution, type}]` — `type` = `os-sdk` or `third-sdk`.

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

### Repair workflow

When `finalize` reports invalid scenes, fix them in batches before re-validating.

Common fix patterns (from 2902-scene corpus experience):
1. **Module name shorthand** → replace short name with original module name from
   `kit_deps` (e.g. `util-log` → `@hw-agconnect/util-log`). If the module has
   symbols, also add the first symbol.
2. **Missing symbol** → add `的 <symbol> 接口` from the module's `kit_deps.symbols`.
3. **Missing parent module** → add root package name from sub-module path.
4. **Over-length** → trim to ≤100 chars while keeping all kit/symbol mentions.
5. **Bad format** → rewrite to `使用 … 实现 … 功能` pattern.
6. **No @kit.* mentioned** → add a `@kit.XxxKit` module from `kit_deps`.

Generate repair batches from the finalize stderr (✗ lines), each with `scene_json`,
`source`, `out`, and `errors` fields. Launch haiku repair agents per batch (same
pattern as Phase 2). Re-run finalize after all repairs. Repeat if needed.

## Merge results

Flatten all `result.json` files into one array:

```bash
cd tools
bun run scene_mining.ts results --all     # all templates → output/merged_results.json
bun run scene_mining.ts results           # single template (--template-name)
```

Output: `[{requirement, solution, type}]` — `type` = `os-sdk` or `third-sdk`
(from `kit_deps[0]`). Use `--all` when merging a batch sweep; omit for a single
template.

## Quality cleaning

After merge, run quality checks on `merged_results.json` to remove entries where
requirement and solution don't actually correspond. Four error categories:

### Rule 1 — Logger mismatch (`errors_logger_mismatch.json`)

Solution describes logging (`Logger`, `hilog`, `UtilLog`, `日志记录`) but
requirement is **not** about logging.

> Bad: req="管理窗口尺寸适配不同屏幕宽度", sol="使用 hilog 实现断点状态日志记录"
> OK:  req="提供应用统一日志打印能力", sol="使用 hilog 实现日志打印功能"

### Rule 2 — Type field (`errors_type_field.json`)

`type` field doesn't match the kit's origin. `@kit.*` → must be `os-sdk`;
`@ohos.*` → must be `os-sdk`.

> Bad: `@kit.PaymentKit` + `type: "third-sdk"`
> OK:  `@kit.PaymentKit` + `type: "os-sdk"`

### Rule 3 — Semantic mismatch (`errors_semantic_mismatch.json`)

Requirement and solution describe fundamentally different things (non-logger cases):

| Pattern | Example |
|---------|---------|
| 分享需求 → 非分享方案 | req="分享内容到社交平台", sol="保存图片到本地文件" |
| UI 导航 → 通知权限 | req="管理首页 Tab 导航", sol="notificationManager 请求通知权限" |
| 视频播放 → 振动传感器 | req="控制视频播放", sol="vibrator 实现视频控制" |
| 聊天消息 → 图片 Kit | req="管理聊天消息收发", sol="ImageKit 处理图片" |
| 广告 → 非广告 Kit | req="展示广告", sol="AbilityKit + 非 AdsKit" |

### Rule 4 — File path reference (`errors_file_path.json`)

Solution references a project-internal source file path or local module name
instead of a real kit/SDK. Patterns:

- `src/main/ets/` paths: `使用 mine/src/main/ets/utils/NumberUtil 实现…`
- `@agctemplate/` mock data paths: `使用 @agctemplate/server/src/main/ets/api/mock/… 实现…`
- Project-local module names used as kit: `使用 common 的...` / `使用 patient 的...`
  (only when NO `@kit.*` / `@ohos.*` / `@hw-*` / `@tencent/*` is present)

> Bad: sol="使用 person/src/main/ets/constants/PostPageType 的 PublishPageType 接口实现…"
> Bad: sol="使用 common/Index 的 RouterModule 接口实现页面路由功能"
> OK:  sol="使用 @kit.AbilityKit 的 router 接口实现页面路由功能"

### Running

All four rules are applied by a single cleaning script that writes per-category
error files plus a deduplicated `errors_all.json` and the clean output
`merged_results_clean.json`:

```bash
cd tools
python3 clean_merged_results.py
# Reads:  output/merged_results.json
# Writes: output/errors_{logger_mismatch,type_field,semantic_mismatch,file_path}.json
#         output/errors_all.json
#         output/merged_results_clean.json
```

## Notes
- `mine_kit_deps.ts` parses ArkTS with the vendored `tools/wasm/tree-sitter-arkts.wasm`
  (via `web-tree-sitter`) for the function-usage check.
- Per-stage scripts (`mine_kit_deps.ts`, `mine_file_deps.ts`, `merge_scenes.ts`,
  `finalize_results.ts`, `merge_results.ts`) remain runnable directly.
- Tests: `cd tools && bun test` (54 checks across the four tools).
