import { createServer } from "node:http";
const balanced = (q) => {
    const stack = [];
    const pair = { ")": "(", "]": "[", "}": "{" };
    let inStr = false;
    for (let i = 0; i < q.length; i++) {
        const c = q[i];
        if (c === "\\" && inStr)
            i++;
        else if (c === '"')
            inStr = !inStr;
        else if (!inStr && "([{".includes(c))
            stack.push(c);
        else if (!inStr && ")]}".includes(c) && stack.pop() !== pair[c])
            return false;
    }
    return stack.length === 0 && !inStr;
};
const CLOUD_SHARDS = [
    { db: "7", redis: "1", role: "master", name: "orders" },
    { db: "7", redis: "2", role: "master", name: "orders" },
    { db: "7", redis: "1r", role: "slave", name: "orders" },
];
const DEFAULT = [{ instance: "cache-1.internal:9121", job: "redis-orders" }];
export async function startPromFake(o) {
    const requests = [];
    const all = o.instances ?? DEFAULT;
    const server = createServer((req, res) => {
        const u = new URL(req.url ?? "", "http://x");
        const send = (code, body) => {
            res.writeHead(code, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        const tenant = req.headers["x-scope-orgid"];
        requests.push({ path: u.pathname, query: u.searchParams.get("query") ?? "", tenant });
        const a = o.auth;
        if (a?.bearer && req.headers.authorization !== `Bearer ${a.bearer}`)
            return send(401, { status: "error", errorType: "unauthorized", error: "unauthorized" });
        if (a?.basic && req.headers.authorization !== `Basic ${Buffer.from(a.basic).toString("base64")}`)
            return send(401, { status: "error", errorType: "unauthorized", error: "unauthorized" });
        if (a?.tenant && tenant !== a.tenant)
            return send(401, { status: "error", errorType: "unauthorized", error: "no org id" });
        if (u.pathname !== "/api/v1/query" && u.pathname !== "/api/v1/query_range")
            return send(404, { status: "error", error: "not found" });
        const q = u.searchParams.get("query");
        if (!q)
            return send(400, { status: "error", errorType: "bad_data", error: "invalid parameter \"query\": no expression found in input" });
        if (!balanced(q))
            return send(400, { status: "error", errorType: "bad_data", error: "invalid parameter \"query\": parse error" });
        const job = /job="([^"]*)"/.exec(q)?.[1];
        const pick = all.filter((i) => !job || i.job === job);
        const labels = (i) => ({ instance: i.instance, job: i.job });
        const vector = (f) => send(200, { status: "success", data: { resultType: "vector", result: pick.flatMap((i) => { const r = f(i); return r ? [{ metric: { ...labels(i), ...r.metric }, value: [1, r.v] }] : []; }) } });
        const cloud = o.flavor === "rediscloud";
        const shards = (o.cloudShards ?? CLOUD_SHARDS).filter((x) => { const d = /db="([^"]*)"/.exec(q)?.[1]; return !d || x.db === d; });
        if (cloud && u.pathname.endsWith("/query")) {
            const out = (rows) => send(200, { status: "success", data: { resultType: "vector", result: rows.map((r) => ({ metric: r.metric, value: [1, r.v] })) } });
            const per = (v) => out(shards.map((x) => ({ metric: { cluster: "c1", db: x.db, redis: x.redis, role: x.role, job: "subscription-scrape" }, v: v(x) })));
            if (q.startsWith("redis_server_up"))
                return per(() => "1");
            if (q.startsWith("redis_server_used_memory"))
                return per(() => String(2 * 1024 ** 3));
            if (q.startsWith("redis_server_maxmemory"))
                return per(() => String(8 * 1024 ** 3));
            if (q.startsWith("db_config")) {
                const dbs = new Map(shards.map((x) => [x.db, x.name ?? ""]));
                return out([...dbs].map(([db, name]) => ({ metric: { cluster: "c1", db, db_name: name, db_version: "7.4" }, v: "1" })));
            }
            return out([]);
        }
        if (u.pathname.endsWith("/query")) {
            const wantRedis = o.flavor === "redis" || o.flavor === "both";
            const wantDf = o.flavor === "dragonfly" || o.flavor === "both";
            if (q.startsWith("redis_up"))
                return vector(() => (wantRedis ? { v: "1" } : undefined));
            if (q.startsWith("dragonfly_uptime_in_seconds"))
                return vector(() => (wantDf ? { v: "1000" } : undefined));
            if (q.startsWith("redis_instance_info")) {
                return vector((i) => ({ metric: { redis_version: "7.2.4", role: i.role ?? "master", redis_mode: "standalone", maxmemory_policy: "allkeys-lru" }, v: "1" }));
            }
            if (q.startsWith("dragonfly_version"))
                return vector(() => ({ metric: { version: "df-v1.30.0" }, v: "1" }));
            if (q.startsWith("dragonfly_master"))
                return vector((i) => ({ v: i.role === "slave" ? "0" : "1" }));
            if (q.startsWith("sum by (instance, cmd)")) {
                const sums = new Map();
                for (const i of pick) for (const [cmd, n] of Object.entries(i.commands ?? o.commands ?? { get: 1_000_000, set: 300_000 })) {
                    const key = `${i.instance}\u0000${cmd}`;
                    const calls = Number(sums.get(key)?.value[1] ?? 0) + n;
                    sums.set(key, { metric: { cmd, instance: i.instance }, value: [1, String(calls)] });
                }
                return send(200, { status: "success", data: { resultType: "vector", result: [...sums.values()] } });
            }
            if (q.startsWith("redis_memory_max_bytes") || q.startsWith("dragonfly_memory_max_bytes"))
                return vector(() => ({ v: String(8 * 1024 ** 3) }));
            return send(200, { status: "success", data: { resultType: "vector", result: [] } });
        }
        const start = Number(u.searchParams.get("start"));
        const end = Number(u.searchParams.get("end"));
        const step = Number(u.searchParams.get("step"));
        if (!(start < end) || !(step > 0))
            return send(400, { status: "error", errorType: "bad_data", error: "invalid parameter \"step\"" });
        const isMax = q.startsWith("max_over_time");
        if (cloud) {
            const m2 = (name) => q.includes(name);
            const retention = end - (o.retentionDays ?? 365) * 86400;
            const stamps = [];
            for (let t = start; t <= end; t += step)
                if (t >= retention)
                    stamps.push(t);
            const rows = (labels, hiV, loV) => ({ metric: labels, values: stamps.map((t) => [t, String(isMax ? hiV : loV)]) });
            const primaries = shards.filter((x) => x.role === "master");
            const perShard = (hiV, loV) => primaries.map((x, i) => rows({ redis: x.redis }, hiV(x, i), loV(x, i)));
            const dbLevel = (hiV, loV) => [rows({}, hiV, loV)];
            let result = [];
            if (m2("namedprocess_namegroup_thread_cpu"))
                result = o.cloudCpuWithoutShardLabel ? dbLevel(120, 60) : perShard((_x, i) => (i === 0 ? 72 : 30), (_x, i) => (i === 0 ? 40 : 15));
            else if (m2("redis_server_used_memory"))
                result = perShard(() => 25, () => 22);
            else if (m2("redis_server_connected_clients"))
                result = perShard(() => 60, () => 40);
            else if (m2("redis_server_evicted_keys"))
                result = perShard(() => 0, () => 0);
            else if (m2("keyspace_read_hits"))
                result = perShard(() => 88, () => 88);
            else if (m2("redis_server_total_commands_processed"))
                result = perShard((_x, i) => (i === 0 ? 3000 : 1000), (_x, i) => (i === 0 ? 2000 : 700));
            else if (m2("endpoint_read_requests_latency"))
                result = dbLevel(900, 400);
            else if (m2("endpoint_write_requests_latency"))
                result = dbLevel(1500, 700);
            else if (m2("endpoint_read_requests"))
                result = dbLevel(3000, 2500);
            else if (m2("endpoint_write_requests"))
                result = dbLevel(1000, 700);
            else if (m2("endpoint_ingress") || m2("endpoint_egress"))
                result = dbLevel(6e6, 3e6);
            return send(200, { status: "success", data: { resultType: "matrix", result: stamps.length ? result : [] } });
        }
        let hi = 0;
        let lo = 0;
        const m = (name) => q.includes(name);
        if (m("redis_cpu_user_main_thread"))
            [hi, lo] = o.noMainThreadCpu ? [0, 0] : [o.cpuHi ?? 72, 40];
        else if (m("redis_cpu_user_seconds"))
            [hi, lo] = [0, 0];
        else if (m("memory_used_bytes"))
            [hi, lo] = [62, 55];
        else if (m("connected_clients"))
            [hi, lo] = [120, 80];
        else if (m("evicted_keys"))
            [hi, lo] = [0, 0];
        else if (m("rejected_connections"))
            [hi, lo] = [0, 0];
        else if (m("keyspace_hits"))
            [hi, lo] = [96, 96];
        else if (m("commands_duration_seconds_total"))
            [hi, lo] = [1800, 300];
        else if (m('cmd=~"get|'))
            [hi, lo] = [2400, 2400];
        else if (m('cmd=~"set|'))
            [hi, lo] = [600, 600];
        else if (m("commands_processed_total"))
            [hi, lo] = [4500, 3000];
        else if (m("net_input_bytes") || m("net_output_bytes"))
            [hi, lo] = [9e6, 5e6];
        else
            return send(200, { status: "success", data: { resultType: "matrix", result: [] } });
        const value = isMax ? hi : lo;
        const retentionStart = end - (o.retentionDays ?? 365) * 86400;
        const values = [];
        for (let t = start; t <= end; t += step)
            if (t >= retentionStart && !(o.noMainThreadCpu && hi === 0))
                values.push([t, String(value)]);
        return send(200, { status: "success", data: { resultType: "matrix", result: values.length ? pick.map((i) => ({
            metric: { instance: i.instance },
            values: m("redis_cpu_user_main_thread") && i.cpuHi !== undefined
                ? values.map(([t]) => [t, String(isMax ? i.cpuHi : Math.min(lo, i.cpuHi))]) : values,
        })) : [] } });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
