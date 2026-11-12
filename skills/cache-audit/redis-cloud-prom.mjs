import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { CollectError } from "./live.mjs";
/**
 * Redis Cloud (Pro) publishes shard CPU, which INFO does not, on a Prometheus scrape endpoint (port 8070, path /v2). It is a text
 * endpoint, not a query API: no history, so it is read twice, at the same moments as the two INFO reads.
 * Reachable only from a network peered with the subscription (VPC peering, Private Service Connect, Transit Gateway, PrivateLink).
 * Nothing is needed to log in to it: access is by network address, so the saved value is an address, not a secret.
 * It covers every database in the subscription; the `db` label picks ours when it can be told (see ourDb), else the finding says
 * the CPU is the busiest shard of the whole subscription.
 *
 * Sources: redis.io/docs/latest/integrate/prometheus-with-redis-cloud, .../prometheus-metrics-definitions (v2), and the queries in
 * github.com/redis-field-engineering/redis-enterprise-observability (grafana_v2 Cloud and shard dashboards), which give the labels:
 * cluster, db, redis (shard), mode (system|user), threadname. Still NOT run against a real Pro subscription.
 */
const REDIS_CLOUD_THREAD_CPU = "namedprocess_namegroup_thread_cpu_seconds_total";
const REDIS_CLOUD_PROCESS_CPU = "namedprocess_namegroup_cpu_seconds_total";
const USED_MEMORY = "redis_server_used_memory";
const MAX_MEMORY = "redis_server_maxmemory";
/** Prometheus text exposition: `name{a="b",c="d"} 1.5 [timestamp]`. Comments and malformed lines are skipped. */
export function parseExposition(text) {
    const out = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#"))
            continue;
        const m = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})?\s+([^\s]+)(?:\s+-?\d+)?$/.exec(line);
        if (!m)
            continue;
        const value = Number(m[3]);
        if (!Number.isFinite(value))
            continue;
        const labels = {};
        if (m[2])
            for (const lm of m[2].matchAll(/([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g))
                labels[lm[1]] = lm[2];
        out.push({ name: m[1], labels, value });
    }
    return out;
}
/** Accepts `host`, `host:8070` or a full URL. Defaults: https, port 8070, path /v2. Credentials in the URL are refused. */
export function normalizeEndpoint(raw) {
    const s = raw.trim();
    let u;
    try {
        u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
    }
    catch {
        throw new CollectError("the Prometheus endpoint is not a valid address", "VALIDATION_ERROR", ["use the endpoint from the Redis Cloud console (Metrics tab, Connect to Prometheus), e.g. 10.0.0.12:8070"]);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:")
        throw new CollectError("the Prometheus endpoint must be http:// or https://", "VALIDATION_ERROR");
    if (u.username || u.password)
        throw new CollectError("put no credentials in the Prometheus endpoint", "VALIDATION_ERROR", ["Redis Cloud's endpoint needs none: access is by network address"]);
    if (!u.port)
        u.port = "8070";
    if (u.pathname === "/" || u.pathname === "")
        u.pathname = "/v2";
    return u.toString();
}
export function scrapeText(url, o = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: "GET", timeout: o.timeoutMs ?? 30_000, headers: { accept: "text/plain" }, ...(u.protocol === "https:" ? { rejectUnauthorized: !o.insecure } : {}) }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
                const body = Buffer.concat(chunks).toString("utf8");
                if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300)
                    resolve(body);
                else
                    reject(new CollectError(`the Prometheus endpoint answered ${res.statusCode}`, "PROM_HTTP", ["check the address and that this machine is inside the peered network"]));
            });
        });
        req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
        req.on("error", (e) => {
            const cert = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(e.code ?? "");
            reject(new CollectError(cert ? "the Prometheus endpoint's certificate was not accepted" : e.code === "TIMEOUT" ? "the Prometheus endpoint timed out" : "could not reach the Prometheus endpoint", cert ? "PROM_TLS" : "PROM_UNREACHABLE", cert
                ? ["add --tls-insecure to skip certificate verification for this run (recorded in the snapshot)"]
                : ["this address only answers from a network peered with the Redis Cloud subscription (VPC peering, Private Service Connect, Transit Gateway or PrivateLink): run cache-audit from a host there"]));
        });
        req.end();
    });
}
/**
 * Which database of the subscription is ours. The `db` label is the database id (Redis's own Grafana dashboards select with it).
 * One database in the subscription: that one. Several: the one whose db_config says db_port is the port we connected to. Else none.
 */
function ourDb(samples, port) {
    const dbs = new Set(samples.filter((s) => (s.name === REDIS_CLOUD_THREAD_CPU || s.name === REDIS_CLOUD_PROCESS_CPU || s.name === USED_MEMORY) && s.labels.db).map((s) => s.labels.db));
    if (dbs.size === 1)
        return [...dbs][0];
    if (port !== undefined) {
        const ids = new Set(samples.filter((s) => s.name === "db_config" && s.labels.db_port === String(port) && s.labels.db).map((s) => s.labels.db));
        if (ids.size === 1)
            return [...ids][0];
    }
    return undefined;
}
/**
 * Per shard, the command-executing thread's CPU: namedprocess_namegroup_thread_cpu_seconds_total{mode=system|user,
 * threadname=~"redis-server.*"} (the selector Redis's Cloud dashboard uses). Without it, the whole shard process's CPU.
 * The system and user series of one shard are one shard: they are added up, never treated as two.
 */
export function shardCpu(samples, port) {
    const db = ourDb(samples, port);
    for (const metric of [REDIS_CLOUD_THREAD_CPU, REDIS_CLOUD_PROCESS_CPU]) {
        const rows = samples.filter((s) => s.name === metric && (metric !== REDIS_CLOUD_THREAD_CPU || /^redis-server/.test(s.labels.threadname ?? "")) && (db === undefined || s.labels.db === db));
        if (rows.length === 0)
            continue;
        const series = new Map();
        for (const r of rows) {
            const { mode: _mode, threadname: _thread, ...shard } = r.labels;
            const key = JSON.stringify(Object.entries(shard).sort());
            series.set(key, (series.get(key) ?? 0) + r.value);
        }
        return { series, metric, scope: db === undefined ? "subscription" : "database" };
    }
    return undefined;
}
/** The busiest shard's CPU over the window, as a percent of one core. Shards that appear in only one scrape are ignored. */
export function busiestShardPct(a, b, windowS) {
    if (windowS <= 0 || a.metric !== b.metric)
        return undefined;
    let max;
    let shards = 0;
    for (const [k, v1] of b.series) {
        const v0 = a.series.get(k);
        if (v0 === undefined || v1 < v0)
            continue;
        shards++;
        const pct = Math.min(100, ((v1 - v0) / windowS) * 100);
        if (max === undefined || pct > max)
            max = pct;
    }
    return max === undefined ? undefined : { pct: max, shards, scope: b.scope };
}
/**
 * The database's memory limit, which INFO on Redis Cloud leaves out. Redis's own capacity alert ("DB full") is
 * redis_server_used_memory / redis_server_maxmemory, per shard, so the limit is the sum of the primary shards' maxmemory and the
 * use is the sum of their used_memory: same shards, same source, so the ratio is consistent. Replicas are left out when the series
 * say which are primaries (role="master"). Needs both series for the same shard; otherwise nothing.
 */
export function shardMemory(samples, port) {
    const db = ourDb(samples, port);
    const pick = (name) => samples.filter((s) => s.name === name && (db === undefined || s.labels.db === db));
    const used = pick(USED_MEMORY);
    const max = pick(MAX_MEMORY);
    if (used.length === 0 || max.length === 0)
        return undefined;
    const hasRole = used.some((s) => s.labels.role !== undefined);
    const primary = (s) => !hasRole || s.labels.role === "master";
    const key = (s) => JSON.stringify(Object.entries({ ...s.labels, role: undefined }).filter(([, v]) => v !== undefined).sort());
    const maxByShard = new Map();
    for (const m of max)
        maxByShard.set(JSON.stringify(Object.entries(m.labels).filter(([k]) => k !== "role").sort()), m.value);
    let u = 0;
    let m = 0;
    let shards = 0;
    for (const s of used.filter(primary)) {
        const limit = maxByShard.get(key(s));
        if (limit === undefined || limit <= 0)
            continue;
        u += s.value;
        m += limit;
        shards++;
    }
    return shards === 0 ? undefined : { used: u, maxmemory: m, shards, scope: db === undefined ? "subscription" : "database" };
}
