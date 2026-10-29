import { describe, expect, it } from "vitest";
import { evaluate, sortFindings } from "../src/rules/engine.js";
import type { Finding } from "../src/rules/types.js";
import { GB, MB, scenario } from "./helpers.js";

const get = (ev: ReturnType<typeof evaluate>, id: string): Finding => ev.findings.find((f) => f.rule === id)!;
const firing = (ev: ReturnType<typeof evaluate>) => ev.findings.filter((f) => f.status === "firing").map((f) => f.rule);

// A 10 GB cache that has run for 30 days and never used more than 15% of its memory.
const oversized = () => scenario({ maxmemory: 10 * GB, used: 1 * GB, peak: 1.5 * GB, uptimeDays: 30, cpuPct: 3, opsPerSec: 500, keys: 50_000, expires: 49_000 });
// A cache that is full and evicting with a poor hit rate.
const evicting = () => scenario({ maxmemory: 1000 * MB, used: 990 * MB, peak: 995 * MB, evictPerSec: 120, hitsPerSec: 1000, missesPerSec: 800, cpuPct: 20, keys: 200_000, expires: 190_000 });
const highMemEvicting = () => scenario({ maxmemory: 1000 * MB, used: 998 * MB, peak: 999 * MB, evictPerSec: 900, hitsPerSec: 900, missesPerSec: 900, cpuPct: 25, opsPerSec: 8000, keys: 500_000, expires: 480_000, mix: { get: 6000, set: 2000 } });

describe("different samples reach different conclusions", () => {
  it("oversized: flags possible oversizing, not eviction or pressure", () => {
    const ev = evaluate(oversized());
    const f = firing(ev);
    expect(f).toContain("OVERSIZED");
    expect(f).not.toContain("MEM-EVICTING");
    expect(f).not.toContain("MEM-NEAR-MAX");
    expect(get(ev, "OVERSIZED").confidence).toBe("snapshot_only");
    expect(get(ev, "OVERSIZED").summary).toMatch(/low confidence/);
    expect(get(ev, "OVERSIZED").caveat).toMatch(/14 days of provider metrics/);
  });

  it("evicting: flags eviction and a nearly full limit, not oversizing", () => {
    const ev = evaluate(evicting());
    const f = firing(ev);
    expect(f).toContain("MEM-EVICTING");
    expect(f).toContain("MEM-NEAR-MAX");
    expect(f).not.toContain("OVERSIZED");
    expect(get(ev, "MEM-EVICTING").evidence?.evictions_per_sec).toBeCloseTo(120, 0);
  });

  it("evictions during the window prove the limit was reached even if the final reading is lower", () => {
    const f = get(evaluate(scenario({ maxmemory: 1000 * MB, used: 760 * MB, evictPerSec: 500 })), "MEM-NEAR-MAX");
    expect(f.status).toBe("firing");
    expect(f.summary).toMatch(/keys were evicted/);
  });

  it("the two conclusions differ", () => {
    expect(firing(evaluate(oversized()))).not.toEqual(firing(evaluate(evicting())));
  });
});

describe("no invented savings", () => {
  it.each([["oversized", oversized], ["evicting", evicting], ["high-mem", highMemEvicting]])("%s mentions no dollars or savings", (_n, mk) => {
    const text = JSON.stringify(evaluate(mk()).findings);
    expect(text).not.toMatch(/\$\s?\d|\bUSD\b|\bsavings?\b|\bsave \d|per month|cost reduction/i);
  });
});

describe("headroom", () => {
  it("high memory + high evictions: memory breaks before CPU, with a test-environment load plan", () => {
    const ev = evaluate(highMemEvicting());
    const h = get(ev, "HEADROOM");
    expect(h.evidence?.breaks_first).toBe("memory");
    expect(h.summary).toMatch(/^memory breaks first/);
    expect(h.status).toBe("firing");
    expect(h.plan?.length).toBeGreaterThan(3);
    expect(h.plan!.join("\n")).toMatch(/TEST environment/);
    expect(h.plan!.join("\n")).toMatch(/memtier_benchmark/);
    expect(h.plan!.join("\n")).not.toMatch(/CONFIG SET|FLUSH|production instance/);
    expect(h.evidence?.network).toMatch(/not measured/);
  });

  it("a mostly idle, mostly empty instance has plenty of headroom", () => {
    const h = get(evaluate(scenario({ used: 50 * MB, cpuPct: 2 })), "HEADROOM");
    expect(h.status).toBe("ok");
  });

  it("CPU can break first when memory is fine", () => {
    const h = get(evaluate(scenario({ used: 50 * MB, cpuPct: 85 })), "HEADROOM");
    expect(h.evidence?.breaks_first).toBe("cpu");
  });
});

describe("workload-aware policy rules", () => {
  const queue = () => scenario({ policy: "noeviction", used: 970 * MB, mix: { blpop: 300, lpush: 300, get: 10 }, keys: 5000, expires: 0, hitsPerSec: 5, missesPerSec: 5 });

  it("noeviction on a queue is correct and not flagged as a mismatch", () => {
    const ev = evaluate(queue());
    expect(ev.workload.class).toBe("queue");
    expect(get(ev, "POLICY-MISMATCH").status).toBe("ok");
    expect(firing(ev)).not.toContain("TTL-COVERAGE");
    expect(get(ev, "MEM-NEAR-MAX").severity).toBe("high");
  });

  it("allkeys-lru on a queue is flagged", () => {
    const ev = evaluate(scenario({ policy: "allkeys-lru", mix: { blpop: 300, lpush: 300 } }));
    expect(get(ev, "POLICY-MISMATCH").status).toBe("firing");
  });

  it("noeviction on a cache is flagged", () => {
    const ev = evaluate(scenario({ policy: "noeviction", keys: 5000, expires: 4900, mix: { get: 1800, set: 200 } }));
    expect(ev.workload.class).toBe("cache");
    expect(get(ev, "POLICY-MISMATCH").status).toBe("firing");
  });

  it("volatile-lru with no TTLs behaves like noeviction", () => {
    const f = get(evaluate(scenario({ policy: "volatile-lru", keys: 10_000, expires: 0 })), "POLICY-MISMATCH");
    expect(f.status).toBe("firing");
    expect(f.summary).toMatch(/only evicts keys that have a TTL/);
  });

  it("GET/SET traffic alone does not make something a cache (a primary store looks the same)", () => {
    const ev = evaluate(scenario({ policy: "noeviction", keys: 5000, expires: 0, mix: { get: 1800, set: 200 } }));
    expect(ev.workload.class).toBe("unknown");
    expect(get(ev, "POLICY-MISMATCH").status).toBe("insufficient_data");
    expect(ev.workload.evidence.join(" ")).toMatch(/cache or a primary store equally/);
  });

  it("TTL coverage fires only for cache workloads", () => {
    expect(get(evaluate(scenario({ keys: 10_000, expires: 100, mix: { get: 1800, set: 200 }, policy: "allkeys-lru" })), "TTL-COVERAGE").status).toBe("firing");
    expect(get(evaluate(queue()), "TTL-COVERAGE").status).toBe("insufficient_data");
  });
});

describe("honesty about missing data", () => {
  it("OVERSIZED refuses to conclude from a young process", () => {
    const f = get(evaluate(scenario({ uptimeDays: 2, used: 10 * MB, peak: 20 * MB })), "OVERSIZED");
    expect(f.status).toBe("insufficient_data");
    expect(f.confidence).toBe("needs_history");
  });

  it("unlimited maxmemory falls back to system memory with a caveat", () => {
    const f = get(evaluate(scenario({ maxmemory: 0, used: 100 * MB })), "MEM-NEAR-MAX");
    expect(f.status).toBe("insufficient_data");
  });

  it("reports latency as unavailable instead of fine when histograms are missing", () => {
    expect(get(evaluate(scenario()), "LAT-COMMANDS").status).toBe("insufficient_data");
  });

  it("replica-only fields do not crash a standalone primary", () => {
    expect(get(evaluate(scenario()), "REPL-LAG").status).toBe("ok");
  });
});

describe("replication", () => {
  it("flags a replica further behind than the backlog", () => {
    const f = get(evaluate(scenario({ masterOffset: 50 * MB, backlog: 1 * MB, replicas: [{ offset: 10 * MB }] })), "REPL-LAG");
    expect(f.status).toBe("firing");
    expect(f.severity).toBe("high");
  });
  it("is quiet when replicas are caught up", () => {
    expect(get(evaluate(scenario({ masterOffset: 5000, replicas: [{ offset: 4990 }] })), "REPL-LAG").status).toBe("ok");
  });
  it("flags a replica that is not online", () => {
    expect(get(evaluate(scenario({ masterOffset: 5000, replicas: [{ offset: 4990, state: "wait_bgsave" }] })), "REPL-LAG").status).toBe("firing");
  });
});

describe("output ordering and counts", () => {
  it("sorts firing high before warn before ok", () => {
    const ev = evaluate(highMemEvicting());
    const s = sortFindings(ev.findings);
    expect(s[0].status).toBe("firing");
    expect(s[s.length - 1].status).not.toBe("firing");
    expect(ev.counts.total).toBe(ev.findings.length);
  });
  it("every finding names its sources and basis", () => {
    for (const f of evaluate(evicting()).findings) {
      expect(f.sources.length, f.rule).toBeGreaterThan(0);
      expect(["sourced", "heuristic"]).toContain(f.basis);
    }
  });
  it("is deterministic", () => {
    const a = JSON.stringify(evaluate(evicting()).findings);
    const b = JSON.stringify(evaluate(evicting()).findings);
    expect(a).toBe(b);
  });
});
