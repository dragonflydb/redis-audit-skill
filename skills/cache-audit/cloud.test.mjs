import { describe, expect, it } from "./test-expect.mjs";
import { aggregate } from "./cloud-types.mjs";
import { buildCloudSnapshot } from "./build.mjs";
import { evaluate } from "./engine.mjs";
const m = (max, extra = {}) => ({ max, points: 336, ...extra });
function cloud(over) {
    return {
        provider: "prometheus",
        product: "prometheus-redis",
        fetched_at: "2026-10-29T00:00:00.000Z",
        requested_days: 14,
        history_days: over.days ?? 14,
        engine: "redis",
        engine_version: "7.2.4",
        node_type_known: false,
        cluster_mode: "disabled",
        shards: 1,
        replicas_per_shard: over.replicas ?? 0,
        parameters: { maxmemory_policy: "allkeys-lru", source: { maxmemory_policy: "read" } },
        nodes: over.nodes ?? [{ id: "node-0", role: "primary", shard: 0, metrics: over.metrics ?? {} }],
        notes: [],
    };
}
const quiet = {
    EngineCPUUtilization: m(8, { avg: 4 }),
    DatabaseMemoryUsagePercentage: m(12),
    Evictions: m(0, { sum: 0 }),
    CurrConnections: m(55),
};
const run = (c) => {
    const s = buildCloudSnapshot(c);
    s.findings = evaluate(s).findings;
    return s;
};
const f = (s, id) => s.findings.find((x) => x.rule === id);
describe("aggregate", () => {
    it("peaks of maxima, mean of averages, total of sums, floor of minima", () => {
        const a = aggregate([
            { stat: "Maximum", values: [1, 9, 4] },
            { stat: "Average", values: [2, 4] },
            { stat: "Sum", values: [3, 3, 4] },
            { stat: "Minimum", values: [7, 5] },
        ]);
        expect(a).toMatchObject({ max: 9, avg: 3, sum: 10, min: 5, points: 3 });
    });
});
describe("cloud rules", () => {
    it("OVERSIZED: low peaks over 14 days say so, name no smaller option, and give no cost figure", () => {
        const o = f(run(cloud({ metrics: quiet })), "OVERSIZED");
        expect(o.status).toBe("firing");
        expect(o.severity).toBe("info");
        expect(o.confidence).toBe("history_window");
        expect(o.caveat).toMatch(/does not know this deployment's plan sizes/);
        expect(JSON.stringify(o)).not.toMatch(/\$\s?\d|\bUSD\b|\bsavings?\b|per month/i);
    });
    it("OVERSIZED: does not fire when CPU or evictions say otherwise", () => {
        expect(f(run(cloud({ metrics: { ...quiet, EngineCPUUtilization: m(55) } })), "OVERSIZED").status).toBe("ok");
        expect(f(run(cloud({ metrics: { ...quiet, Evictions: m(5, { sum: 10 }) } })), "OVERSIZED").status).toBe("ok");
    });
    it("OVERSIZED: refuses a verdict on a young history", () => {
        const o = f(run(cloud({ metrics: quiet, days: 3 })), "OVERSIZED");
        expect(o.status).toBe("insufficient_data");
        expect(o.summary).toMatch(/3 days/);
    });
    it("pressure: memory, CPU and evictions all fire from history", () => {
        const s = run(cloud({ metrics: { ...quiet, EngineCPUUtilization: m(93), DatabaseMemoryUsagePercentage: m(99), Evictions: m(500, { sum: 9000 }) } }));
        expect(f(s, "CLOUD-MEM").status).toBe("firing");
        expect(f(s, "CLOUD-CPU").severity).toBe("high");
        expect(f(s, "CLOUD-EVICTIONS").status).toBe("firing");
        expect(f(s, "OVERSIZED").status).toBe("ok");
    });
    it("headroom from history names the resource that breaks first", () => {
        const h = f(run(cloud({ metrics: { ...quiet, EngineCPUUtilization: m(80), DatabaseMemoryUsagePercentage: m(30) } })), "HEADROOM");
        expect(h.evidence?.breaks_first).toBe("cpu");
        expect(h.confidence).toBe("history_window");
        expect(h.plan.join("\n")).toMatch(/TEST environment/);
        expect(h.plan.join("\n")).not.toMatch(/of 0 ops\/s/); // found by an agent evaluation: never print a zero baseline
    });
    it("replicas are not counted as the load-bearing nodes", () => {
        const nodes = [
            { id: "node-0", role: "primary", shard: 0, metrics: quiet },
            { id: "node-1", role: "replica", shard: 0, metrics: { ...quiet, EngineCPUUtilization: m(99), DatabaseMemoryUsagePercentage: m(99) } },
        ];
        expect(f(run(cloud({ nodes, replicas: 1 })), "CLOUD-CPU").status).toBe("ok");
    });
    it("history only: INFO-dependent rules say insufficient_data rather than guessing", () => {
        const s = run(cloud({ metrics: quiet }));
        expect(f(s, "MEM-EVICTING").status).toBe("insufficient_data");
        expect(f(s, "MEM-EVICTING").summary).toMatch(/no INFO was read/);
        expect(s.nodes).toHaveLength(0);
    });
    it("cloud rules do not appear for non-cloud snapshots", async () => {
        const { scenario } = await import("./test-helpers.mjs");
        const s = scenario();
        expect(evaluate(s).findings.some((x) => x.rule.startsWith("CLOUD-"))).toBe(false);
    });
    it("the snapshot carries no identifiers from the metrics source", () => {
        const s = run(cloud({ metrics: quiet }));
        expect(JSON.stringify(s)).not.toMatch(/arn:|instance=|job=/);
    });
});
