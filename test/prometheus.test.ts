import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baseUrl, collectPrometheus, parseSelector } from "../src/collect/cloud-prometheus.js";
import { buildCloudSnapshot, type Snapshot } from "../src/snapshot/build.js";
import { evaluate } from "../src/rules/engine.js";
import { startPromFake, type PromFake, type PromFakeOptions } from "./fakes/prometheus.js";

let fake: PromFake | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});
const file = (text: string) => {
  const p = join(mkdtempSync(join(tmpdir(), "dfly-prom-")), "secret");
  writeFileSync(p, text);
  return p;
};
const run = async (o: PromFakeOptions, extra: Partial<Parameters<typeof collectPrometheus>[0]> = {}) => {
  fake = await startPromFake(o);
  return collectPrometheus({ url: fake.url, days: 14, env: {}, ...extra });
};
const analyse = (d: Awaited<ReturnType<typeof collectPrometheus>>["data"]): Snapshot => {
  const s = buildCloudSnapshot(d);
  s.findings = evaluate(s).findings;
  return s;
};
const f = (s: Snapshot, id: string) => s.findings.find((x) => x.rule === id)!;

describe("prometheus: redis_exporter (Redis and Valkey)", () => {
  it("maps the exporter's series onto the provider-neutral metrics and judges throughput, latency, CPU and memory", async () => {
    const { data } = await run({ flavor: "redis" });
    const m = data.nodes[0].metrics;
    expect(data).toMatchObject({ provider: "prometheus", product: "prometheus-redis", engine: "redis", engine_version: "7.2.4", node_maxmemory: 8 * 1024 ** 3 });
    expect(data.parameters.maxmemory_policy).toBe("allkeys-lru");
    expect(m.OpsPerSec).toMatchObject({ max: 4500, avg: 3000 });
    expect(m.ReadOpsPerSec.avg).toBe(2400);
    expect(m.WriteOpsPerSec.avg).toBe(600);
    expect(m.EngineCPUUtilization).toMatchObject({ max: 72, avg: 40 });
    expect(m.DatabaseMemoryUsagePercentage).toMatchObject({ max: 62, avg: 55 });
    expect(m.CmdUsPerCall.max).toBe(1800);
    expect(data.history_days).toBeGreaterThan(13);

    const s = analyse(data);
    expect(f(s, "CLOUD-THROUGHPUT")).toMatchObject({ status: "ok" });
    expect(JSON.stringify(f(s, "CLOUD-THROUGHPUT").evidence)).toContain("4500");
    expect(f(s, "CLOUD-LATENCY")).toMatchObject({ status: "firing" });
    expect(f(s, "CLOUD-CPU")).toMatchObject({ status: "firing", severity: "warn" }); // 72% of one core is over the warn line
    expect(f(s, "CLOUD-MEM").status).toBe("ok");
    expect(JSON.stringify(f(s, "HEADROOM"))).toMatch(/1 write per 4 reads/);
  });

  it("labels Valkey from valkey_version", async () => {
    const { data } = await run({ flavor: "redis", valkey: true });
    expect(data).toMatchObject({ engine: "valkey", engine_version: "8.1.1" });
  });

  it("says so when the exporter reports no main-thread CPU, instead of guessing", async () => {
    const { data } = await run({ flavor: "redis", noMainThreadCpu: true });
    expect(data.nodes[0].metrics.EngineCPUUtilization).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/no main-thread CPU/);
    expect(f(analyse(data), "CLOUD-CPU").status).toBe("insufficient_data");
  });

  it("reads several instances of one cache as nodes: primaries are shards, the rest replicas", async () => {
    const instances = [
      { instance: "a:9121", job: "orders", role: "master" as const },
      { instance: "b:9121", job: "orders", role: "master" as const },
      { instance: "c:9121", job: "orders", role: "slave" as const },
      { instance: "x:9121", job: "other", role: "master" as const },
    ];
    const { data } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
    expect(data.nodes).toHaveLength(3);
    expect(data.shards).toBe(2);
    expect(data.replicas_per_shard).toBe(1);
  });

  it("notes a short history instead of passing it off as 14 days", async () => {
    const { data } = await run({ flavor: "redis", retentionDays: 3 });
    expect(data.history_days).toBeLessThan(4);
    expect(data.notes.join(" ")).toMatch(/only \d\.\d days of metrics/);
  });
});

describe("prometheus: Dragonfly's own /metrics", () => {
  it("reads throughput, network, memory and evictions, and is honest that CPU and latency are not exposed", async () => {
    const { data } = await run({ flavor: "dragonfly", instances: [{ instance: "df-1:6379", job: "dragonfly" }] });
    expect(data).toMatchObject({ engine: "dragonfly", engine_version: "df-v1.30.0" });
    const m = data.nodes[0].metrics;
    expect(m.OpsPerSec.max).toBe(4500);
    expect(m.EngineCPUUtilization).toBeUndefined();
    expect(m.CmdUsPerCall).toBeUndefined();
    expect(data.notes.join(" ")).toMatch(/no CPU and no per-command timing/);
    const s = analyse(data);
    expect(s.meta.engine).toBe("dragonfly");
    expect(f(s, "CLOUD-THROUGHPUT").status).toBe("ok");
    expect(f(s, "CLOUD-LATENCY").status).toBe("insufficient_data");
    expect(f(s, "CLOUD-CPU").status).toBe("insufficient_data");
  });
});

describe("prometheus: choosing what to read", () => {
  it("refuses to guess between several unrelated caches, and lists the instances", async () => {
    const instances = [{ instance: "a:9121", job: "orders" }, { instance: "b:9121", job: "sessions" }];
    await expect(run({ flavor: "redis", instances })).rejects.toMatchObject({ code: "AMBIGUOUS", help: expect.arrayContaining([expect.stringContaining('job="orders"')]) });
  });
  it("refuses a mix of Redis and Dragonfly", async () => {
    await expect(run({ flavor: "both" })).rejects.toMatchObject({ code: "AMBIGUOUS" });
  });
  it("when a guessed selector matches nothing, lists the caches that do report, so the guess can be corrected", async () => {
    await expect(run({ flavor: "redis" }, { selector: 'job="nope"' })).rejects.toMatchObject({ code: "PROM_NO_SERIES", help: expect.arrayContaining([expect.stringContaining('job="redis-orders" (redis_exporter, 1 instance)')]) });
  });
  it("accepts only label matchers as a selector", () => {
    expect(parseSelector('job="a", cluster=~"o.*"')).toBe('job="a",cluster=~"o.*"');
    expect(parseSelector(undefined)).toBe("");
    for (const bad of ['job=a', '}) or vector(1) #', 'job="a"} or {job="b"', 'x="1" or y="2"']) expect(() => parseSelector(bad)).toThrow(/label matchers/);
  });
});

describe("prometheus: connection and credentials", () => {
  it("normalises the base URL and refuses credentials in it", () => {
    expect(baseUrl("https://mimir.example.com/prometheus/")).toBe("https://mimir.example.com/prometheus");
    expect(baseUrl("http://p:9090/api/v1")).toBe("http://p:9090");
    expect(() => baseUrl("https://user:pw@p:9090")).toThrow(/no credentials/);
    expect(() => baseUrl("ftp://p")).toThrow(/http/);
    expect(() => baseUrl("nonsense")).toThrow(/not a URL/);
  });
  it("sends a bearer token from a file or the environment, and fails with a clear code without one", async () => {
    const auth = { bearer: "tok-123" };
    await expect(run({ flavor: "redis", auth })).rejects.toMatchObject({ code: "PROM_AUTH_FAILED" });
    expect((await run({ flavor: "redis", auth }, { tokenFile: file("tok-123\n") })).data.nodes).toHaveLength(1);
    expect((await run({ flavor: "redis", auth }, { env: { DFLY_PROMETHEUS_TOKEN: "tok-123" } })).data.nodes).toHaveLength(1);
  });
  it("sends HTTP basic auth and the tenant header (Grafana Cloud, multi-tenant Mimir)", async () => {
    const o: PromFakeOptions = { flavor: "redis", auth: { basic: "12345:glc_secret", tenant: "team-a" } };
    await expect(run(o)).rejects.toMatchObject({ code: "PROM_AUTH_FAILED" });
    const r = await run(o, { basicFile: file("12345:glc_secret"), tenant: "team-a" });
    expect(r.data.nodes).toHaveLength(1);
    expect(fake!.requests.every((x) => x.tenant === "team-a")).toBe(true);
  });
  it("reports a wrong base path with the forms that work", async () => {
    fake = await startPromFake({ flavor: "redis" });
    await expect(collectPrometheus({ url: `${fake.url}/nope`, days: 14, env: {} })).rejects.toMatchObject({ code: "PROM_NOT_FOUND" });
  });
  it("only ever calls the two read endpoints", async () => {
    await run({ flavor: "redis" });
    expect(new Set(fake!.requests.map((r) => r.path))).toEqual(new Set(["/api/v1/query", "/api/v1/query_range"]));
  });
  it("keeps the endpoint, instance names and jobs out of the snapshot", async () => {
    const { data, identifiers } = await run({ flavor: "redis" });
    const text = JSON.stringify(analyse(data));
    for (const id of identifiers.filter((i) => i.length > 6)) expect(text).not.toContain(id);
  });
});
