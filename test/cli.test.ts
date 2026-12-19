import { describe, expect, it } from "vitest";
import { COMMANDS, main } from "../src/cli.js";

describe("cli", () => {
  it.each(COMMANDS)("%s is a stub that exits 0", (cmd) => {
    const lines: string[] = [];
    expect(main([cmd], (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual([`${cmd}: not implemented`]);
  });
  it("prints usage and exits 2 on unknown command", () => {
    const lines: string[] = [];
    expect(main(["nope"], (l) => lines.push(l))).toBe(2);
    expect(lines[0]).toContain("Usage");
  });
  it("prints usage and exits 0 with no command", () => {
    expect(main([], () => undefined)).toBe(0);
  });
});
