/**
 * Mine HarmonyOS/ArkTS kit & sdk dependencies per file -> JSON. (TypeScript port)
 *
 * Scans an ArkTS project (.ets/.ts), parses every import, classifies each
 * imported module as `kit` (`@kit.*`), `sdk` (any other external package) or
 * local (the project's own HAR modules + relative imports), and emits a JSON
 * map of `relative/file/path.ets -> [{module, type, symbols}, ...]`.
 *
 * Local HAR module names are auto-discovered from every `oh-package.json5` so
 * the script works on any HarmonyOS project. Files with no kit/sdk dependency
 * are omitted from the output.
 *
 * Bonus over the Python original: an optional symbol-level "function usage"
 * check. For each imported symbol, parse the file with the tree-sitter ArkTS
 * grammar (tools/wasm/tree-sitter-arkts.wasm) and keep only symbols that are
 * actually invoked as functions -- `sym(...)` directly, or `sym.x(...)` via
 * member access (a namespace of functions). Symbols used only as a class
 * (`new sym()`), a bare constant/type, or not at all are dropped. Toggle with
 * `--usage function|strict|off` (default `function`); `--annotate` records the
 * detected kind per symbol.
 *
 * Runtime: bun (runs .ts natively). Style mirrors the Python original.
 */
import { readFile, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { argv, exit } from "node:process";
import { Command, Option } from "commander";
import JSON5 from "json5";
import { Parser, Language } from "web-tree-sitter";

// tree-sitter's node typings are loose in 0.25; keep a single local alias.
type TSNode = {
  type: string;
  text: string;
  id: number;
  childCount: number;
  child(i: number): TSNode;
  hasError: boolean;
};
type Tree = { rootNode: TSNode };
type TSLanguage = unknown;
type TSParser = { parse(src: string): Tree; setLanguage(lang: unknown): void };

const log = {
  debug: (...a: unknown[]) => console.debug("[mine_kit_deps]", ...a),
  warn: (...a: unknown[]) => console.error("[mine_kit_deps] WARN:", ...a),
  error: (...a: unknown[]) => console.error("[mine_kit_deps] ERROR:", ...a),
};

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(SCRIPT_DIR, "..", "template", "ComprehensiveNews");
const DEFAULT_OUT = join(SCRIPT_DIR, "output", "kit_deps.json");
const DEFAULT_WASM = join(SCRIPT_DIR, "wasm", "tree-sitter-arkts.wasm");

const DEFAULT_EXCLUDE_DIRS: readonly string[] = [
  "oh_modules",
  "node_modules",
  ".hvigor",
  "build",
  ".git",
  ".cxx",
  "ohosTest",
  "test",
];
const SOURCE_SUFFIXES: readonly string[] = [".ets", ".ts"];

// --- json5 parsing ---------------------------------------------------------

/**
 * Parse JSON5 (oh-package.json5) text into an object. json5 handles block and
 * line comments, single quotes, trailing commas, and unquoted keys natively --
 * replacing the manual strip_json5 regex pipeline of the Python version.
 */
function parseJson5<T = unknown>(text: string): T {
  return JSON5.parse(text) as T;
}

// --- import parsing --------------------------------------------------------

// One import per source line typically. `body` is non-greedy and crosses
// newlines (DOTALL) to support multi-line brace lists; the trailing
// `[^\n]*$` consumes an optional `;` and/or trailing comment to EOL.
const IMPORT_RE =
  /^[ \t]*import\b(?<body>.*?)\bfrom\s*['"](?<module>[^'"]+)['"][^\n]*$/gms;
const SIDE_EFFECT_RE = /^[ \t]*import\s+['"](?<module>[^'"]+)['"][^\n]*$/gm;
const ALIAS_RE = /^\s*(\w+)\s*(?:as\s+(\w+))?\s*$/;
const NAMESPACE_RE = /^\*\s*as\s+(\w+)\s*$/;
const DEFAULT_RE = /^\s*(\w+)\s*$/;

type ImportKind = "named" | "namespace" | "default" | "sideeffect";

/** One imported binding: `name` is the exported symbol, `local` its alias. */
interface SymbolRef {
  /** Exported symbol name, e.g. `fileIo` in `fileIo as fs`. */
  name: string;
  /** Local binding name actually used in code, e.g. `fs`. Defaults to `name`. */
  local: string;
}

interface ImportStmt {
  module: string;
  kind: ImportKind;
  symbols: SymbolRef[];
}

/** Pull pre-alias names + aliases from a `{ a, b as c }` clause. */
function extractNamedSymbols(body: string): SymbolRef[] {
  const start = body.indexOf("{");
  const end = body.indexOf("}");
  if (start === -1 || end === -1 || end < start) return [];
  const clause = body.slice(start + 1, end);
  const symbols: SymbolRef[] = [];
  for (let token of clause.split(",")) {
    token = token.trim();
    if (!token) continue;
    const m = ALIAS_RE.exec(token);
    if (m) {
      const name = m[1];
      const local = m[2] ?? name;
      symbols.push({ name, local });
    } else {
      symbols.push({ name: token, local: token });
    }
  }
  return symbols;
}

/**
 * Parse all import statements from ArkTS/TS source.
 *
 * Supports named, multi-symbol, aliased, namespace, default and side-effect
 * imports, including multi-line brace lists and missing semicolons.
 * Limitation: assumes one import statement per line (standard ArkTS style).
 */
function parseImports(source: string): ImportStmt[] {
  const stmts: ImportStmt[] = [];

  for (const m of source.matchAll(IMPORT_RE)) {
    const module = (m as unknown as { groups: { module: string } }).groups.module;
    let body = (m as unknown as { groups: { body: string } }).groups.body.trim();
    if (body.startsWith("type ")) body = body.slice(5).trim();

    if (body.includes("{")) {
      stmts.push({ module, kind: "named", symbols: extractNamedSymbols(body) });
      continue;
    }

    let ns = NAMESPACE_RE.exec(body);
    if (ns) {
      stmts.push({ module, kind: "namespace", symbols: [{ name: "*", local: ns[1] }] });
      continue;
    }
    let df = DEFAULT_RE.exec(body);
    if (df) {
      stmts.push({ module, kind: "default", symbols: [{ name: "default", local: df[1] }] });
      continue;
    }
    stmts.push({ module, kind: "sideeffect", symbols: [] });
  }

  for (const m of source.matchAll(SIDE_EFFECT_RE)) {
    stmts.push({
      module: (m as unknown as { groups: { module: string } }).groups.module,
      kind: "sideeffect",
      symbols: [],
    });
  }

  return stmts;
}

// --- classification --------------------------------------------------------

// Build-time / tooling modules that are not runtime deps. They only appear in
// hvigorfile.ts build scripts, never in app source, so skip them.
const IGNORE_MODULES: ReadonlySet<string> = new Set([
  "@ohos/hvigor-ohos-plugin",
  "@ohos/hvigor",
  "@kit.ArkUI",
  "@kit.ArkTS",
  "@kit.BasicServicesKit",
  "@hw-agconnect/axios-mock-adapter",
  "@ohos/axios",
]);

type DepType = "os-sdk" | "third-sdk";

/**
 * Classify an imported module.
 *
 *  - `os-sdk`     = HarmonyOS system kit  (``@kit.*``)
 *  - `third-sdk`  = third-party / external lib (everything else)
 *  - `null`        = local / ignored / relative
 */
function classify(module: string, localNames: ReadonlySet<string>): DepType | null {
  if (!module || localNames.has(module) || module.startsWith(".")) return null;
  if (IGNORE_MODULES.has(module)) return null;
  if (module.startsWith("@kit.")) return "os-sdk";
  return "third-sdk";
}

// --- aggregation -----------------------------------------------------------

interface DepRef {
  module: string;
  type: DepType;
  symbols: string[]; // exported names, deduped, insertion-ordered
}

/** Classify imports and merge duplicates per module (union symbols). */
function analyzeImports(
  stmts: readonly ImportStmt[],
  localNames: ReadonlySet<string>,
): DepRef[] {
  const merged = new Map<string, DepType>();
  const order: string[] = [];
  const seenSym = new Map<string, Set<string>>();

  for (const stmt of stmts) {
    const kind = classify(stmt.module, localNames);
    if (kind === null) continue;
    const module = stmt.module;
    if (!merged.has(module)) {
      merged.set(module, kind);
      order.push(module);
      seenSym.set(module, new Set());
    }
    const seen = seenSym.get(module)!;
    for (const s of stmt.symbols) {
      if (s.name && !seen.has(s.name)) seen.add(s.name);
    }
  }

  return order.map((m) => ({
    module: m,
    type: merged.get(m)!,
    symbols: [...seenSym.get(m)!],
  }));
}

// --- tree-sitter usage check ----------------------------------------------

let languagePromise: Promise<TSLanguage> | null = null;

/**
 * Lazily load the ArkTS grammar once. web-tree-sitter 0.25 needs `Parser.init()`
 * before `Language.load()`. Bun resolves the runtime `tree-sitter.wasm`
 * relative to the package, so no manual locateFile is required.
 */
function getArktsLanguage(wasmPath: string): Promise<TSLanguage> {
  if (!languagePromise) {
    languagePromise = (async () => {
      await Parser.init();
      return (await Language.load(wasmPath)) as TSLanguage;
    })();
  }
  return languagePromise;
}

/** Build a ready-to-use ArkTS parser. The grammar is loaded once and cached. */
async function createArktsParser(wasmPath: string): Promise<TSParser> {
  const lang = await getArktsLanguage(wasmPath);
  const parser = new Parser();
  parser.setLanguage(lang as never);
  return parser as TSParser;
}

/** Build local binding -> exported name map across all imports in a file. */
function buildLocalMap(stmts: readonly ImportStmt[]): Map<string, string> {
  const localToOrig = new Map<string, string>();
  for (const stmt of stmts) {
    for (const s of stmt.symbols) {
      if (s.local) localToOrig.set(s.local, s.name);
    }
  }
  return localToOrig;
}

type UsageKind = "call" | "member_call" | "class" | "reference" | "unused";

// Priority for resolving a symbol's kind when several alias usages disagree.
const USAGE_ORDER: UsageKind[] = ["call", "member_call", "class", "reference", "unused"];

// Tokens that are part of an expression wrapper or operator, not an operand.
const SKIP_TOKENS = new Set(["await", "new", "(", "as", ".", ";"]);

/**
 * Walk down an expression node to its leftmost base identifier, descending
 * through the ArkTS grammar's `expression` / `await_expression` /
 * `member_expression` wrappers. Returns the base name plus flags:
 *  - `viaMember`: a member access (`a.b`) was crossed
 *  - `viaNew`: a `new_expression` was crossed (the call is a constructor call)
 *
 * The grammar models `new X()` as a `call_expression` whose callee nests a
 * `new_expression`, so both pieces of information come from the one call node.
 */
function baseIdentifier(
  node: TSNode | null,
): { name: string; viaMember: boolean; viaNew: boolean } | null {
  let cur: TSNode | null = node;
  let viaMember = false;
  let viaNew = false;
  for (let depth = 0; depth < 24 && cur; depth++) {
    if (cur.type === "identifier") return { name: cur.text, viaMember, viaNew };
    if (cur.type === "member_expression") {
      viaMember = true;
      cur = cur.child(0);
      continue;
    }
    if (cur.type === "new_expression") {
      viaNew = true;
      // skip the `new` keyword, descend to the constructor expression
      let next: TSNode | null = null;
      for (let i = 0; i < cur.childCount; i++) {
        const c = cur.child(i);
        if (c && c.type !== "new") {
          next = c;
          break;
        }
      }
      if (!next) return null;
      cur = next;
      continue;
    }
    // Wrapper node: pick the first child that is not a keyword/punct.
    let next: TSNode | null = null;
    for (let i = 0; i < cur.childCount; i++) {
      const c = cur.child(i);
      if (c && !SKIP_TOKENS.has(c.type)) {
        next = c;
        break;
      }
    }
    if (!next) return null;
    cur = next;
  }
  return null;
}

interface UsageSets {
  direct: Set<string>;
  member: Set<string>;
  ctor: Set<string>;
}

/**
 * Collect call sites from one parsed tree. A call's base identifier is routed
 * to `ctor` (constructor of a bare class), `member` (namespace reached via
 * `ns.x()` or `new ns.X()`), or `direct` (plain `sym()` call).
 */
function harvestUsages(root: TSNode, sets: UsageSets, localNames: ReadonlySet<string>): void {
  const walk = (node: TSNode): void => {
    if (node.type === "call_expression") {
      const base = baseIdentifier(node.child(0));
      if (base && localNames.has(base.name)) {
        if (base.viaNew && !base.viaMember) sets.ctor.add(base.name);
        else if (base.viaMember) sets.member.add(base.name);
        else sets.direct.add(base.name);
      }
    }
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) walk(c);
    }
  };
  walk(root);
}

/**
 * tree-sitter-arkts 0.2.0 does not recurse into class/function *body* nodes
 * (e.g. `builder_function_body`, `function_body`) -- the statements inside are
 * omitted, so call sites in method bodies vanish from the top-level tree. To
 * recover them we detect the body node kinds present in the tree and re-parse
 * each body's raw text as top-level statements (which the grammar handles
 * correctly), harvesting call sites from every re-parse.
 */
function bodyNodeKinds(root: TSNode): Set<string> {
  const all = new Set<string>();
  const scan = (n: TSNode): void => {
    all.add(n.type);
    for (let i = 0; i < n.childCount; i++) {
      const c = n.child(i);
      if (c) scan(c);
    }
  };
  scan(root);
  return new Set(
    [...all].filter((t) => /(_body|block_statement|arrow_function|statement_block)$/.test(t)),
  );
}

/**
 * Classify how each imported local binding is used in the source.
 *
 * `call`        -> `sym(...)` direct call
 * `member_call` -> `sym.x(...)` invoked through member access (namespace)
 * `class`       -> `new sym()` / `new sym.x()` (constructor)
 * `reference`   -> bare identifier value or type position, never invoked
 * `unused`      -> never appears
 *
 * The caller decides keep/drop from this via `usageKeep()`.
 */
function classifySymbolUsages(
  parser: TSParser,
  source: string,
  localNames: ReadonlySet<string>,
): Map<string, UsageKind> {
  const sets: UsageSets = {
    direct: new Set(),
    member: new Set(),
    ctor: new Set(),
  };

  const full = parser.parse(source);
  harvestUsages(full.rootNode, sets, localNames);

  // Re-parse method/function bodies that the top-level parse skipped over.
  const bodyKinds = bodyNodeKinds(full.rootNode);
  if (bodyKinds.size > 0) {
    const bodies: TSNode[] = [];
    const collect = (n: TSNode): void => {
      if (bodyKinds.has(n.type)) bodies.push(n);
      for (let i = 0; i < n.childCount; i++) {
        const c = n.child(i);
        if (c) collect(c);
      }
    };
    collect(full.rootNode);
    for (const body of bodies) {
      let text = body.text;
      if (text.startsWith("{")) text = text.slice(1, -1); // strip the block braces
      if (!text.trim()) continue;
      try {
        harvestUsages(parser.parse(text).rootNode, sets, localNames);
      } catch {
        // ignore individual body re-parse failures
      }
    }
  }

  // Not invoked anywhere -> `reference` (covers bare value, type-only and
  // unused; all three drop under the function filter).
  const result = new Map<string, UsageKind>();
  for (const name of localNames) {
    if (sets.direct.has(name)) result.set(name, "call");
    else if (sets.member.has(name)) result.set(name, "member_call");
    else if (sets.ctor.has(name)) result.set(name, "class");
    else result.set(name, "reference");
  }
  return result;
}

type UsageMode = "function" | "strict" | "off";

/** Does this usage kind survive the filter for the given mode? */
function usageKeep(kind: UsageKind | undefined, mode: UsageMode): boolean {
  if (!kind) return false;
  if (mode === "function") return kind === "call" || kind === "member_call";
  if (mode === "strict") return kind === "call";
  return true; // off: keep everything
}

// --- project discovery -----------------------------------------------------

function isExcluded(path: string, excludeDirs: readonly string[]): boolean {
  return path.split(sep).some((part) => excludeDirs.includes(part));
}

/** Discover local HAR module import names from every `oh-package.json5`. */
async function loadLocalModuleNames(
  root: string,
  excludeDirs: readonly string[],
): Promise<Set<string>> {
  const names = new Set<string>();
  for (const file of walkFiles(root, excludeDirs)) {
    if (!file.endsWith("oh-package.json5")) continue;
    try {
      const raw = await readFileText(file);
      const data = parseJson5<{ name?: unknown }>(raw);
      if (typeof data.name === "string") names.add(data.name);
    } catch (exc) {
      log.warn(`skipping manifest ${file}: ${String(exc)}`);
    }
  }
  log.debug(`discovered ${names.size} local module names`);
  return names;
}

/** Yield all files under root, depth-first, skipping excluded directories. */
function* walkFiles(root: string, excludeDirs: readonly string[]): Generator<string> {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const full = join(dir, name);
      if (isExcluded(relative(root, full), excludeDirs)) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(full);
      else if (st.isFile()) yield full;
    }
  }
}

/** Yield .ets/.ts files under root, skipping excluded directories. */
function* iterSourceFiles(
  root: string,
  excludeDirs: readonly string[],
): Generator<string> {
  for (const full of walkFiles(root, excludeDirs)) {
    if (SOURCE_SUFFIXES.some((s) => full.endsWith(s))) yield full;
  }
}

/** Read source text with BOM tolerance; warn+throw on failure. */
async function readFileText(path: string): Promise<string> {
  const buf = await new Promise<Buffer>((resolve, reject) =>
    readFile(path, (err, data) => (err ? reject(err) : resolve(data))),
  );
  let text = buf.toString("utf-8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  return text;
}

interface AnalyzeOptions {
  usageMode: UsageMode;
  annotate: boolean;
  wasmPath: string;
}

interface AnalyzedRow {
  module: string;
  type: DepType;
  symbols: string[];
  symbol_usage?: Record<string, UsageKind>;
}

/**
 * Return the kit/sdk deps referenced by a single source file, with optional
 * function-usage filtering applied per symbol.
 */
async function analyzeFile(
  path: string,
  localNames: ReadonlySet<string>,
  opts: AnalyzeOptions,
): Promise<AnalyzedRow[]> {
  let source: string;
  try {
    source = await readFileText(path);
  } catch (exc) {
    log.warn(`cannot read ${path}: ${String(exc)}`);
    return [];
  }
  const stmts = parseImports(source);
  const deps = analyzeImports(stmts, localNames);
  if (deps.length === 0) return [];
  if (opts.usageMode === "off") {
    return deps.map((d) => ({ module: d.module, type: d.type, symbols: d.symbols }));
  }

  // Build local binding -> exported name, then classify AST usage.
  const localToOrig = buildLocalMap(stmts);
  let usageByLocal: Map<string, UsageKind>;
  try {
    const lang = await getArktsLanguage(opts.wasmPath);
    const parser = new Parser();
    parser.setLanguage(lang as never);
    usageByLocal = classifySymbolUsages(parser as TSParser, source, new Set(localToOrig.keys()));
  } catch (exc) {
    // On parse failure, fall back to keeping all symbols so one bad file does
    // not silently erase its dependencies.
    log.warn(`usage parse failed for ${path}, keeping all symbols: ${String(exc)}`);
    return deps.map((d) => ({ module: d.module, type: d.type, symbols: d.symbols }));
  }

  // Invert: exported name -> all local bindings that map to it.
  const origToLocals = new Map<string, string[]>();
  for (const [local, orig] of localToOrig) {
    const arr = origToLocals.get(orig) ?? [];
    arr.push(local);
    origToLocals.set(orig, arr);
  }

  const rows: AnalyzedRow[] = [];
  for (const dep of deps) {
    const kept: string[] = [];
    const usage: Record<string, UsageKind> = {};
    for (const orig of dep.symbols) {
      const locals = origToLocals.get(orig) ?? [];
      // Best kind across aliases, preferring call > member_call > class ...
      let best: UsageKind | undefined;
      for (const l of locals) {
        const k = usageByLocal.get(l);
        if (k && (!best || USAGE_ORDER.indexOf(k) < USAGE_ORDER.indexOf(best))) best = k;
      }
      if (opts.annotate && best) usage[orig] = best;
      if (usageKeep(best, opts.usageMode)) kept.push(orig);
    }
    if (kept.length === 0) continue;
    const row: AnalyzedRow = { module: dep.module, type: dep.type, symbols: kept };
    if (opts.annotate && Object.keys(usage).length > 0) row.symbol_usage = usage;
    rows.push(row);
  }
  return rows;
}

// --- serialization ---------------------------------------------------------

interface BuildStats {
  files_scanned: number;
  files_with_deps: number;
  os_modules: number;
  os_edges: number;
  third_modules: number;
  third_edges: number;
}

/**
 * Walk the project, returning (per-file deps JSON, summary stats). `files_with_deps`
 * counts only files whose deps survive the usage filter.
 */
async function buildResult(
  root: string,
  excludeDirs: readonly string[],
  localNames: ReadonlySet<string>,
  opts: AnalyzeOptions,
): Promise<[Record<string, AnalyzedRow[]>, BuildStats]> {
  const result: Record<string, AnalyzedRow[]> = {};
  let scanned = 0;
  let osEdges = 0, thirdEdges = 0;
  const osModules = new Set<string>();
  const thirdModules = new Set<string>();

  for (const path of iterSourceFiles(root, excludeDirs)) {
    scanned++;
    const rows = await analyzeFile(path, localNames, opts);
    if (rows.length === 0) continue;
    const rel = relative(root, path).split(sep).join("/");
    result[rel] = rows;
    for (const row of rows) {
      if (row.type === "os-sdk") {
        osEdges++;
        osModules.add(row.module);
      } else {
        thirdEdges++;
        thirdModules.add(row.module);
      }
    }
  }

  const stats: BuildStats = {
    files_scanned: scanned,
    files_with_deps: Object.keys(result).length,
    os_modules: osModules.size,
    os_edges: osEdges,
    third_modules: thirdModules.size,
    third_edges: thirdEdges,
  };
  return [result, stats];
}

/** Print a one-block summary to stdout. */
function printSummary(out: string, stats: BuildStats): void {
  console.log(
    `Scanned ${stats.files_scanned} files; ` +
      `${stats.files_with_deps} have deps.\n` +
      `OS kits: ${stats.os_modules} modules (${stats.os_edges} edges). ` +
      `Third-party SDKs: ${stats.third_modules} modules (${stats.third_edges} edges).\n` +
      `Wrote ${out}`,
  );
}

// --- CLI -------------------------------------------------------------------

interface CliArgs {
  root: string;
  out: string;
  includeTests: boolean;
  excludeDirs: string;
  usage: UsageMode;
  annotate: boolean;
  wasm: string;
  compact: boolean;
  verbose: boolean;
}

function parseArgs(a: string[]): CliArgs {
  const program = new Command();
  program
    .description("Mine HarmonyOS/ArkTS kit & sdk dependencies per file -> JSON.")
    .option("--root <path>", "project root", DEFAULT_ROOT)
    .option("--out <path>", "output JSON path", DEFAULT_OUT)
    .option("--include-tests", "include ohosTest/test directories", false)
    .option(
      "--exclude-dirs <csv>",
      "comma-separated dir names to exclude",
      DEFAULT_EXCLUDE_DIRS.join(","),
    )
    .addOption(
      new Option("--usage <mode>", "symbol function-usage filter")
        .choices(["function", "strict", "off"])
        .default("function"),
    )
    .option("--annotate", "record per-symbol usage kind in symbol_usage", false)
    .option("--wasm <path>", "tree-sitter-arkts.wasm grammar path", DEFAULT_WASM)
    .option("--compact", "compact JSON output", false)
    .option("-v, --verbose", "debug logging", false);
  program.parse(a, { from: "user" });
  const o = program.opts() as Record<string, unknown>;
  const usage = String(o.usage);
  return {
    root: String(o.root),
    out: String(o.out),
    includeTests: Boolean(o.includeTests),
    excludeDirs: String(o.excludeDirs),
    usage: usage as UsageMode,
    annotate: Boolean(o.annotate),
    wasm: String(o.wasm),
    compact: Boolean(o.compact),
    verbose: Boolean(o.verbose),
  };
}

async function main(a: string[]): Promise<number> {
  const args = parseArgs(a);
  if (!args.verbose) {
    // Silence the debug channel; keep warn/error on stderr.
    log.debug = () => {};
  }

  let exclude = args.excludeDirs
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  if (args.includeTests) {
    exclude = exclude.filter((d) => d !== "ohosTest" && d !== "test");
  }

  let rootStat;
  try {
    rootStat = statSync(args.root);
  } catch {
    log.error(`root not found: ${args.root}`);
    return 2;
  }
  if (!rootStat.isDirectory()) {
    log.error(`root not a directory: ${args.root}`);
    return 2;
  }

  const localNames = await loadLocalModuleNames(args.root, exclude);
  const opts: AnalyzeOptions = {
    usageMode: args.usage,
    annotate: args.annotate,
    wasmPath: args.wasm,
  };
  const [result, stats] = await buildResult(args.root, exclude, localNames, opts);

  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(dirname(args.out), { recursive: true });
  const indent = args.compact ? 0 : 2;
  await writeFile(args.out, JSON.stringify(result, null, indent) + "\n", "utf-8");
  printSummary(args.out, stats);
  return 0;
}

const isMain =
  (import.meta as { main?: boolean }).main ??
  import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(argv).then((rc) => exit(rc));
}

// Exports for testing / library use.
export {
  parseJson5,
  parseImports,
  classify,
  analyzeImports,
  buildLocalMap,
  classifySymbolUsages,
  createArktsParser,
  usageKeep,
  loadLocalModuleNames,
  iterSourceFiles,
  analyzeFile,
  buildResult,
  printSummary,
  parseArgs,
  main,
  DEFAULT_ROOT,
  DEFAULT_OUT,
  DEFAULT_WASM,
  DEFAULT_EXCLUDE_DIRS,
  IGNORE_MODULES,
};
export type {
  ImportStmt,
  ImportKind,
  SymbolRef,
  DepRef,
  DepType,
  UsageKind,
  UsageMode,
  AnalyzeOptions,
  AnalyzedRow,
  BuildStats,
};
