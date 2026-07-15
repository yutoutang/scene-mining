/** Self-checks for finalize_results.ts (bun:test). */
import { test, describe, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { validateResult, collectScenes, buildResults } from "../finalize_results.ts";
import type { KitDep } from "../finalize_results.ts";

/** Shortcut: string[] -> KitDep[] with dummy symbols for test brevity. */
function kd(modules: string[]): KitDep[] {
  return modules.map((m) => ({
    module: m,
    symbols: m.startsWith("@kit.") ? ["TestSym"] : ["UtilLog"],
  }));
}

// --- validateResult --------------------------------------------------------

describe("validateResult", () => {
  test("valid result has no errors", () => {
    const [parsed, errors] = validateResult(
      {
        requirement: "查询账号登录状态",
        solution: "使用 @kit.ArkUI 的 TestSym 接口实现登录态持久化功能",
      },
      kd(["@kit.ArkUI"]),
    );
    expect(errors).toEqual([]);
    expect(String(parsed!.solution).startsWith("使用")).toBe(true);
  });

  test("rejects bad solution format", () => {
    const [, errors] = validateResult(
      { requirement: "x", solution: "用ArkUI做持久化" },
      kd(["@kit.ArkUI"]),
    );
    expect(errors.some((e) => e.includes("使用 ... 实现 ... 功能"))).toBe(true);
  });

  test("rejects over 100 chars", () => {
    const longReq = "需求".repeat(60); // 120 chars
    const [, errors] = validateResult(
      { requirement: longReq, solution: "使用 @kit.ArkUI kit 实现 a 功能" },
      [],
    );
    expect(errors.some((e) => e.includes("over 100"))).toBe(true);
  });

  test("rejects missing field", () => {
    const [, errors] = validateResult({ requirement: "x" }, []);
    expect(errors.some((e) => e.includes("solution"))).toBe(true);
  });

  test("solution must name a real kit", () => {
    const [, errors] = validateResult(
      { requirement: "x", solution: "使用 @kit.Fake kit 实现 a 功能" },
      kd(["@kit.ArkUI"]),
    );
    expect(errors.some((e) => e.includes("names no kit"))).toBe(true);
  });

  test("rejects non-object", () => {
    const [, errors] = validateResult(["requirement"], []);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("not a JSON object");
  });

  test("third-sdk: requires original module name", () => {
    const [, errors] = validateResult(
      {
        requirement: "记录日志",
        solution: "使用 util-log 的 UtilLog 接口实现日志记录功能",
      },
      [{ module: "@hw-agconnect/util-log", symbols: ["UtilLog"] }],
    );
    expect(errors.some((e) => e.includes("original module name"))).toBe(true);
  });

  test("third-sdk: ok with full name + symbol", () => {
    const [, errors] = validateResult(
      {
        requirement: "记录日志",
        solution: "使用 @hw-agconnect/util-log 的 UtilLog 接口实现日志记录功能",
      },
      [{ module: "@hw-agconnect/util-log", symbols: ["UtilLog"] }],
    );
    expect(errors).toEqual([]);
  });
});

// --- collectScenes (filesystem) -------------------------------------------

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "sm-fin-"));
});
afterAll(() => {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function makeScene(root: string, sceneId: string, filePath: string, kit: string, result: unknown): void {
  const d = join(root, sceneId);
  mkdirSync(d, { recursive: true });
  writeFileSync(
    join(d, "Foo.json"),
    JSON.stringify({
      file: filePath,
      kit_deps: [{ module: kit, type: "kit", symbols: [] }],
      upstream: [],
      downstream: [],
    }),
    "utf-8",
  );
  writeFileSync(join(d, "result.json"), JSON.stringify(result), "utf-8");
}

describe("collectScenes", () => {
  test("validates and aggregates", async () => {
    const tmpl = join(tmp, "Tmpl");
    makeScene(tmpl, "scene-001", "a/Foo.ets", "@kit.ArkUI", {
      requirement: "登录",
      solution: "使用 @kit.ArkUI kit 实现 登录 功能",
    });
    makeScene(tmpl, "scene-002", "b/Foo.ets", "@kit.ArkUI", {
      requirement: "x",
      solution: "nope",
    });
    unlinkSync(join(tmpl, "scene-002", "result.json")); // force missing-result path

    const scenes = await collectScenes(tmpl);
    const byId = new Map(scenes.map((s) => [s.scene_id, s]));
    expect(byId.get("scene-001")!.valid).toBe(true);
    expect(byId.get("scene-002")!.valid).toBe(false);
    expect(byId.get("scene-002")!.errors.some((e) => e.includes("missing"))).toBe(true);
  });
});

describe("buildResults", () => {
  test("counts valid/invalid and builds payload", async () => {
    const tmpl = join(tmp, "Tmpl2");
    makeScene(tmpl, "scene-001", "a/Foo.ets", "@kit.ArkUI", {
      requirement: "登录",
      solution: "使用 @kit.ArkUI kit 实现 登录 功能",
    });
    const scenes = await collectScenes(tmpl);
    const [payload, stats] = buildResults(scenes);
    expect(stats).toEqual({ scenes: 1, valid: 1, invalid: 0 });
    expect(payload["scene-001"]!.file).toBe("a/Foo.ets");
  });
});
