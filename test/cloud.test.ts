import { describe, expect, it } from "vitest";
import { nodeTypeTable } from "../src/collect/cloud-aws.js";
import { aggregate, type CloudData, type CloudNode } from "../src/collect/cloud-types.js";
import { buildCloudSnapshot, type Snapshot } from "../src/snapshot/build.js";
import { evaluate } from "../src/rules/engine.js";
import { smallerNodeType } from "../src/rules/cloud.js";
import type { Finding } from "../src/rules/types.js";

const m = (max: number, extra: Record<string, number> = {}) => ({ max, points: 336, ...extra });

function cloud(over: { type?: string; days?: number; metrics?: CloudNode["metrics"]; nodes?: CloudNode[]; replicas?: number }): CloudData {
  const type = over.type ?? "cache.r7g.large";
  const info = nodeTypeTable()[type];
  return {
    provider: "aws",
    fetched_at: "2026-10-29T00:00:00.000Z",
    requested_days: 14,
    history_days: over.days ?? 14,
    engine: "redis",
    engine_version: "7.1.0",
    node_type: type,
    node_type_known: !!info,
    node_maxmemory: info?.maxmemory,
    network_baseline_gbps: info?.network_baseline_gbps,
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
  DatabaseMemoryUsageCountedForEvictPercentage: m(12, { avg: 9 }),
  DatabaseMemoryUsagePercentage: m(12),
  Evictions: m(0, { sum: 0 }),
  NetworkBaselineUsageInPercentage: m(3),
  NetworkBaselineUsageOutPercentage: m(4),
  TrafficManagementActive: m(0, { sum: 0 }),
  CurrConnections: m(55),
};
const run = (c: CloudData): Snapshot => {
  const s = buildCloudSnapshot(c);
  const ev = evaluate(s);
  s.findings = ev.findings;
  return s;
};
const f = (s: Snapshot, id: string): Finding => s.findings.find((x) => x.rule === id)!;

describe("node type table", () => {
  it("has 103 types, each with a positive maxmemory", () => {
    const t = nodeTypeTable();
    expect(Object.keys(t)).toHaveLength(103);
    for (const [k, v] of Object.entries(t)) {
      expect(k).toMatch(/^cache\.[a-z0-9]+\.[0-9a-z]+$/);
      expect(v.maxmemory, k).toBeGreaterThan(0);
    }
  });
  it("spot checks against values printed on the AWS page", () => {
    expect(nodeTypeTable()["cache.r5.large"].maxmemory).toBe(14037181030);
    expect(nodeTypeTable()["cache.t4g.micro"].maxmemory).toBe(536870912);
    expect(nodeTypeTable()["cache.m7g.large"].maxmemory).toBe(6854542746);
  });
  it("within a family, maxmemory grows with size", () => {
    const r7 = Object.entries(nodeTypeTable()).filter(([k]) => k.startsWith("cache.r7g.")).sort((a, b) => a[1].maxmemory - b[1].maxmemory).map(([k]) => k);
    expect(r7[0]).toBe("cache.r7g.large");
    expect(r7[r7.length - 1]).toBe("cache.r7g.16xlarge");
  });
});

describe("smallerNodeType", () => {
  it("picks the next size down in the same family", () => {
    expect(smallerNodeType("cache.r7g.xlarge")).toMatchObject({ type: "cache.r7g.large", kind: "same family" });
  });
  it("falls back to the labelled sibling family at the smallest size", () => {
    expect(smallerNodeType("cache.r7g.large")).toMatchObject({ type: "cache.m7g.large", kind: "sibling family" });
  });
  it("returns nothing for the smallest type or an unknown type", () => {
    expect(smallerNodeType("cache.t4g.micro")).toBeUndefined();
    expect(smallerNodeType("cache.zz.large")).toBeUndefined();
  });
});

describe("aggregate", () => {
  it("peaks of maxima, mean of averages, total of sums, floor of minima", () => {
    const a = aggregate([{ stat: "Maximum", values: [1, 9, 4] }, { stat: "Average", values: [2, 4] }, { stat: "Sum", values: [10, 20] }, { stat: "Minimum", values: [5, 3] }]);
    expect(a).toMatchObject({ max: 9, avg: 3, sum: 30, min: 3, points: 3 });
  });
});

describe("cloud rules", () => {
  it("OVERSIZED: low peaks over 14 days name a smaller node the peak fits on, with no cost figure", () => {
    const o = f(run(cloud({ metrics: quiet })), "OVERSIZED");
    expect(o.status).toBe("firing");
    expect(o.confidence).toBe("history_window");
    expect(o.evidence?.candidate_node_type).toBe("cache.m7g.large");
    expect(o.evidence?.candidate_kind).toBe("sibling family");
    expect(Number(o.evidence?.peak_memory_pct_on_candidate)).toBeLessThan(70);
    expect(o.caveat).toMatch(/vCPU/);
    expect(JSON.stringify(o)).not.toMatch(/\$\s?\d|\bUSD\b|\bsavings?\b|per month/i);
  });

  it("OVERSIZED: does not fire when CPU, evictions or network say otherwise", () => {
    expect(f(run(cloud({ metrics: { ...quiet, EngineCPUUtilization: m(55) } })), "OVERSIZED").status).toBe("ok");
    expect(f(run(cloud({ metrics: { ...quiet, Evictions: m(5, { sum: 10 }) } })), "OVERSIZED").status).toBe("ok");
    expect(f(run(cloud({ metrics: { ...quiet, NetworkBaselineUsageInPercentage: m(80) } })), "OVERSIZED").status).toBe("ok");
  });

  it("OVERSIZED: refuses a verdict on a young cluster", () => {
    const o = f(run(cloud({ metrics: quiet, days: 3 })), "OVERSIZED");
    expect(o.status).toBe("insufficient_data");
    expect(o.summary).toMatch(/3 days/);
  });

  it("OVERSIZED: stays ok when the peak would not fit on the smaller type", () => {
    // 28% of an r7g.xlarge is ~56% of an r7g.large: fits at the default 70% limit, not at a stricter 40%
    const c = cloud({ type: "cache.r7g.xlarge", metrics: { ...quiet, DatabaseMemoryUsageCountedForEvictPercentage: m(28) } });
    const s = buildCloudSnapshot(c);
    expect(evaluate(s).findings.find((x) => x.rule === "OVERSIZED")!.status).toBe("firing");
    const strict = evaluate(s, { oversized_candidate_max_pct: 40 }).findings.find((x) => x.rule === "OVERSIZED")!;
    expect(strict.status).toBe("ok");
    expect(strict.summary).toMatch(/would not fit comfortably/);
  });

  it("pressure: memory, CPU, evictions and network all fire from history", () => {
    const s = run(cloud({ type: "cache.m6g.large", metrics: { ...quiet, EngineCPUUtilization: m(93), DatabaseMemoryUsageCountedForEvictPercentage: m(99), Evictions: m(500, { sum: 9000 }), NetworkBandwidthInAllowanceExceeded: m(100, { sum: 400 }), NetworkBaselineUsageInPercentage: m(120), TrafficManagementActive: m(1, { sum: 3 }) } }));
    expect(f(s, "CLOUD-MEM").status).toBe("firing");
    expect(f(s, "CLOUD-CPU").severity).toBe("high");
    expect(f(s, "CLOUD-EVICTIONS").status).toBe("firing");
    expect(f(s, "NET-THROTTLE").status).toBe("firing");
    expect(f(s, "OVERSIZED").status).toBe("ok");
  });

  it("headroom from history names the resource that breaks first, including network", () => {
    const h = f(run(cloud({ metrics: { ...quiet, NetworkBaselineUsageInPercentage: m(90), DatabaseMemoryUsageCountedForEvictPercentage: m(40) } })), "HEADROOM");
    expect(h.evidence?.breaks_first).toBe("network");
    expect(h.confidence).toBe("history_window");
    expect(h.plan!.join("\n")).toMatch(/TEST environment/);
    expect(h.plan!.join("\n")).toMatch(/no command mix/);
    expect(h.plan!.join("\n")).not.toMatch(/of 0 ops\/s/); // found by an agent evaluation: never print a zero baseline
    expect(h.plan!.join("\n")).toMatch(/your observed peak/);
  });

  it("network-first headroom tells you to watch bandwidth, not connections", () => {
    const h = f(run(cloud({ metrics: { ...quiet, NetworkBaselineUsageInPercentage: m(90), DatabaseMemoryUsageCountedForEvictPercentage: m(40) } })), "HEADROOM");
    expect(h.plan!.join("\n")).toMatch(/Network is expected to break first: watch the provider's bandwidth metrics/);
    expect(h.plan!.join("\n")).not.toMatch(/connected_clients/);
  });

  it("burstable nodes: credit exhaustion fires only for t3/t4g", () => {
    const low = { CPUCreditBalance: { min: 2, max: 288, points: 336 } };
    expect(f(run(cloud({ type: "cache.t4g.small", metrics: { ...quiet, ...low } })), "BURST-CREDITS").status).toBe("firing");
    expect(f(run(cloud({ type: "cache.r7g.large", metrics: { ...quiet, ...low } })), "BURST-CREDITS").status).toBe("ok");
  });

  it("host memory pressure: low FreeableMemory fires", () => {
    const s = run(cloud({ metrics: { ...quiet, FreeableMemory: { min: 50 * 1048576, points: 336 } } }));
    expect(f(s, "CLOUD-SWAP").status).toBe("firing");
  });

  it("replicas are not counted as the load-bearing nodes", () => {
    const nodes: CloudNode[] = [
      { id: "node-0", role: "primary", shard: 0, metrics: quiet },
      { id: "node-1", role: "replica", shard: 0, metrics: { ...quiet, EngineCPUUtilization: m(99), DatabaseMemoryUsageCountedForEvictPercentage: m(99) } },
    ];
    expect(f(run(cloud({ nodes, replicas: 1 })), "CLOUD-CPU").status).toBe("ok");
  });

  it("cloud-only: INFO-dependent rules say insufficient_data rather than guessing", () => {
    const s = run(cloud({ metrics: quiet }));
    expect(f(s, "MEM-EVICTING").status).toBe("insufficient_data");
    expect(f(s, "MEM-EVICTING").summary).toMatch(/no INFO was read/);
    expect(s.nodes).toHaveLength(0);
  });

  it("cloud rules do not appear for non-cloud snapshots", async () => {
    const { scenario } = await import("./helpers.js");
    const s = scenario();
    expect(evaluate(s).findings.some((x) => x.rule.startsWith("CLOUD-") || x.rule === "NET-THROTTLE")).toBe(false);
  });

  it("the snapshot carries no provider identifiers", () => {
    const s = run(cloud({ metrics: quiet }));
    expect(JSON.stringify(s)).not.toMatch(/arn:|ReplicationGroupId|CacheClusterId|-rg/);
  });
});

// eval "$(scripts/it-moto.sh)" && npm test      (moto emulates the AWS APIs; this is not real AWS)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const moto = process.env.DFLY_TEST_MOTO;
const bin = new URL("../bin/dfly.js", import.meta.url).pathname;
function cli(args: string[]): { out: string; status: number } {
  try {
    return { out: execFileSync("node", [bin, "doctor", "--region", "us-east-1", ...args], { env: { ...process.env, DFLY_AWS_ENDPOINT: moto!, AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), status: 0 };
  } catch (e) {
    return { out: (e as { stdout: string }).stdout ?? "", status: (e as { status: number }).status };
  }
}
describe.skipIf(!moto)("--cloud aws against an emulator", { timeout: 60000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dfly-cloud-"));
  it("oversized group: reads 14 days and suggests a smaller type, leaking no ids", () => {
    const out = join(dir, "a.json");
    expect(cli(["--cloud", "aws", "--replication-group", "dfly-rg", "--out", out]).status).toBe(0);
    const text = readFileSync(out, "utf8");
    const s = JSON.parse(text) as Snapshot;
    expect(s.cloud?.history_days).toBe(14);
    expect(s.cloud?.node_type).toBe("cache.r7g.large");
    expect(f(s, "OVERSIZED").status).toBe("firing");
    expect(f(s, "OVERSIZED").evidence?.candidate_node_type).toBe("cache.m7g.large");
    for (const id of ["dfly-rg", "dfly-rg-001"]) expect(text).not.toContain(id);
  });
  it("pressured group: memory, CPU, evictions and network fire; oversized does not", () => {
    const out = join(dir, "b.json");
    expect(cli(["--cloud", "aws", "--replication-group", "hot-rg", "--out", out]).status).toBe(0);
    const s = JSON.parse(readFileSync(out, "utf8")) as Snapshot;
    for (const id of ["CLOUD-MEM", "CLOUD-CPU", "CLOUD-EVICTIONS", "NET-THROTTLE"]) expect(f(s, id).status, id).toBe("firing");
    expect(f(s, "OVERSIZED").status).toBe("ok");
  });
  it("throughput, read/write mix, network and latency: the rates match what was seeded, and the checks respond", () => {
    const quiet = join(dir, "t1.json");
    const busy = join(dir, "t2.json");
    expect(cli(["--cloud", "aws", "--replication-group", "dfly-rg", "--out", quiet]).status).toBe(0);
    expect(cli(["--cloud", "aws", "--replication-group", "hot-rg", "--out", busy]).status).toBe(0);
    const q = JSON.parse(readFileSync(quiet, "utf8")) as Snapshot;
    const b = JSON.parse(readFileSync(busy, "utf8")) as Snapshot;
    // seeded as 12,000..36,000 and 2.4M..5.4M commands per minute
    const qm = q.cloud!.nodes[0].metrics;
    expect(qm.OpsPerSec.max).toBeCloseTo(600, 0);
    expect(qm.OpsPerSec.avg).toBeGreaterThan(350);
    expect(qm.OpsPerSec.avg).toBeLessThan(450);
    expect(b.cloud!.nodes[0].metrics.OpsPerSec.max).toBeCloseTo(90_000, -1);
    expect(qm.ReadLatencyUs.max).toBe(90);
    expect(f(q, "CLOUD-THROUGHPUT").status).toBe("ok");
    expect(f(q, "CLOUD-LATENCY").status).toBe("ok");
    expect(f(b, "CLOUD-LATENCY").status).toBe("firing");
    expect(f(b, "CLOUD-THROUGHPUT").summary).toMatch(/implies about [\d,]+ ops\/s if CPU is the limit/);
    expect((f(b, "HEADROOM").plan ?? []).join(" ")).toMatch(/1 write per 4 reads \(from the provider's read and write counts\)/);
  });
  it("unknown group gives a clear error", () => {
    const r = cli(["--cloud", "aws", "--replication-group", "nope"]);
    expect(r.out).toContain("AWS_NOT_FOUND");
  });
});
