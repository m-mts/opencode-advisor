// End-to-end check against a real OpenCode 2.x install using a fake LLM.
// Requires the `opencode` CLI on PATH. It restarts the background service (`opencode service restart`).
// Run: bun test/e2e/run.ts
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = "/tmp/advisor-e2e";
const root = resolve(import.meta.dir, "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, ".opencode/plugins"), { recursive: true });
writeFileSync(
  join(dir, "opencode.json"),
  JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake", options: { baseURL: "http://127.0.0.1:4777/v1", apiKey: "x" }, models: { m: { name: "M", limit: { context: 100000, output: 4096 } } } } },
    model: "fake/m",
    small_model: "fake/m",
  }),
);
writeFileSync(join(dir, ".opencode/plugins/advisor.js"), `export { default } from ${JSON.stringify(join(root, "src/index.ts"))}\n`);
execFileSync("git", ["init", "-q", dir]);

const llm = spawn("bun", [join(root, "test/e2e/fake-llm.ts")], { env: { ...process.env, E2E_DIR: dir }, stdio: "ignore" });
process.on("exit", () => llm.kill());
await sleep(800);
console.log("fake llm reachable:", (await fetch("http://127.0.0.1:4777/v1/models").then((r) => r.status).catch((e) => String(e))));

const requests = () =>
  readFileSync(join(dir, "llm.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { tools: string[]; messages: { role: string; content: unknown }[] });
const isPrimary = (r: { tools: string[]; messages: { content: unknown }[] }) => r.tools.includes("shell");
const mentions = (r: { messages: { content: unknown }[] }, s: string) => r.messages.some((m) => JSON.stringify(m.content).includes(s));

async function run(prompt: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      execFileSync("opencode", ["run", "--model", "fake/m", prompt], { cwd: dir, env: { ...process.env, PWD: dir }, stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 });
      return;
    } catch (e) {
      // The model catalog is not ready right after a service restart.
      if (attempt === 0) console.log("first failure:", String((e as any).stderr).slice(0, 500));
      if (!String((e as any).stderr).includes("Model unavailable")) throw e;
      await sleep(2000);
    }
  }
  throw new Error("model fake/m never became available");
}

async function scenario(name: string, opts: { severity: string; advisorJson?: object; prompt: string; wait?: number }, check: () => void) {
  writeFileSync(join(dir, "severity"), opts.severity);
  // Explicit values so a developer's own ~/.config/opencode/advisor.json cannot change the scenarios.
  const base = { model: "fake/m", reviewMode: "agent-end", continueSeverity: "concern", scope: "main" };
  writeFileSync(join(dir, ".opencode/advisor.json"), JSON.stringify({ ...base, ...opts.advisorJson }));
  rmSync(join(dir, "llm.jsonl"), { force: true });
  writeFileSync(join(dir, "llm.jsonl"), "");
  execFileSync("opencode", ["service", "restart"], { stdio: "ignore" });
  await sleep(1000);
  await run(opts.prompt);
  await sleep(opts.wait ?? 6000);
  try {
    check();
    console.log(`PASS ${name}`);
  } catch (e) {
    console.log(`FAIL ${name}: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

await scenario("review is read-only and a concern wakes the agent", { severity: "concern", prompt: "hello" }, () => {
  const rs = requests();
  const advisor = rs.filter((r) => r.tools.includes("advise") && !isPrimary(r));
  assert(advisor.length >= 1, "advisor never reviewed");
  assert(advisor.every((r) => r.tools.every((t) => ["advise", "read", "grep", "glob"].includes(t))), `advisor tools leaked: ${advisor[0]?.tools}`);
  assert(mentions(advisor[0]!, "done, all tests pass"), "delta missing primary answer");
  assert(rs.some((r) => isPrimary(r) && mentions(r, "Advisor feedback")), "primary was not woken with feedback");
  assert(advisor.length === 2, `expected exactly one review (2 requests incl. tool round), got ${advisor.length}`);
});

await scenario("a nit is recorded without waking the agent", { severity: "nit", prompt: "hello" }, () => {
  const rs = requests();
  assert(rs.some((r) => r.tools.includes("advise") && !isPrimary(r)), "advisor never reviewed");
  assert(!rs.some((r) => isPrimary(r) && mentions(r, "Advisor feedback")), "nit woke the agent");
});

await scenario("a blocker steers a busy run", { severity: "blocker", advisorJson: { reviewMode: "turn" }, prompt: "usetool slow", wait: 9000 }, () => {
  const rs = requests();
  assert(rs.some((r) => isPrimary(r) && mentions(r, "<advisory") && mentions(r, "blocker")), "blocker never reached the primary");
});

console.log(process.exitCode ? "e2e FAILED" : "e2e OK");
llm.kill();
