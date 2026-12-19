import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseEnv, redactConfig, validateConfig } from "../src/config.js";

const valid = {
  GITHUB_OWNER: "owner",
  GITHUB_TOKEN: "gh-secret-value",
  SONAR_TOKEN: "sonar-secret-value",
  SONAR_ORG: "org",
  SONAR_PROJECT_KEY: "key",
};

describe("parseEnv", () => {
  it("parses keys, comments, quotes and blank lines", () => {
    const env = parseEnv('# c\n\nA=1\nB="two"\nC=\'three\'\nbad\n=x\nD = 4\n');
    expect(env).toEqual({ A: "1", B: "two", C: "three", D: "4" });
  });
});

describe("validateConfig", () => {
  it("accepts a complete env and defaults credits to off", () => {
    const c = validateConfig(valid);
    expect(c.githubOwner).toBe("owner");
    expect(c.claudeUsageCredits).toBe("off");
  });
  it("lists every missing key", () => {
    expect(() => validateConfig({})).toThrow(/GITHUB_OWNER.*SONAR_PROJECT_KEY/);
    expect(() => validateConfig({})).toThrow(ConfigError);
  });
  it("rejects a bad CLAUDE_USAGE_CREDITS", () => {
    expect(() => validateConfig({ ...valid, CLAUDE_USAGE_CREDITS: "maybe" })).toThrow(ConfigError);
  });
  it("accepts credits on", () => {
    expect(validateConfig({ ...valid, CLAUDE_USAGE_CREDITS: "on" }).claudeUsageCredits).toBe("on");
  });
});

describe("loadConfig", () => {
  it("reads a .env file, with process env taking precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    const p = join(dir, ".env");
    writeFileSync(p, Object.entries(valid).map(([k, v]) => `${k}=${v}`).join("\n"));
    const c = loadConfig(p, { SONAR_ORG: "override" });
    expect(c.sonarOrg).toBe("override");
    expect(c.githubOwner).toBe("owner");
  });
  it("works with no file when env is complete", () => {
    expect(loadConfig("/nonexistent/.env", valid).sonarProjectKey).toBe("key");
  });
});

describe("redactConfig", () => {
  it("never exposes secrets", () => {
    const out = JSON.stringify(redactConfig(validateConfig(valid)));
    expect(out).not.toContain("gh-secret-value");
    expect(out).not.toContain("sonar-secret-value");
    expect(out).toContain("owner");
  });
});
