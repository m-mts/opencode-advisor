import { describe, expect, test } from "bun:test";
import type { NMessage } from "../src/host.ts";
import { redact, renderDelta, selectDelta } from "../src/transcript.ts";

const user = (id: string, text: string, extra: Partial<NMessage> = {}, ignored = false): NMessage => ({
  id,
  role: "user",
  complete: true,
  parts: [{ type: "text", text, ignored }],
  ...extra,
});

const assistant = (id: string, parts: NMessage["parts"], complete = true): NMessage => ({
  id,
  role: "assistant",
  complete,
  label: "build",
  parts,
});

const opts = { includeReasoning: true, maxChars: 10_000 };

describe("selectDelta", () => {
  test("slices after the cursor and excludes the in-progress assistant message", () => {
    const msgs = [user("1", "hi"), assistant("2", [{ type: "text", text: "a" }]), user("3", "more"), assistant("4", [], false)];
    expect(selectDelta(msgs, "2").delta.map((m) => m.id)).toEqual(["3"]);
    expect(selectDelta(msgs, "2").lastID).toBe("3");
  });

  test("unknown cursor replays from the start", () => {
    const msgs = [user("1", "hi"), assistant("2", [{ type: "text", text: "a" }])];
    expect(selectDelta(msgs, "gone").delta).toHaveLength(2);
  });
});

describe("renderDelta", () => {
  test("renders text, thinking and tool calls; honours includeReasoning", () => {
    const msgs = [
      user("1", "fix it"),
      assistant("2", [
        { type: "reasoning", text: "hmm" },
        { type: "tool", tool: "bash", input: { cmd: "ls" }, output: "a.txt" },
      ]),
    ];
    const out = renderDelta(msgs, opts);
    expect(out).toContain("## user\nfix it");
    expect(out).toContain("_thinking:_ hmm");
    expect(out).toContain('[tool bash] {"cmd":"ls"}');
    expect(out).toContain("=> a.txt");
    expect(renderDelta(msgs, { ...opts, includeReasoning: false })).not.toContain("thinking");
  });

  test("shows tool errors and unfinished calls", () => {
    const out = renderDelta([assistant("1", [{ type: "tool", tool: "x", input: {}, error: "boom" }, { type: "tool", tool: "y", input: {} }])], opts);
    expect(out).toContain("ERROR: boom");
    expect(out).toContain("(not finished)");
  });

  test("skips advisor-injected messages and strips advisories from tool output", () => {
    const injected = user("1", "Advisor feedback on your last response. x", { advisor: true });
    const tool = assistant("2", [{ type: "tool", tool: "read", input: {}, output: 'ok\n<advisory advisor="A" severity="blocker">hi</advisory>' }]);
    const out = renderDelta([injected, tool], opts);
    expect(out).not.toContain("Advisor feedback");
    expect(out).not.toContain("<advisory");
    expect(out).toContain("=> ok");
  });

  test("ignored text and other-role messages are skipped", () => {
    expect(renderDelta([user("1", "Advisor on", {}, true)], opts)).toBe("");
    expect(renderDelta([{ id: "x", role: "other", complete: true, parts: [] }], opts)).toBe("");
  });

  test("keeps newest messages within the budget", () => {
    const msgs = [user("1", "a".repeat(100)), user("2", "b".repeat(100)), user("3", "c".repeat(100))];
    const out = renderDelta(msgs, { ...opts, maxChars: 250 });
    expect(out).toContain("[... 1 earlier message(s) omitted]");
    expect(out).toContain("ccc");
    expect(out).not.toContain("aaa");
  });
});

describe("redact", () => {
  test("masks common secrets", () => {
    const out = redact("key sk-abcdefghijklmnop1234 tok ghp_abcdefghijklmnopqrstuvwx API_KEY=supersecretvalue Bearer abcdefghijklmnopqrstuv");
    expect(out).not.toMatch(/sk-abcdef|ghp_abc|supersecret|Bearer abcdef/);
    expect(out).toContain("API_KEY=[REDACTED]");
  });
});
