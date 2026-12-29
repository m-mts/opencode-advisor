import { describe, expect, test } from "bun:test";
import { EmissionGuard, normalize } from "../src/emission-guard.ts";

describe("emission guard", () => {
  test("normalizes punctuation and case", () => {
    expect(normalize("  *Stop*. ")).toBe("stop");
  });

  test("drops content-free phrases", () => {
    const g = new EmissionGuard(4);
    expect(g.offer(1, "LGTM!", "nit").status).toBe("noise");
    expect(g.offer(2, "...", "nit").status).toBe("noise");
  });

  test("dedupes at equal or lower severity but allows escalation", () => {
    const g = new EmissionGuard(4);
    expect(g.offer(1, "Missing null check in parse()", "concern").status).toBe("accepted");
    expect(g.offer(2, "missing null check in parse()", "nit").status).toBe("duplicate");
    expect(g.offer(3, "Missing null check in parse().", "concern").status).toBe("duplicate");
    expect(g.offer(4, "missing null check in parse()", "blocker").status).toBe("accepted");
  });

  test("budget caps non-blockers, exempts blockers", () => {
    const g = new EmissionGuard(2);
    expect(g.offer(1, "a one", "nit").status).toBe("accepted");
    expect(g.offer(2, "b two", "nit").status).toBe("accepted");
    expect(g.offer(3, "c three", "nit").status).toBe("budget");
    expect(g.offer(4, "d four", "blocker").status).toBe("accepted");
  });

  test("higher severity displaces lowest pending note", () => {
    const g = new EmissionGuard(2);
    g.offer(1, "a one", "nit");
    g.offer(2, "b two", "concern");
    const v = g.offer(3, "c three", "concern");
    expect(v).toEqual({ status: "accepted", displacedId: 1 });
  });

  test("routed notes are not displaceable", () => {
    const g = new EmissionGuard(1);
    g.offer(1, "a one", "nit");
    expect(g.offer(2, "b two", "concern", () => false).status).toBe("budget");
  });

  test("beginUpdate resets the budget but keeps dedupe history", () => {
    const g = new EmissionGuard(1);
    g.offer(1, "a one", "nit");
    g.beginUpdate();
    expect(g.offer(2, "b two", "nit").status).toBe("accepted");
    expect(g.offer(3, "a one", "nit").status).toBe("duplicate");
    g.reset();
    expect(g.offer(4, "a one", "nit").status).toBe("accepted");
  });
});
