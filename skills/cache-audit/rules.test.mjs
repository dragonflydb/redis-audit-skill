import { describe, expect, it } from "./test-expect.mjs";
import { evaluate, sortFindings } from "./engine.mjs";
import { buildSnapshot } from "./build.mjs";
import { mapInfo } from "./map-allowlist.mjs";
import { parseInfo } from "./parse-info.mjs";
import { GB, MB, infoText, scenario } from "./test-helpers.mjs";
const get = (ev, id) => ev.findings.find((f) => f.rule === id);
const firing = (ev) => ev.findings.filter((f) => f.status === "firing").map((f) => f.rule);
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
        expect(get(ev, "OVERSIZED").caveat).toMatch(/14 days of metrics/);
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
        expect(h.plan.join("\n")).toMatch(/TEST environment/);
        expect(h.plan.join("\n")).toMatch(/memtier_benchmark/);
        expect(h.plan.join("\n")).not.toMatch(/CONFIG SET|FLUSH|production instance/);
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
describe("CACHE-HIT-RATE", () => {
    it("fires when a full, evicting cache serves mostly misses, and says so", () => {
        const f = get(evaluate(scenario({ maxmemory: 64 * MB, used: 64 * MB, evictPerSec: 4000, hitsPerSec: 0, missesPerSec: 19000, opsPerSec: 19000, mix: { get: 15000, set: 4000 } })), "CACHE-HIT-RATE");
        expect(f.status).toBe("firing");
        expect(f.summary).toMatch(/evicting .* still not serving most reads/);
        expect(f.caveat).toMatch(/never written to the cache/);
    });
    it("is ok on a healthy cache", () => {
        expect(get(evaluate(scenario({ hitsPerSec: 1800, missesPerSec: 200 })), "CACHE-HIT-RATE").status).toBe("ok");
    });
    it("does not judge a queue by hit rate", () => {
        const f = get(evaluate(scenario({ policy: "noeviction", hitsPerSec: 0, missesPerSec: 500, mix: { blpop: 1000, lpush: 1000 } })), "CACHE-HIT-RATE");
        expect(f.status).toBe("ok");
        expect(f.summary).toMatch(/not a health signal/);
    });
    it("says insufficient_data when there is almost no read traffic", () => {
        const f = get(evaluate(scenario({ hitsPerSec: 0, missesPerSec: 2, opsPerSec: 2, mix: { get: 2 } })), "CACHE-HIT-RATE");
        expect(f.status).toBe("insufficient_data");
    });
});
describe("young instances", () => {
    const young = () => scenario({ uptimeDays: 100 / 86400, keys: 10000, expires: 0, hitsPerSec: 0, missesPerSec: 5000, opsPerSec: 5000, mix: { get: 5000 } });
    it("caveats findings about key mix and hit rate", () => {
        const ev = evaluate(young());
        for (const id of ["TTL-COVERAGE", "CACHE-HIT-RATE"]) {
            expect(get(ev, id).status, id).toBe("firing");
            expect(get(ev, id).caveat, id).toMatch(/up only 100s/);
        }
    });
    it("does not caveat the same finding on an old instance", () => {
        const ev = evaluate(scenario({ uptimeDays: 30, keys: 10000, expires: 0 }));
        expect(get(ev, "TTL-COVERAGE").caveat ?? "").not.toMatch(/up only/);
    });
});
describe("counter resets during the sample", () => {
    const build = (t0, t1) => {
        const base = { redis_version: "7.2.4", role: "master", maxmemory: 100 * MB, maxmemory_policy: "allkeys-lru", used_memory: 96 * MB, used_memory_rss: 98 * MB, connected_clients: 10, maxclients: 10000, used_cpu_sys_main_thread: 100, used_cpu_user_main_thread: 100 };
        const mk = (f) => mapInfo(parseInfo(infoText({ ...base, ...f }, { keys: 1000, expires: 1000 })));
        return buildSnapshot({ t0: mk(t0), t1: mk(t1), window_s: 60, extras0: { slowlog_len: 0 }, extras1: { slowlog_len: 0 }, probes: [] }, { host: "cache.internal", warnings: [] });
    };
    const grown = { uptime_in_seconds: 5000, total_commands_processed: 1_000_000, total_connections_received: 5000, evicted_keys: 100, keyspace_hits: 800, keyspace_misses: 200, total_net_input_bytes: 5e9 };
    it("a restart or CONFIG RESETSTAT yields no rates and says why, never a negative number", () => {
        const snap = build(grown, { ...grown, uptime_in_seconds: 5060, total_commands_processed: 4_000, total_connections_received: 20, evicted_keys: 0, keyspace_hits: 3, keyspace_misses: 1, total_net_input_bytes: 1e6 });
        const d = snap.nodes[0].derived;
        expect(d.counters_reset).toBe(true);
        for (const k of ["ops_per_sec", "evictions_per_sec", "hit_rate_window", "net_in_bytes_per_sec", "conn_churn_per_sec"])
            expect(d[k], k).toBeUndefined();
        const ev = evaluate(snap);
        for (const id of ["MEM-EVICTING", "CPU-MAIN", "CONN-CHURN", "CACHE-HIT-RATE"]) {
            expect(get(ev, id).status, id).toBe("insufficient_data");
            expect(get(ev, id).summary, id).toMatch(/restarted, failed over or had its stats reset/);
        }
        // facts that need no second read are still reported
        expect(get(ev, "MEM-NEAR-MAX").status).toBe("firing");
    });
    it("a restart is also caught when only uptime went backwards", () => {
        const snap = build(grown, { ...grown, uptime_in_seconds: 30 });
        expect(snap.nodes[0].derived.counters_reset).toBe(true);
    });
    it("an ordinary sample is unaffected", () => {
        const snap = build(grown, { ...grown, uptime_in_seconds: 5060, total_commands_processed: 1_060_000, total_connections_received: 5060 });
        const d = snap.nodes[0].derived;
        expect(d.counters_reset).toBeUndefined();
        expect(d.ops_per_sec).toBeCloseTo(1000, 0);
    });
    it("main-thread CPU never reads above 100% (timing skew between the two reads)", () => {
        const snap = build({ ...grown }, { ...grown, uptime_in_seconds: 5060, used_cpu_sys_main_thread: 130, used_cpu_user_main_thread: 130 });
        expect(snap.nodes[0].derived.cpu_main_pct).toBe(100);
    });
});
