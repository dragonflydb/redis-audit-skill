import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectGcp, gcpNodeTypes } from "../src/collect/cloud-gcp.js";
import { CollectError } from "../src/collect/live.js";
import { defaultTokenDeps } from "../src/collect/tokens.js";
import { buildCloudSnapshot, type Snapshot } from "../src/snapshot/build.js";
import { evaluate } from "../src/rules/engine.js";
import { startGcpFake, type GcpFake, type GcpFakeOptions } from "./fakes/gcp.js";

let fake: GcpFake | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

const run = async (o: GcpFakeOptions, instance: string, extra: Partial<Parameters<typeof collectGcp>[0]> = {}) => {
  fake = await startGcpFake(o);
  return collectGcp({ project: "acme-prod-123456", location: "us-central1", instance, days: 14, deps: { ...defaultTokenDeps(), env: fake.env }, ...extra });
};
const analyse = (d: Awaited<ReturnType<typeof collectGcp>>["data"]): Snapshot => {
  const s = buildCloudSnapshot(d);
  s.findings = evaluate(s).findings;
  return s;
};
const f = (s: Snapshot, id: string) => s.findings.find((x) => x.rule === id)!;

describe("gcp node-type table", () => {
  it("matches Google's published numbers", () => {
    const t = gcpNodeTypes();
    expect(t.redis_cluster["redis-highmem-xlarge"]).toMatchObject({ total_gb: 58, writable_gb: 46.4, vcpu: 8 });
    expect(t.valkey["standard-small"]).toMatchObject({ total_gb: 6.5, writable_gb: 5.2, vcpu: 2, default_clients: 16000 });
    expect(Object.keys(t.valkey)).toHaveLength(10);
    expect(Object.keys(t.redis_cluster)).toHaveLength(7);
  });
});

describe("Memorystore for Redis (instance)", () => {
  it("auto-detects the product, reads config and 14 days of history, converts units", async () => {
    const { data } = await run({ profile: "oversized" }, "my-redis");
    expect(data.product).toBe("memorystore-redis");
    expect(data.provider).toBe("gcp");
    expect(data.node_type).toBe("STANDARD_HA 16 GiB");
    expect(data.engine_version).toBe("7.0");
    expect(data.parameters.maxmemory_policy).toBe("allkeys-lru");
    expect(data.history_days).toBeGreaterThanOrEqual(13.9);
    const m = data.nodes[0].metrics;
    // usage_ratio 0.10..0.14 -> percent
    expect(m.DatabaseMemoryUsagePercentage.max).toBeGreaterThan(13);
    expect(m.DatabaseMemoryUsagePercentage.max).toBeLessThan(14.5);
    // CPU-seconds per 60 s: 1.8..4.8 s -> 3..8 % of one core
    expect(m.EngineCPUUtilization.max).toBeGreaterThan(7.5);
    expect(m.EngineCPUUtilization.max).toBeLessThan(8.5);
    expect(m.CacheHitRate.min).toBeGreaterThan(90);
    expect(data.node_maxmemory).toBe(16 * 1024 ** 3); // taken from the maxmemory metric
  });

  it("follows pagination (336 hourly points > 500? no: more series x pages) and int64 strings parse as numbers", async () => {
    const { data } = await run({ profile: "oversized" }, "my-redis");
    expect(data.nodes[0].metrics.CurrConnections.points).toBeGreaterThan(300);
    expect(data.nodes[0].metrics.CurrConnections.max).toBeGreaterThanOrEqual(40);
    expect(Number.isInteger(data.nodes[0].metrics.CurrConnections.max)).toBe(true);
  });

  it("every request obeys the documented constraints (the fake would have answered 400 otherwise)", async () => {
    await run({ profile: "oversized" }, "my-redis");
    const mon = fake!.requests.filter((r) => r.startsWith("monitoring"));
    expect(mon.length).toBeGreaterThan(10);
    for (const r of mon) {
      // hourly buckets for gauges and totals; minute buckets, added across series, for the per-command counters behind throughput
      const minute = /commands%2F(calls|total_time)|commandstats|total_net_/.test(r);
      expect(r).toContain(minute ? "aggregation.alignmentPeriod=60s" : "aggregation.alignmentPeriod=3600s");
      if (minute) expect(r).toContain("aggregation.crossSeriesReducer=REDUCE_SUM");
      expect(r).toContain("view=FULL");
      expect(r).toContain("pageSize=100000");
    }
  });

  it("keeps a full 14 days of history in a timezone with a half-hour offset", async () => {
    // Cloud Monitoring buckets are UTC-aligned. Flooring "now" to a LOCAL hour shifted the window by 30 minutes in India, Newfoundland and
    // similar zones, so a genuinely 14-day-old instance read as 13.9 days and OVERSIZED said there was too little history.
    const prev = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      const { data } = await run({ profile: "oversized" }, "my-redis");
      expect(data.history_days).toBeGreaterThanOrEqual(14);
    } finally {
      if (prev === undefined) delete process.env.TZ;
      else process.env.TZ = prev;
    }
  });

  it("oversized: names a smaller same-tier size the peak fits on, without a cost figure", async () => {
    const { data } = await run({ profile: "oversized" }, "my-redis");
    const o = f(analyse(data), "OVERSIZED");
    expect(o.status).toBe("firing");
    expect(o.confidence).toBe("history_window");
    expect(o.evidence?.candidate_node_type).toMatch(/^STANDARD_HA \d+ GiB$/);
    expect(Number(String(o.evidence?.candidate_node_type).match(/\d+/)![0])).toBeLessThan(16);
    expect(Number(o.evidence?.peak_memory_pct_on_candidate)).toBeLessThan(70);
    expect(o.caveat).toMatch(/network throughput or CPU/);
    expect(JSON.stringify(o)).not.toMatch(/\$\s?\d|\bUSD\b|\bsavings?\b/i);
  });

  it("pressured: memory, system memory (Google's 80% rule), CPU and evictions fire; AWS-only rules do not appear", async () => {
    const { data } = await run({ profile: "pressured" }, "my-redis");
    const s = analyse(data);
    for (const id of ["CLOUD-MEM", "CLOUD-SYSMEM", "CLOUD-CPU", "CLOUD-EVICTIONS"]) expect(f(s, id)?.status, id).toBe("firing");
    expect(f(s, "OVERSIZED").status).toBe("ok");
    for (const id of ["NET-THROTTLE", "BURST-CREDITS", "CLOUD-SWAP"]) expect(s.findings.find((x) => x.rule === id), id).toBeUndefined();
    expect(f(s, "CLOUD-CPU").evidence?.peak_engine_cpu_pct).toBeGreaterThan(90);
  });

  it("retries without the role filter when the label is absent", async () => {
    const { data } = await run({ profile: "oversized", noRoleLabel: true }, "my-redis");
    expect(data.nodes[0].metrics.DatabaseMemoryUsagePercentage?.max).toBeGreaterThan(10);
    expect(fake!.requests.some((r) => r.includes("metric.labels.role"))).toBe(true);
  });
});

describe("Memorystore for Redis Cluster and Valkey", () => {
  it("Redis Cluster: config from the table, ratios scaled to percent, host CPU is labelled as host CPU", async () => {
    const { data } = await run({ profile: "oversized" }, "my-cluster");
    expect(data.product).toBe("memorystore-cluster");
    expect(data.node_type).toBe("redis-highmem-xlarge");
    expect(data).toMatchObject({ shards: 3, replicas_per_shard: 1, vcpus: 8, max_clients: 64000 });
    const s = analyse(data);
    const cpu = f(s, "CLOUD-CPU");
    expect(cpu.evidence).toHaveProperty("peak_host_cpu_pct");
    expect(cpu.caveat).toMatch(/not the single Redis thread/);
  });

  it("Redis Cluster oversized: picks the smallest node type that fits memory AND vCPU-scaled CPU", async () => {
    const { data } = await run({ profile: "oversized" }, "my-cluster");
    const o = f(analyse(data), "OVERSIZED");
    expect(o.status).toBe("firing");
    expect(o.evidence?.candidate_node_type).toMatch(/^redis-/);
    const cand = gcpNodeTypes().redis_cluster[String(o.evidence?.candidate_node_type)];
    expect(cand.writable_gb).toBeLessThan(46.4);
    expect(Number(o.evidence?.peak_cpu_pct_on_candidate)).toBeLessThan(70);
    expect(Number(o.evidence?.peak_memory_pct_on_candidate)).toBeLessThan(70);
    expect(o.caveat).toMatch(/vCPU ratio/);
    expect(o.caveat).toMatch(/network is not checked/);
  });

  it("rules that only exist for Memorystore Redis instances do not appear (as noise) for Cluster or Valkey", async () => {
    const { data } = await run({ profile: "oversized" }, "my-cluster");
    const s = analyse(data);
    expect(s.findings.find((x) => x.rule === "CLOUD-SYSMEM")).toBeUndefined();
    expect(f(s, "CLOUD-REPL-LAG").status).toBe("ok"); // cluster/replication/maximum_ack_lag is read
    expect(f(s, "HEADROOM").evidence?.network).toMatch(/not measured for this provider/);
    expect(JSON.stringify(f(s, "HEADROOM"))).not.toMatch(/--cloud aws/);
  });

  it("Valkey: detected on the memorystore host; eviction falls back to ALIGN_DELTA when ALIGN_SUM is rejected", async () => {
    const { data } = await run({ profile: "pressured", valkeyEvictRejectsSum: true }, "my-valkey");
    expect(data.product).toBe("memorystore-valkey");
    expect(data.engine).toBe("valkey");
    expect(data.node_type).toBe("highmem-xlarge");
    expect(fake!.requests.some((r) => r.includes("ALIGN_DELTA"))).toBe(true);
    expect(data.nodes[0].metrics.Evictions?.sum).toBeGreaterThan(0);
    expect(f(analyse(data), "CLOUD-EVICTIONS").status).toBe("firing");
  });

  it("aggregated-across-shards limitation is stated", async () => {
    const { data } = await run({ profile: "oversized" }, "my-valkey");
    expect(data.notes.join(" ")).toMatch(/aggregated across shards/);
  });
});

describe("gcp errors", () => {
  it("unknown instance -> GCP_NOT_FOUND with a hint", async () => {
    await expect(run({ profile: "oversized" }, "nope")).rejects.toMatchObject({ code: "GCP_NOT_FOUND" });
  });
  it("permission denied -> GCP_ACCESS_DENIED pointing at iam-policy", async () => {
    fake = await startGcpFake({ profile: "oversized" });
    await expect(collectGcp({ project: "denied-project", location: "us-central1", instance: "my-redis", days: 14, deps: { ...defaultTokenDeps(), env: fake.env } })).rejects.toMatchObject({ code: "GCP_ACCESS_DENIED" });
  });
  it("a bad token -> GCP_AUTH_FAILED", async () => {
    fake = await startGcpFake({ profile: "oversized" });
    const env = { ...fake.env, DFLY_GCP_ACCESS_TOKEN: "expired" };
    await expect(collectGcp({ project: "p", location: "l", instance: "my-redis", days: 14, deps: { ...defaultTokenDeps(), env } })).rejects.toMatchObject({ code: "GCP_AUTH_FAILED" });
  });
  it("errors never contain the token", async () => {
    fake = await startGcpFake({ profile: "oversized" });
    const env = { ...fake.env, DFLY_GCP_ACCESS_TOKEN: "super-secret-token-123" };
    try {
      await collectGcp({ project: "p", location: "l", instance: "my-redis", days: 14, deps: { ...defaultTokenDeps(), env } });
    } catch (e) {
      expect(JSON.stringify(e) + String((e as Error).message)).not.toContain("super-secret-token-123");
      expect(e).toBeInstanceOf(CollectError);
    }
  });
});

describe("gcp through the real CLI", () => {
  const bin = new URL("../bin/dfly.js", import.meta.url).pathname;
  it("writes a snapshot that contains no project, location or instance id, and no token", async () => {
    fake = await startGcpFake({ profile: "oversized" });
    const out = join(mkdtempSync(join(tmpdir(), "dfly-gcp-")), "s.json");
    const stdout = await new Promise<string>((resolve) =>
      execFile("node", [bin, "doctor", "--cloud", "gcp", "--project", "acme-prod-123456", "--location", "us-central1", "--instance", "my-redis", "--out", out], { env: { PATH: process.env.PATH!, HOME: mkdtempSync(join(tmpdir(), "h-")), ...fake!.env } }, (_e, so) => resolve(so)),
    );
    expect(stdout).toContain("gcp-memorystore");
    const text = readFileSync(out, "utf8");
    for (const needle of ["acme-prod-123456", "us-central1", "my-redis", "test-token"]) expect(text, needle).not.toContain(needle);
    const snap = JSON.parse(text) as Snapshot;
    expect(snap.meta.provider_hint).toBe("gcp-memorystore");
    expect(snap.meta.modes).toContain("cloud-gcp");
    expect(f(snap, "OVERSIZED").status).toBe("firing");
  }, 60000);

  it("missing flags -> a usage error", async () => {
    const stdout = await new Promise<string>((resolve) => execFile("node", [bin, "doctor", "--cloud", "gcp"], (_e, so) => resolve(so)));
    expect(stdout).toContain("--project, --location and --instance");
  });
});

describe("throughput, network and engine time per command (all three Memorystore products)", () => {
  it.each([["my-redis"], ["my-cluster"], ["my-valkey"]])("%s: peak and average ops/s, summed across commands, and mean engine time per call", async (id) => {
    const { data } = await run({ profile: "pressured" }, id);
    const m = data.nodes[0].metrics;
    expect(m.OpsPerSec.max).toBeGreaterThan(80_000);
    expect(m.OpsPerSec.max).toBeLessThanOrEqual(90_000);
    expect(m.OpsPerSec.avg).toBeGreaterThan(55_000);
    expect(m.OpsPerSec.avg).toBeLessThan(75_000);
    expect(m.CmdUsPerCall.avg).toBeCloseTo(110, 0);
    expect(m.CmdUsPerCall.max).toBeCloseTo(110, 0);
  });

  it("cluster and Valkey also read network bytes per second; standalone Redis does not (its traffic metric has a direction label)", async () => {
    const cluster = (await run({ profile: "pressured" }, "my-cluster")).data.nodes[0].metrics;
    expect(cluster.NetInBytesPerSec.avg).toBeGreaterThan(8_000_000);
    expect(cluster.NetOutBytesPerSec.avg).toBeCloseTo(cluster.NetInBytesPerSec.avg! * 4, -4);
    await fake!.close();
    const redis = (await run({ profile: "pressured" }, "my-redis")).data.nodes[0].metrics;
    expect(redis.NetInBytesPerSec).toBeUndefined();
  });

  it("CLOUD-THROUGHPUT reports the rates and says the engine-time figure is not client latency", async () => {
    const { data } = await run({ profile: "pressured" }, "my-valkey");
    const s = analyse(data);
    expect(f(s, "CLOUD-THROUGHPUT").status).toBe("ok");
    expect(f(s, "CLOUD-THROUGHPUT").summary).toMatch(/^peak [\d,]+ ops\/s \(average [\d,]+\) over/);
    const lat = f(s, "CLOUD-LATENCY");
    expect(lat.status).toBe("ok");
    expect(lat.summary).toMatch(/^engine time per command peaked at/);
    expect(lat.caveat).toMatch(/not latency seen by clients/);
  });

  it("CLOUD-LATENCY fires when your objective is breached", async () => {
    const { data } = await run({ profile: "pressured" }, "my-valkey");
    const s = buildCloudSnapshot(data);
    const lat = evaluate(s, { slo_ms: 0.05 }).findings.find((x) => x.rule === "CLOUD-LATENCY")!;
    expect(lat.status).toBe("firing");
    expect(lat.severity).toBe("high");
    expect(lat.summary).toMatch(/your 0.05 ms objective/);
  });

  it("the HEADROOM load plan uses the provider's busiest minute as its baseline", async () => {
    const { data } = await run({ profile: "pressured" }, "my-redis");
    const h = f(analyse(data), "HEADROOM");
    expect((h.plan ?? []).join(" ")).toMatch(/the busiest minute in the provider history is about \d+ ops\/s/);
  });
});
