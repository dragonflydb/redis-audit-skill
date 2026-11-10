import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { azureSkus, collectAzure, parseResourceId } from "../src/collect/cloud-azure.js";
import { defaultTokenDeps } from "../src/collect/tokens.js";
import { buildCloudSnapshot, type Snapshot } from "../src/snapshot/build.js";
import { evaluate } from "../src/rules/engine.js";
import { RG, SUB, rid, startAzureFake, type AzureFake, type AzureFakeOptions } from "./fakes/azure.js";

let fake: AzureFake | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});
const run = async (o: AzureFakeOptions, name: string, kind: "redis" | "redisEnterprise" = "redis") => {
  fake = await startAzureFake(o);
  return collectAzure({ resourceId: rid(name, kind), days: 14, deps: { ...defaultTokenDeps(), env: fake.env } });
};
const analyse = (d: Awaited<ReturnType<typeof collectAzure>>["data"]): Snapshot => {
  const s = buildCloudSnapshot(d);
  s.findings = evaluate(s).findings;
  return s;
};
const f = (s: Snapshot, id: string) => s.findings.find((x) => x.rule === id)!;

describe("azure SKU table and resource ids", () => {
  it("matches Microsoft's published numbers", () => {
    const t = azureSkus();
    expect(t.P2).toMatchObject({ memory_gb: 13, vcpus: 4, expected_network_mbps: 3000, max_clients: 15000 });
    expect(t.C0).toMatchObject({ memory_gb: 0.25, vcpus: null, max_clients: 256 });
    expect(t.C6.max_clients).toBe(20000);
    expect(Object.keys(t)).toHaveLength(12);
  });
  it("parses both resource id forms and rejects anything else", () => {
    expect(parseResourceId(rid("a"))).toMatchObject({ subscription: SUB, resourceGroup: RG, kind: "redis", name: "a" });
    expect(parseResourceId(rid("b", "redisEnterprise")).kind).toBe("redisenterprise");
    expect(() => parseResourceId("/subscriptions/x/resourceGroups/y/providers/Microsoft.Storage/storageAccounts/z")).toThrow(/not a Microsoft.Cache/);
  });
});

describe("Azure Cache for Redis (non-clustered)", () => {
  it("reads config, 14 days of hourly metrics, and maps them to the common names", async () => {
    const { data } = await run({ profile: "oversized" }, "cache-p2");
    expect(data).toMatchObject({ provider: "azure", product: "azure-cache", node_type: "P2", vcpus: 4, max_clients: 15000, shards: 1, replicas_per_shard: 1 });
    expect(data.parameters.maxmemory_policy).toBe("allkeys-lru");
    expect(data.history_days).toBeGreaterThanOrEqual(13.9);
    const m = data.nodes[0].metrics;
    expect(m.DatabaseMemoryUsagePercentage.max).toBeGreaterThan(13);
    expect(m.EngineCPUUtilization.max).toBeGreaterThan(7); // serverLoad
    expect(m.Evictions.sum).toBe(0);
    expect(m.CacheHitRate.avg).toBeGreaterThan(90);
    expect(m.NetworkBaselineUsageOutPercentage.max).toBeGreaterThan(0); // cacheRead vs expected Mbps
  });

  it("is honest about what Azure does not say", async () => {
    const { data } = await run({ profile: "oversized" }, "cache-c5");
    const notes = data.notes.join(" ");
    expect(data.parameters.maxmemory_policy).toBeUndefined(); // not returned -> unknown, not assumed
    expect(notes).toMatch(/maxmemory-policy was not returned/);
    expect(notes).toMatch(/relative to maxmemory or excludes the reserved memory is not stated/);
    expect(notes).toMatch(/not guaranteed and has no SLA/);
    expect(notes).toMatch(/nominal size/);
  });

  it("oversized: suggests the next smaller SKU in the family, checking memory, connections and bandwidth", async () => {
    const { data } = await run({ profile: "oversized" }, "cache-p2");
    const o = f(analyse(data), "OVERSIZED");
    expect(o.status).toBe("firing");
    expect(o.evidence?.candidate_node_type).toBe("P1 (6 GB)");
    expect(Number(o.evidence?.peak_memory_pct_on_candidate)).toBeGreaterThan(20);
    expect(Number(o.evidence?.peak_memory_pct_on_candidate)).toBeLessThan(70);
    expect(o.evidence?.peak_connections_pct_on_candidate).toBeDefined();
    expect(o.caveat).toMatch(/nominal size|reserves 10%/);
    expect(JSON.stringify(o)).not.toMatch(/\$\s?\d|\bUSD\b|\bsavings?\b/i);
  });

  it("pressured: memory, CPU (server load), evictions, connections fire", async () => {
    const { data } = await run({ profile: "pressured" }, "cache-p2");
    const s = analyse(data);
    for (const id of ["CLOUD-MEM", "CLOUD-CPU", "CLOUD-EVICTIONS", "CLOUD-CONN"]) expect(f(s, id)?.status, id).toBe("firing");
    expect(f(s, "CLOUD-CONN").evidence?.limit).toBe(15000);
    expect(f(s, "OVERSIZED").status).toBe("ok");
    expect(s.findings.find((x) => x.rule === "NET-THROTTLE")).toBeUndefined(); // AWS-only
  });

  it("retries a throttled (529) metrics call", async () => {
    const { data } = await run({ profile: "oversized", throttleFirst: true }, "cache-p2");
    expect(data.nodes[0].metrics.DatabaseMemoryUsagePercentage).toBeDefined();
    expect(fake!.requests.filter((r) => r.includes("/metrics")).length).toBeGreaterThanOrEqual(2);
  });

  it("falls back to smaller windows when the full timespan is rejected", async () => {
    const { data } = await run({ profile: "oversized", maxSpanDays: 1 }, "cache-p2");
    expect(data.history_days).toBeGreaterThanOrEqual(13);
    expect(fake!.requests.filter((r) => r.includes("/metrics")).length).toBeGreaterThan(10);
    expect(data.nodes[0].metrics.DatabaseMemoryUsagePercentage.points).toBeGreaterThan(300);
  });
});

describe("Azure Cache for Redis (clustered Premium)", () => {
  it("uses the instance-based names split by ShardId and reports one node per shard, so the hot shard shows", async () => {
    const { data } = await run({ profile: "pressured" }, "cache-clustered");
    expect(data.shards).toBe(3);
    expect(data.nodes).toHaveLength(3);
    const cpu = data.nodes.map((n) => n.metrics.EngineCPUUtilization.max!);
    expect(cpu[1]).toBeGreaterThan(cpu[0]); // shard 1 is the hot one in the fake
    expect(fake!.requests.some((r) => r.includes("%24filter=ShardId+eq+%27*%27") || r.includes("$filter=ShardId"))).toBe(true);
    // the rules take the hottest primary
    const s = analyse(data);
    expect(Number(f(s, "CLOUD-CPU").evidence?.peak_engine_cpu_pct)).toBeCloseTo(Math.max(...cpu), 0);
  });
});

describe("shard skew from provider history", () => {
  it("names the hot shard and says whether it looks like traffic or data skew", async () => {
    const { data } = await run({ profile: "pressured" }, "cache-clustered");
    const k = f(analyse(data), "CLOUD-SKEW");
    expect(k.status).toBe("firing");
    expect(k.summary).toMatch(/node-1/);
    expect(k.summary).toMatch(/hot key or hot slot/);
    expect(k.evidence?.hottest_by_cpu).toBe("node-1");
  });
  it("a single or aggregated node reports nothing to compare", async () => {
    const { data } = await run({ profile: "oversized" }, "cache-p2");
    expect(f(analyse(data), "CLOUD-SKEW").summary).toMatch(/cannot be compared/);
  });
  it("percent metrics stay within 0..100 like the real service", async () => {
    const { data } = await run({ profile: "pressured" }, "cache-clustered");
    for (const n of data.nodes) expect(n.metrics.EngineCPUUtilization.max!).toBeLessThanOrEqual(100);
  });
});

describe("Azure Managed Redis", () => {
  it("reads cluster + database, normalizes the eviction policy, and treats evictions as a per-second rate", async () => {
    const { data } = await run({ profile: "pressured" }, "mr-balanced", "redisEnterprise");
    expect(data).toMatchObject({ product: "azure-managed-redis", node_type: "Balanced_B5", node_type_known: false, replicas_per_shard: 1, cluster_mode: "enabled" });
    expect(data.parameters.maxmemory_policy).toBe("allkeys-lru"); // AllKeysLRU
    expect(data.nodes[0].metrics.Evictions.sum).toBeGreaterThan(0);
    expect(data.notes.join(" ")).toMatch(/not in dfly's table/);
  });

  it("makes no capacity-based smaller-size suggestion (Microsoft does not publish the mapping)", async () => {
    const { data } = await run({ profile: "oversized" }, "mr-balanced", "redisEnterprise");
    const o = f(analyse(data), "OVERSIZED");
    expect(o.status).toBe("firing");
    expect(o.summary).toMatch(/knows no smaller option/);
    expect(o.evidence?.candidate_node_type).toBeUndefined();
  });
});

describe("azure errors", () => {
  it("unknown cache -> AZURE_NOT_FOUND", async () => {
    await expect(run({ profile: "oversized" }, "nope")).rejects.toMatchObject({ code: "AZURE_NOT_FOUND" });
  });
  it("AuthorizationFailed -> AZURE_ACCESS_DENIED", async () => {
    fake = await startAzureFake({ profile: "oversized" });
    await expect(collectAzure({ resourceId: rid("cache-p2", "redis", "denied-rg"), days: 14, deps: { ...defaultTokenDeps(), env: fake.env } })).rejects.toMatchObject({ code: "AZURE_ACCESS_DENIED" });
  });
  it("a bad token -> AZURE_AUTH_FAILED", async () => {
    fake = await startAzureFake({ profile: "oversized" });
    await expect(collectAzure({ resourceId: rid("cache-p2"), days: 14, deps: { ...defaultTokenDeps(), env: { ...fake.env, DFLY_AZURE_ACCESS_TOKEN: "expired" } } })).rejects.toMatchObject({ code: "AZURE_AUTH_FAILED" });
  });
});

describe("azure through the real CLI", () => {
  const bin = new URL("../bin/dfly.js", import.meta.url).pathname;
  it("accepts --subscription/--resource-group/--name and writes a snapshot with no ids or token", async () => {
    fake = await startAzureFake({ profile: "oversized" });
    const out = join(mkdtempSync(join(tmpdir(), "dfly-az-")), "s.json");
    const stdout = await new Promise<string>((resolve) =>
      execFile("node", [bin, "doctor", "--cloud", "azure", "--subscription", SUB, "--resource-group", RG, "--name", "cache-p2", "--out", out], { env: { PATH: process.env.PATH!, HOME: mkdtempSync(join(tmpdir(), "h-")), ...fake!.env } }, (_e, so) => resolve(so)),
    );
    expect(stdout).toContain("azure-cache");
    const text = readFileSync(out, "utf8");
    for (const needle of [SUB, RG, "cache-p2", "test-azure-token"]) expect(text, needle).not.toContain(needle);
    expect(f(JSON.parse(text) as Snapshot, "OVERSIZED").status).toBe("firing");
  }, 60000);
  it("missing flags -> a usage error", async () => {
    const stdout = await new Promise<string>((resolve) => execFile("node", [bin, "doctor", "--cloud", "azure"], (_e, so) => resolve(so)));
    expect(stdout).toContain("--azure-resource-id");
  });
});

describe("throughput, network and latency (Azure Cache for Redis and Azure Managed Redis)", () => {
  it("Cache for Redis: ops/s is read as a rate; get/set Totals per hour become per-second; cacheRead is outbound traffic", async () => {
    const { data } = await run({ profile: "pressured" }, "cache-p2");
    const m = data.nodes[0].metrics;
    expect(m.OpsPerSec.max).toBeGreaterThan(80_000);
    expect(m.OpsPerSec.max).toBeLessThanOrEqual(90_000);
    expect(m.ReadOpsPerSec.avg).toBeGreaterThan(30_000); // Total per hour / 3600
    expect(m.ReadOpsPerSec.avg).toBeLessThan(72_000);
    expect(m.WriteOpsPerSec.avg).toBeGreaterThan(8_000);
    expect(m.LatencyUs.max).toBeGreaterThan(1000);
    expect(m.NetOutBytesPerSec.max).toBeGreaterThan(m.NetInBytesPerSec.max!);
  });

  it("Managed Redis: the same names are per-second rates, and the checks respond", async () => {
    const { data } = await run({ profile: "pressured" }, "mr-balanced", "redisEnterprise");
    const m = data.nodes[0].metrics;
    expect(m.OpsPerSec.max).toBeGreaterThan(80_000);
    expect(m.ReadOpsPerSec.avg).toBeGreaterThan(30_000);
    const s = analyse(data);
    expect(f(s, "CLOUD-THROUGHPUT").status).toBe("ok");
    expect(f(s, "CLOUD-LATENCY").status).toBe("firing");
  });

  it("a quiet cache stays ok", async () => {
    const s = analyse((await run({ profile: "oversized" }, "cache-p2")).data);
    expect(f(s, "CLOUD-LATENCY").status).toBe("ok");
    expect(f(s, "CLOUD-THROUGHPUT").summary).toMatch(/^peak \d+ ops\/s/);
  });

  it("clustered Cache for Redis: per-shard throughput, summed for the whole cache; latency is skipped and the gap is stated", async () => {
    const { data } = await run({ profile: "pressured" }, "cache-clustered");
    expect(data.nodes.every((n) => n.metrics.OpsPerSec !== undefined)).toBe(true);
    expect(data.nodes.some((n) => n.metrics.LatencyUs !== undefined)).toBe(false);
    expect(data.notes.join(" ")).toMatch(/latency is not read for a clustered cache/);
    const s = analyse(data);
    expect(f(s, "CLOUD-THROUGHPUT").caveat).toMatch(/summed across shards/);
    expect(f(s, "CLOUD-LATENCY").status).toBe("insufficient_data");
  });
});
