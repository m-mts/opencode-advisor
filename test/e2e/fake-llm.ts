// Deterministic OpenAI-compatible server for the OpenCode 2 end-to-end run.
// Primary agent: answers text, or reads a file first when the prompt contains "usetool".
// Advisor agent (system prompt contains "You are an advisor"): calls `advise` once with the severity from $E2E_DIR/severity.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const dir = process.env.E2E_DIR ?? "/tmp/advisor-e2e";
const port = Number(process.env.E2E_PORT ?? 4777);
const sev = () => (existsSync(`${dir}/severity`) ? readFileSync(`${dir}/severity`, "utf8").trim() : "concern");
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const text = (c: unknown) => (typeof c === "string" ? c : JSON.stringify(c ?? ""));

Bun.serve({
  port,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "m", object: "model" }] });
    if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body: any = await req.json();
    const messages: any[] = body.messages ?? [];
    const tools: any[] = body.tools ?? [];
    appendFileSync(`${dir}/llm.jsonl`, JSON.stringify({ tools: tools.map((t) => t.function?.name), messages }) + "\n");

    const isAdvisor = text(messages[0]?.content).includes("You are an advisor");
    const hasTool = (n: string) => tools.some((t) => t.function?.name === n);
    const toolDone = messages.some((m) => m.role === "tool");
    const userText = messages.filter((m) => m.role === "user").map((m) => text(m.content)).join("\n");

    let delta: any;
    let finish = "stop";
    if (isAdvisor && hasTool("advise") && !toolDone) {
      delta = { tool_calls: [{ index: 0, id: "call_advise", type: "function", function: { name: "advise", arguments: JSON.stringify({ note: "Tests were never run", severity: sev() }) } }] };
      finish = "tool_calls";
    } else if (!isAdvisor && userText.includes("usetool") && !toolDone && hasTool("read")) {
      const props = tools.find((t) => t.function?.name === "read").function.parameters?.properties ?? {};
      const key = ["filePath", "path", "file"].find((k) => props[k]) ?? Object.keys(props)[0] ?? "path";
      delta = { tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: JSON.stringify({ [key]: `${dir}/opencode.json` }) } }] };
      finish = "tool_calls";
    } else {
      if (!isAdvisor && toolDone && userText.includes("slow")) await new Promise((r) => setTimeout(r, 3000));
      delta = { content: isAdvisor ? "ok" : "done, all tests pass" };
    }

    const id = `chatcmpl-${Math.random().toString(36).slice(2)}`;
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const chunk = (d: any, f: string | null, u?: unknown) => sse({ id, object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: d, finish_reason: f }], ...(u ? { usage: u } : {}) });
    if (!body.stream) {
      const msg = delta.tool_calls ? { role: "assistant", content: null, tool_calls: delta.tool_calls.map(({ index: _i, ...t }: any) => t) } : { role: "assistant", content: delta.content };
      return Response.json({ id, object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: msg, finish_reason: finish }], usage });
    }
    return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, finish, usage) + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  },
});
console.log(`fake llm on ${port}`);
