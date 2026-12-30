import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisorRules, describeAdvice, describeReply, normalizeV2, setup, v2Events } from "../src/v2.ts";
import { buildRoster, resolveOptions } from "../src/config.ts";

describe("normalizeV2", () => {
  test("user and synthetic messages", () => {
    expect(normalizeV2({ id: "1", type: "user", text: "hi" })).toMatchObject({ role: "user", parts: [{ text: "hi" }] });
    expect(normalizeV2({ id: "2", type: "synthetic", text: "x", metadata: { advisor: true } }).advisor).toBe(true);
    expect(normalizeV2({ id: "3", type: "synthetic", text: "Advisor feedback on your last response. y" }).advisor).toBe(true);
    expect(normalizeV2({ id: "4", type: "synthetic", text: "other plugin note" }).advisor).toBe(false);
  });

  test("assistant messages carry text, reasoning and tool results", () => {
    const m = normalizeV2({
      id: "a",
      type: "assistant",
      agent: "build",
      time: { completed: 5 },
      cost: 0.5,
      tokens: { input: 1, output: 2, reasoning: 3 },
      content: [
        { type: "reasoning", text: "hm" },
        { type: "text", text: "answer" },
        { type: "tool", name: "read", state: { status: "completed", input: { p: 1 }, content: [{ type: "text", text: "file body" }] } },
        { type: "tool", name: "edit", state: { status: "error", input: {}, error: { message: "denied" } } },
        { type: "tool", name: "grep", state: { status: "running", input: {} } },
      ],
    });
    expect(m).toMatchObject({ role: "assistant", complete: true, label: "build", cost: 0.5, tokens: 6 });
    expect(m.parts.map((p) => [p.type, p.text ?? p.tool, p.output ?? p.error])).toEqual([
      ["reasoning", "hm", undefined],
      ["text", "answer", undefined],
      ["tool", "read", "file body"],
      ["tool", "edit", "denied"],
      ["tool", "grep", undefined],
    ]);
    expect(normalizeV2({ id: "b", type: "assistant", content: [] }).complete).toBe(false);
  });

  test("compaction summaries become user context; markers are ignored", () => {
    expect(normalizeV2({ id: "c", type: "compaction", status: "completed", summary: "S" }).parts[0]!.text).toBe("[context summary] S");
    expect(normalizeV2({ id: "i", type: "idle" }).role).toBe("other");
  });
});

describe("v2Events", () => {
  test("maps execution, step, compaction and deletion events", () => {
    const d = { sessionID: "s" };
    expect(v2Events({ type: "session.execution.started", data: d })).toEqual([{ type: "busy", sessionID: "s", busy: true }]);
    expect(v2Events({ type: "session.execution.succeeded", data: d })).toEqual([{ type: "idle", sessionID: "s" }]);
    expect(v2Events({ type: "session.execution.failed", data: d })).toEqual([{ type: "idle", sessionID: "s" }]);
    expect(v2Events({ type: "session.execution.interrupted", data: d }).map((e) => e.type)).toEqual(["interrupted", "idle"]);
    expect(v2Events({ type: "session.step.ended", data: d })).toEqual([{ type: "turn", sessionID: "s" }]);
    expect(v2Events({ type: "session.compaction.ended", data: d })).toEqual([{ type: "compacted", sessionID: "s" }]);
    expect(v2Events({ type: "session.deleted", data: d })).toEqual([{ type: "deleted", sessionID: "s" }]);
    expect(v2Events({ type: "session.text.delta", data: d })).toEqual([]);
    expect(v2Events({ type: "model.updated", data: {} })).toEqual([]);
  });
});

describe("TUI descriptions", () => {
  test("advice descriptions carry severity and note text", () => {
    const text = 'Advisor feedback on your last response. Weigh it:\n<advisory advisor="A" severity="concern" guidance="g">\nTests were &lt;never&gt; run\n</advisory>\n<advisory advisor="A" severity="nit" guidance="g">\nRename x\n</advisory>';
    expect(describeAdvice(text)).toBe("Advisor A (concern): Tests were <never> run\nAdvisor A (nit): Rename x");
    expect(describeAdvice("no advisory here")).toBe("Advisor note");
  });

  test("reply descriptions flatten lines and are length-capped", () => {
    expect(describeReply("- Advisor: idle, reviews 1\n- Other: idle")).toBe("Advisor: idle, reviews 1 | Other: idle");
    expect(describeReply("Advisor off for this session.")).toBe("Advisor off for this session.");
    expect(describeReply("Usage: /advisor [on|off|status|dump]")).toBe("Advisor: Usage: /advisor [on|off|status|dump]");
    expect(describeReply("opencode-advisor 1.2.3")).toBe("Advisor: opencode-advisor 1.2.3");
    expect(describeReply("x".repeat(5000)).length).toBe(1500);
  });
});

describe("advisorRules", () => {
  test("denies everything by default, then allows only read-only tools and advise", () => {
    const [spec] = buildRoster(resolveOptions({}), { md: [], yml: [] }).specs;
    const rules = advisorRules(spec!);
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    const last = (action: string, resource: string) => [...rules].reverse().find((r) => r.action === action && (r.resource === resource || r.resource === "*"))?.effect;
    expect(last("read", "src/a.ts")).toBe("allow");
    expect(rules.find((r) => r.action === "advise")?.effect).toBe("allow");
    expect(rules.some((r) => ["edit", "write", "shell", "subagent"].includes(r.action) && r.effect === "allow")).toBe(false);
    // .env stays denied; the example file is readable.
    expect(rules.findIndex((r) => r.resource === "*.env" && r.effect === "deny")).toBeGreaterThan(rules.findIndex((r) => r.action === "read" && r.resource === "*"));
  });
});

/** Minimal OpenCode 2 plugin context with an event queue the test can push into. */
function fakeCtx(directory: string) {
  const queue: any[] = [];
  let wake: (() => void) | undefined;
  const push = (type: string, data: any) => {
    queue.push({ type, data });
    wake?.();
  };
  const calls: { fn: string; args: any }[] = [];
  const reg: Record<string, any> = {};
  const agents = new Map<string, any>([["build", { id: "build", mode: "primary", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] }]]);
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const ctx: any = {
    location: { directory, project: { directory } },
    options: {},
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        while (!signal.aborted) {
          if (queue.length) yield queue.shift();
          else await new Promise<void>((r) => ((wake = r), setTimeout(r, 10)));
        }
      },
    },
    tool: { transform: async (cb: any) => cb({ add: (t: any) => tools.set(t.name, t) }) },
    agent: {
      transform: async (cb: any) =>
        cb({
          list: () => [...agents.values()],
          update: (id: string, fn: any) => {
            const a = agents.get(id) ?? { id, name: id, mode: "primary", hidden: false, permissions: [] };
            fn(a);
            agents.set(id, a);
          },
        }),
    },
    command: { transform: async (cb: any) => cb({ add: (c: any) => commands.set(c.name, c) }) },
    session: {
      hook: async (name: string, cb: any) => void (reg[name] = cb),
      get: async ({ sessionID }: any) => ({ id: sessionID }),
      context: async ({ sessionID }: any) =>
        sessionID === "P"
          ? (ctx.messages ?? [
              { id: "m1", type: "user", text: "add feature" },
              { id: "m2", type: "assistant", agent: "build", time: { completed: 2 }, content: [{ type: "text", text: "done, all tests pass" }] },
            ])
          : [],
      create: async (args: any) => {
        calls.push({ fn: "create", args });
        return { id: `C${calls.filter((c) => c.fn === "create").length}` };
      },
      prompt: async (args: any) => {
        calls.push({ fn: "prompt", args });
        if (args.sessionID !== "P") {
          // The advisor model calls `advise`, then its run ends.
          setTimeout(async () => {
            await tools.get("advise").execute({ note: "Tests were never run", severity: ctx.severity ?? "concern" }, { sessionID: args.sessionID });
            push("session.execution.succeeded", { sessionID: args.sessionID });
          }, 5);
        }
        return {};
      },
      synthetic: async (args: any) => void calls.push({ fn: "synthetic", args }),
      interrupt: async (args: any) => void calls.push({ fn: "interrupt", args }),
      remove: async (args: any) => void calls.push({ fn: "remove", args }),
    },
  };
  return { ctx, push, calls, reg, agents, tools, commands };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

describe("v2 setup()", () => {
  test("registers a hidden read-only advisor agent, the advise tool and the command", async () => {
    const f = fakeCtx(mkdtempSync(join(tmpdir(), "adv-v2-")));
    const dispose = await setup(f.ctx);
    const agent = f.agents.get("advisor-advisor");
    expect(agent).toMatchObject({ mode: "subagent", hidden: true });
    expect(agent.system).toContain("You are an advisor");
    expect(agent.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(f.agents.get("build").permissions).toContainEqual({ action: "subagent", resource: "advisor-*", effect: "deny" });
    const advise = f.tools.get("advise");
    expect(advise.options).toEqual({ codemode: false });
    expect(advise.input.required).toEqual(["note"]);
    expect(f.commands.has("advisor")).toBe(true);
    expect(await advise.execute({ note: "x" }, { sessionID: "other" })).toEqual({ content: [{ type: "text", text: "advise is only available to advisor sessions." }] });
    await dispose?.();
  });

  test("transform callbacks never throw into the host", async () => {
    const f = fakeCtx(mkdtempSync(join(tmpdir(), "adv-v2-")));
    f.ctx.agent.transform = async (cb: any) => cb({ list: () => { throw new Error("boom"); }, update: () => {} });
    await expect(setup(f.ctx)).resolves.toBeDefined();
  });

  test("a finished run is reviewed by the advisor and a concern wakes the primary", async () => {
    const f = fakeCtx(mkdtempSync(join(tmpdir(), "adv-v2-")));
    const dispose = await setup(f.ctx);
    f.push("session.execution.started", { sessionID: "P" });
    f.push("session.execution.succeeded", { sessionID: "P" });
    await until(() => f.calls.some((c) => c.fn === "synthetic"));
    expect(f.calls.find((c) => c.fn === "create")?.args).toMatchObject({ parentID: "P", agent: "advisor-advisor" });
    const review = f.calls.find((c) => c.fn === "prompt" && c.args.sessionID === "C1")!;
    expect(review.args.text).toContain("done, all tests pass");
    const wake = f.calls.find((c) => c.fn === "synthetic")!;
    expect(wake.args).toMatchObject({ sessionID: "P", delivery: "steer", resume: true, metadata: { advisor: true } });
    expect(wake.args.text).toContain("Tests were never run");
    await dispose?.();
  });

  test("a nit is queued without resuming the primary", async () => {
    const f = fakeCtx(mkdtempSync(join(tmpdir(), "adv-v2-")));
    f.ctx.severity = "nit";
    const dispose = await setup(f.ctx);
    f.push("session.execution.succeeded", { sessionID: "P" });
    await until(() => f.calls.some((c) => c.fn === "synthetic"));
    expect(f.calls.find((c) => c.fn === "synthetic")!.args).toMatchObject({ delivery: "queue", resume: false });
    await dispose?.();
  });

  test("/advisor off stops reviews and removes the advisor session", async () => {
    const f = fakeCtx(mkdtempSync(join(tmpdir(), "adv-v2-")));
    const dispose = await setup(f.ctx);
    f.push("session.execution.succeeded", { sessionID: "P" });
    await until(() => f.calls.some((c) => c.fn === "synthetic"));
    await f.commands.get("advisor").execute({ sessionID: "P", prompt: { text: "off" } });
    expect(f.calls.some((c) => c.fn === "remove" && c.args.sessionID === "C1")).toBe(true);
    const reply = f.calls.filter((c) => c.fn === "synthetic").at(-1)!;
    expect(reply.args).toMatchObject({ text: "Advisor off for this session.", resume: false });
    const before = f.calls.filter((c) => c.fn === "prompt").length;
    f.push("session.execution.succeeded", { sessionID: "P" });
    await new Promise((r) => setTimeout(r, 150));
    expect(f.calls.filter((c) => c.fn === "prompt").length).toBe(before);
    await dispose?.();
  });
});

describe("agents filter", () => {
  const turn = (n: number, agent: string, text: string) => [
    { id: `u${n}`, type: "user", text: `ask ${n}` },
    { id: `a${n}`, type: "assistant", agent, time: { completed: 2 }, content: [{ type: "text", text }] },
  ];
  const project = () => {
    const dir = mkdtempSync(join(tmpdir(), "adv-agents-"));
    writeFileSync(
      join(dir, "WATCHDOG.yml"),
      "advisors:\n  - name: Plan reviewer\n    agents: [Plan]\n  - name: Build reviewer\n    agents: [build]\n",
    );
    return dir;
  };

  test("only the advisor matching the agent that did the work reviews it", async () => {
    const f = fakeCtx(project());
    const dispose = await setup(f.ctx);
    f.ctx.messages = turn(1, "build", "BUILD-TEXT");
    f.push("session.execution.succeeded", { sessionID: "P" });
    await until(() => f.calls.some((c) => c.fn === "create"));
    await new Promise((r) => setTimeout(r, 100));
    const creates = f.calls.filter((c) => c.fn === "create");
    expect(creates.map((c) => c.args.agent)).toEqual(["advisor-build-reviewer"]);
    expect(f.calls.find((c) => c.fn === "prompt")!.args.text).toContain("BUILD-TEXT");
    await dispose?.();
  });

  test("after switching agents, the new advisor still sees the earlier agent's work as context", async () => {
    const f = fakeCtx(project());
    f.ctx.severity = "nit";
    const dispose = await setup(f.ctx);
    f.ctx.messages = turn(1, "plan", "PLAN-TEXT");
    f.push("session.execution.succeeded", { sessionID: "P" });
    await until(() => f.calls.some((c) => c.fn === "prompt"));
    expect(f.calls.find((c) => c.fn === "create")!.args.agent).toBe("advisor-plan-reviewer");

    f.ctx.messages = [...turn(1, "plan", "PLAN-TEXT"), ...turn(2, "build", "BUILD-TEXT")];
    f.push("session.execution.succeeded", { sessionID: "P" });
    await until(() => f.calls.filter((c) => c.fn === "create").length === 2);
    await until(() => f.calls.filter((c) => c.fn === "prompt").length === 2);
    const second = f.calls.filter((c) => c.fn === "prompt")[1]!;
    expect(f.calls.filter((c) => c.fn === "create")[1]!.args.agent).toBe("advisor-build-reviewer");
    expect(second.args.text).toContain("PLAN-TEXT");
    expect(second.args.text).toContain("BUILD-TEXT");
    await dispose?.();
  });
});
