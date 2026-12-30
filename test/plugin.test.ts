import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import module from "../src/index.ts";

const flush = () => new Promise((r) => setTimeout(r, 20));

const msgs = [
  { info: { id: "m1", sessionID: "P", role: "user", time: { created: 1 } }, parts: [{ id: "a", type: "text", text: "add feature" }] },
  { info: { id: "m2", sessionID: "P", role: "assistant", mode: "build", time: { created: 1, completed: 2 } }, parts: [{ id: "b", type: "text", text: "done, all tests pass" }] },
];

async function boot(adviceSeverity: string) {
  const prompts: { id: string; body: any }[] = [];
  const created: any[] = [];
  let plugin: any;
  const client: any = {
    app: { log: async () => ({}) },
    tui: { showToast: async () => ({}) },
    session: {
      get: async () => ({ data: {} }),
      messages: async ({ path }: any) => ({ data: path.id === "P" ? msgs : [] }),
      create: async ({ body }: any) => (created.push(body), { data: { id: "C1" } }),
      abort: async () => ({}),
      delete: async () => ({}),
      prompt: async ({ path, body }: any) => {
        prompts.push({ id: path.id, body });
        if (path.id === "C1") await plugin.tool.advise.execute({ note: "Tests were never run", severity: adviceSeverity }, { sessionID: "C1" });
        return { data: { info: {} } };
      },
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "adv-plugin-"));
  plugin = await module.server({ client, directory: dir, worktree: dir } as any, {});
  return { plugin, prompts, created };
}

describe("plugin wiring", () => {
  test("config registers hidden read-only advisor agent and denies task for it", async () => {
    const { plugin } = await boot("nit");
    const config: any = {};
    await plugin.config(config);
    const agent = config.agent["advisor-advisor"];
    expect(agent).toMatchObject({ mode: "subagent", hidden: true });
    expect(agent.tools).toMatchObject({ "*": false, read: true, advise: true });
    expect(agent.tools.bash).toBeUndefined();
    expect(config.permission.task["advisor-*"]).toBe("deny");
    expect(config.command.advisor).toBeDefined();
  });

  test("advise is rejected outside advisor sessions", async () => {
    const { plugin } = await boot("nit");
    expect(await plugin.tool.advise.execute({ note: "x y z" }, { sessionID: "other" })).toContain("only available");
  });

  test("idle review produces a continuation for a concern", async () => {
    const { plugin, prompts, created } = await boot("concern");
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    expect(created[0]).toMatchObject({ parentID: "P" });
    const review = prompts.find((p) => p.id === "C1")!;
    expect(review.body.agent).toBe("advisor-advisor");
    expect(review.body.parts[0].text).toContain("done, all tests pass");
    const cont = prompts.find((p) => p.id === "P")!;
    expect(cont.body.noReply).toBe(false);
    expect(cont.body.parts[0].text).toContain("Tests were never run");
  });

  test("a nit becomes a non-waking card", async () => {
    const { plugin, prompts } = await boot("nit");
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    expect(prompts.find((p) => p.id === "P")!.body.noReply).toBe(true);
  });

  test("advisor sessions are never reviewed", async () => {
    const { plugin, prompts } = await boot("concern");
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    const before = prompts.length;
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "C1" } } });
    await flush();
    expect(prompts.length).toBe(before);
  });

  test.each(["main", "subagent", "all"])("scope %s: torn-down and leftover advisor sessions are never reviewed", async (scope) => {
    const dir = mkdtempSync(join(tmpdir(), "adv-recursion-"));
    mkdirSync(join(dir, ".opencode"));
    writeFileSync(join(dir, ".opencode/advisor.json"), JSON.stringify({ scope }));
    const created: string[] = [];
    let plugin: any;
    const idle = (sessionID: string) => plugin.event({ event: { type: "session.idle", properties: { sessionID } } });
    const client: any = {
      app: { log: async () => ({}) },
      tui: { showToast: async () => ({}) },
      session: {
        // "OLD" stands for an advisor session left over from an earlier run.
        get: async ({ path }: any) => ({
          data: path.id === "OLD" ? { parentID: "P", title: "[advisor] Advisor" } : path.id === "SUB" ? { parentID: "P", title: "explore" } : {},
        }),
        messages: async () => ({ data: msgs }),
        create: async ({ body }: any) => (created.push(body.parentID), { data: { id: "C1" } }),
        // OpenCode 1.x publishes session.idle on abort, even for a session that is not running.
        abort: async ({ path }: any) => (await idle(path.id), {}),
        delete: async () => ({}),
        prompt: async () => ({ data: { info: {} } }),
      },
    };
    plugin = await module.server({ client, directory: dir, worktree: dir } as any, {});
    // Real work: the main agent "P" and its subagent "SUB".
    const real = scope === "main" ? ["P"] : scope === "subagent" ? ["SUB"] : ["P", "SUB"];
    await idle("P");
    await idle("SUB");
    await flush();
    await plugin.event({ event: { type: "session.compacted", properties: { sessionID: "P" } } });
    await idle("C1");
    await idle("OLD");
    await flush();
    expect(created).toEqual(real);
  });

  test("/advisor version and status report the package version", async () => {
    const { plugin, prompts } = await boot("nit");
    const run = async (args: string) => {
      await plugin["command.execute.before"]({ command: "advisor", sessionID: "P", arguments: args }, { parts: [] }).catch(() => {});
      return prompts.at(-1)!.body.parts[0].text as string;
    };
    expect(await run("version")).toBe(`opencode-advisor ${pkg.version}`);
    expect((await run("status")).split("\n")[0]).toBe(`opencode-advisor ${pkg.version}`);
  });

  test("advisor-started continuation does not schedule another review", async () => {
    const { plugin, prompts } = await boot("concern");
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    const reviews = () => prompts.filter((p) => p.id === "C1").length;
    expect(reviews()).toBe(1);
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    expect(reviews()).toBe(1);
  });

  test("/advisor off stops reviews; command replies via ignored message", async () => {
    const { plugin, prompts } = await boot("nit");
    const run = (args: string) => plugin["command.execute.before"]({ command: "advisor", sessionID: "P", arguments: args }, { parts: [] });
    await expect(run("off")).rejects.toThrow("__ADVISOR_COMMAND_HANDLED__");
    expect(prompts.at(-1)!.body.parts[0]).toMatchObject({ ignored: true });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    expect(prompts.filter((p) => p.id === "C1")).toHaveLength(0);
  });

  test("blocker raised during a busy run steers via the next tool result", async () => {
    const { plugin } = await boot("blocker");
    await plugin.event({ event: { type: "session.status", properties: { sessionID: "P", status: { type: "busy" } } } });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } }); // starts a review while "idle"
    await flush();
    // Re-enter busy, then offer a fresh blocker directly through the advise tool.
    await plugin.event({ event: { type: "session.status", properties: { sessionID: "P", status: { type: "busy" } } } });
    await plugin.tool.advise.execute({ note: "Different blocking problem", severity: "blocker" }, { sessionID: "C1" });
    const out = { output: "ls result" };
    await plugin["tool.execute.after"]({ sessionID: "P" }, out);
    expect(out.output).toContain('severity="blocker"');
    expect(out.output).toContain("Different blocking problem");
  });

  test("non-blocking notes are injected into the next LLM call", async () => {
    const { plugin } = await boot("nit");
    await plugin.event({ event: { type: "session.status", properties: { sessionID: "P", status: { type: "busy" } } } });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "P" } } });
    await flush();
    await plugin.event({ event: { type: "session.status", properties: { sessionID: "P", status: { type: "busy" } } } });
    await plugin.tool.advise.execute({ note: "Rename this helper", severity: "nit" }, { sessionID: "C1" });
    const messages: any[] = [{ info: { id: "u1", sessionID: "P", role: "user" }, parts: [] }];
    await plugin["experimental.chat.messages.transform"]({}, { messages });
    expect(messages[0].parts[0]).toMatchObject({ type: "text", synthetic: true });
    expect(messages[0].parts[0].text).toContain("Rename this helper");
  });
});
