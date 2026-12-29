export type Severity = "nit" | "concern" | "blocker";
export const SEVERITY_RANK: Record<Severity, number> = { nit: 0, concern: 1, blocker: 2 };

export type ReviewMode = "turn" | "agent-end";
export type SyncBacklog = "off" | 1 | 3 | 5 | "strict";
export type Scope = "main" | "subagent" | "all";

export interface Options {
  enabled: boolean;
  model?: string;
  reviewMode: ReviewMode;
  reviewInterval: number;
  maxNotesPerUpdate: number;
  syncBacklog: SyncBacklog;
  continueSeverity: Severity;
  immuneTurns: number;
  includeReasoning: boolean;
  scope: Scope;
  maxDeltaChars: number;
}

export interface AdvisorSpec {
  name: string;
  slug: string;
  agent: string;
  enabled: boolean;
  model?: string;
  tools: string[];
  reviewMode: ReviewMode;
  reviewInterval: number;
  syncBacklog: SyncBacklog;
  scope: Scope;
  /** Lowercase primary-agent names this advisor reviews; undefined means all agents. */
  agents?: string[];
  includeReasoning: boolean;
  maxNotesPerUpdate: number;
  systemPrompt: string;
}

export interface Note {
  id: number;
  advisor: string;
  text: string;
  severity: Severity;
}
