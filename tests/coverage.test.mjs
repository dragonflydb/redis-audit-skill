import { describe, expect, it } from "./test-expect.mjs";
import { ALL_RULES } from "../skills/redis-audit/engine.mjs";
import { readFileSync } from "node:fs";
import { DEPLOYMENTS, NEEDS, coverageMarkdown, coverageMatrix } from "../skills/redis-audit/coverage.mjs";

describe("coverage across deployments", () => {
  it("every rule declares what it needs, and nothing stale is listed", () => {
    const ids = new Set([...ALL_RULES.map((r) => r.id), "DF-FIT"]);
    for (const id of ids) expect(NEEDS[id], `${id} has no entry in coverage.mjs`).toBeDefined();
    for (const id of Object.keys(NEEDS)) expect(ids.has(id), `${id} is not a rule`).toBe(true);
  });
  it("every deployment answers every need, so a gap is always explained", () => {
    const needs = new Set(Object.values(NEEDS).flat());
    for (const [dep, cap] of Object.entries(DEPLOYMENTS)) for (const n of needs) expect(cap[n], `${dep} / ${n}`).toBeDefined();
  });
  it("shows the real gaps: no CPU on Redis Cloud free and Upstash, settings refused on hosted services", () => {
    const row = (id) => coverageMatrix().find((r) => r.rule === id);
    expect(row("CPU-MAIN")["Redis Cloud free"]).toMatch(/not available/);
    expect(row("CPU-MAIN")["Redis Cloud Pro"]).toBe("needs Prometheus");
    expect(row("CPU-MAIN")["self-hosted"]).toBe("measured");
    expect(row("PERSIST-CFG").Upstash).toMatch(/CONFIG GET/);
  });
  it("the table in DEPLOYMENTS.md is the generated one", () => {
    const md = readFileSync(new URL("../skills/redis-audit/DEPLOYMENTS.md", import.meta.url), "utf8");
    const block = /<!-- coverage:start -->\n([\s\S]*?)\n<!-- coverage:end -->/.exec(md)?.[1];
    expect(block).toBe(coverageMarkdown());
  });
});
