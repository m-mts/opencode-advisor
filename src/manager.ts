import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { VERSION } from "./bootstrap.ts";
import { Delivery } from "./delivery.ts";
import type { Host, HostEvent } from "./host.ts";
import { AdvisorRuntime } from "./runtime.ts";
import { renderDelta } from "./transcript.ts";
import type { AdvisorSpec, Options, Severity } from "./types.ts";

interface SessionState {
  delivery: Delivery;
  runtimes: AdvisorRuntime[];
}

/** Host-neutral coordinator: one state per primary session, fed by normalized host events. */
export class Manager {
  private states = new Map<string, SessionState>();
  private building = new Map<string, Promise<SessionState | undefined>>();
  private byChild = new Map<string, AdvisorRuntime>();
  /** Never pruned: a torn-down advisor session can still emit events (abort, idle). */
  private advisorIDs = new Set<string>();
  private override = new Map<string, boolean>();
  private noteSeq = 0;

  constructor(
    private host: Host,
    private options: Options,
    private specs: AdvisorSpec[],
    private directory: string,
  ) {}

  // ---- session state ----

  private enabledFor(id: string): boolean {
    return this.override.get(id) ?? this.options.enabled;
  }

  isAdvisorSession(id: string): boolean {
    return this.advisorIDs.has(id);
  }

  private ensure(id: string): Promise<SessionState | undefined> {
    if (this.advisorIDs.has(id) || !this.enabledFor(id)) return Promise.resolve(undefined);
    const existing = this.states.get(id);
    if (existing) return Promise.resolve(existing);
    let pending = this.building.get(id);
    if (!pending) {
      pending = this.build(id).finally(() => this.building.delete(id));
      this.building.set(id, pending);
    }
    return pending;
  }

  private async build(id: string): Promise<SessionState | undefined> {
    const kind = await this.host.sessionKind(id).catch(() => "main" as const);
    if (kind === "advisor" || !this.enabledFor(id)) return undefined;
    const sub = kind === "subagent";
    const delivery = new Delivery(
      { send: (text, mode) => this.host.send(id, text, mode), toast: (m) => this.host.toast(m) },
      {
        continueSeverity: this.options.continueSeverity,
        immuneTurns: this.options.immuneTurns,
        nativeSteer: this.host.nativeSteer,
      },
    );
    const runtimes = this.specs
      .filter((s) => s.enabled && (s.scope === "all" || (s.scope === "subagent") === sub))
      .map(
        (spec) =>
          new AdvisorRuntime({
            host: this.host,
            primaryID: id,
            spec,
            options: this.options,
            delivery,
            nextNoteID: () => ++this.noteSeq,
            register: (child, rt) => {
              this.advisorIDs.add(child);
              this.byChild.set(child, rt);
            },
            unregister: (child) => void this.byChild.delete(child),
          }),
      );
    const state = { delivery, runtimes };
    this.states.set(id, state);
    return state;
  }

  private async drop(id: string): Promise<void> {
    const st = this.states.get(id);
    this.states.delete(id);
    await Promise.all((st?.runtimes ?? []).map((r) => r.dispose()));
  }

  /** Waits for every advisor review, then delivers pending notes together if the primary is idle. */
  private async settleAndFlush(st: SessionState): Promise<void> {
    try {
      await Promise.all(st.runtimes.map((r) => r.waitSettled()));
      if (!st.delivery.busy) await st.delivery.flushIdle();
    } catch (e) {
      this.host.log("error", "delivering advisor notes failed", { error: String(e) });
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.states.keys()].map((id) => this.drop(id)));
  }

  // ---- events ----

  async onEvent(e: HostEvent): Promise<void> {
    if (e.type === "deleted") return this.drop(e.sessionID);
    if (e.type === "compacted") {
      const st = this.states.get(e.sessionID);
      if (!st) return;
      st.delivery.clear();
      await Promise.all(st.runtimes.map((r) => r.reset()));
      return;
    }
    if (e.type === "interrupted") {
      const st = this.states.get(e.sessionID);
      if (st) st.delivery.interrupted = true;
      return;
    }
    if (e.type === "user-prompt") {
      this.states.get(e.sessionID)?.delivery.onUserMessage();
      return;
    }

    const st = await this.ensure(e.sessionID);
    if (!st) return;
    switch (e.type) {
      case "busy":
        st.delivery.busy = e.busy;
        return;
      case "turn": {
        st.delivery.onTurnComplete();
        let scheduled = false;
        for (const r of st.runtimes) {
          r.capture();
          if (r.spec.reviewMode === "turn" && !st.delivery.continuationPending && r.tick()) {
            r.schedule();
            scheduled = true;
          }
        }
        if (scheduled) void this.settleAndFlush(st);
        return;
      }
      case "idle":
        st.delivery.busy = false;
        if (st.delivery.continuationPending) st.delivery.continuationPending = false;
        else for (const r of st.runtimes) if (r.spec.reviewMode === "agent-end" && r.tick()) r.schedule();
        // Not awaited: a review can take minutes and must not stall event handling.
        void this.settleAndFlush(st);
        return;
    }
  }

  async waitBacklog(sessionID: string): Promise<void> {
    const st = this.states.get(sessionID);
    if (!st) return;
    for (const r of st.runtimes) {
      const policy = r.spec.syncBacklog;
      if (policy === "off") continue;
      const threshold = policy === "strict" ? 1 : policy;
      if (r.reviewing && r.backlog >= threshold) await r.waitSettled(policy === "strict" ? undefined : 30_000);
    }
  }

  /** Hook-based delivery (OpenCode 1.x): blockers for the next tool result. */
  takeSteers(sessionID: string): string | undefined {
    return this.states.get(sessionID)?.delivery.takeSteers();
  }

  /** Hook-based delivery (OpenCode 1.x): non-blocking notes for the next LLM call. */
  takeAsides(sessionID: string): string | undefined {
    return this.states.get(sessionID)?.delivery.takeAsides();
  }

  advise(sessionID: string, note: unknown, severity: unknown): string {
    const rt = this.byChild.get(sessionID);
    if (!rt) return "advise is only available to advisor sessions.";
    if (typeof note !== "string" || !note.trim()) return "Rejected: note must be a non-empty string.";
    const sev: Severity = severity === "concern" || severity === "blocker" ? severity : "nit";
    return rt.advise(note.trim().slice(0, 2000), sev);
  }

  // ---- /advisor command ----

  async command(sessionID: string, args: string): Promise<string> {
    const sub = args.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    switch (sub) {
      case "":
        return this.command(sessionID, this.enabledFor(sessionID) ? "off" : "on");
      case "on": {
        if (this.states.has(sessionID)) return "Advisor is already on for this session.";
        this.override.set(sessionID, true);
        const st = await this.ensure(sessionID);
        await Promise.all((st?.runtimes ?? []).map((r) => r.seed()));
        return `Advisor on (${st?.runtimes.length ?? 0} advisor(s)). Reviews start from the next update.`;
      }
      case "off":
        this.override.set(sessionID, false);
        await this.drop(sessionID);
        return "Advisor off for this session.";
      case "status":
        return `opencode-advisor ${VERSION}\n${await this.status(sessionID)}`;
      case "version":
        return `opencode-advisor ${VERSION}`;
      case "dump":
        return this.dump(sessionID);
      default:
        return "Usage: /advisor [on|off|status|dump|version]";
    }
  }

  private async status(sessionID: string): Promise<string> {
    const st = this.states.get(sessionID);
    if (!st) return `Advisor is ${this.enabledFor(sessionID) ? "idle (no activity yet)" : "off"} for this session.`;
    const lines = await Promise.all(
      st.runtimes.map(async (r) => {
        let cost = 0;
        let tokens = 0;
        if (r.childID) {
          for (const m of await this.host.messages(r.childID)) {
            cost += m.cost ?? 0;
            tokens += m.tokens ?? 0;
          }
        }
        const s = r.stats;
        return `- ${r.spec.name}: ${r.state}, model ${r.spec.model ?? "default"}, mode ${r.spec.reviewMode}${r.spec.agents ? `, agents ${r.spec.agents.join("/")}` : ""}, reviews ${s.reviews} (skipped ${s.skipped}), notes ${s.notes} (suppressed ${s.suppressed}, dropped batches ${s.dropped}), backlog ${r.backlog}, tokens ${tokens}, cost $${cost.toFixed(4)}`;
      }),
    );
    return lines.length ? lines.join("\n") : "No advisors apply to this session (check scope/enabled).";
  }

  private async dump(sessionID: string): Promise<string> {
    const st = this.states.get(sessionID);
    const sections: string[] = [];
    for (const r of st?.runtimes ?? []) {
      if (!r.childID) continue;
      const body = renderDelta(await this.host.messages(r.childID), {
        includeReasoning: true,
        maxChars: Number.MAX_SAFE_INTEGER,
        full: true,
      });
      sections.push(`# ${r.spec.name}\n\n${body}`);
    }
    if (sections.length === 0) return "Nothing to dump: no advisor has reviewed this session yet.";
    const dir = join(this.directory, ".opencode");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `advisor-dump-${Date.now()}.md`);
    await writeFile(file, sections.join("\n\n"));
    return `Advisor transcript written to ${file}`;
  }
}
