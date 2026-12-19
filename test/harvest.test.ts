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
