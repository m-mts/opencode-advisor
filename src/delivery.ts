import type { DeliveryMode } from "./host.ts";
import { ADVISOR_LEAD } from "./prompts.ts";
import { type Note, type Severity, SEVERITY_RANK } from "./types.ts";

export interface DeliveryPorts {
  /** "wake" may reject when the session is busy (OpenCode 1.x). */
  send(text: string, mode: DeliveryMode): Promise<void>;
  toast(message: string): void;
}

export interface DeliveryConfig {
  continueSeverity: Severity;
  immuneTurns: number;
  /** Host injects blockers into a running turn itself, so no hook-based steer/aside queues are used. */
  nativeSteer?: boolean;
}

// A busy-session rejection returns immediately; later failures belong to the run itself.
const REJECT_WINDOW_MS = 3000;

const escapeXml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string): string => escapeXml(s).replace(/"/g, "&quot;");

export function renderAdvisories(notes: Note[]): string {
  return [...notes]
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.id - b.id)
    .map(
      (n) =>
        `<advisory advisor="${escapeAttr(n.advisor)}" severity="${n.severity}" guidance="weigh, don't blindly obey">\n${escapeXml(n.text)}\n</advisory>`,
    )
    .join("\n");
}

const maxSeverity = (notes: Note[]): Severity =>
  notes.reduce<Severity>((m, n) => (SEVERITY_RANK[n.severity] > SEVERITY_RANK[m] ? n.severity : m), "nit");

// The agent's own reply is the most visible place in the UI, so ask it to acknowledge each note there.
export const adviceMessage = (notes: Note[]): string =>
  `${ADVISOR_LEAD} Weigh each note and act only on what is valid. Begin your reply with one short line per note saying what you did about it.\n${renderAdvisories(notes)}`;

export class Delivery {
  busy = false;
  interrupted = false;
  /** Set while an advisor-started continuation runs, so its idle does not schedule reviews. */
  continuationPending = false;

  private sinceDelivery = Number.POSITIVE_INFINITY;
  private asides: Note[] = [];
  private steers: Note[] = [];
  private staged: Note[] = [];

  constructor(
    private ports: DeliveryPorts,
    private cfg: DeliveryConfig,
  ) {}

  private immune(): boolean {
    return this.sinceDelivery < this.cfg.immuneTurns;
  }

  route(note: Note): void {
    const native = this.cfg.nativeSteer === true;
    if (this.interrupted || !this.busy) this.staged.push(note);
    else if (note.severity === "blocker") {
      if (native) this.steerNow(note);
      else this.steers.push(note);
    }
    // Injecting mid-run costs the agent an extra step, so native hosts hold everything else for idle.
    else if (!native && (note.severity === "nit" || this.immune())) this.asides.push(note);
    else this.staged.push(note);
  }

  private steerNow(note: Note): void {
    this.sinceDelivery = 0;
    this.ports.send(adviceMessage([note]), "steer").catch(() => this.staged.push(note));
  }

  isPending(id: number): boolean {
    return [this.asides, this.steers, this.staged].some((q) => q.some((n) => n.id === id));
  }

  retract(id: number): void {
    this.asides = this.asides.filter((n) => n.id !== id);
    this.steers = this.steers.filter((n) => n.id !== id);
    this.staged = this.staged.filter((n) => n.id !== id);
  }

  clear(): void {
    this.asides = [];
    this.steers = [];
    this.staged = [];
  }

  /** Blockers to append to the primary's next tool result. */
  takeSteers(): string | undefined {
    if (this.interrupted || this.steers.length === 0) return undefined;
    const notes = this.steers.splice(0);
    this.sinceDelivery = 0;
    return renderAdvisories(notes);
  }

  /** Non-interrupting notes for the next LLM call. */
  takeAsides(): string | undefined {
    if (this.asides.length === 0) return undefined;
    return `Advisor notes (non-blocking):\n${renderAdvisories(this.asides.splice(0))}`;
  }

  onTurnComplete(): void {
    this.sinceDelivery++;
  }

  onUserMessage(): void {
    this.interrupted = false;
  }

  async flushIdle(): Promise<"continuation" | "card" | "none"> {
    this.staged.push(...this.steers.splice(0));
    if (this.staged.length === 0) return "none";
    const notes = this.staged.splice(0);
    const top = maxSeverity(notes);
    const wake =
      !this.interrupted &&
      SEVERITY_RANK[top] >= SEVERITY_RANK[this.cfg.continueSeverity] &&
      (top === "blocker" || !this.immune());
    const text = adviceMessage(notes);
    const requeue = () => (this.cfg.nativeSteer ? this.staged : this.asides).push(...notes);

    if (wake) {
      this.continuationPending = true;
      this.sinceDelivery = 0;
      const started = Date.now();
      // The send resolves only when the whole continuation run ends, so it cannot be awaited here.
      this.ports.send(text, "wake").catch(() => {
        if (Date.now() - started > REJECT_WINDOW_MS) return;
        this.continuationPending = false;
        requeue();
      });
      return "continuation";
    }
    try {
      await this.ports.send(text, "card");
      this.ports.toast(`Advisor: ${notes.length} note(s), highest severity ${top}`);
      return "card";
    } catch {
      requeue();
      return "none";
    }
  }
}
