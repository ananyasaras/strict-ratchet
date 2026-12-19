import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger, TransitionError } from "../src/ledger/ledger.js";
import { isState, STATES, TRANSITIONS } from "../src/ledger/states.js";

describe("states", () => {
  it("defines the ten required states with a transition entry each", () => {
    expect(STATES).toHaveLength(10);
    for (const s of STATES) expect(TRANSITIONS[s]).toBeDefined();
    expect(isState("queued")).toBe(true);
    expect(isState("bogus")).toBe(false);
  });
});

describe("Ledger", () => {
  it("walks the happy path to merged and records history", () => {
    const l = new Ledger();
    const item = l.enqueue("r", "a.ts");
    expect(item.state).toBe("queued");
    for (const s of ["fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"] as const) {
      expect(l.transition(item.id, s).state).toBe(s);
    }
    const h = l.history(item.id);
    expect(h.map((e) => e.to)).toEqual(["queued", "fixing", "patched", "pushed", "pr_open", "gate_pending", "merged"]);
    expect(h[0]?.from).toBeNull();
    expect(h[1]?.from).toBe("queued");
  });

  it("rejects illegal transitions and leaves state unchanged", () => {
    const l = new Ledger();
    const item = l.enqueue("r", "a.ts");
    expect(() => l.transition(item.id, "merged")).toThrow(TransitionError);
    expect(l.get(item.id).state).toBe("queued");
    expect(l.history(item.id)).toHaveLength(1);
  });

  it("supports waiting_for_reset and parked recovery", () => {
    const l = new Ledger();
    const a = l.enqueue("r", "a.ts");
    l.transition(a.id, "fixing");
    l.transition(a.id, "waiting_for_reset");
    expect(l.transition(a.id, "queued").state).toBe("queued");
    l.transition(a.id, "parked");
    expect(l.transition(a.id, "queued").state).toBe("queued");
  });

  it("errors on unknown ids and duplicate items", () => {
    const l = new Ledger();
    expect(() => l.get(99)).toThrow(TransitionError);
    l.enqueue("r", "a.ts");
    expect(() => l.enqueue("r", "a.ts")).toThrow();
    expect(l.list()).toHaveLength(1);
  });

  it("filters by state", () => {
    const l = new Ledger();
    const a = l.enqueue("r", "a.ts");
    l.enqueue("r", "b.ts");
    l.transition(a.id, "fixing");
    expect(l.list("fixing").map((i) => i.file)).toEqual(["a.ts"]);
    expect(l.list("queued").map((i) => i.file)).toEqual(["b.ts"]);
  });

  it("commits each transition to disk before returning", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ledger-")), "l.sqlite");
    const l = new Ledger(path);
    const item = l.enqueue("r", "a.ts");
    l.transition(item.id, "fixing");
    // A second connection sees the committed state without closing the first.
    const other = new Ledger(path);
    expect(other.get(item.id).state).toBe("fixing");
    other.close();
    l.close();
  });

  it("uses the injected clock", () => {
    const l = new Ledger(":memory:", () => new Date("2026-01-01T00:00:00Z"));
    expect(l.enqueue("r", "a.ts").updatedAt).toBe("2026-01-01T00:00:00.000Z");
  });
});
