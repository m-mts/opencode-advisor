import type { Plugin, PluginInput } from "@opencode-ai/plugin";
import type { Event, Message, Part } from "@opencode-ai/sdk";
import { HANDLED_SENTINEL, isAdvisorText, loadSettings } from "./bootstrap.ts";
import { type Host, type HostEvent, type Level, type NMessage, type NPart, type SessionKind, sessionKindOf } from "./host.ts";
import { Manager } from "./manager.ts";
import { ADVISE_DESCRIPTION } from "./prompts.ts";

type Client = PluginInput["client"];
type V1Message = { info: Message; parts: Part[] };

const isAdvisorPart = (p: Part): boolean => p.type === "text" && (p.metadata?.advisor === true || isAdvisorText(p.text));

export function normalizeV1(m: V1Message): NMessage {
  const { info } = m;
  const parts: NPart[] = [];
  for (const p of m.parts) {
    if (p.type === "text") parts.push({ type: "text", text: p.text, ignored: p.ignored === true || isAdvisorPart(p) });
    else if (p.type === "reasoning") parts.push({ type: "reasoning", text: p.text });
    else if (p.type === "tool") {
      const s = p.state;
      parts.push({
        type: "tool",
        tool: p.tool,
        input: s.input,
        ...(s.status === "completed" ? { output: s.output } : s.status === "error" ? { error: s.error } : {}),
      });
    }
  }
  const text = m.parts.filter((p) => p.type === "text");
  const advisor =
    info.role === "user" && text.length > 0 && text.every((p) => p.type === "text" && (isAdvisorPart(p) || p.ignored === true));
  if (info.role === "user") return { id: info.id, role: "user", complete: true, advisor, parts };
  return {
    id: info.id,
    role: "assistant",
    complete: Boolean(info.time.completed),
    label: info.mode,
    cost: info.cost,
    tokens: info.tokens ? info.tokens.input + info.tokens.output + info.tokens.reasoning : undefined,
    parts,
  };
}

export function v1Events(event: Event): HostEvent[] {
  switch (event.type) {
    case "session.status":
      return [{ type: "busy", sessionID: event.properties.sessionID, busy: event.properties.status.type !== "idle" }];
    case "message.updated": {
      const info = event.properties.info;
      if (info.role !== "assistant" || !info.time.completed || info.summary) return [];
      return [{ type: "turn", sessionID: info.sessionID }];
    }
    case "session.idle":
      return [{ type: "idle", sessionID: event.properties.sessionID }];
    case "session.compacted":
      return [{ type: "compacted", sessionID: event.properties.sessionID }];
    case "session.deleted":
      return [{ type: "deleted", sessionID: event.properties.info.id }];
    case "session.error": {
      const { sessionID, error } = event.properties;
      return sessionID && error?.name === "MessageAbortedError" ? [{ type: "interrupted", sessionID }] : [];
    }
    default:
      return [];
  }
}

function createHost(client: Client): Host {
  const kindCache = new Map<string, SessionKind>();
  const fail = (what: string, error: unknown): never => {
    throw new Error(`${what} failed: ${JSON.stringify(error)}`);
  };
  const log = (level: Level, message: string, extra?: Record<string, unknown>) =>
    void client.app.log({ body: { service: "opencode-advisor", level, message, extra } }).catch(() => {});

  return {
    nativeSteer: false,
    log,
    async messages(id) {
      const res = await client.session.messages({ path: { id } });
      if (res.error) fail("messages", res.error);
      return ((res.data ?? []) as V1Message[]).map(normalizeV1);
    },
    async sessionKind(id) {
      const cached = kindCache.get(id);
      if (cached) return cached;
      const res = await client.session.get({ path: { id } }).catch(() => undefined);
      const kind = sessionKindOf(res?.data);
      kindCache.set(id, kind);
      return kind;
    },
    async createChild(parentID, title) {
      const res = await client.session.create({ body: { parentID, title } });
      if (res.error || !res.data) fail("session.create", res.error);
      return res.data!.id;
    },
    async review(childID, agent, text) {
      const res = await client.session.prompt({ path: { id: childID }, body: { agent, parts: [{ type: "text", text }] } });
      const failure = res.error ?? res.data?.info?.error;
      if (failure) fail("review", failure);
    },
    async abort(id) {
      await client.session.abort({ path: { id } });
    },
    async remove(id) {
      await client.session.delete({ path: { id } });
    },
    async send(id, text, mode) {
      if (mode === "steer") throw new Error("steer is not supported by OpenCode 1.x hooks");
      const res = await client.session.prompt({
        path: { id },
        body: { noReply: mode === "card", parts: [{ type: "text", text, metadata: { advisor: true } }] },
      });
      if (res.error) fail("send", res.error);
    },
    toast(message) {
      void client.tui.showToast({ body: { message, variant: "warning" } }).catch(() => {});
    },
    async reply(id, text) {
      await client.session.prompt({ path: { id }, body: { noReply: true, parts: [{ type: "text", text, ignored: true }] } });
    },
  };
}

export const server: Plugin = async (input, rawOptions) => {
  // Lazy so hosts without @opencode-ai/plugin (OpenCode 2) never load it.
  const { tool } = await import("@opencode-ai/plugin");
  const { options, specs, warnings } = loadSettings(input.directory, input.worktree, rawOptions);
  const host = createHost(input.client);
  const manager = new Manager(host, options, specs, input.directory);
  for (const w of warnings) host.log("warn", w);

  // Hooks must never break the primary session.
  const safe =
    <A extends unknown[]>(name: string, fn: (...a: A) => unknown | Promise<unknown>) =>
    async (...a: A): Promise<void> => {
      try {
        await fn(...a);
      } catch (e) {
        host.log("error", `${name} failed`, { error: String(e) });
      }
    };

  let partSeq = 0;

  return {
    config: async (config) => {
      config.agent ??= {};
      for (const s of specs.filter((s) => s.enabled)) {
        config.agent[s.agent] = {
          mode: "subagent",
          hidden: true,
          description: "Internal reviewer. Do not invoke.",
          prompt: s.systemPrompt,
          ...(s.model ? { model: s.model } : {}),
          tools: { "*": false, ...Object.fromEntries(s.tools.map((t) => [t, true])), advise: true },
          // Hidden sessions cannot answer permission prompts, so nothing may ask.
          permission: { edit: "deny", bash: "deny", task: "deny", external_directory: "deny", doom_loop: "deny", webfetch: "allow" },
        } as never;
      }
      // `hidden` only removes advisors from @-completion; this keeps primaries from launching them.
      const perm = (config.permission ??= {}) as Record<string, unknown>;
      const task = perm.task;
      perm.task = { ...(typeof task === "string" ? { "*": task } : (task as object | undefined)), "advisor-*": "deny" };
      config.command ??= {};
      config.command.advisor = { description: "Advisor control: on | off | status | dump | version", template: "$ARGUMENTS" };
    },

    tool: {
      advise: tool({
        description: ADVISE_DESCRIPTION,
        args: {
          note: tool.schema.string().min(1).max(2000).describe("One short, actionable note"),
          severity: tool.schema.enum(["nit", "concern", "blocker"]).optional(),
        },
        execute: async (args, ctx) => manager.advise(ctx.sessionID, args.note, args.severity),
      }),
    },

    event: ({ event }) =>
      safe("event", async () => {
        for (const e of v1Events(event)) await manager.onEvent(e);
      })(),

    "chat.message": safe("chat.message", (i: { sessionID: string }, o: { parts: Part[] }) => {
      if (o.parts.some(isAdvisorPart) || manager.isAdvisorSession(i.sessionID)) return;
      return manager.onEvent({ type: "user-prompt", sessionID: i.sessionID });
    }),

    "chat.params": safe("chat.params", (i: { sessionID: string }) => manager.waitBacklog(i.sessionID)),

    "tool.execute.after": safe("tool.execute.after", (i: { sessionID: string }, o: { output: string }) => {
      const steer = manager.takeSteers(i.sessionID);
      if (steer) o.output += `\n\n${steer}`;
    }),

    "experimental.chat.messages.transform": safe(
      "messages.transform",
      (_: unknown, o: { messages: { info: { id: string; sessionID: string; role: string }; parts: Part[] }[] }) => {
        const sessionID = o.messages[0]?.info.sessionID;
        const text = sessionID ? manager.takeAsides(sessionID) : undefined;
        const lastUser = [...o.messages].reverse().find((m) => m.info.role === "user");
        if (!text || !sessionID || !lastUser) return;
        lastUser.parts.push({
          id: `prt_advisor_${++partSeq}`,
          sessionID,
          messageID: lastUser.info.id,
          type: "text",
          text,
          synthetic: true,
          metadata: { advisor: true },
        });
      },
    ),

    "command.execute.before": async (i) => {
      if (i.command !== "advisor") return;
      let reply: string;
      try {
        reply = await manager.command(i.sessionID, i.arguments);
      } catch (e) {
        reply = `Advisor command failed: ${String(e)}`;
      }
      await host.reply(i.sessionID, reply);
      // Aborts the command so the template is never sent to the model.
      throw new Error(HANDLED_SENTINEL);
    },
  };
};
