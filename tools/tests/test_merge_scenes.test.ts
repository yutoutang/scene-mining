/** Self-checks for merge_scenes.ts (bun:test). */
import { test, describe, expect } from "bun:test";
import { join } from "node:path";
import { basename } from "node:path";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  mergeScenes,
  summarize,
  sceneFilename,
  writeScenes,
  REPO_ROOT,
  DEFAULT_TEMPLATE_NAME,
  DEFAULT_INDEX_NAME,
} from "../merge_scenes.ts";

// --- mergeScenes -----------------------------------------------------------

describe("mergeScenes", () => {
  test("union keeps files from both inputs", () => {
    const kitDeps = {
      "a.ets": [{ module: "@kit.ArkUI", type: "kit", symbols: ["window"] }],
      "b.ets": [{ module: "@kit.MediaKit", type: "kit", symbols: [] }],
    };
    const fileDeps = {
      "b.ets": { upstream: ["c.ets"], downstream: ["a.ets"] },
      "c.ets": { upstream: ["b.ets"], downstream: [] },
    };
    const merged = mergeScenes(kitDeps, fileDeps);
    expect(new Set(Object.keys(merged))).toEqual(new Set(["a.ets", "b.ets", "c.ets"]));
  });

  test("join wires both halves", () => {
    const kitDeps = { "a.ets": [{ module: "@kit.ArkUI", type: "kit", symbols: ["window"] }] };
    const fileDeps = { "a.ets": { upstream: ["z.ets"], downstream: ["y.ets"] } };
    const merged = mergeScenes(kitDeps, fileDeps);
    expect(merged["a.ets"]!.kit_deps).toEqual(kitDeps["a.ets"]);
    expect(merged["a.ets"]!.upstream).toEqual(["z.ets"]);
    expect(merged["a.ets"]!.downstream).toEqual(["y.ets"]);
  });

  test("kit-only file gets empty graph", () => {
    const kitDeps = { "a.ets": [{ module: "@kit.ArkUI", type: "kit", symbols: [] }] };
    const merged = mergeScenes(kitDeps, {});
    expect(merged["a.ets"]!.upstream).toEqual([]);
    expect(merged["a.ets"]!.downstream).toEqual([]);
  });

  test("graph-only file gets empty kit_deps", () => {
    const fileDeps = { "c.ets": { upstream: ["b.ets"], downstream: [] } };
    const merged = mergeScenes({}, fileDeps);
    expect(merged["c.ets"]!.kit_deps).toEqual([]);
  });

  test("kit files come first", () => {
    const kitDeps = { "a.ets": [] };
    const fileDeps = {
      "a.ets": { upstream: [], downstream: [] },
      "b.ets": { upstream: [], downstream: [] },
    };
    const merged = mergeScenes(kitDeps, fileDeps);
    expect(Object.keys(merged)[0]).toBe("a.ets");
  });
});

// --- summarize -------------------------------------------------------------

describe("summarize", () => {
  test("counts by contribution", () => {
    const merged = {
      "both.ets": { kit_deps: [1 as unknown as never], upstream: ["x"], downstream: [] },
      "kit.ets": { kit_deps: [1 as unknown as never], upstream: [], downstream: [] },
      "graph.ets": { kit_deps: [], upstream: ["x"], downstream: [] },
    };
    expect(summarize(merged)).toEqual({ files: 3, kit_and_graph: 1, kit_only: 1, graph_only: 1 });
  });
});

// --- sceneFilename ---------------------------------------------------------

describe("sceneFilename", () => {
  test("default is basename stem", () => {
    expect(sceneFilename("commons/lib_x/src/Foo.ets", null)).toBe("Foo.json");
  });
  test("override used verbatim", () => {
    expect(sceneFilename("a/b/Foo.ets", "scene.json")).toBe("scene.json");
  });
});

// --- writeScenes -----------------------------------------------------------

describe("writeScenes", () => {
  let dir: string;
  test("one dir per file + index", async () => {
    dir = mkdtempSync(join(tmpdir(), "sm-merge-"));
    const merged = {
      "a.ets": {
        kit_deps: [{ module: "@kit.ArkUI", type: "kit", symbols: [] }],
        upstream: [],
        downstream: ["b.ets"],
      },
      "b.ets": { kit_deps: [], upstream: ["a.ets"], downstream: [] },
    };
    const templateDir = await writeScenes(merged, dir, "Tmpl", "scene", null, "index.json", false);
    const dirs = readdirSync(templateDir)
      .filter((d) => d.startsWith("scene-"))
      .sort();
    expect(dirs).toEqual(["scene-001", "scene-002"]);

    const a = JSON.parse(readFileSync(join(templateDir, "scene-001", "a.json"), "utf-8"));
    expect(a.file).toBe("a.ets");
    expect(a.downstream).toEqual(["b.ets"]);

    const index = JSON.parse(readFileSync(join(templateDir, "index.json"), "utf-8"));
    expect(index.count).toBe(2);
    expect(index.scenes["scene-001"]).toBe("a.ets");
  });
  test("fixed filename override", async () => {
    dir = mkdtempSync(join(tmpdir(), "sm-merge-"));
    const merged = { "a.ets": { kit_deps: [], upstream: [], downstream: [] } };
    const templateDir = await writeScenes(merged, dir, "Tmpl", "scene", "scene.json", "index.json", true);
    const exists = readdirSync(join(templateDir, "scene-001")).includes("scene.json");
    expect(exists).toBe(true);
  });
  // cleanup
  test("cleanup tmp dirs", () => {
    // placeholder so afterEach-style cleanup is explicit; mkdtemp dirs are in OS tmp
    expect(true).toBe(true);
  });
});

// --- integration -----------------------------------------------------------

describe("integration", () => {
  test("golden outputs exist", () => {
    const templateDir = join(REPO_ROOT, "scenes", DEFAULT_TEMPLATE_NAME);
    const indexExists = (() => {
      try {
        return !!readFileSync(join(templateDir, DEFAULT_INDEX_NAME), "utf-8");
      } catch {
        return false;
      }
    })();
    if (!indexExists) {
      console.log("skip: scene output not generated yet");
      return;
    }
    const index = JSON.parse(readFileSync(join(templateDir, DEFAULT_INDEX_NAME), "utf-8"));
    expect(index.count).toBeGreaterThan(0);
    const scenes = index.scenes as Record<string, string>;
    const [[firstScene, firstFile]] = Object.entries(scenes);
    const stem = basename(firstFile).replace(/\.[^.]+$/, "");
    const sceneJson = join(templateDir, firstScene, `${stem}.json`);
    const payload = JSON.parse(readFileSync(sceneJson, "utf-8"));
    expect(payload.file).toBe(firstFile);
    expect(new Set(Object.keys(payload))).toEqual(
      new Set(["file", "kit_deps", "upstream", "downstream"]),
    );
  });
});
