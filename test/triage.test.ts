import { describe, expect, it } from "vitest";
import type { RunLog } from "../src/log/runLog.js";
import { createTriageClassifier, OLLAMA_MODEL, OmegaClassifier, ollamaAsk, parseAnswer, resetTriageClassifier } from "../src/triage/classifier.js";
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

describe("OmegaClassifier", () => {
  it("parses fix and park, ignoring think blocks", async () => {
    expect(await new OmegaClassifier(async () => "fix").classify("p")).toBe("fix");
    expect(await new OmegaClassifier(async () => "<think>hmm</think>\nFix").classify("p")).toBe("fix");
    expect(await new OmegaClassifier(async () => "park").classify("p")).toBe("park");
    expect(parseAnswer("")).toBe("park");
  });
  it("parks when the model fails", async () => {
    expect(await new OmegaClassifier(async () => { throw new Error("down"); }).classify("p")).toBe("park");
  });
  it("asks Omega's chat model layer for qwen3:4b on the OpenAI-compatible endpoint", async () => {
    const seen: { url: string; body: string }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
      seen.push({ url: String(url), body: String(init?.body ?? "") });
      const chunk = { id: "1", object: "chat.completion.chunk", model: OLLAMA_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "fix" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
      expect(await ollamaAsk("http://h:1")("is it ok?")).toBe("fix");
    } finally {
      globalThis.fetch = real;
    }
    expect(seen[0]?.url).toBe("http://h:1/v1/chat/completions");
    const body = JSON.parse(seen[0]?.body ?? "{}") as { model: string; messages: { content: unknown }[] };
    expect(body.model).toBe(OLLAMA_MODEL);
    const sent = JSON.stringify(body.messages);
    expect(sent).toContain("/no_think");
    expect(sent).toContain("only for a concrete risk");
  });
  it("keeps the model's raw answer for the decision log", async () => {
    const c = new OmegaClassifier(async () => "<think></think>Park, it is generated");
    expect(await c.classify("p")).toBe("park");
    expect(c.lastRaw?.()).toBe("<think></think>Park, it is generated");
  });
});

describe("createTriageClassifier", () => {
  const log = () => { const events: string[] = []; return { events, log: { append: (e: string) => { events.push(e); return {}; } } as unknown as RunLog }; };
  it("falls back to the fixer, once, when Ollama is down", async () => {
    resetTriageClassifier();
    const l = log();
    const down = (async () => { throw new Error("refused"); }) as typeof fetch;
    const c = await createTriageClassifier(l.log, "http://down:1", down, 0);
    expect(await c.classify("p")).toBe("fix");
    expect(await createTriageClassifier(l.log, "http://down:1", down, 0)).toBe(c);
    expect(l.events).toEqual(["triage.model_down"]);
  });
  it("uses the model when Ollama answers", async () => {
    resetTriageClassifier();
    const l = log();
    const up = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const c = await createTriageClassifier(l.log, "http://up:1", up);
    expect(c).toBeInstanceOf(OmegaClassifier);
    expect(l.events).toEqual(["triage.model_up"]);
    resetTriageClassifier();
  });
});
