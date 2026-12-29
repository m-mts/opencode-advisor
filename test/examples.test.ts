import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRoster, DEFAULT_OPTIONS, resolveOptions } from "../src/config.ts";

const dir = join(import.meta.dir, "../config-examples");

describe("shipped examples", () => {
  test("WATCHDOG.yml parses without warnings", () => {
    const text = readFileSync(join(dir, "WATCHDOG.yml"), "utf8");
    const { specs, warnings } = buildRoster(resolveOptions({}), { md: [], yml: [{ file: "WATCHDOG.yml", text }] });
    expect(warnings).toEqual([]);
    expect(specs.map((s) => [s.name, s.agents, s.enabled])).toEqual([
      ["Guard", undefined, true],
      ["Plan reviewer", ["plan"], true],
      ["Build reviewer", ["build"], true],
      ["Security", undefined, false],
    ]);
    expect(specs[0]).toMatchObject({ reviewMode: "turn", scope: "all" });
    expect(specs[3]!.tools).toEqual(["read", "grep", "glob"]);
  });

  test("advisor.json lists valid options and keeps the documented defaults", () => {
    const raw = JSON.parse(readFileSync(join(dir, "advisor.json"), "utf8"));
    const options = resolveOptions(raw);
    expect(options).toMatchObject({ ...DEFAULT_OPTIONS, model: raw.model });
    for (const key of Object.keys(raw)) expect(key in DEFAULT_OPTIONS || key === "model").toBe(true);
  });
});
