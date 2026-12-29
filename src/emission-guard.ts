import type { Severity } from "./types.ts";
import { SEVERITY_RANK } from "./types.ts";

const CONTENT_FREE = new Set([
  "stop",
  "done",
  "complete",
  "completed",
  "ok",
  "okay",
  "lgtm",
  "looks good",
  "no issue",
  "no issues",
  "no issue continue",
  "nothing to add",
  "continue",
]);
const HISTORY_LIMIT = 4096;

export function normalize(note: string): string {
  return note
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export type Verdict =
  | { status: "accepted"; displacedId?: number }
  | { status: "noise" | "duplicate" | "budget" };

interface Pending {
  id: number;
  severity: Severity;
}

export class EmissionGuard {
  private history = new Map<string, number>();
  private pending: Pending[] = [];

  constructor(private maxNotes: number) {}

  beginUpdate(): void {
    this.pending = [];
  }

  reset(): void {
    this.history.clear();
    this.pending = [];
  }

  /** `isPending` lets the caller report notes already routed (and thus not displaceable). */
  offer(id: number, text: string, severity: Severity, isPending: (id: number) => boolean = () => true): Verdict {
    const key = normalize(text);
    if (!key || CONTENT_FREE.has(key)) return { status: "noise" };
    const rank = SEVERITY_RANK[severity];
    const prior = this.history.get(key);
    if (prior !== undefined && prior >= rank) return { status: "duplicate" };

    let displacedId: number | undefined;
    if (severity !== "blocker") {
      const live = this.pending.filter((p) => p.severity !== "blocker");
      if (live.length >= this.maxNotes) {
        const victim = live
          .filter((p) => isPending(p.id) && SEVERITY_RANK[p.severity] < rank)
          .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])[0];
        if (!victim) return { status: "budget" };
        this.pending = this.pending.filter((p) => p !== victim);
        displacedId = victim.id;
      }
    }

    this.pending.push({ id, severity });
    this.history.delete(key);
    this.history.set(key, rank);
    if (this.history.size > HISTORY_LIMIT) this.history.delete(this.history.keys().next().value as string);
    return { status: "accepted", displacedId };
  }
}
