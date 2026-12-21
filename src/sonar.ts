export type GateStatus = "OK" | "ERROR" | "NONE" | "WARN";

export interface SonarIssue {
  file: string;
  line: number | undefined;
  message: string;
  rule: string;
}

export type FetchJson = (url: string, headers: Record<string, string>) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class SonarClient {
  constructor(
    private readonly projectKey: string,
    private readonly token: string | undefined = undefined,
    private readonly doFetch: FetchJson = (u, h) => fetch(u, { headers: h }),
    private readonly baseUrl = "https://sonarcloud.io",
  ) {}

  private headers(): Record<string, string> {
    return this.token ? { authorization: `Basic ${Buffer.from(`${this.token}:`).toString("base64")}` } : {};
  }

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    const res = await this.doFetch(`${this.baseUrl}${path}?${new URLSearchParams(params).toString()}`, this.headers());
    if (!res.ok) return undefined;
    return res.json();
  }

  /** NONE when SonarQube has not analysed the PR yet. */
  async prGate(pr: number): Promise<GateStatus> {
    const body = (await this.get("/api/qualitygates/project_status", { projectKey: this.projectKey, pullRequest: String(pr) })) as
      | { projectStatus?: { status?: string } }
      | undefined;
    const s = body?.projectStatus?.status;
    return s === "OK" || s === "ERROR" || s === "WARN" ? s : "NONE";
  }

  async newIssues(pr: number): Promise<SonarIssue[]> {
    const body = (await this.get("/api/issues/search", { componentKeys: this.projectKey, pullRequest: String(pr), resolved: "false", ps: "100" })) as
      | { issues?: { component?: string; line?: number; message?: string; rule?: string }[] }
      | undefined;
    return (body?.issues ?? []).map((i) => ({
      file: (i.component ?? "").split(":").slice(1).join(":"),
      line: i.line,
      message: i.message ?? "",
      rule: i.rule ?? "",
    }));
  }

  /** Polls until the PR has a verdict. Returns NONE on timeout. */
  async waitForGate(pr: number, opts: { timeoutMs: number; intervalMs: number; sleep?: (ms: number) => Promise<void>; shouldPoll?: () => boolean }): Promise<GateStatus> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let waited = 0;
    for (;;) {
      if (opts.shouldPoll?.() === false) return "NONE";
      const s = await this.prGate(pr);
      if (s !== "NONE") return s;
      const remaining = opts.timeoutMs - waited;
      if (remaining <= 0) return "NONE";
      const interval = Math.min(opts.intervalMs, remaining);
      await sleep(interval);
      waited += interval;
    }
  }
}
