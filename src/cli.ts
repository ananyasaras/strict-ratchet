#!/usr/bin/env node
import { pathToFileURL } from "node:url";

export const COMMANDS = ["init-fork", "harvest", "run", "night", "plug-test", "report"] as const;
export type Command = (typeof COMMANDS)[number];

function isCommand(value: string | undefined): value is Command {
  return (COMMANDS as readonly string[]).includes(value ?? "");
}

/** Returns the process exit code. All commands are stubs in M1. */
export function main(argv: string[], out: (line: string) => void = console.log): number {
  const [cmd] = argv;
  if (!isCommand(cmd)) {
    out(`Usage: strict-ratchet <${COMMANDS.join("|")}>`);
    return cmd === undefined ? 0 : 2;
  }
  out(`${cmd}: not implemented`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
