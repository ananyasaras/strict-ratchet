import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOmega, InMemoryDurableRunStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { RunRecorder } from "../src/omega/runRecorder.js";
import { checkWorld, ITEM_ID, makeWorld, plugWorker, stubExec, worldPaths } from "../src/plugtest.js";

describe("durable run recovery", () => {
  it("takes back a run a dead worker left running, once", async () => {
    const rec = new RunRecorder(createOmega({}).runtime, new InMemoryDurableRunStore());
    await rec.begin("abc123", 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(await rec.recoverStale(10)).toEqual(["abc123"]);
    expect(await rec.recoverStale(10)).toEqual([]);
  });
});

describe("plug-test worker and checks", () => {
  it("runs an item to merged on stubs and the checks find nothing repeated", async () => {
    const w = makeWorld();
    expect(await plugWorker(w.dir)).toBe("merged");
    expect(checkWorld(w.dir, "sonar.gate")).toEqual({ ok: true, problems: [] });
    const log = readFileSync(join(w.dir, "state", "log.jsonl"), "utf8");
    expect(log).toContain(ITEM_ID);
    // A rerun after the end changes nothing: the world check finds the item merged.
    expect(await plugWorker(w.dir)).toBe("merged");
    expect(checkWorld(w.dir, "sonar.gate").ok).toBe(true);
  });

  it("flags a step that ran twice", async () => {
    const w = makeWorld();
    await plugWorker(w.dir);
    appendFileSync(join(w.dir, "effects.jsonl"), JSON.stringify({ phase: "ok", kind: "pr-create" }) + "\n");
    appendFileSync(join(w.dir, "effects.jsonl"), JSON.stringify({ phase: "ok", kind: "pr-merge" }) + "\n");
    appendFileSync(join(w.dir, "effects.jsonl"), JSON.stringify({ phase: "ok", kind: "pr-merge" }) + "\n");
    appendFileSync(join(w.dir, "sessions.jsonl"), JSON.stringify({ t: "start", id: "x" }) + "\n" + JSON.stringify({ t: "end", id: "x" }) + "\n");
    const r = checkWorld(w.dir, "verify.result");
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toMatch(/PR create completed 2|PR merge completed 2/);
    expect(r.problems.join(" ")).toMatch(/Tirion sessions completed 2/);
  });

  it("stub gh and exec reject unknown calls", async () => {
    const w = makeWorld();
    const x = stubExec(worldPaths(w.dir));
    expect((await x("gh", ["nope"])).code).toBe(1);
    expect((await x("npm", ["ci"])).code).toBe(0);
    writeFileSync(join(w.dir, "world.json"), JSON.stringify({ created: true, merged: false }));
    expect(JSON.parse((await x("gh", ["pr", "list"])).stdout)).toHaveLength(1);
  });
});
