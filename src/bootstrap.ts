import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildRoster, resolveOptions } from "./config.ts";
import { ADVISOR_LEAD } from "./prompts.ts";
import type { AdvisorSpec, Options } from "./types.ts";
import { discoverWatchdog, projectDirs } from "./watchdog.ts";

/** Read once at load, so it names the running code even if the checkout is updated later. `src/` and `dist/` both sit next to package.json. */
export const VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
})();

export const HANDLED_SENTINEL = "__ADVISOR_COMMAND_HANDLED__";

export const userConfigDir = (): string => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode");

/** Text this plugin injected itself (advice, cards, continuations). */
export const isAdvisorText = (text: string): boolean => {
  const head = text.trimStart();
  return head.startsWith("<advisory") || head.startsWith(ADVISOR_LEAD);
};

function readJson(file: string, warnings: string[]): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  try {
    const v = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
  } catch (e) {
    warnings.push(`${file}: invalid JSON (${(e as Error).message})`);
    return {};
  }
}

export interface Settings {
  options: Options;
  specs: AdvisorSpec[];
  warnings: string[];
}

/** Options come from `advisor.json` files (user, then project root to leaf), overridden by host-provided options. */
export function loadSettings(directory: string, worktree: string, hostOptions: Record<string, unknown> = {}): Settings {
  const warnings: string[] = [];
  const userDir = userConfigDir();
  let raw: Record<string, unknown> = readJson(join(userDir, "advisor.json"), warnings);
  for (const dir of projectDirs(directory, worktree)) raw = { ...raw, ...readJson(join(dir, ".opencode", "advisor.json"), warnings) };
  const options = resolveOptions({ ...raw, ...hostOptions });
  const roster = buildRoster(options, discoverWatchdog(directory, worktree, userDir));
  return { options, specs: roster.specs, warnings: [...warnings, ...roster.warnings] };
}

/** "provider/model#variant" or "provider/model" (variant optional). */
export function parseModel(ref: string): { providerID: string; id: string; variant?: string } | undefined {
  const [path, variant] = ref.split("#");
  const slash = path!.indexOf("/");
  if (slash <= 0 || slash === path!.length - 1) return undefined;
  return { providerID: path!.slice(0, slash), id: path!.slice(slash + 1), ...(variant ? { variant } : {}) };
}
