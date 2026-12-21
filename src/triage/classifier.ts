import { agent, createOmega } from "@future-agi/omega-sdk";
import { chatCompletionsModel } from "@future-agi/omega-core";
import type { RunLog } from "../log/runLog.js";

/** Answers unclear triage cases. Tests always inject a stub; no model is needed to run them. */
export interface Classifier {
  classify(prompt: string): Promise<"fix" | "park">;
  /** The model's raw text for the last `classify` call, when a model answered; logged with the decision. */
  lastRaw?(): string | undefined;
}

export const OLLAMA_MODEL = "qwen3:4b";
export const OLLAMA_BASE_URL = "http://127.0.0.1:11434";

/** The rule the model applies; the Verifier and the SonarQube gate still decide what is merged. */
export const TRIAGE_INSTRUCTIONS =
  'Answer with exactly one word: "park" or "fix". Answer "park" only for a concrete risk: generated code, a public API, or heavy runtime logic in the change. Otherwise answer "fix".';

/** Qwen3 skips its reasoning block when the prompt carries this switch, so it answers fast. */
export const NO_THINK = "/no_think";

/** Strips reasoning blocks and reads the one-word answer. Anything but "fix" parks. */
export function parseAnswer(text: string): "fix" | "park" {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim().toLowerCase().startsWith("fix") ? "fix" : "park";
}

/** Sends one prompt to the model and returns its text. */
export type Ask = (prompt: string) => Promise<string>;

/** The real Omega agent: local Ollama through Omega's OpenAI-compatible model layer. */
export function ollamaAsk(baseUrl = OLLAMA_BASE_URL, model = OLLAMA_MODEL): Ask {
  const provider = chatCompletionsModel({ id: "ollama-triage", model, baseUrl: `${baseUrl}/v1`, apiKey: "ollama", retry: false });
  const app = createOmega({
    providers: [provider],
    agents: [agent({ id: "triage-model", name: "Triage model", instructions: TRIAGE_INSTRUCTIONS, model: "ollama-triage", tools: [] })],
  });
  return async (prompt) => {
    const out = await app.run("triage-model", `${prompt}\n${NO_THINK}`);
    return typeof out.content === "string" ? out.content : "";
  };
}

/** Any failure parks the file: an unavailable model never approves work. */
export class OmegaClassifier implements Classifier {
  private raw: string | undefined;

  constructor(private readonly ask: Ask = ollamaAsk()) {}

  lastRaw(): string | undefined {
    return this.raw;
  }

  async classify(prompt: string): Promise<"fix" | "park"> {
    this.raw = undefined;
    try {
      this.raw = await this.ask(prompt);
      return parseAnswer(this.raw);
    } catch {
      return "park";
    }
  }
}

/** Used when the model is down: unclear files go to the Fixer, and the Verifier and gate still decide. */
export const sendToFixer: Classifier = { classify: async () => "fix" };

let cached: { baseUrl: string; classifier: Classifier } | undefined;

/** Checks once per process that Ollama answers; logs the outcome and picks the classifier. */
export async function createTriageClassifier(log: RunLog, baseUrl = OLLAMA_BASE_URL, doFetch: typeof fetch = fetch): Promise<Classifier> {
  if (cached?.baseUrl === baseUrl) return cached.classifier;
  let up = false;
  try {
    up = (await doFetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    up = false;
  }
  log.append(up ? "triage.model_up" : "triage.model_down", { model: OLLAMA_MODEL, baseUrl, fallback: up ? null : "unclear files go to the fixer" });
  const classifier = up ? new OmegaClassifier(ollamaAsk(baseUrl)) : sendToFixer;
  cached = { baseUrl, classifier };
  return classifier;
}

/** Test hook: forget the cached probe. */
export function resetTriageClassifier(): void {
  cached = undefined;
}
