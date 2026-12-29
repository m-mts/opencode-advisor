import type { NMessage } from "./host.ts";

export interface RenderOptions {
  includeReasoning: boolean;
  maxChars: number;
  /** Raw dump: no per-field truncation. */
  full?: boolean;
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];
const KEY_VALUE = /\b([A-Za-z0-9_]*(?:api[_-]?key|token|secret|passw(?:or)?d)[A-Za-z0-9_]*)(\s*[:=]\s*)(["']?)[^\s"',;]{6,}\3/gi;

export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
  return out.replace(KEY_VALUE, (_m, k: string, sep: string) => `${k}${sep}[REDACTED]`);
}

const ADVISORY_BLOCK = /<advisory\b[\s\S]*?<\/advisory>/g;
export const stripAdvisories = (s: string): string => s.replace(ADVISORY_BLOCK, "").trim();

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}… [+${s.length - max} chars]` : s);

export function selectDelta(msgs: NMessage[], cursor: string | undefined): { delta: NMessage[]; lastID?: string } {
  let end = msgs.length;
  const last = msgs[end - 1];
  if (last?.role === "assistant" && !last.complete) end--;
  const start = cursor ? msgs.findIndex((m) => m.id === cursor) + 1 : 0;
  return { delta: msgs.slice(start, end), lastID: msgs[end - 1]?.id };
}

function renderMessage(m: NMessage, o: RenderOptions): string {
  if (m.advisor || m.role === "other") return "";
  const cap = (s: string, n: number) => (o.full ? clip(s, 50_000) : clip(s, n));
  const lines: string[] = [];
  for (const p of m.parts) {
    if (p.type === "text") {
      if (p.ignored) continue;
      const t = stripAdvisories(p.text ?? "");
      if (t) lines.push(t);
    } else if (p.type === "reasoning") {
      if (o.includeReasoning && p.text?.trim()) lines.push(`_thinking:_ ${cap(p.text.trim(), 2000)}`);
    } else {
      const input = cap(JSON.stringify(p.input ?? {}), 2000);
      let result = "(not finished)";
      if (p.output !== undefined) result = cap(stripAdvisories(p.output), 4000);
      else if (p.error !== undefined) result = `ERROR: ${cap(p.error, 1000)}`;
      lines.push(`[tool ${p.tool}] ${input}\n  => ${result}`);
    }
  }
  if (lines.length === 0) return "";
  const head = m.role === "user" ? "## user" : `## assistant${m.label ? ` (${m.label})` : ""}`;
  return `${head}\n${lines.join("\n")}`;
}

/** Renders newest-first within the char budget, then restores chronological order. */
export function renderDelta(msgs: NMessage[], o: RenderOptions): string {
  const blocks = msgs.map((m) => renderMessage(m, o)).filter(Boolean);
  if (blocks.length === 0) return "";
  const kept: string[] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (used + b.length > o.maxChars && kept.length > 0) break;
    kept.unshift(b.length > o.maxChars ? b.slice(b.length - o.maxChars) : b);
    used += b.length;
  }
  const omitted = blocks.length - kept.length;
  const prefix = omitted > 0 ? `[... ${omitted} earlier message(s) omitted]\n\n` : "";
  return redact(`<delta>\n${prefix}${kept.join("\n\n")}\n</delta>`);
}
