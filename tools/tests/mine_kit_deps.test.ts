/**
 * Self-checks for mine_kit_deps.ts (bun:test).
 *
 * Covers the ported parser/classifier plus the new tree-sitter function-usage
 * check, and one integration golden check against the template project.
 */
import { test, describe, beforeAll, expect } from "bun:test";
import { join } from "node:path";
import { existsSync } from "node:fs";
import {
  parseImports,
  classify,
  analyzeImports,
  buildLocalMap,
  classifySymbolUsages,
  createArktsParser,
  usageKeep,
  loadLocalModuleNames,
  analyzeFile,
  buildResult,
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_WASM,
} from "../mine_kit_deps.ts";

const TOOLS = join(import.meta.dir, "..");
const TEMPLATE_ROOT = join(TOOLS, "..", "template", "ComprehensiveNews");
const HAS_TEMPLATE = existsSync(TEMPLATE_ROOT);

let parser: Awaited<ReturnType<typeof createArktsParser>>;
beforeAll(async () => {
  parser = await createArktsParser(DEFAULT_WASM);
});

// --- parseImports ----------------------------------------------------------

describe("parseImports", () => {
  test("named + aliased, tracks local binding", () => {
    const src =
      "import { media } from '@kit.MediaKit';\n" +
      "import { fileIo as fs } from '@kit.CoreFileKit';\n";
    const stmts = new Map(parseImports(src).map((s) => [s.module, s]));
    expect(stmts.get("@kit.MediaKit")!.symbols).toEqual([{ name: "media", local: "media" }]);
    expect(stmts.get("@kit.CoreFileKit")!.symbols).toEqual([
      { name: "fileIo", local: "fs" },
    ]);
  });

  test("multi-symbol", () => {
    const stmts = parseImports("import { PersistenceV2, window } from '@kit.ArkUI';\n");
    expect(stmts[0].symbols.map((s) => s.name)).toEqual(["PersistenceV2", "window"]);
  });

  test("namespace + default", () => {
    const src =
      "import * as wxopensdk from '@tencent/wechat_open_sdk';\n" +
      "import axios from '@ohos/axios';\n";
    const stmts = new Map(parseImports(src).map((s) => [s.module, s]));
    expect(stmts.get("@tencent/wechat_open_sdk")!.symbols).toEqual([
      { name: "*", local: "wxopensdk" },
    ]);
    expect(stmts.get("@ohos/axios")!.symbols).toEqual([
      { name: "default", local: "axios" },
    ]);
  });

  test("multi-line brace list without semicolon", () => {
    const src = "import {\n  Foo,\n  Bar,\n} from '@kit.ArkUI'\n";
    const stmts = parseImports(src);
    expect(stmts).toHaveLength(1);
    expect(new Set(stmts[0].symbols.map((s) => s.name))).toEqual(new Set(["Foo", "Bar"]));
  });

  test("type-only import", () => {
    const stmts = parseImports("import type { BusinessError } from '@kit.BasicServicesKit';\n");
    expect(stmts[0].symbols.map((s) => s.name)).toEqual(["BusinessError"]);
  });
});

// --- classify --------------------------------------------------------------

describe("classify", () => {
  test.each([
    ["@kit.MediaKit", "os-sdk"],
    ["@kit.MediaLibraryKit", "os-sdk"],
    ["@hw-agconnect/util-log", "third-sdk"],
    ["@tencent/wechat_open_sdk", "third-sdk"],
    ["@some/external-pkg", "third-sdk"],
    ["dayjs", "third-sdk"],
    ["lib_common", null],
    ["module_login", null],
    ["./Logger", null],
    ["../models/MediaModel", null],
  ] as const)("%s -> %s", (module, expected) => {
    const local = new Set(["lib_common", "module_login"]);
    expect(classify(module, local)).toBe(expected);
  });

  test("IGNORE_MODULES short-circuit to local", () => {
    expect(classify("@kit.ArkTS", new Set())).toBeNull();
    expect(classify("@kit.ArkUI", new Set())).toBeNull();
  });
});

// --- analyzeImports (merge/dedup) -----------------------------------------

describe("analyzeImports", () => {
  test("merge duplicates preserves order + unions symbols", () => {
    const src =
      "import { media } from '@kit.MediaKit';\n" +
      "import { photoAccessHelper } from '@kit.MediaLibraryKit';\n" +
      "import { createAVImageGenerator } from '@kit.MediaKit';\n";
    const deps = analyzeImports(parseImports(src), new Set());
    const byMod = new Map(deps.map((d) => [d.module, d]));
    expect(byMod.get("@kit.MediaKit")!.symbols).toEqual(["media", "createAVImageGenerator"]);
    expect(deps[0].module).toBe("@kit.MediaKit");
  });
});

// --- classifySymbolUsages (the new feature) -------------------------------

function usageOf(
  src: string,
  locals: string[],
): Record<string, string> {
  const map = classifySymbolUsages(parser, src, new Set(locals));
  return Object.fromEntries(map);
}

describe("classifySymbolUsages", () => {
  test("direct call vs member call vs class vs reference", () => {
    const src =
      "import { foo, media, AVPlayer, BusinessError } from 'x';\n" +
      "foo(1);\n" + // direct call
      "media.createAVImageGenerator();\n" + // member call (namespace)
      "const p = new AVPlayer();\n" + // class
      "const e = undefined as BusinessError;\n"; // type-only reference
    const u = usageOf(src, ["foo", "media", "AVPlayer", "BusinessError"]);
    expect(u.foo).toBe("call");
    expect(u.media).toBe("member_call");
    expect(u.AVPlayer).toBe("class");
    expect(u.BusinessError).toBe("reference");
  });

  test("method-body calls are seen despite grammar body-skip", () => {
    const src =
      "export class C {\n" +
      "  public static run(p: MediaParams): Promise<string[]> {\n" +
      "    const x = new photoAccessHelper.PhotoSelectOptions();\n" +
      "    const g = await media.createAVImageGenerator();\n" +
      "    fs.openSync(uri, fs.OpenMode.READ_ONLY);\n" +
      "  }\n" +
      "}\n";
    const u = usageOf(src, ["photoAccessHelper", "media", "fs", "MediaParams"]);
    expect(u.photoAccessHelper).toBe("member_call"); // namespace reached via new
    expect(u.media).toBe("member_call");
    expect(u.fs).toBe("member_call");
    expect(u.MediaParams).toBe("reference"); // type annotation only
  });

  test("alias resolves to local binding", () => {
    const src = "import { fileIo as fs } from 'x';\nfs.openSync(a);\n";
    const localToOrig = buildLocalMap(parseImports(src));
    const u = classifySymbolUsages(parser, src, new Set(localToOrig.keys()));
    expect(u.get("fs")).toBe("member_call");
  });
});

describe("usageKeep", () => {
  test("function mode keeps call + member_call only", () => {
    expect(usageKeep("call", "function")).toBe(true);
    expect(usageKeep("member_call", "function")).toBe(true);
    expect(usageKeep("class", "function")).toBe(false);
    expect(usageKeep("reference", "function")).toBe(false);
    expect(usageKeep("unused", "function")).toBe(false);
  });

  test("strict mode keeps direct call only", () => {
    expect(usageKeep("call", "strict")).toBe(true);
    expect(usageKeep("member_call", "strict")).toBe(false);
  });

  test("off mode keeps everything", () => {
    expect(usageKeep("reference", "off")).toBe(true);
    expect(usageKeep("unused", "off")).toBe(true);
  });
});

// --- integration (template) -----------------------------------------------

describe("integration", () => {
  test.skipIf(!HAS_TEMPLATE)("discovers >=35 local modules", async () => {
    const names = await loadLocalModuleNames(TEMPLATE_ROOT, DEFAULT_EXCLUDE_DIRS);
    expect(names.size).toBeGreaterThanOrEqual(35);
    expect(["lib_common", "module_login", "business_home"].every((n) => names.has(n))).toBe(true);
  });

  test.skipIf(!HAS_TEMPLATE)("MediaUtils: function mode keeps invoked namespaces", async () => {
    const path = join(
      TEMPLATE_ROOT,
      "commons/lib_common/src/main/ets/utils/MediaUtils.ets",
    );
    const opts = { usageMode: "function" as const, annotate: false, wasmPath: DEFAULT_WASM };
    const deps = await analyzeFile(path, new Set(), opts);
    const byMod = new Map(deps.map((d) => [d.module, d]));
    // namespaces of functions survive
    expect(byMod.get("@kit.MediaKit")!.symbols).toContain("media");
    expect(byMod.get("@kit.CoreFileKit")!.symbols).toContain("fileIo");
    expect(byMod.get("@kit.ImageKit")!.symbols).toContain("image");
    // @kit.ArkTS, @kit.ArkUI, @kit.BasicServicesKit are in IGNORE_MODULES -> never deps
    expect(byMod.has("@kit.ArkTS")).toBe(false);
  });

  test.skipIf(!HAS_TEMPLATE)("buildResult: function < off edge counts", async () => {
    const local = await loadLocalModuleNames(TEMPLATE_ROOT, DEFAULT_EXCLUDE_DIRS);
    const [, fnStats] = await buildResult(
      TEMPLATE_ROOT,
      DEFAULT_EXCLUDE_DIRS,
      local,
      { usageMode: "function", annotate: false, wasmPath: DEFAULT_WASM },
    );
    const [, offStats] = await buildResult(
      TEMPLATE_ROOT,
      DEFAULT_EXCLUDE_DIRS,
      local,
      { usageMode: "off", annotate: false, wasmPath: DEFAULT_WASM },
    );
    expect(fnStats.os_edges).toBeLessThan(offStats.os_edges);
    expect(offStats.files_with_deps).toBeGreaterThan(0);
  });
});
