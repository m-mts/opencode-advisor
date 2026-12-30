import { isAdvisorText, loadSettings, parseModel } from "./bootstrap.ts";
import { type DeliveryMode, type Host, type HostEvent, type Level, type NMessage, type NPart, type SessionKind, sessionKindOf } from "./host.ts";
import { Manager } from "./manager.ts";
import { ADVISE_DESCRIPTION, ADVISE_INPUT } from "./prompts.ts";
import type { AdvisorSpec } from "./types.ts";

// The published @opencode-ai/plugin types lag the 2.x runtime, so the context is typed structurally.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Ctx = any;
type V2Message = any;

const REVIEW_TIMEOUT_MS = 10 * 60_000;
const unwrap = <T>(r: any): T => (r && typeof r === "object" && !Array.isArray(r) && "data" in r ? r.data : r) as T;

const toolText = (content: any[] | undefined): string =>
  (content ?? []).map((c) => (c?.type === "text" ? c.text : `[${c?.type ?? "content"}]`)).join("\n");

export function normalizeV2(m: V2Message): NMessage {
  switch (m.type) {
    case "user":
      return { id: m.id, role: "user", complete: true, parts: [{ type: "text", text: m.text }] };
    case "synthetic":
      return {
        id: m.id,
        role: "user",
        complete: true,
        advisor: m.metadata?.advisor === true || isAdvisorText(m.text ?? ""),
        parts: [{ type: "text", text: m.text }],
      };
    case "compaction":
      return m.status === "completed"
        ? { id: m.id, role: "user", complete: true, parts: [{ type: "text", text: `[context summary] ${m.summary}` }] }
        : { id: m.id, role: "other", complete: true, parts: [] };
    case "assistant": {
      const parts: NPart[] = [];
      for (const c of m.content ?? []) {
        if (c.type === "text") parts.push({ type: "text", text: c.text });
        else if (c.type === "reasoning") parts.push({ type: "reasoning", text: c.text });
        else if (c.type === "tool") {
          const s = c.state ?? {};
          parts.push({
            type: "tool",
            tool: c.name,
            input: s.input,
            ...(s.status === "completed" ? { output: toolText(s.content) } : s.status === "error" ? { error: s.error?.message ?? "error" } : {}),
          });
        }
      }
      const t = m.tokens;
      return {
        id: m.id,
        role: "assistant",
        complete: Boolean(m.time?.completed),
        label: m.agent,
        cost: m.cost,
        tokens: t ? t.input + t.output + t.reasoning : undefined,
        parts,
      };
    }
    default:
      return { id: m.id, role: "other", complete: true, parts: [] };
  }
}

/** Maps a raw 2.x event to normalized host events. */
export function v2Events(ev: { type: string; data?: any }): HostEvent[] {
  const sessionID: string | undefined = ev.data?.sessionID;
  if (!sessionID) return [];
  switch (ev.type) {
    case "session.execution.started":
      return [{ type: "busy", sessionID, busy: true }];
    case "session.execution.succeeded":
    case "session.execution.failed":
      return [{ type: "idle", sessionID }];
    case "session.execution.interrupted":
      return [
        { type: "interrupted", sessionID },
        { type: "idle", sessionID },
      ];
    case "session.step.ended":
      return [{ type: "turn", sessionID }];
    case "session.compaction.ended":
      return [{ type: "compacted", sessionID }];
    case "session.deleted":
      return [{ type: "deleted", sessionID }];
    default:
      return [];
  }
}

const RUN_END = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

const MAX_DESCRIPTION = 1500;
const cut = (s: string) => (s.length > MAX_DESCRIPTION ? `${s.slice(0, MAX_DESCRIPTION - 1)}…` : s);
const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

// The TUI shows only a synthetic message's description (muted, wrapped), not its text, so the description must carry the content.
export function describeAdvice(text: string): string {
  const notes = [...text.matchAll(/<advisory advisor="([^"]*)" severity="(\w+)"[^>]*>\n([\s\S]*?)\n<\/advisory>/g)].map(
    (m) => `Advisor ${unescapeXml(m[1]!)} (${m[2]}): ${unescapeXml(m[3]!).replace(/\s+/g, " ")}`,
  );
  return cut(notes.length ? notes.join("\n") : "Advisor note");
}

export function describeReply(text: string): string {
  const body = text.split("\n").map((l) => l.replace(/^- /, "")).join(" | ");
  // Status lines and most replies already name the advisor.
  return cut(/^(- |Advisor)/.test(text) ? body : `Advisor: ${body}`);
}

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" };

/** Last matching rule wins; the base deny keeps hidden sessions from ever asking for permission. */
export function advisorRules(spec: AdvisorSpec): Rule[] {
  const rules: Rule[] = [{ action: "*", resource: "*", effect: "deny" }];
  for (const t of spec.tools.filter((t) => t !== "list")) rules.push({ action: t, resource: "*", effect: "allow" });
  if (spec.tools.includes("read")) {
    rules.push(
      { action: "read", resource: "*.env", effect: "deny" },
      { action: "read", resource: "*.env.*", effect: "deny" },
      { action: "read", resource: "*.env.example", effect: "allow" },
    );
  }
  rules.push({ action: "advise", resource: "*", effect: "allow" });
  return rules;
}

export async function setup(ctx: Ctx): Promise<(() => Promise<void>) | void> {
  const directory: string = ctx.location?.directory ?? process.cwd();
  const root: string = ctx.location?.project?.directory ?? directory;
  const { options, specs, warnings } = loadSettings(directory, root, { ...(ctx.options ?? {}) });

  const log = (level: Level, message: string, extra?: Record<string, unknown>) => {
    if (level === "error" || level === "warn") console.warn(`[opencode-advisor] ${message}`, extra ?? "");
  };

  const runWaiters = new Map<string, (outcome: string) => void>();
  const kinds = new Map<string, SessionKind>();

  const host: Host = {
    nativeSteer: true,
    log,
    async messages(sessionID) {
      const list = unwrap<V2Message[]>(await ctx.session.context({ sessionID })) ?? [];
      return list.map(normalizeV2);
    },
    async sessionKind(sessionID) {
      const cached = kinds.get(sessionID);
      if (cached) return cached;
      const kind = sessionKindOf(unwrap<any>(await ctx.session.get({ sessionID })));
      kinds.set(sessionID, kind);
      return kind;
    },
    async createChild(parentID, title, agent) {
      const info = unwrap<any>(await ctx.session.create({ parentID, title, agent }));
      return info.id as string;
    },
    async review(childID, _agent, text) {
      const outcome = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          runWaiters.delete(childID);
          reject(new Error("advisor run timed out"));
        }, REVIEW_TIMEOUT_MS);
        runWaiters.set(childID, (o) => {
          clearTimeout(timer);
          resolve(o);
        });
      });
      try {
        await ctx.session.prompt({ sessionID: childID, text });
      } catch (e) {
        runWaiters.delete(childID);
        throw e;
      }
      const result = await outcome;
      if (result !== "succeeded") throw new Error(`advisor run ${result}`);
    },
    async abort(sessionID) {
      runWaiters.delete(sessionID);
      await ctx.session.interrupt({ sessionID });
    },
    async remove(sessionID) {
      await ctx.session.remove({ sessionID });
    },
    async send(sessionID, text, mode: DeliveryMode) {
      await ctx.session.synthetic({
        sessionID,
        text,
        description: describeAdvice(text),
        metadata: { advisor: true },
        delivery: mode === "card" ? "queue" : "steer",
        resume: mode === "wake",
      });
    },
    toast() {},
    async reply(sessionID, text) {
      await ctx.session.synthetic({
        sessionID,
        text,
        description: describeReply(text),
        metadata: { advisor: true },
        delivery: "queue",
        resume: false,
      });
    },
  };

  const manager = new Manager(host, options, specs, directory);
  for (const w of warnings) log("warn", w);

  // A throwing transform disables the whole plugin, so every callback guards itself.
  const guard = <A extends unknown[]>(name: string, fn: (...a: A) => unknown) =>
    (...a: A) => {
      try {
        const r = fn(...a);
        if (r && typeof (r as Promise<unknown>).catch === "function") (r as Promise<unknown>).catch((e) => log("error", `${name} failed`, { error: String(e) }));
        return r;
      } catch (e) {
        log("error", `${name} failed`, { error: String(e) });
      }
    };

  await ctx.tool.transform(
    guard("tool.transform", (d: any) => {
      d.add({
        name: "advise",
        description: ADVISE_DESCRIPTION,
        input: ADVISE_INPUT,
        options: { codemode: false },
        execute: async (args: { note: string; severity?: string }, c: { sessionID: string }) => ({
          content: [{ type: "text", text: manager.advise(c.sessionID, args?.note, args?.severity) }],
        }),
      });
    }),
  );

  await ctx.agent.transform(
    guard("agent.transform", (d: any) => {
      const own = new Set(specs.map((s) => s.agent));
      for (const spec of specs.filter((s) => s.enabled)) {
        const model = spec.model ? parseModel(spec.model) : undefined;
        if (spec.model && !model) log("warn", `advisor "${spec.name}": model "${spec.model}" is not provider/model`);
        d.update(spec.agent, (a: any) => {
          a.name = spec.name;
          a.description = "Internal reviewer. Do not invoke.";
          a.mode = "subagent";
          a.hidden = true;
          a.system = spec.systemPrompt;
          a.permissions = advisorRules(spec);
          if (model) a.model = model;
        });
      }
      // `hidden` only removes advisors from completion; this keeps primaries from launching them.
      for (const a of d.list() as { id: string }[]) {
        if (own.has(a.id)) continue;
        d.update(a.id, (x: any) => {
          const rule = { action: "subagent", resource: "advisor-*", effect: "deny" };
          if (!x.permissions.some((p: Rule) => p.action === rule.action && p.resource === rule.resource)) x.permissions = [...x.permissions, rule];
        });
      }
    }),
  );

  await ctx.command.transform(
    guard("command.transform", (d: any) => {
      d.add({
        name: "advisor",
        description: "Advisor control: on | off | status | dump | version",
        template: "$ARGUMENTS",
        execute: async (a: { sessionID: string; prompt?: { text?: string } }) => {
          let reply: string;
          try {
            reply = await manager.command(a.sessionID, a.prompt?.text ?? "");
          } catch (e) {
            reply = `Advisor command failed: ${String(e)}`;
          }
          await host.reply(a.sessionID, reply);
        },
      });
    }),
  );

  await ctx.session.hook(
    "prompt",
    guard("session.hook", (e: { sessionID: string }) => manager.onEvent({ type: "user-prompt", sessionID: e.sessionID })),
  );

  // Events are handled in arrival order but never block the loop: a review waits on child run events.
  const abort = new AbortController();
  const chains = new Map<string, Promise<void>>();
  const dispatch = (e: HostEvent) => {
    const prev = chains.get(e.sessionID) ?? Promise.resolve();
    const next = prev.then(() => manager.onEvent(e)).catch((err) => log("error", "event failed", { error: String(err) }));
    chains.set(e.sessionID, next);
    void next.finally(() => chains.get(e.sessionID) === next && chains.delete(e.sessionID));
  };

  void (async () => {
    for await (const ev of ctx.event.subscribe({ signal: abort.signal })) {
      if (abort.signal.aborted) break;
      try {
        if (RUN_END.has(ev.type)) runWaiters.get(ev.data?.sessionID)?.(ev.type.slice("session.execution.".length));
        for (const e of v2Events(ev)) dispatch(e);
      } catch (err) {
        log("error", "event dispatch failed", { error: String(err) });
      }
    }
  })().catch((err) => {
    if (!abort.signal.aborted) log("error", "event subscription ended", { error: String(err) });
  });

  return async () => {
    abort.abort();
    await manager.disposeAll().catch(() => {});
  };
}
