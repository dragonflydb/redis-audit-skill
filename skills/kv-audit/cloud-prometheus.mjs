import { readFileSync } from "node:fs";
import { READ_CMDS, WRITE_CMDS } from "./derive.mjs";
import { AUDIT_OWN_COMMANDS } from "./derive.mjs";
import { aggregate } from "./cloud.mjs";
import { getJson, HttpError } from "./http.mjs";
import { CollectError } from "./live.mjs";
const HOUR = 3600;
const OWN = [...AUDIT_OWN_COMMANDS].join("|");
export function parseSelector(s) {
    if (s === undefined || s.trim() === "")
        return "";
    const matcher = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*(=~|!~|!=|=)\s*"[^"\\]*"\s*$/;
    const parts = s.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
    if (!parts.every((p) => matcher.test(p))) {
        throw new CollectError("--prometheus-selector must be label matchers such as job=\"redis\" or cluster=\"orders\",job=~\"redis.*\"", "VALIDATION_ERROR", [
            "use only label=\"value\", label!=\"value\", label=~\"regex\" or label!~\"regex\", separated by commas",
        ]);
    }
    return parts.map((p) => p.trim()).join(",");
}
export function baseUrl(raw) {
    let u;
    try {
        u = new URL(raw);
    }
    catch {
        throw new CollectError("--prometheus-url is not a URL", "VALIDATION_ERROR", ["e.g. https://prometheus.internal:9090 or https://mimir.example.com/prometheus"]);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:")
        throw new CollectError("--prometheus-url must be http:// or https://", "VALIDATION_ERROR");
    if (u.username || u.password) {
        throw new CollectError("put no credentials in --prometheus-url", "VALIDATION_ERROR", ["use --prometheus-token-file or --prometheus-basic-file; a password in a URL would be visible in process lists and shell history"]);
    }
    return `${u.origin}${u.pathname.replace(/\/+$/, "").replace(/\/api\/v1$/, "")}`;
}
function readSecret(file, what) {
    try {
        const v = readFileSync(file, "utf8").trim();
        if (v)
            return v;
    }
    catch {
        /* fall through */
    }
    throw new CollectError(`could not read ${what} from that file`, "BAD_FILE", ["the file must exist and hold only the secret (a bearer token, or user:password for basic auth)"]);
}
export async function collectPrometheus(opts) {
    const log = opts.log ?? (() => undefined);
    const base = baseUrl(opts.url);
    let sel = parseSelector(opts.selector);
    const env = opts.env ?? process.env;
    const headers = {};
    let token = "";
    if ([opts.tokenFile, opts.basicFile, opts.basic, opts.token].filter(Boolean).length > 1)
        throw new CollectError("give one way to log in to the Prometheus: a token file, a basic-auth file, or what a saved login holds", "VALIDATION_ERROR");
    // `basic` ("user:password") and `token` are values a saved login holds; the files are for a one-off run.
    if (opts.basicFile || opts.basic)
        headers.authorization = `Basic ${Buffer.from(opts.basic ?? readSecret(opts.basicFile, "user:password")).toString("base64")}`;
    else
        token = opts.token ?? (opts.tokenFile ? readSecret(opts.tokenFile, "the token") : (env.KV_AUDIT_PROMETHEUS_TOKEN ?? ""));
    if (opts.tenant)
        headers["x-scope-orgid"] = opts.tenant;
    const call = async (path, params) => {
        const url = `${base}/api/v1/${path}?${new URLSearchParams(params).toString()}`;
        try {
            const r = (await getJson(url, { token, headers, timeoutMs: 90_000 }));
            if (r.status !== "success")
                throw new CollectError("the query API answered without success", "BAD_RESPONSE");
            return r.data?.result ?? [];
        }
        catch (e) {
            if (e instanceof CollectError)
                throw e;
            if (e instanceof HttpError) {
                if (e.status === 401 || e.status === 403)
                    throw new CollectError("the metrics endpoint refused the credentials", "PROM_AUTH_FAILED", ["give a token with --prometheus-token-file (or KV_AUDIT_PROMETHEUS_TOKEN), or user:password with --prometheus-basic-file; add --prometheus-tenant <id> for multi-tenant Mimir"]);
                if (e.status === 404)
                    throw new CollectError("no query API at that URL", "PROM_NOT_FOUND", ["the URL is the base that has /api/v1/query under it: Prometheus http://host:9090, Mimir https://host/prometheus, Grafana Cloud https://prometheus-prod-NN.grafana.net/api/prom"]);
                if (e.status === 400 || e.status === 422)
                    throw new CollectError(`the query API rejected a query: ${e.message || e.status}`, "PROM_QUERY_REJECTED", ["a server that does not support subqueries or limits the samples per query cannot serve this; try --days 7"]);
            }
            throw new CollectError("the query API request failed", "PROM_ERROR");
        }
    };
    const instant = (query) => call("query", { query });
    // 1. which engine, and which instances
    const flavors = [["redis", "redis_up"], ["dragonfly", "dragonfly_uptime_in_seconds"], ["rediscloud", "redis_server_up"]];
    const probe = (selector) => Promise.all(flavors.map(async ([f, m]) => ({ f, series: await instant(`${m}${braces(selector)}`) })));
    /** "job redis-orders (redis_exporter): 2 instances", so a wrong guess can be corrected from the error alone */
    const listing = (found) => found.flatMap(({ f, series }) => {
        const byJob = new Map();
        for (const x of series)
            byJob.set(x.metric.job ?? "(no job label)", (byJob.get(x.metric.job ?? "(no job label)") ?? 0) + 1);
        return [...byJob].slice(0, 12).map(([j, n]) => `job="${j}" (${f === "redis" ? "redis_exporter" : f === "rediscloud" ? "Redis Cloud endpoint" : "Dragonfly"}, ${n} ${f === "rediscloud" ? "shard" : "instance"}${n === 1 ? "" : "s"})`);
    });
    const found = await probe(sel);
    const withData = found.filter((x) => x.series.length > 0);
    if (withData.length === 0) {
        const any = sel ? listing(await probe("")) : [];
        throw new CollectError("no redis_exporter or Dragonfly metrics matched", "PROM_NO_SERIES", [
            any.length ? `caches that report here: ${any.join("; ")}` : "the names looked for are redis_up (redis_exporter), dragonfly_uptime_in_seconds (Dragonfly /metrics) and redis_server_up (Redis Cloud's Prometheus endpoint)",
            any.length ? "pick the one for this app and pass it as --prometheus-selector 'job=\"<name>\"'" : "check --prometheus-selector, and that the exporter is scraped (an instance silent for more than 5 minutes is not found)",
        ]);
    }
    if (withData.length > 1) {
        throw new CollectError("more than one kind of cache matched (redis_exporter, Dragonfly, Redis Cloud)", "AMBIGUOUS", [`caches that report here: ${listing(withData).join("; ")}`, "pick the one for this app and pass it as --prometheus-selector 'job=\"<name>\"'"]);
    }
    const { f: flavor, series: up } = withData[0];
    const cloud = flavor === "rediscloud" ? await redisCloudTarget(instant, sel) : undefined;
    if (cloud)
        sel = cloud.sel;
    const instances = cloud ? cloud.shards.map((x) => x.id) : [...new Set(up.map((s) => s.metric.instance).filter((x) => !!x))].sort();
    if (instances.length === 0)
        throw new CollectError("the matched series have no instance label", "PROM_NO_SERIES", ["kv-audit groups per instance; relabel the scrape so each target has one"]);
    if (!cloud && instances.length > 1 && sel === "") {
        throw new CollectError(`${instances.length} cache instances match; kv-audit judges one cache (a cluster counts as one)`, "AMBIGUOUS", [
            `caches that report here: ${listing(withData).join("; ")}`,
            "pass --prometheus-selector with the job of the one cache, e.g. the first above",
        ]);
    }
    if (instances.length > 64)
        throw new CollectError(`${instances.length} instances match; at most 64 nodes are read`, "AMBIGUOUS", ["narrow --prometheus-selector"]);
    const jobs = [...new Set(up.map((s) => s.metric.job).filter((x) => !!x))];
    const notes = [];
    const plans = flavor === "redis" ? redisPlans(sel, notes) : flavor === "rediscloud" ? redisCloudPlans(sel, notes) : dragonflyPlans(sel, notes);
    // 2. history, hourly, one query per statistic
    const end = Math.floor(Date.now() / 1000);
    const start = end - opts.days * 24 * HOUR;
    log(`reading ${opts.days} days of ${flavor === "redis" ? "redis_exporter" : flavor === "rediscloud" ? "Redis Cloud" : "Dragonfly"} metrics for ${instances.length} ${cloud ? "shard" : "instance"}(s)`);
    const byInstance = new Map(instances.map((i) => [i, {}]));
    const stamps = [];
    const jobsToRun = plans.flatMap((p) => Object.entries(p.q).map(([stat, query]) => ({ p, stat, query })));
    const results = new Map(); // metric -> instance -> values (hourly)
    const range = async (query) => call("query_range", { query, start: String(start), end: String(end), step: String(HOUR) });
    for (let i = 0; i < jobsToRun.length; i += 4) {
        const batch = jobsToRun.slice(i, i + 4);
        const out = await Promise.all(batch.map((j) => range(j.query)));
        batch.forEach((j, k) => {
            for (const s of out[k]) {
                // Redis Cloud: a series with no shard label is per database ("*"), and shared out below
                const inst = cloud ? (s.metric.redis ?? (j.p.db ? "*" : undefined)) : s.metric.instance;
                if (!inst || (inst !== "*" && !byInstance.has(inst)))
                    continue;
                const vals = (s.values ?? []).filter(([, v]) => Number.isFinite(Number(v)));
                if (!vals.length)
                    continue;
                stamps.push(Math.min(...vals.map(([t]) => t)));
                const key = `${j.p.metric}\u0000${j.stat}`;
                const m = results.get(key) ?? new Map();
                m.set(inst, vals.map(([, v]) => Number(v)));
                results.set(key, m);
            }
        });
    }
    const primaryIds = cloud ? cloud.shards.filter((x) => x.role === "primary").map((x) => x.id) : [];
    for (const p of plans) {
        for (const inst of instances) {
            // per-database series: one copy, every node, or shared out over the primaries (see Plan.db)
            const dbValues = (stat) => {
                const v = results.get(`${p.metric}\u0000${stat}`)?.get("*");
                if (!cloud || !p.db || !v)
                    return undefined;
                if (p.db === "once")
                    return inst === (primaryIds[0] ?? instances[0]) ? v : undefined;
                if (p.db === "split")
                    return primaryIds.length === 0 || primaryIds.includes(inst) ? v.map((x) => x / Math.max(1, primaryIds.length)) : undefined;
                return v;
            };
            const list = Object.keys(p.q)
                .map((stat) => ({ stat, values: results.get(`${p.metric}\u0000${stat}`)?.get(inst) ?? dbValues(stat) ?? [] }))
                .filter((x) => x.values.length)
                .map((x) => ({ stat: { max: "Maximum", avg: "Average", min: "Minimum", sum: "Sum" }[x.stat], values: x.values }));
            if (list.length) {
                const metric = aggregate(list);
                if (p.metric === "EngineCPUUtilization") {
                    metric.source = "main_thread";
                    metric.scope = results.get(`${p.metric}\u0000max`)?.has(inst) ? "node" : "database_average";
                }
                byInstance.get(inst)[p.metric] = metric;
            }
        }
    }
    // Evictions and rejected connections are hourly totals: the busiest hour is the maximum of the same series
    for (const m of ["Evictions", "RejectedConnections"]) {
        for (const inst of instances) {
            const x = byInstance.get(inst)[m];
            const v = results.get(`${m}\u0000sum`)?.get(inst);
            if (x && v)
                x.max = Math.max(...v);
        }
    }
    // 3. what the instances are (labels on the info series)
    const infoQuery = flavor === "redis" ? `redis_instance_info${braces(sel)}` : flavor === "rediscloud" ? `db_config${braces(sel)}` : `dragonfly_version${braces(sel)}`;
    const info = await instant(infoQuery);
    const infoOf = (inst) => (cloud ? (info[0]?.metric ?? {}) : (info.find((s) => s.metric.instance === inst)?.metric ?? {}));
    const roleOf = async () => {
        if (cloud)
            return new Map(cloud.shards.map((x) => [x.id, x.role === "replica" ? "replica" : "primary"]));
        if (flavor === "redis")
            return new Map(instances.map((i) => [i, infoOf(i).role === "slave" || infoOf(i).role === "replica" ? "replica" : "primary"]));
        const m = await instant(`dragonfly_master${braces(sel)}`);
        return new Map(instances.map((i) => [i, m.find((s) => s.metric.instance === i)?.value?.[1] === "0" ? "replica" : "primary"]));
    };
    const roles = await roleOf();
    const first = infoOf(instances[0]);
    // Which commands ran over the whole window (names and counts only). Without INFO this is how the Dragonfly check learns whether anything in use
    // is unsupported there, and whether KEYS is in use. Best effort: a Prometheus that refuses a 14-day increase just leaves it out.
    let commands;
    const commandsByInstance = new Map();
    if (flavor === "redis") {
        try {
            const r = await instant(`sum by (instance, cmd) (increase(redis_commands_total${braces(sel)}[${Math.max(1, Math.round(opts.days))}d])) > 0`);
            const seen = {};
            for (const s of r.slice(0, 400 * instances.length)) {
                const inst = s.metric?.instance;
                const name = String(s.metric?.cmd ?? "");
                const n = Math.round(Number(s.value?.[1]));
                if ((inst && !byInstance.has(inst)) || !/^[a-z0-9_|.-]{1,64}$/.test(name) || !Number.isFinite(n) || n <= 0) continue;
                seen[name] = (seen[name] ?? 0) + n;
                if (inst) {
                    const own = commandsByInstance.get(inst) ?? {};
                    own[name] = (own[name] ?? 0) + n;
                    commandsByInstance.set(inst, own);
                }
            }
            if (Object.keys(seen).length)
                commands = seen;
        }
        catch { /* history for commands is optional */ }
        if (!commands)
            notes.push("the commands that ran were not readable from redis_commands_total, so command-based checks (unsupported commands, KEYS) cannot be judged from this Prometheus");
    }
    const maxMem = await instant(`${flavor === "redis" ? "redis_memory_max_bytes" : flavor === "rediscloud" ? "redis_server_maxmemory" : "dragonfly_memory_max_bytes"}${braces(sel)}`);
    const limits = maxMem.map((s) => Number(s.value?.[1])).filter((v) => Number.isFinite(v) && v > 0);
    let shard = 0;
    const nodes = instances.map((inst, i) => {
        const role = roles.get(inst) ?? "unknown";
        return { id: `node-${i}`, role, shard: role === "primary" ? shard++ : 0, metrics: byInstance.get(inst),
            ...(commandsByInstance.has(inst) ? { commands: commandsByInstance.get(inst) } : {}) };
    });
    const primaries = nodes.filter((n) => n.role === "primary").length;
    const historyDays = stamps.length ? Math.min(opts.days, Math.max(0, (end - Math.min(...stamps)) / 86400)) : 0;
    if (historyDays === 0)
        notes.push("the query API returned no datapoints in the window (retention is shorter than the window, or the exporter is new)");
    else if (historyDays < opts.days - 1)
        notes.push(`only ${historyDays.toFixed(1)} days of metrics exist, fewer than the ${opts.days} requested`);
    if (flavor === "rediscloud" && nodes.every((n) => !n.metrics.EngineCPUUtilization))
        notes.push("the endpoint returned no shard CPU (namedprocess_namegroup_thread_cpu_seconds_total with threadname redis-server*), so CPU is not judged here");
    if (flavor === "redis" && nodes.every((n) => !n.metrics.EngineCPUUtilization))
        notes.push("the exporter reported no main-thread CPU (redis_cpu_*_main_thread_seconds_total, Redis 7.2+), so CPU is not judged here");
    if (nodes.every((n) => !n.metrics.OpsPerSec))
        notes.push("no command counters were returned, so throughput and latency are unknown");
    notes.push("rates are averaged over 5-minute windows and reported as the busiest and the average over each hour; a spike shorter than the scrape interval is not seen");
    const engine = flavor === "dragonfly" ? "dragonfly" : "redis";
    // the database id and name are the person's, so neither goes in the snapshot (they are in `identifiers`)
    if (cloud)
        notes.push(`one database of a Redis Cloud subscription: ${cloud.shards.filter((x) => x.role === "primary").length} primary shard(s) read`);
    const policy = flavor === "redis" ? first.maxmemory_policy : undefined;
    const data = {
        provider: "prometheus",
        product: `prometheus-${flavor}`,
        fetched_at: new Date().toISOString(),
        requested_days: opts.days,
        history_days: Math.round(historyDays * 10) / 10,
        engine,
        engine_version: flavor === "dragonfly" ? first.version : flavor === "rediscloud" ? first.db_version : first.redis_version,
        node_type_known: false,
        node_maxmemory: limits.length ? Math.max(...limits) : undefined,
        node_memory_gib: limits.length ? Math.round((Math.max(...limits) / 1024 ** 3) * 10) / 10 : undefined,
        cluster_mode: flavor === "redis" ? (first.redis_mode === "cluster" ? "enabled" : first.redis_mode === "standalone" ? "disabled" : undefined) : undefined,
        ...(commands ? { commands } : {}),
        shards: Math.max(1, primaries),
        replicas_per_shard: primaries > 0 ? Math.round((nodes.length - primaries) / primaries) : undefined,
        parameters: { maxmemory_policy: policy, source: policy ? { maxmemory_policy: "read" } : {} },
        nodes,
        notes,
    };
    // Redis's own docs name the scrape job "redis-cloud", which is also kv-audit's provider hint: a name that generic identifies nothing
    const specificJobs = cloud ? jobs.filter((j) => !/^(redis[-_]?cloud|redis|prometheus)$/i.test(j)) : jobs;
    return { data, identifiers: [new URL(base).host, ...instances, ...specificJobs, ...(cloud ? [cloud.db, ...(cloud.dbName ? [cloud.dbName] : [])].filter((x) => x.length > 2) : [])] };
}
/** `{a="b"}`-style braces for an optional matcher list. */
const braces = (sel, extra = "") => {
    const all = [sel, extra].filter(Boolean).join(",");
    return all ? `{${all}}` : "";
};
/** Peak over each hour of a 5-minute rate, and the plain hourly average. */
const rates = (sel, name, extra = "") => ({
    max: `max_over_time(sum by (instance) (rate(${name}${braces(sel, extra)}[5m]))[1h:5m])`,
    avg: `sum by (instance) (rate(${name}${braces(sel, extra)}[1h]))`,
});
const hourly = (sel, name) => `increase(${name}${braces(sel)}[1h])`;
// summed per instance first: Dragonfly reports connections once per listener
const gauge = (sel, name) => {
    const e = `sum by (instance) (${name}${braces(sel)})`;
    return { max: `max_over_time(${e}[1h:1m])`, avg: `avg_over_time(${e}[1h:1m])` };
};
function memoryPct(sel, used, max) {
    const e = `${used}${braces(sel)} / (${max}${braces(sel)} > 0) * 100`;
    return { max: `max_over_time((${e})[1h:5m])`, avg: `avg_over_time((${e})[1h:5m])` };
}
function hitRate(sel, hits, misses) {
    const h = hourly(sel, hits);
    const m = hourly(sel, misses);
    const e = `100 * ${h} / (${h} + ${m})`;
    return { avg: e, min: e };
}
function redisPlans(sel, notes) {
    const own = `cmd!~"(${OWN})(\\\\|.*)?"`;
    const cmds = (list) => `cmd=~"${list.join("|")}"`;
    const us = (w) => `sum by (instance) (rate(redis_commands_duration_seconds_total${braces(sel, own)}[${w}])) / sum by (instance) (rate(redis_commands_total${braces(sel, own)}[${w}])) * 1000000`;
    const cpuMain = (w) => `(rate(redis_cpu_user_main_thread_seconds_total${braces(sel)}[${w}]) + rate(redis_cpu_sys_main_thread_seconds_total${braces(sel)}[${w}])) * 100`;
    const plans = [
        { metric: "EngineCPUUtilization", q: { max: `max_over_time((${cpuMain("5m")})[1h:5m])`, avg: cpuMain("1h") } },
        { metric: "DatabaseMemoryUsagePercentage", q: memoryPct(sel, "redis_memory_used_bytes", "redis_memory_max_bytes") },
        { metric: "CurrConnections", q: gauge(sel, "redis_connected_clients") },
        { metric: "Evictions", q: { sum: hourly(sel, "redis_evicted_keys_total") } },
        { metric: "RejectedConnections", q: { sum: hourly(sel, "redis_rejected_connections_total") } },
        { metric: "CacheHitRate", q: hitRate(sel, "redis_keyspace_hits_total", "redis_keyspace_misses_total") },
        { metric: "OpsPerSec", q: rates(sel, "redis_commands_processed_total") },
        { metric: "ReadOpsPerSec", q: { avg: rates(sel, "redis_commands_total", cmds(READ_CMDS)).avg } },
        { metric: "WriteOpsPerSec", q: { avg: rates(sel, "redis_commands_total", cmds(WRITE_CMDS)).avg } },
        { metric: "NetInBytesPerSec", q: rates(sel, "redis_net_input_bytes_total") },
        { metric: "NetOutBytesPerSec", q: rates(sel, "redis_net_output_bytes_total") },
        { metric: "CmdUsPerCall", q: { max: `max_over_time((${us("5m")})[1h:5m])`, avg: us("1h") } },
    ];
    notes.push("CPU is the command thread's CPU as a percent of one core (redis_cpu_*_main_thread_seconds_total); latency is mean engine time per command, not what a client sees and not a p99");
    return plans;
}
function dragonflyPlans(sel, notes) {
    notes.push("Dragonfly's /metrics carries no CPU and no per-command timing, so CPU and latency are not judged from the history; a live connection (--profile, --url or --live) adds them");
    notes.push("Dragonfly's /metrics carries no per-command counts, so the read/write mix is unknown");
    return [
        { metric: "DatabaseMemoryUsagePercentage", q: memoryPct(sel, "dragonfly_memory_used_bytes", "dragonfly_memory_max_bytes") },
        { metric: "CurrConnections", q: gauge(sel, "dragonfly_connected_clients") },
        { metric: "Evictions", q: { sum: hourly(sel, "dragonfly_evicted_keys_total") } },
        { metric: "CacheHitRate", q: hitRate(sel, "dragonfly_keyspace_hits_total", "dragonfly_keyspace_misses_total") },
        { metric: "OpsPerSec", q: rates(sel, "dragonfly_commands_processed_total") },
        { metric: "NetInBytesPerSec", q: rates(sel, "dragonfly_net_input_bytes_total") },
        { metric: "NetOutBytesPerSec", q: rates(sel, "dragonfly_net_output_bytes_total") },
    ];
}
/**
 * Redis Cloud's endpoint puts every database of a subscription in one Prometheus. Pick the one this audit is about: the only one, or
 * the one the selector names (db="7"). Each shard of it becomes a node; `role` (master/slave) on redis_server_used_memory says which are
 * primaries. Labels as used by Redis's own Grafana dashboards (redis-enterprise-observability): cluster, db, redis (shard), role.
 */
async function redisCloudTarget(instant, sel) {
    const used = await instant(`redis_server_used_memory${braces(sel)}`);
    const byDb = new Map();
    for (const x of used)
        byDb.set(x.metric.db ?? "", [...(byDb.get(x.metric.db ?? "") ?? []), x]);
    if (byDb.size === 0)
        throw new CollectError("the Redis Cloud endpoint has no redis_server_used_memory series for that selector", "PROM_NO_SERIES", ["check --prometheus-selector"]);
    const names = new Map((await instant(`db_config${braces(sel)}`)).map((x) => [x.metric.db ?? "", x.metric.db_name ?? ""]));
    if (byDb.size > 1) {
        throw new CollectError(`${byDb.size} databases of this subscription match; kv-audit judges one`, "AMBIGUOUS", [
            `databases here: ${[...byDb.keys()].slice(0, 12).map((d) => `db="${d}"${names.get(d) ? ` (${names.get(d)})` : ""}`).join("; ")}`,
            "pick the one for this app and pass it as --prometheus-selector 'db=\"<id>\"'",
        ]);
    }
    const [db, series] = [...byDb][0];
    const shards = new Map();
    for (const x of series) {
        const id = x.metric.redis;
        if (!id)
            continue;
        const r = x.metric.role;
        shards.set(id, r === "master" ? "primary" : r === "slave" || r === "replica" ? "replica" : "unknown");
    }
    if (shards.size === 0)
        throw new CollectError("the Redis Cloud series have no redis (shard) label", "PROM_NO_SERIES", ["kv-audit reads one node per shard; relabel the scrape so each shard keeps its redis label"]);
    return {
        sel: db && !/\bdb\s*=/.test(sel) ? [sel, `db="${db}"`].filter(Boolean).join(",") : sel,
        db,
        dbName: names.get(db) || undefined,
        // primaries first, so node-0 is a primary and the per-database series land on it
        shards: [...shards].map(([id, role]) => ({ id, role })).sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary") || a.id.localeCompare(b.id)),
    };
}
/**
 * Redis Cloud (Pro) metric names, from redis.io's v2 metrics reference and the queries in Redis's own Grafana dashboards and alert rules:
 * memory is redis_server_used_memory / redis_server_maxmemory per shard (their "DB full" alert); CPU is the redis-server thread's
 * namedprocess_namegroup_thread_cpu_seconds_total (system + user); latency is the proxy's endpoint_*_latency_histogram_bucket (per database).
 */
function redisCloudPlans(sel, notes) {
    const cpu = (w) => `sum by (redis) (rate(namedprocess_namegroup_thread_cpu_seconds_total${braces(sel, 'threadname=~"redis-server.*"')}[${w}])) * 100`;
    const perShard = (name) => `sum by (redis) (${name}${braces(sel)})`;
    const shardRates = (name) => ({
        max: `max_over_time(sum by (redis) (rate(${name}${braces(sel)}[5m]))[1h:5m])`,
        avg: `sum by (redis) (rate(${name}${braces(sel)}[1h]))`,
    });
    const dbRates = (name) => ({
        max: `max_over_time(sum(rate(${name}${braces(sel)}[5m]))[1h:5m])`,
        avg: `sum(rate(${name}${braces(sel)}[1h]))`,
    });
    const p99 = (name, w) => `histogram_quantile(0.99, sum by (le) (rate(${name}${braces(sel)}[${w}])))`;
    const lat = (name) => ({ max: `max_over_time((${p99(name, "5m")})[1h:5m])`, avg: p99(name, "1h") });
    const memPct = `${perShard("redis_server_used_memory")} / (${perShard("redis_server_maxmemory")} > 0) * 100`;
    const hits = (n) => `sum by (redis) (increase(redis_server_keyspace_read_${n}${braces(sel)}[1h]))`;
    const hitRateExpr = `100 * ${hits("hits")} / (${hits("hits")} + ${hits("misses")})`;
    notes.push("Redis Cloud's endpoint: memory, CPU, connections, evictions, hit rate and ops are per shard; latency (p99 of the proxy's histogram), the read/write split and network bytes are per database");
    notes.push("CPU is the command thread's CPU as a percent of one core; latency is what the proxy measured, not client-observed, and there is no per-command timing");
    return [
        { metric: "EngineCPUUtilization", db: "split", q: { max: `max_over_time((${cpu("5m")})[1h:5m])`, avg: cpu("1h") } },
        { metric: "DatabaseMemoryUsagePercentage", q: { max: `max_over_time((${memPct})[1h:5m])`, avg: `avg_over_time((${memPct})[1h:5m])` } },
        { metric: "CurrConnections", q: { max: `max_over_time(${perShard("redis_server_connected_clients")}[1h:1m])`, avg: `avg_over_time(${perShard("redis_server_connected_clients")}[1h:1m])` } },
        { metric: "Evictions", q: { sum: `sum by (redis) (increase(redis_server_evicted_keys${braces(sel)}[1h]))` } },
        { metric: "CacheHitRate", q: { avg: hitRateExpr, min: hitRateExpr } },
        { metric: "OpsPerSec", q: shardRates("redis_server_total_commands_processed") },
        { metric: "ReadOpsPerSec", db: "once", q: { avg: dbRates("endpoint_read_requests").avg } },
        { metric: "WriteOpsPerSec", db: "once", q: { avg: dbRates("endpoint_write_requests").avg } },
        { metric: "NetInBytesPerSec", db: "once", q: dbRates("endpoint_ingress") },
        { metric: "NetOutBytesPerSec", db: "once", q: dbRates("endpoint_egress") },
        { metric: "ReadLatencyUs", db: "all", q: lat("endpoint_read_requests_latency_histogram_bucket") },
        { metric: "WriteLatencyUs", db: "all", q: lat("endpoint_write_requests_latency_histogram_bucket") },
    ];
}
