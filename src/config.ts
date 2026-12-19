import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The project root, from this file's location (src/ or dist/), never from process.cwd(). */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Resolves a state path to an absolute one, anchored at the project root. */
export function resolveStateDir(p = "runs/state", root = PROJECT_ROOT): string {
  return resolve(root, p);
}

export interface Config {
  githubOwner: string;
  githubToken: string;
  sonarToken: string;
  sonarOrg: string;
  sonarProjectKey: string;
  claudeUsageCredits: "on" | "off";
}

export class ConfigError extends Error {}

const REQUIRED = [
  "GITHUB_OWNER",
  "GITHUB_TOKEN",
  "SONAR_TOKEN",
  "SONAR_ORG",
  "SONAR_PROJECT_KEY",
] as const;

const SECRET_KEYS = new Set(["githubToken", "sonarToken"]);

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      (value.startsWith('"') || value.startsWith("'")) &&
      value.endsWith(value[0] ?? "")
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function validateConfig(env: Record<string, string | undefined>): Config {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new ConfigError(`Missing required config: ${missing.join(", ")}`);
  }
  const credits = env["CLAUDE_USAGE_CREDITS"] ?? "off";
  if (credits !== "on" && credits !== "off") {
    throw new ConfigError("CLAUDE_USAGE_CREDITS must be 'on' or 'off'");
  }
  return {
    githubOwner: env["GITHUB_OWNER"] ?? "",
    githubToken: env["GITHUB_TOKEN"] ?? "",
    sonarToken: env["SONAR_TOKEN"] ?? "",
    sonarOrg: env["SONAR_ORG"] ?? "",
    sonarProjectKey: env["SONAR_PROJECT_KEY"] ?? "",
    claudeUsageCredits: credits,
  };
}

export function loadConfig(
  envPath = ".env",
  processEnv: Record<string, string | undefined> = process.env,
): Config {
  const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  return validateConfig({ ...fileEnv, ...processEnv });
}

/** Safe-to-log view: secrets are replaced, never emitted. */
export function redactConfig(config: Config): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(config)) {
    out[k] = SECRET_KEYS.has(k) ? "***" : String(v);
  }
  return out;
}
