import { describe, expect, it } from "vitest";
import { OLLAMA_MODEL, OllamaClassifier, type FetchLike } from "../src/triage/classifier.js";
import { applyRules } from "../src/triage/rules.js";

const item = (file: string, strictErrors = 1) => ({ fileId: "x", repo: "r", file, strictErrors });
const ctx = (emitDecoratorMetadata = false) => ({ repoPath: "/r", emitDecoratorMetadata });
const rules = (file: string, src: string, n = 1, meta = false) => applyRules(item(file, n), ctx(meta), () => src);

describe("applyRules", () => {
  it("skips vendored and generated files, ahead of risk", () => {
    expect(rules("node_modules/x/a.ts", "").verdict).toBe("skip");
    expect(rules("src/a.generated.ts", "").verdict).toBe("skip");
    expect(rules("src/a.ts", "/* auto-generated */").verdict).toBe("skip");
    expect(rules("vendor/a.d.ts", "").verdict).toBe("skip");
  });
  it("marks risky files", () => {
    expect(rules("a.ts", "@Injectable()\nclass A {}", 1, true).reasons).toEqual(["emitDecoratorMetadata decorator"]);
    expect(rules("a.ts", "@Injectable()\nclass A {}", 1, false).verdict).toBe("fix");
    expect(rules("a.ts", "const enum E {}").reasons).toEqual(["const enum"]);
    expect(rules("a.d.ts", "").reasons).toEqual(["public .d.ts API"]);
    expect(rules("a.ts", "", 31).verdict).toBe("risky");
    expect(rules("a.ts", "", 30).verdict).not.toBe("risky");
  });
  it("separates fix from unclear", () => {
    expect(rules("a.ts", "", 10).verdict).toBe("fix");
    expect(rules("a.ts", "", 11).verdict).toBe("unclear");
  });
  it("treats an unreadable file as empty", () => {
    expect(applyRules(item("missing.ts"), { repoPath: "/nonexistent", emitDecoratorMetadata: false }).verdict).toBe("fix");
  });
});

describe("OllamaClassifier", () => {
  const reply = (content: string, ok = true): FetchLike => async () => ({ ok, json: async () => ({ message: { content } }) });
  it("parses fix and park, ignoring think blocks", async () => {
    expect(await new OllamaClassifier("http://x", reply("fix")).classify("p")).toBe("fix");
    expect(await new OllamaClassifier("http://x", reply("<think>hmm</think>\nFix")).classify("p")).toBe("fix");
    expect(await new OllamaClassifier("http://x", reply("park")).classify("p")).toBe("park");
  });
  it("parks on http errors, empty replies and network failures", async () => {
    expect(await new OllamaClassifier("http://x", reply("fix", false)).classify("p")).toBe("park");
    expect(await new OllamaClassifier("http://x", async () => ({ ok: true, json: async () => ({}) })).classify("p")).toBe("park");
    const boom: FetchLike = async () => {
      throw new Error("down");
    };
    expect(await new OllamaClassifier("http://x", boom).classify("p")).toBe("park");
  });
  it("sends qwen3:4b to the chat endpoint", async () => {
    let seen: { url: string; body: string } | undefined;
    const spy: FetchLike = async (url, init) => {
      seen = { url, body: init.body };
      return { ok: true, json: async () => ({ message: { content: "fix" } }) };
    };
    await new OllamaClassifier("http://h:1", spy).classify("p");
    expect(seen?.url).toBe("http://h:1/api/chat");
    expect((JSON.parse(seen?.body ?? "{}") as { model: string }).model).toBe(OLLAMA_MODEL);
  });
});
