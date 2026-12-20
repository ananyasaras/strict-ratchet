import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileId, harvestRepo, mergeQueue } from "../src/harvest/harvest.js";
import { makeForks } from "./fixtures.js";

describe("harvest", () => {
  const forks = makeForks();
  const results = forks.map((f) => harvestRepo(f.repo, f.path));

  it("counts strict-only errors per file, fewest first", () => {
    const a = results[0];
    expect(a?.items.map((i) => [i.file, i.strictErrors])).toEqual([
      ["a.ts", 1],
      ["b.ts", 2],
    ]);
    expect(results[2]?.emitDecoratorMetadata).toBe(true);
    expect(results[0]?.emitDecoratorMetadata).toBe(false);
  });

  it("ranks src before tests and integration fixtures", () => {
    const mk = (file: string, strictErrors: number) => ({ fileId: file, repo: "r", file, strictErrors });
    const order = mergeQueue([{ repo: "r", repoPath: "/r", emitDecoratorMetadata: false, items: [mk("__integration__/a.test.ts", 1), mk("src/b.ts", 5), mk("src/a.test.ts", 1)] }]).map((i) => i.file);
    expect(order).toEqual(["src/b.ts", "__integration__/a.test.ts", "src/a.test.ts"]);
  });

  it("puts files whose errors are all implicit-any parameters first, and flags them", () => {
    const mk = (file: string, strictErrors: number, implicitAny: boolean) => ({ fileId: file, repo: "r", file, strictErrors, implicitAny });
    const order = mergeQueue([{ repo: "r", repoPath: "/r", emitDecoratorMetadata: false, items: [mk("src/a.ts", 1, false), mk("src/b.ts", 4, true), mk("src/c.ts", 2, true)] }]).map((i) => i.file);
    expect(order).toEqual(["src/c.ts", "src/b.ts", "src/a.ts"]);
    const dir = mkdtempSync(join(tmpdir(), "ia-"));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2020", module: "commonjs", noEmit: true }, include: ["*.ts"] }));
    writeFileSync(join(dir, "any.ts"), "export function f(a) { return a; }\n");
    writeFileSync(join(dir, "null.ts"), "export const x: string = null as string | null;\n");
    const byFile = Object.fromEntries(harvestRepo("r", dir).items.map((i) => [i.file, i.implicitAny]));
    expect(byFile).toEqual({ "any.ts": true, "null.ts": false });
  });

  it("ranks implicit-any first, then TS2564-dominant, then single-error, then the rest", () => {
    const mk = (file: string, strictErrors: number, implicitAny: boolean, dominantCode: number) => ({ fileId: file, repo: "r", file, strictErrors, implicitAny, dominantCode });
    const items = [mk("src/rest.ts", 2, false, 2322), mk("src/one.ts", 1, false, 2322), mk("src/init.ts", 5, false, 2564), mk("src/ia.ts", 9, true, 7006)];
    const order = mergeQueue([{ repo: "r", repoPath: "/r", emitDecoratorMetadata: false, items }]).map((i) => i.file);
    expect(order).toEqual(["src/ia.ts", "src/init.ts", "src/one.ts", "src/rest.ts"]);
  });

  it("uses stable file ids", () => {
    expect(fileId("fork-a", "a.ts")).toBe(fileId("fork-a", "a.ts"));
    expect(fileId("fork-a", "a.ts")).not.toBe(fileId("fork-b", "a.ts"));
    expect(results[0]?.items[0]?.fileId).toBe(fileId("fork-a", "a.ts"));
    expect(harvestRepo("fork-a", forks[0]?.path ?? "").items).toEqual(results[0]?.items);
  });

  it("merges into one global order", () => {
    const order = mergeQueue(results).map((i) => `${i.strictErrors}:${i.repo}/${i.file}`);
    expect(order).toEqual([
      "1:fork-a/a.ts",
      "1:fork-b/e.ts",
      "1:fork-b/gen.ts",
      "1:fork-b/types.d.ts",
      "1:fork-c/dec.ts",
      "1:fork-c/vendor/v.ts",
      "2:fork-a/b.ts",
      "12:fork-c/mid.ts",
      "31:fork-c/big.ts",
    ]);
  });

  it("fails without a tsconfig", () => {
    expect(() => harvestRepo("x", "/nonexistent-dir-for-test")).toThrow(/No tsconfig/);
  });
});
