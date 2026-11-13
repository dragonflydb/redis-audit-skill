import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "./test-expect.mjs";
import { baseUrl, collectPrometheus, parseSelector } from "../skills/kv-audit/cloud-prometheus.mjs";
import { buildCloudSnapshot } from "../skills/kv-audit/build.mjs";
import { evaluate } from "../skills/kv-audit/engine.mjs";
import { scenario } from "./test-helpers.mjs";
import { startPromFake } from "./test-fake-prometheus.mjs";
let fake;
// A test may start more than one fake (it calls `run` twice); close every one, or the process never exits.
const started = [];
const start = async (o) => {
    fake = await startPromFake(o);
    started.push(fake);
    return fake;
};
afterEach(async () => {
    await Promise.all(started.splice(0).map((x) => x.close()));
    fake = undefined;
});
const file = (text) => {
    const p = join(mkdtempSync(join(tmpdir(), "kv-audit-prom-")), "secret");
    writeFileSync(p, text);
    return p;
};
const run = async (o, extra = {}) => {
    await start(o);
    return collectPrometheus({ url: fake.url, days: 14, env: {}, ...extra });
};
const analyse = (d) => {
    const s = buildCloudSnapshot(d);
    s.findings = evaluate(s).findings;
    return s;
};
const f = (s, id) => s.findings.find((x) => x.rule === id);
describe("prometheus: redis_exporter (Redis)", () => {
    it("maps the exporter's series onto the provider-neutral metrics and judges throughput, latency, CPU and memory", async () => {
        const { data } = await run({ flavor: "redis" });
        const m = data.nodes[0].metrics;
        expect(data).toMatchObject({ provider: "prometheus", product: "prometheus-redis", engine: "redis", engine_version: "7.2.4", node_maxmemory: 8 * 1024 ** 3 });
        expect(data.parameters.maxmemory_policy).toBe("allkeys-lru");
        expect(m.OpsPerSec).toMatchObject({ max: 4500, avg: 3000 });
        expect(m.ReadOpsPerSec.avg).toBe(2400);
        expect(m.WriteOpsPerSec.avg).toBe(600);
        expect(m.EngineCPUUtilization).toMatchObject({ max: 72, avg: 40 });
        expect(m.EngineCPUUtilization).toMatchObject({ source: "main_thread", scope: "node" });
        expect(m.DatabaseMemoryUsagePercentage).toMatchObject({ max: 62, avg: 55 });
        expect(m.CmdUsPerCall.max).toBe(1800);
        expect(data.history_days).toBeGreaterThan(13);
        const s = analyse(data);
        expect(f(s, "CLOUD-THROUGHPUT")).toMatchObject({ status: "ok" });
        expect(JSON.stringify(f(s, "CLOUD-THROUGHPUT").evidence)).toContain("4500");
        expect(f(s, "CLOUD-LATENCY")).toMatchObject({ status: "firing" });
        expect(f(s, "CLOUD-CPU")).toMatchObject({ status: "firing", severity: "warn" }); // 72% of one core is over the warn line
        expect(f(s, "CLOUD-MEM").status).toBe("ok");
    });
    it("says so when the exporter reports no main-thread CPU, instead of guessing", async () => {
        const { data } = await run({ flavor: "redis", noMainThreadCpu: true });
        expect(data.nodes[0].metrics.EngineCPUUtilization).toBeUndefined();
        expect(data.notes.join(" ")).toMatch(/no main-thread CPU/);
        expect(f(analyse(data), "CLOUD-CPU").status).toBe("insufficient_data");
    });
    it("reads several instances of one cache as nodes: primaries are shards, the rest replicas", async () => {
        const instances = [
            { instance: "a:9121", job: "orders", role: "master" },
            { instance: "b:9121", job: "orders", role: "master" },
            { instance: "c:9121", job: "orders", role: "slave" },
            { instance: "x:9121", job: "other", role: "master" },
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
describe("prometheus only: the Dragonfly check without a live Redis", () => {
    const dfFit = async (o) => f(analyse((await run({ flavor: "redis", ...o })).data), "DF-FIT");
    it("reads which commands ran, and a busy command thread with a clean command mix is worth a test, with the unchecked parts named", async () => {
        const { data } = await run({ flavor: "redis" });
        expect(data.commands).toMatchObject({ get: 1_000_000, set: 300_000 });
        expect(data.nodes[0].commands).toMatchObject({ get: 1_000_000, set: 300_000 });
        const fit = await dfFit({ cpuHi: 95 });
        expect(fit.status).toBe("firing");
        expect(fit.confidence).toBe("needs_history");
        expect(fit.caveat).toMatch(/Prometheus only/);
    });
    it("is silent when the command thread is not busy", async () => {
        expect((await dfFit({ cpuHi: 40 })).summary).toMatch(/^Dragonfly not indicated: .*below 80%/);
    });
    it("stays silent when an unsupported command ran or KEYS is in use", async () => {
        expect((await dfFit({ cpuHi: 95, commands: { get: 5, fcall: 40 } })).summary).toMatch(/unsupported on Dragonfly: fcall/);
        expect((await dfFit({ cpuHi: 95, commands: { get: 5, keys: 40 } })).summary).toMatch(/self-inflicted.*KEYS/);
    });
    it("cannot rule out unsupported commands when none could be read, so it does not recommend", async () => {
        const fit = await dfFit({ cpuHi: 95, commands: {} });
        expect(fit.status).toBe("insufficient_data");
    });
    it("does not borrow command history from a quiet primary or replica", async () => {
        for (const role of ["master", "slave"]) {
            const instances = [
                { instance: "busy.internal:9121", job: "orders", role: "master", cpuHi: 95, commands: {} },
                { instance: "quiet.internal:9121", job: "orders", role, cpuHi: 5, commands: { get: 1000 } },
            ];
            const { data } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
            expect(data.commands).toEqual({ get: 1000 });
            const fit = f(analyse(data), "DF-FIT");
            expect(fit.status, role).toBe("insufficient_data");
            expect(fit.evidence).toMatchObject({ cpu_node: "node-0", cpu_main_pct: 95, application_commands: 0 });
        }
    });
    it("uses the busy primary's command history and keeps instance identities out of the snapshot", async () => {
        const instances = [
            { instance: "busy.internal:9121", job: "orders", role: "master", cpuHi: 95, commands: { get: 1000 } },
            { instance: "quiet.internal:9121", job: "orders", role: "master", cpuHi: 5, commands: { keys: 100 } },
        ];
        const { data, identifiers } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
        expect(data.nodes.map((n) => n.commands)).toEqual([{ get: 1000 }, { keys: 100 }]);
        const s = analyse(data);
        expect(f(s, "DF-FIT")).toMatchObject({ status: "firing", evidence: { cpu_node: "node-0", application_commands: 1 } });
        for (const id of identifiers) expect(JSON.stringify(s)).not.toContain(id);
    });
    it("cannot qualify a multi-node history that only has aggregate command counts", async () => {
        const instances = [
            { instance: "a:9121", job: "orders", role: "master" },
            { instance: "b:9121", job: "orders", role: "master" },
        ];
        const { data } = await run({ flavor: "redis", cpuHi: 95, instances }, { selector: 'job="orders"' });
        for (const n of data.nodes) delete n.commands;
        expect(data.commands.get).toBeGreaterThan(0);
        expect(f(analyse(data), "DF-FIT").status).toBe("insufficient_data");
    });
    it("still checks compatibility blockers reported by another node", async () => {
        const instances = [
            { instance: "busy.internal:9121", job: "orders", role: "master", cpuHi: 95, commands: { get: 1000 } },
            { instance: "replica.internal:9121", job: "orders", role: "slave", cpuHi: 5, commands: { fcall: 100 } },
        ];
        const { data } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
        delete data.commands; // the per-node history must retain blockers too
        const fit = f(analyse(data), "DF-FIT");
        expect(fit.status).toBe("ok");
        expect(fit.evidence.blockers).toContain("fcall");
    });
    it("requires memory and eviction measurements on every primary", async () => {
        const { data } = await run({ flavor: "redis", cpuHi: 95 });
        for (const metric of ["DatabaseMemoryUsagePercentage", "Evictions"]) {
            const incomplete = structuredClone(data);
            const missing = structuredClone(incomplete.nodes[0]);
            missing.id = "node-1";
            delete missing.metrics[metric];
            incomplete.nodes.push(missing);
            expect(f(analyse(incomplete), "DF-FIT").status, metric).toBe("insufficient_data");
        }
    });
    it("requires application command history even when audit commands are present", async () => {
        expect((await dfFit({ cpuHi: 95, commands: { info: 100, "config|get": 50, dbsize: 10, llen: 10, hlen: 10, zcard: 10 } })).status).toBe("insufficient_data");
    });
    it("keeps live and historical prerequisites separate", async () => {
        const { data } = await run({ flavor: "redis", cpuHi: 95 });
        for (const gap of ["commands", "memory"]) {
            const s = scenario(); // valid, quiet live data must not complete incomplete historical evidence
            s.cloud = structuredClone(data);
            if (gap === "commands") {
                delete s.cloud.commands;
                for (const n of s.cloud.nodes) delete n.commands;
            }
            else delete s.cloud.nodes[0].metrics.DatabaseMemoryUsagePercentage;
            expect(evaluate(s).findings.find((x) => x.rule === "DF-FIT").status, gap).toBe("insufficient_data");
        }
    });
    it("does not accept CPU history without source and scope", async () => {
        const { data } = await run({ flavor: "redis", cpuHi: 95 });
        delete data.nodes[0].metrics.EngineCPUUtilization.scope;
        expect(f(analyse(data), "DF-FIT").status).toBe("insufficient_data");
    });
    it("cannot call the target quiet when a primary lacks usable CPU history", async () => {
        const instances = [
            { instance: "a:9121", job: "orders", role: "master", cpuHi: 5 },
            { instance: "b:9121", job: "orders", role: "master", cpuHi: 95 },
        ];
        const { data } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
        for (const invalid of [undefined, { source: "process" }, { scope: "database_average" }, { max: 100.01 }]) {
            const incomplete = structuredClone(data);
            if (invalid) Object.assign(incomplete.nodes[1].metrics.EngineCPUUtilization, invalid);
            else delete incomplete.nodes[1].metrics.EngineCPUUtilization;
            const fit = f(analyse(incomplete), "DF-FIT");
            expect(fit.status).toBe("insufficient_data");
            expect(fit.summary).toMatch(/CPU is missing or unusable/);
            expect(fit.evidence).toMatchObject({ cpu_main_pct: 5, cpu_node: "node-0" });
        }
    });
    it("can call the primaries quiet when only a replica lacks CPU history", async () => {
        const instances = [
            { instance: "a:9121", job: "orders", role: "master", cpuHi: 5 },
            { instance: "b:9121", job: "orders", role: "master", cpuHi: 10 },
            { instance: "replica:9121", job: "orders", role: "slave", cpuHi: 95 },
        ];
        const { data } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
        delete data.nodes[2].metrics.EngineCPUUtilization;
        const fit = f(analyse(data), "DF-FIT");
        expect(fit).toMatchObject({ status: "ok", evidence: { cpu_main_pct: 10, cpu_node: "node-1" } });
        expect(fit.summary).toMatch(/not CPU-bound/);
    });
    it("requires live cluster discovery only when live evidence is used", async () => {
        const instances = [
            { instance: "a:9121", job: "orders", role: "master", cpuHi: 95 },
            { instance: "b:9121", job: "orders", role: "master", cpuHi: 5 },
        ];
        const { data } = await run({ flavor: "redis", instances }, { selector: 'job="orders"' });
        const s = scenario({ cpuPct: 95 });
        s.nodes[0].t1.cluster_enabled = true;
        s.cloud = data;
        const fit = () => evaluate(s).findings.find((f) => f.rule === "DF-FIT");
        expect(fit()).toMatchObject({ status: "firing", evidence: { cpu_source: "prometheus-redis", history_requested_days: 14 } });
        s.cloud.history_days = 0; // falls back to the otherwise qualifying live sample
        expect(fit().status).toBe("insufficient_data");
        expect(fit().summary).toMatch(/--all-nodes/);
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
        for (const bad of ['job=a', '}) or vector(1) #', 'job="a"} or {job="b"', 'x="1" or y="2"'])
            expect(() => parseSelector(bad)).toThrow(/label matchers/);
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
        expect((await run({ flavor: "redis", auth }, { env: { KV_AUDIT_PROMETHEUS_TOKEN: "tok-123" } })).data.nodes).toHaveLength(1);
    });
    it("sends HTTP basic auth and the tenant header (Grafana Cloud, multi-tenant Mimir)", async () => {
        const o = { flavor: "redis", auth: { basic: "12345:glc_secret", tenant: "team-a" } };
        await expect(run(o)).rejects.toMatchObject({ code: "PROM_AUTH_FAILED" });
        const r = await run(o, { basicFile: file("12345:glc_secret"), tenant: "team-a" });
        expect(r.data.nodes).toHaveLength(1);
        expect(fake.requests.every((x) => x.tenant === "team-a")).toBe(true);
    });
    it("reports a wrong base path with the forms that work", async () => {
        await start({ flavor: "redis" });
        await expect(collectPrometheus({ url: `${fake.url}/nope`, days: 14, env: {} })).rejects.toMatchObject({ code: "PROM_NOT_FOUND" });
    });
    it("only ever calls the two read endpoints", async () => {
        await run({ flavor: "redis" });
        expect(new Set(fake.requests.map((r) => r.path))).toEqual(new Set(["/api/v1/query", "/api/v1/query_range"]));
    });
    it("keeps the endpoint, instance names and jobs out of the snapshot", async () => {
        const { data, identifiers } = await run({ flavor: "redis" });
        const text = JSON.stringify(analyse(data));
        for (const id of identifiers.filter((i) => i.length > 6))
            expect(text).not.toContain(id);
    });
});
describe("prometheus: Redis Cloud's own endpoint (redis_server_*, namedprocess_*, endpoint_*)", () => {
    it("reads one database: shards are nodes, per-shard series stay per shard and per-database series count once", async () => {
        const { data } = await run({ flavor: "rediscloud" });
        expect(data).toMatchObject({ provider: "prometheus", product: "prometheus-rediscloud", engine: "redis", engine_version: "7.4", shards: 2, node_maxmemory: 8 * 1024 ** 3 });
        expect(data.nodes.map((n) => n.role)).toEqual(["primary", "primary", "replica"]);
        expect(data.cluster_mode).toBeUndefined();
        const [a, b] = data.nodes;
        expect(a.metrics.EngineCPUUtilization).toMatchObject({ max: 72, avg: 40 });
        expect(b.metrics.EngineCPUUtilization).toMatchObject({ max: 30, avg: 15 });
        expect(a.metrics.OpsPerSec.avg).toBe(2000);
        expect(b.metrics.OpsPerSec.avg).toBe(700);
        // proxy-level series exist once per database: only the first primary carries them, so a sum over primaries is not doubled
        expect(a.metrics.ReadOpsPerSec.avg).toBe(2500);
        expect(b.metrics.ReadOpsPerSec).toBeUndefined();
        expect(a.metrics.NetInBytesPerSec.max).toBe(6e6);
        // latency: every node carries it, the hottest counts
        expect(a.metrics.ReadLatencyUs.max).toBe(900);
        expect(b.metrics.ReadLatencyUs.max).toBe(900);
        expect(data.history_days).toBeGreaterThan(13);
        const s = analyse(data);
        expect(f(s, "CLOUD-CPU")).toMatchObject({ status: "firing", severity: "warn" });
        expect(JSON.stringify(f(s, "CLOUD-THROUGHPUT").evidence)).toContain("2700");
        expect(f(s, "CLOUD-MEM").status).toBe("ok");
    });
    it("asks which database when the subscription has several, and lists them with their names", async () => {
        const cloudShards = [
            { db: "7", redis: "1", role: "master", name: "orders" },
            { db: "8", redis: "9", role: "master", name: "sessions" },
        ];
        await expect(run({ flavor: "rediscloud", cloudShards })).rejects.toMatchObject({
            code: "AMBIGUOUS",
            help: expect.arrayContaining([expect.stringContaining('db="7" (orders); db="8" (sessions)')]),
        });
        const { data } = await run({ flavor: "rediscloud", cloudShards }, { selector: 'db="8"' });
        expect(data.nodes).toHaveLength(1);
        expect(data.notes.join(" ")).not.toContain("sessions");
    });
    it("shares a per-database CPU series (no shard label) out over the primaries instead of calling it each shard's CPU", async () => {
        const { data } = await run({ flavor: "rediscloud", cloudCpuWithoutShardLabel: true });
        expect(data.nodes[0].metrics.EngineCPUUtilization).toMatchObject({ max: 60, avg: 30 });
        expect(data.nodes[1].metrics.EngineCPUUtilization).toMatchObject({ max: 60, avg: 30 });
        expect(data.nodes[2].metrics.EngineCPUUtilization).toBeUndefined();
        expect(data.nodes[0].metrics.EngineCPUUtilization.scope).toBe("database_average");
        // Even a high estimate plus a command sample cannot establish a measured shard bottleneck.
        data.nodes[0].metrics.EngineCPUUtilization.max = 95;
        data.commands = { get: 1000 };
        expect(f(analyse(data), "DF-FIT").status).toBe("insufficient_data");
    });
    it("keeps the database id, name and shard ids out of the snapshot", async () => {
        const { data, identifiers } = await run({ flavor: "rediscloud" });
        expect(identifiers).toContain("orders");
        const text = JSON.stringify(analyse(data));
        for (const id of identifiers.filter((i) => i.length > 2))
            expect(text).not.toContain(id);
    });
});
