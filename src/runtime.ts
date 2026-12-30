import type { Delivery } from "./delivery.ts";
import { EmissionGuard } from "./emission-guard.ts";
import { ADVISOR_TITLE_PREFIX, type Host, type NMessage } from "./host.ts";
import { renderDelta, selectDelta } from "./transcript.ts";
import type { AdvisorSpec, Options, Severity } from "./types.ts";

export interface RuntimeDeps {
  host: Host;
  primaryID: string;
  spec: AdvisorSpec;
  options: Options;
  delivery: Delivery;
  nextNoteID(): number;
  register(childID: string, runtime: AdvisorRuntime): void;
  unregister(childID: string): void;
}

export type RuntimeState = "idle" | "reviewing" | "halted" | "disposed";

const MAX_ATTEMPTS = 3;
const MAX_DROPPED = 3;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class AdvisorRuntime {
  childID?: string;
  state: RuntimeState = "idle";
  backlog = 0;
  stats = { reviews: 0, notes: 0, suppressed: 0, dropped: 0, skipped: 0 };

  private cursor?: string;
  private ticks = 0;
  private inflight?: Promise<void>;
  private rerun = false;
  private generation = 0;
  private droppedStreak = 0;
  private attemptEnd?: string;
  private guard: EmissionGuard;

  constructor(private deps: RuntimeDeps) {
    this.guard = new EmissionGuard(deps.spec.maxNotesPerUpdate);
  }

  get spec(): AdvisorSpec {
    return this.deps.spec;
  }

  get reviewing(): boolean {
    return this.inflight !== undefined;
  }

  capture(): void {
    this.backlog++;
  }

  /** Counts an eligible update; true when this one is due for review under `reviewInterval`. */
  tick(): boolean {
    return ++this.ticks % this.spec.reviewInterval === 0;
  }

  /** Marks everything currently in the primary transcript as already seen. */
  async seed(): Promise<void> {
    const msgs = await this.deps.host.messages(this.deps.primaryID);
    this.cursor = selectDelta(msgs, undefined).lastID;
  }

  schedule(): void {
    if (this.state === "halted" || this.state === "disposed") return;
    if (this.inflight) {
      this.rerun = true;
      return;
    }
    this.inflight = this.drain().finally(() => {
      this.inflight = undefined;
      if (this.state === "reviewing") this.state = "idle";
    });
  }

  async waitSettled(timeoutMs?: number): Promise<void> {
    const p = this.inflight;
    if (!p) return;
    await (timeoutMs === undefined ? p : Promise.race([p, sleep(timeoutMs)]));
  }

  /** Called by the `advise` tool from the advisor's child session. */
  advise(text: string, severity: Severity): string {
    const id = this.deps.nextNoteID();
    const verdict = this.guard.offer(id, text, severity, (i) => this.deps.delivery.isPending(i));
    if (verdict.status === "accepted") {
      if (verdict.displacedId !== undefined) this.deps.delivery.retract(verdict.displacedId);
      this.deps.delivery.route({ id, advisor: this.spec.name, text, severity });
      this.stats.notes++;
      return "Accepted for delivery to the primary agent.";
    }
    this.stats.suppressed++;
    const why = {
      duplicate: "duplicate of earlier advice",
      noise: "no concrete content",
      budget: "note budget for this review is used up; only blockers are accepted",
    }[verdict.status];
    return `Rejected: ${why}. Do not rephrase it.`;
  }

  /** Drops the advisor's private context; the next review replays the (bounded) current transcript. */
  async reset(): Promise<void> {
    this.generation++;
    this.cursor = undefined;
    this.backlog = 0;
    this.droppedStreak = 0;
    this.guard.reset();
    if (this.state === "halted") this.state = "idle";
    await this.dropChild();
  }

  async dispose(): Promise<void> {
    this.state = "disposed";
    this.rerun = false;
    await this.reset();
    this.state = "disposed";
  }

  private async dropChild(): Promise<void> {
    const id = this.childID;
    if (!id) return;
    this.childID = undefined;
    this.deps.unregister(id);
    await this.deps.host.abort(id).catch(() => {});
    await this.deps.host.remove(id).catch(() => {});
  }

  private async drain(): Promise<void> {
    do {
      this.rerun = false;
      this.state = "reviewing";
      const gen = this.generation;
      await this.attempt(gen);
    } while (this.rerun && this.canRun());
  }

  private canRun(): boolean {
    return this.state !== "halted" && this.state !== "disposed";
  }

  /** The agent that produced the newest work in the delta decides whether this advisor applies. */
  private reviewsAgentOf(delta: NMessage[]): boolean {
    const agents = this.spec.agents;
    if (!agents) return true;
    const last = [...delta].reverse().find((m) => m.role === "assistant" && m.label);
    return last !== undefined && agents.includes(last.label!.toLowerCase());
  }

  private async attempt(gen: number): Promise<void> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      try {
        await this.reviewOnce(gen);
        this.droppedStreak = 0;
        return;
      } catch (e) {
        if (gen !== this.generation) return;
        this.deps.host.log("warn", `advisor "${this.spec.name}" review failed`, { attempt: i + 1, error: String(e) });
        if (i < MAX_ATTEMPTS - 1) await sleep(1000 * 2 ** i);
      }
    }
    if (gen !== this.generation) return;
    this.stats.dropped++;
    this.cursor = this.attemptEnd ?? this.cursor;
    this.backlog = 0;
    if (++this.droppedStreak >= MAX_DROPPED) {
      this.state = "halted";
      this.deps.host.log("error", `advisor "${this.spec.name}" halted after repeated failures; use /advisor off then on`);
    }
  }

  private async reviewOnce(gen: number): Promise<void> {
    const msgs = await this.deps.host.messages(this.deps.primaryID);
    const { delta, lastID } = selectDelta(msgs, this.cursor);
    this.attemptEnd = lastID;
    const text = renderDelta(delta, {
      includeReasoning: this.spec.includeReasoning,
      maxChars: this.deps.options.maxDeltaChars,
    });
    const snapshot = this.backlog;
    if (!text) {
      this.cursor = lastID ?? this.cursor;
      this.backlog -= snapshot;
      return;
    }
    if (!this.reviewsAgentOf(delta)) {
      // The cursor stays put, so this work reaches the next matching review as context.
      this.stats.skipped++;
      return;
    }
    const child = await this.ensureChild();
    this.guard.beginUpdate();
    await this.deps.host.review(child, this.spec.agent, text);
    if (gen !== this.generation) return;
    this.cursor = lastID;
    this.backlog -= snapshot;
    this.stats.reviews++;
  }

  private async ensureChild(): Promise<string> {
    if (this.childID) return this.childID;
    this.childID = await this.deps.host.createChild(this.deps.primaryID, `${ADVISOR_TITLE_PREFIX}${this.spec.name}`, this.spec.agent);
    this.deps.register(this.childID, this);
    return this.childID;
  }
}
