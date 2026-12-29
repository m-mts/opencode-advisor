import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRoster, resolveOptions } from "../src/config.ts";
import { discoverWatchdog, expandImports, projectDirs } from "../src/watchdog.ts";

const root = mkdtempSync(join(tmpdir(), "advisor-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("expandImports", () => {
  test("expands relative imports recursively and leaves code spans/missing files literal", () => {
    writeFileSync(join(root, "a.md"), "A uses @b.md");
    writeFileSync(join(root, "b.md"), "B body");
    const out = expandImports("see @a.md, `@a.md`, @missing.md\n```\n@a.md\n```", root);
    expect(out).toContain("A uses B body");
    expect(out).toContain("`@a.md`");
    expect(out).toContain("@missing.md");
    expect(out).toContain("```\n@a.md\n```");
  });

  test("cycles and repeated imports stay literal", () => {
    writeFileSync(join(root, "x.md"), "X @y.md");
    writeFileSync(join(root, "y.md"), "Y @x.md");
    const out = expandImports("@x.md", root);
    expect(out).toBe("X Y @x.md");
  });
});

describe("discovery", () => {
  test("projectDirs walks to the worktree root", () => {
    expect(projectDirs("/r/a/b", "/r")).toEqual(["/r", "/r/a", "/r/a/b"]);
    expect(projectDirs("/r/a", "/")).toEqual(["/r/a"]);
  });

  test("loads user, ancestor and leaf files in order", () => {
    const repo = join(root, "repo");
    const leaf = join(repo, "pkg");
    mkdirSync(join(leaf, ".opencode"), { recursive: true });
    mkdirSync(join(root, "user"));
    writeFileSync(join(root, "user", "WATCHDOG.md"), "user");
    writeFileSync(join(repo, "WATCHDOG.md"), "repo");
    writeFileSync(join(leaf, ".opencode", "WATCHDOG.md"), "leaf");
    writeFileSync(join(leaf, "WATCHDOG.yml"), "advisors: []");
    const found = discoverWatchdog(leaf, repo, join(root, "user"));
    expect(found.md).toEqual(["user", "repo", "leaf"]);
    expect(found.yml).toHaveLength(1);
  });
});

describe("options and roster", () => {
  test("defaults and validation", () => {
    const o = resolveOptions({ reviewMode: "bogus", reviewInterval: -2, syncBacklog: 3, maxNotesPerUpdate: 99 });
    expect(o).toMatchObject({ reviewMode: "agent-end", reviewInterval: 1, syncBacklog: 3, maxNotesPerUpdate: 32 });
  });

  test("no roster yields one default advisor", () => {
    const { specs, warnings } = buildRoster(resolveOptions({ model: "p/m" }), { md: ["watch X"], yml: [] });
    expect(warnings).toEqual([]);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ agent: "advisor-advisor", model: "p/m", reviewMode: "agent-end" });
    expect(specs[0]!.systemPrompt).toContain("<attention>\nwatch X\n</attention>");
  });

  test("parses roster, drops mutating tools, later file wins slug, bad entries warn", () => {
    const yml = (text: string, file = "/p/WATCHDOG.yml") => ({ file, text });
    const { specs, warnings } = buildRoster(resolveOptions({}), {
      md: [],
      yml: [
        yml("instructions: shared\nadvisors:\n  - name: Arch\n    model: a/b\n  - name: Fixer\n    tools: [read, edit, bash]\n    reviewMode: turn\n  - {}"),
        yml("advisors:\n  - name: arch\n    model: c/d\n    enabled: false", "/q/WATCHDOG.yml"),
      ],
    });
    expect(specs.map((s) => s.slug)).toEqual(["arch", "fixer"]);
    expect(specs[0]).toMatchObject({ model: "c/d", enabled: false });
    expect(specs[1]).toMatchObject({ tools: ["read"], reviewMode: "turn" });
    expect(specs[1]!.systemPrompt).toContain("shared");
    expect(warnings.some((w) => w.includes("non-read-only"))).toBe(true);
    expect(warnings.some((w) => w.includes("advisors[2]"))).toBe(true);
  });

  test("agents filter is lowercased; an invalid list warns and reviews all agents", () => {
    const yml = (text: string) => ({ file: "/p/WATCHDOG.yml", text });
    const { specs, warnings } = buildRoster(resolveOptions({}), {
      md: [],
      yml: [yml("advisors:\n  - name: A\n    agents: [Plan, BUILD]\n  - name: B\n    agents: []\n  - name: C\n    agents: nope\n  - name: D")],
    });
    expect(specs.map((s) => s.agents)).toEqual([["plan", "build"], undefined, undefined, undefined]);
    expect(warnings.filter((w) => w.includes('"agents"'))).toHaveLength(2);
  });

  test("invalid YAML is skipped with a warning", () => {
    const { specs, warnings } = buildRoster(resolveOptions({}), { md: [], yml: [{ file: "/x.yml", text: "a: [" }] });
    expect(warnings[0]).toContain("invalid YAML");
    expect(specs).toHaveLength(1);
  });
});
