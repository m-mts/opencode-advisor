import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface WatchdogFiles {
  md: string[];
  yml: { file: string; text: string }[];
}

const MAX_IMPORT_DEPTH = 5;
const FENCE = /```[\s\S]*?```/g;
const INLINE = /`[^`\n]*`/g;
const IMPORT = /(^|[\s(])@(~?[\w./-]+)/g;

function readIfFile(path: string): string | undefined {
  try {
    if (existsSync(path) && statSync(path).isFile()) return readFileSync(path, "utf8");
  } catch {}
  return undefined;
}

/** Expands `@path` tokens outside code spans; unreadable, cyclic or repeated imports stay literal. */
export function expandImports(text: string, baseDir: string, seen = new Set<string>(), depth = 0): string {
  if (depth >= MAX_IMPORT_DEPTH) return text;
  const protectedSpans: string[] = [];
  const stash = (m: string) => `\u0000${protectedSpans.push(m) - 1}\u0000`;
  const masked = text.replace(FENCE, stash).replace(INLINE, stash);
  const expanded = masked.replace(IMPORT, (token, lead: string, raw: string) => {
    const path = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(baseDir, raw);
    if (seen.has(path)) return token;
    const content = readIfFile(path);
    if (content === undefined) return token;
    seen.add(path);
    return lead + expandImports(content, dirname(path), seen, depth + 1).trim();
  });
  return expanded.replace(/\u0000(\d+)\u0000/g, (_, i) => protectedSpans[Number(i)] ?? "");
}

/** Directories from the repo root (or just `directory` outside git) down to `directory`. */
export function projectDirs(directory: string, worktree: string): string[] {
  const home = homedir();
  const dirs: string[] = [];
  const rel = relative(worktree, directory);
  const bounded = worktree !== "/" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  let cur = directory;
  for (;;) {
    dirs.unshift(cur);
    if (!bounded || cur === worktree || cur === home || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  return dirs;
}

export function discoverWatchdog(directory: string, worktree: string, userDir: string): WatchdogFiles {
  const roots = [userDir, ...projectDirs(directory, worktree).flatMap((d) => [join(d, ".opencode"), d])];
  const out: WatchdogFiles = { md: [], yml: [] };
  // Same-depth order: .opencode/ first, so the standalone file wins slug collisions.
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(root)) continue;
    seen.add(root);
    const md = readIfFile(join(root, "WATCHDOG.md"));
    if (md?.trim()) out.md.push(expandImports(md, root).trim());
    for (const name of ["WATCHDOG.yml", "WATCHDOG.yaml"]) {
      const text = readIfFile(join(root, name));
      if (text !== undefined) out.yml.push({ file: join(root, name), text });
    }
  }
  return out;
}
