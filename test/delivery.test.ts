import { describe, expect, test } from "bun:test";
import { adviceMessage, Delivery, type DeliveryPorts, renderAdvisories } from "../src/delivery.ts";
import type { DeliveryMode } from "../src/host.ts";
import type { Note } from "../src/types.ts";

const note = (id: number, severity: Note["severity"], text = `note ${id}`): Note => ({ id, advisor: "A", severity, text });

type Cfg = { continueSeverity: "nit" | "concern" | "blocker"; immuneTurns: number; nativeSteer?: boolean };

function setup(cfg: Cfg = { continueSeverity: "concern", immuneTurns: 3 }) {
  const sent: { text: string; mode: DeliveryMode }[] = [];
  const toasts: string[] = [];
  const ports: DeliveryPorts = {
    send: async (text, mode) => void sent.push({ text, mode }),
    toast: (m) => void toasts.push(m),
  };
  return { d: new Delivery(ports, cfg), sent, toasts };
}

describe("renderAdvisories", () => {
  test("escapes and orders by severity", () => {
    const out = renderAdvisories([note(1, "nit", "a <b>"), note(2, "blocker", "stop & fix")]);
    expect(out.indexOf("blocker")).toBeLessThan(out.indexOf("nit"));
    expect(out).toContain("a &lt;b&gt;");
    expect(out).toContain("stop &amp; fix");
  });
});

describe("adviceMessage", () => {
  test("starts with the recognizable lead and asks the agent to acknowledge each note", () => {
    const text = adviceMessage([note(1, "concern")]);
    expect(text.startsWith("Advisor feedback on your last response.")).toBe(true);
    expect(text).toContain("one short line per note");
    expect(text).toContain("note 1");
  });
});

describe("hook-based routing while busy (OpenCode 1.x)", () => {
  test("blocker steers, nit is an aside, concern waits for idle", async () => {
    const { d, sent } = setup();
    d.busy = true;
    d.route(note(1, "blocker"));
    d.route(note(2, "nit"));
    d.route(note(3, "concern"));
    expect(d.takeSteers()).toContain("note 1");
    expect(d.takeAsides()).toContain("note 2");
    expect(sent).toHaveLength(0);
    d.busy = false;
    // The steered blocker started the immunity window, so the concern is shown without waking the agent.
    expect(await d.flushIdle()).toBe("card");
    expect(sent[0]).toMatchObject({ mode: "card" });
    expect(sent[0]!.text).toContain("note 3");
  });

  test("concern wakes the agent at idle when not immune", async () => {
    const { d, sent } = setup();
    d.busy = true;
    d.route(note(1, "concern"));
    d.busy = false;
    expect(await d.flushIdle()).toBe("continuation");
    expect(sent[0]).toMatchObject({ mode: "wake" });
  });

  test("concern downgrades to aside during immunity; blocker does not", () => {
    const { d } = setup();
    d.busy = true;
    d.route(note(1, "blocker"));
    d.takeSteers();
    d.route(note(2, "concern"));
    expect(d.takeAsides()).toContain("note 2");
    d.route(note(3, "blocker"));
    expect(d.takeSteers()).toContain("note 3");
  });

  test("immunity expires after immuneTurns turns", () => {
    const { d } = setup({ continueSeverity: "concern", immuneTurns: 2 });
    d.busy = true;
    d.route(note(1, "blocker"));
    d.takeSteers();
    d.onTurnComplete();
    d.onTurnComplete();
    d.route(note(2, "concern"));
    expect(d.takeAsides()).toBeUndefined();
  });

  test("interrupt holds steering and wakes nothing", async () => {
    const { d, sent } = setup();
    d.busy = true;
    d.interrupted = true;
    d.route(note(1, "blocker"));
    expect(d.takeSteers()).toBeUndefined();
    d.busy = false;
    expect(await d.flushIdle()).toBe("card");
    expect(sent[0]).toMatchObject({ mode: "card" });
    d.onUserMessage();
    expect(d.interrupted).toBe(false);
  });
});

describe("native steering (OpenCode 2.x)", () => {
  const native: Cfg = { continueSeverity: "concern", immuneTurns: 3, nativeSteer: true };

  test("a blocker is injected immediately while busy", () => {
    const { d, sent } = setup(native);
    d.busy = true;
    d.route(note(1, "blocker"));
    expect(sent).toEqual([{ text: expect.stringContaining("note 1"), mode: "steer" }]);
    expect(d.takeSteers()).toBeUndefined();
  });

  test("nits and concerns are held for idle instead of costing extra steps", async () => {
    const { d, sent } = setup(native);
    d.busy = true;
    d.route(note(1, "nit"));
    d.route(note(2, "concern"));
    expect(sent).toHaveLength(0);
    expect(d.takeAsides()).toBeUndefined();
    d.busy = false;
    expect(await d.flushIdle()).toBe("continuation");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.mode).toBe("wake");
    expect(sent[0]!.text).toContain("note 1");
    expect(sent[0]!.text).toContain("note 2");
  });

  test("an interrupted run never steers", async () => {
    const { d, sent } = setup(native);
    d.busy = true;
    d.interrupted = true;
    d.route(note(1, "blocker"));
    expect(sent).toHaveLength(0);
    d.busy = false;
    expect(await d.flushIdle()).toBe("card");
  });

  test("a failed steer falls back to idle delivery", async () => {
    const ports: DeliveryPorts = { send: async (_t, mode) => (mode === "steer" ? Promise.reject(new Error("x")) : undefined), toast: () => {} };
    const d = new Delivery(ports, native);
    d.busy = true;
    d.route(note(1, "blocker"));
    await new Promise((r) => setTimeout(r, 0));
    expect(d.isPending(1)).toBe(true);
  });
});

describe("idle flush", () => {
  test("below continueSeverity becomes a card with a toast", async () => {
    const { d, sent, toasts } = setup();
    d.route(note(1, "nit"));
    expect(await d.flushIdle()).toBe("card");
    expect(sent[0]).toMatchObject({ mode: "card" });
    expect(toasts).toHaveLength(1);
  });

  test("merges notes into one continuation and marks it pending", async () => {
    const { d, sent } = setup();
    d.route(note(1, "concern"));
    d.route(note(2, "nit"));
    expect(await d.flushIdle()).toBe("continuation");
    expect(sent).toHaveLength(1);
    expect(d.continuationPending).toBe(true);
  });

  test("rejected continuation requeues as asides", async () => {
    const ports: DeliveryPorts = { send: async () => Promise.reject(new Error("busy")), toast: () => {} };
    const d = new Delivery(ports, { continueSeverity: "concern", immuneTurns: 3 });
    d.route(note(1, "blocker"));
    await d.flushIdle();
    await Promise.resolve();
    await Promise.resolve();
    expect(d.continuationPending).toBe(false);
    expect(d.takeAsides()).toContain("note 1");
  });

  test("retract removes pending notes", async () => {
    const { d } = setup();
    d.route(note(1, "concern"));
    expect(d.isPending(1)).toBe(true);
    d.retract(1);
    expect(await d.flushIdle()).toBe("none");
  });
});
