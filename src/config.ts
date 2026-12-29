import { dirname } from "node:path";
import { parse } from "yaml";
import { SYSTEM_PROMPT } from "./prompts.ts";
import type { AdvisorSpec, Options, ReviewMode, Scope, Severity, SyncBacklog } from "./types.ts";
import { expandImports, type WatchdogFiles } from "./watchdog.ts";

export const READ_ONLY_TOOLS = ["read", "grep", "glob", "list", "webfetch"];
const DEFAULT_TOOLS = ["read", "grep", "glob", "list"];

export const DEFAULT_OPTIONS: Options = {
  enabled: true,
  reviewMode: "agent-end",
  reviewInterval: 1,
  maxNotesPerUpdate: 4,
  syncBacklog: "off",
  continueSeverity: "concern",
  immuneTurns: 3,
  includeReasoning: true,
  scope: "main",
  maxDeltaChars: 60_000,
};

const oneOf = <T>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

const posInt = (v: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? Math.min(v, max) : fallback;

const SYNC_VALUES: readonly SyncBacklog[] = ["off", 1, 3, 5, "strict"];

export function resolveOptions(raw: Record<string, unknown> = {}): Options {
  const d = DEFAULT_OPTIONS;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : d.enabled,
    model: typeof raw.model === "string" && raw.model ? raw.model : undefined,
    reviewMode: oneOf<ReviewMode>(raw.reviewMode, ["turn", "agent-end"], d.reviewMode),
    reviewInterval: posInt(raw.reviewInterval, d.reviewInterval),
    maxNotesPerUpdate: posInt(raw.maxNotesPerUpdate, d.maxNotesPerUpdate, 32),
    syncBacklog: oneOf(raw.syncBacklog, SYNC_VALUES, d.syncBacklog),
    continueSeverity: oneOf<Severity>(raw.continueSeverity, ["nit", "concern", "blocker"], d.continueSeverity),
    immuneTurns: typeof raw.immuneTurns === "number" && raw.immuneTurns >= 0 ? Math.floor(raw.immuneTurns) : d.immuneTurns,
    includeReasoning: typeof raw.includeReasoning === "boolean" ? raw.includeReasoning : d.includeReasoning,
    scope: oneOf<Scope>(raw.scope, ["main", "subagent", "all"], d.scope),
    maxDeltaChars: posInt(raw.maxDeltaChars, d.maxDeltaChars),
  };
}

export const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export interface Roster {
  specs: AdvisorSpec[];
  warnings: string[];
}

interface RawEntry {
  name: string;
  file: string;
  entry: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function buildRoster(options: Options, files: WatchdogFiles): Roster {
  const warnings: string[] = [];
  const shared: string[] = [];
  const entries = new Map<string, RawEntry>();
  let sharedMaxNotes: number | undefined;

  for (const { file, text } of files.yml) {
    let doc: unknown;
    try {
      doc = parse(text);
    } catch (e) {
      warnings.push(`${file}: invalid YAML (${(e as Error).message})`);
      continue;
    }
    if (doc == null) continue;
    if (!isRecord(doc)) {
      warnings.push(`${file}: expected a mapping at the top level`);
      continue;
    }
    const dir = dirname(file);
    if (typeof doc.instructions === "string") shared.push(expandImports(doc.instructions, dir).trim());
    if (doc.maxNotesPerUpdate !== undefined) sharedMaxNotes = posInt(doc.maxNotesPerUpdate, options.maxNotesPerUpdate, 32);
    if (doc.advisors === undefined) continue;
    if (!Array.isArray(doc.advisors)) {
      warnings.push(`${file}: "advisors" must be a list`);
      continue;
    }
    doc.advisors.forEach((entry, i) => {
      if (!isRecord(entry) || typeof entry.name !== "string" || !slugify(entry.name)) {
        warnings.push(`${file}: advisors[${i}] needs a non-empty "name"`);
        return;
      }
      const instructions = typeof entry.instructions === "string" ? expandImports(entry.instructions, dir).trim() : "";
      entries.set(slugify(entry.name), { name: entry.name, file, entry: { ...entry, instructions } });
    });
  }

  if (entries.size === 0) entries.set("advisor", { name: "Advisor", file: "", entry: {} });

  const attention = files.md.map((m) => `Especially pay attention to:\n<attention>\n${m}\n</attention>`);
  const specs: AdvisorSpec[] = [];
  for (const [slug, { name, file, entry }] of entries) {
    const requested = Array.isArray(entry.tools) ? entry.tools.filter((t): t is string => typeof t === "string") : undefined;
    let tools = DEFAULT_TOOLS;
    if (requested) {
      tools = requested.filter((t) => READ_ONLY_TOOLS.includes(t));
      const dropped = requested.filter((t) => !READ_ONLY_TOOLS.includes(t));
      if (dropped.length) warnings.push(`${file || "advisor"} "${name}": dropped non-read-only tools: ${dropped.join(", ")}`);
    }
    const systemPrompt = [SYSTEM_PROMPT, ...shared, typeof entry.instructions === "string" ? entry.instructions : "", ...attention]
      .filter(Boolean)
      .join("\n\n");
    let agents: string[] | undefined;
    if (entry.agents !== undefined) {
      const names = Array.isArray(entry.agents) ? entry.agents.filter((a): a is string => typeof a === "string" && a.trim() !== "") : [];
      if (names.length) agents = names.map((a) => a.trim().toLowerCase());
      else warnings.push(`${file || "advisor"} "${name}": "agents" must be a non-empty list of agent names; reviewing all agents`);
    }
    specs.push({
      name,
      slug,
      agent: `advisor-${slug}`,
      enabled: entry.enabled !== false,
      model: typeof entry.model === "string" && entry.model ? entry.model : options.model,
      tools,
      reviewMode: oneOf<ReviewMode>(entry.reviewMode, ["turn", "agent-end"], options.reviewMode),
      reviewInterval: posInt(entry.reviewInterval, options.reviewInterval),
      syncBacklog: oneOf(entry.syncBacklog, SYNC_VALUES, options.syncBacklog),
      scope: oneOf<Scope>(entry.scope, ["main", "subagent", "all"], options.scope),
      agents,
      includeReasoning: typeof entry.includeReasoning === "boolean" ? entry.includeReasoning : options.includeReasoning,
      maxNotesPerUpdate: posInt(entry.maxNotesPerUpdate, sharedMaxNotes ?? options.maxNotesPerUpdate, 32),
      systemPrompt,
    });
  }
  return { specs, warnings };
}
