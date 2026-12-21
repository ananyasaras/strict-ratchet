import { spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Extra environment on top of the inherited one. */
  env?: Record<string, string>;
  /** Start in a separate process group, for workers that must be reaped together. */
  detached?: boolean;
  /** Called as soon as the child has a PID. */
  onSpawn?: (pid: number) => void;
}

/** The one place a subprocess starts. Deterministic code calls git, gh and tirion only through this. */
export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** Never throws: a failed spawn is reported as a non-zero code. */
export const realExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      detached: opts.detached,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let spawnError: Error | undefined;
    let callbackError: Error | undefined;
    let timedOut = false;
    let tooLarge = false;
    const killChild = () => {
      if (opts.detached && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // The child may have exited between the check and signal.
        }
      } else {
        child.kill("SIGTERM");
      }
    };
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      killChild();
    }, opts.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length + stderr.length > 64 * 1024 * 1024 && !tooLarge) {
        tooLarge = true;
        killChild();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stdout.length + stderr.length > 64 * 1024 * 1024 && !tooLarge) {
        tooLarge = true;
        killChild();
      }
    });
    child.once("error", (error) => { spawnError = error; });
    child.once("spawn", () => {
      try {
        if (child.pid !== undefined) opts.onSpawn?.(child.pid);
      } catch (error) {
        callbackError = error instanceof Error ? error : new Error(String(error));
        killChild();
      }
    });
    child.once("close", (exitCode) => {
      if (timer !== undefined) clearTimeout(timer);
      const failure = callbackError ?? spawnError;
      const code = timedOut || tooLarge || failure ? 1 : exitCode ?? 1;
      if (timedOut) stderr = `command timed out after ${opts.timeoutMs}ms${stderr ? `\\n${stderr}` : ""}`;
      if (tooLarge) stderr = `stdout/stderr exceeded 64 MiB${stderr ? `\\n${stderr}` : ""}`;
      if (failure) stderr = `${failure.message}${stderr ? `\\n${stderr}` : ""}`;
      resolve({ code, stdout, stderr });
    });
  });
