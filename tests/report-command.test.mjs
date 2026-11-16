import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "./test-expect.mjs";
import { evaluate } from "../skills/redis-audit/engine.mjs";
import { buildReport, reportCommand } from "../skills/redis-audit/report.mjs";
import { MB, scenario } from "./test-helpers.mjs";

const withFindings = (s) => {
  s.findings = evaluate(s).findings;
  return s;
};
const save = (snap) => {
  const dir = mkdtempSync(join(tmpdir(), "redis-audit-report-test-"));
  const path = join(dir, "snap.json");
  writeFileSync(path, JSON.stringify(snap));
  return { dir, path };
};
const memoryScore = (md) => Number(/\| \*\*Memory and evictions\*\* \| \*\*(\d+)\*\*/.exec(md)?.[1]);

describe("key numbers", () => {
  it("renders a standalone server with no memory limit plainly, not as a cluster with NaN", () => {
    const md = buildReport(withFindings(scenario({ maxmemory: 0, used: 300 * MB, host: "cache.internal" }))).markdown;
    const line = md.split("\n").find((l) => l.startsWith("| Memory |"));
    expect(line).toMatch(/300 MB used, with no memory limit set/);
    expect(line).not.toMatch(/NaN|undefined|cluster/);
  });
  it("does not quote a single main thread for Dragonfly, which runs commands on every thread", () => {
    const s = withFindings(scenario({ cpuPct: 50 }));
    expect(buildReport(s).markdown).toMatch(/Busiest Redis thread/);
    s.meta.engine = "dragonfly";
    expect(buildReport(s).markdown).not.toMatch(/Busiest Redis thread/);
  });
});

describe("coverage", () => {
  it("says which primaries could not be read, so the scores are not taken for the whole cluster", () => {
    const s = scenario({});
    s.nodes = [s.nodes[0], { ...s.nodes[0], id: "node-1" }];
    s.unavailable = [{ section: "node-2", reason: "unreachable (TIMEOUT)" }];
    s.findings = evaluate(s).findings;
    expect(buildReport(s).markdown).toMatch(/\*\*Coverage:\*\* 2 of 3 primaries could be read\. The numbers, scores and findings below cover only those 2\./);
    const whole = scenario({});
    whole.findings = evaluate(whole).findings;
    expect(buildReport(whole).markdown).not.toMatch(/Coverage:/);
  });
});

describe("the report command", () => {
  it("scores with the threshold overrides saved in the snapshot, and says which weights it used", () => {
    const s = withFindings(scenario({ maxmemory: 1000 * MB, used: 995 * MB, evictPerSec: 100 }));
    const base = save(s);
    const defaults = join(base.dir, "default.md");
    reportCommand([base.path, "--out", defaults]);
    s.meta.threshold_overrides = { score_deduct_high: 80, score_deduct_warn: 50, score_deduct_info: 10 };
    const over = save(s);
    const overridden = join(over.dir, "over.md");
    reportCommand([over.path, "--out", overridden]);
    const a = readFileSync(defaults, "utf8");
    const b = readFileSync(overridden, "utf8");
    expect(memoryScore(b)).toBeLessThan(memoryScore(a));
    expect(b).toMatch(/loses 80 points for each High problem, 50 for each Medium and 10 for each Low/);
  });

  it("writes to a private, randomly named folder by default, and never to the same place twice", () => {
    const { path } = save(withFindings(scenario({})));
    const first = reportCommand([path]).report;
    const second = reportCommand([path]).report;
    expect(first).not.toBe(second);
    expect(basename(dirname(first))).toMatch(/^redis-audit-report-/);
    expect(statSync(dirname(first)).mode & 0o777).toBe(0o700);
    expect(statSync(first).mode & 0o777).toBe(0o600);
  });

  it("still writes an explicit --out path where asked, replacing what is there", () => {
    const { dir, path } = save(withFindings(scenario({})));
    const out = join(dir, "mine.md");
    writeFileSync(out, "old");
    reportCommand([path, "--out", out]);
    expect(readFileSync(out, "utf8")).toMatch(/^# Redis health report/);
  });
});
