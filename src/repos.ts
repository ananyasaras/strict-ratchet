export interface ForkCfg {
  /** The fork, owner/name. */
  repo: string;
  sonarOrg: string;
  sonarProject: string;
  providerProfile: string;
}

export class ReposError extends Error {}

const KEYS: Record<string, keyof ForkCfg> = { repo: "repo", sonar_org: "sonarOrg", sonar_project: "sonarProject", provider_profile: "providerProfile" };

const unquote = (v: string): string => {
  const t = v.trim();
  return t.length >= 2 && (t.startsWith('"') || t.startsWith("'")) && t.endsWith(t[0] ?? "") ? t.slice(1, -1) : t;
};

/**
 * Reads the small YAML subset repos.yaml uses: a `forks:` list of maps with `repo`, `sonar_org`,
 * `sonar_project` and `provider_profile` scalars. Comments (`#`) and blank lines are ignored.
 */
export function parseRepos(text: string): ForkCfg[] {
  const forks: Partial<ForkCfg>[] = [];
  let inForks = false;
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (line.trim() === "") continue;
    if (/^forks:\s*$/.test(line)) {
      inForks = true;
      continue;
    }
    if (!inForks) throw new ReposError(`line ${i + 1}: expected "forks:" first`);
    const m = /^\s*(-\s+)?([a-z_]+):\s*(.*)$/.exec(line);
    if (!m) throw new ReposError(`line ${i + 1}: cannot read "${raw.trim()}"`);
    const key = KEYS[m[2] ?? ""];
    if (!key) throw new ReposError(`line ${i + 1}: unknown key "${m[2]}"`);
    if (m[1]) forks.push({});
    const cur = forks[forks.length - 1];
    if (!cur) throw new ReposError(`line ${i + 1}: a value outside a list item`);
    cur[key] = unquote(m[3] ?? "");
  }
  if (forks.length === 0) throw new ReposError("repos.yaml lists no forks");
  return forks.map((f, n) => {
    if (!f.repo || !/^[^/\s]+\/[^/\s]+$/.test(f.repo)) throw new ReposError(`fork ${n + 1}: repo must be owner/name`);
    if (!f.providerProfile || /\s/.test(f.providerProfile)) throw new ReposError(`fork ${n + 1}: provider_profile must name a Tirion Provider profile`);
    return { repo: f.repo, sonarOrg: f.sonarOrg ?? "", sonarProject: f.sonarProject ?? "", providerProfile: f.providerProfile };
  });
}
