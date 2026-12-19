/** Answers unclear triage cases. Tests always inject a stub; no model is needed to run them. */
export interface Classifier {
  classify(prompt: string): Promise<"fix" | "park">;
}

export const OLLAMA_MODEL = "qwen3:4b";

export type FetchLike = (url: string, init: { method: string; body: string; headers: Record<string, string> }) => Promise<{
  ok: boolean;
  json(): Promise<unknown>;
}>;

/** Local Ollama client. Any failure parks the item: an unavailable model never approves work. */
export class OllamaClassifier implements Classifier {
  constructor(
    private readonly baseUrl = "http://127.0.0.1:11434",
    private readonly doFetch: FetchLike = fetch as unknown as FetchLike,
  ) {}

  async classify(prompt: string): Promise<"fix" | "park"> {
    try {
      const res = await this.doFetch(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: OLLAMA_MODEL,
          stream: false,
          messages: [
            { role: "system", content: "Answer with exactly one word: fix or park." },
            { role: "user", content: prompt },
          ],
        }),
      });
      if (!res.ok) return "park";
      const body = (await res.json()) as { message?: { content?: string } };
      const text = (body.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim().toLowerCase();
      return text.startsWith("fix") ? "fix" : "park";
    } catch {
      return "park";
    }
  }
}
