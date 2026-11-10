import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the Prometheus HTTP query API (GET /api/v1/query and /api/v1/query_range), as served by Prometheus, Mimir, Thanos and
 * Grafana Cloud. It enforces what the API documents: a required `query`, `start`/`end`/`step` on a range query, balanced PromQL, and a
 * 400 `{"status":"error","errorType":"bad_data","error":"..."}` for anything else. It cannot evaluate PromQL: it recognises which metric a
 * query is about and answers with a fixed hourly shape, so it proves dfly's plumbing and mapping, not that a query is correct.
 * The query text itself was validated against a real Prometheus scraping real redis_exporter and Dragonfly (see docs/research).
 */
export interface PromFakeOptions {
  flavor: "redis" | "dragonfly" | "both";
  instances?: { instance: string; job: string; role?: "master" | "slave" }[];
  auth?: { bearer?: string; basic?: string; tenant?: string };
  /** days of history the TSDB holds; older steps return no points */
  retentionDays?: number;
  /** the instance has no main-thread CPU series (Redis before 7.2) */
  noMainThreadCpu?: boolean;
  valkey?: boolean;
}
export interface PromFake {
  url: string;
  requests: { path: string; query: string; tenant?: string }[];
  close(): Promise<void>;
}

const balanced = (q: string) => {
  const stack: string[] = [];
  const pair: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let inStr = false;
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (c === "\\" && inStr) i++;
    else if (c === '"') inStr = !inStr;
    else if (!inStr && "([{".includes(c)) stack.push(c);
    else if (!inStr && ")]}".includes(c) && stack.pop() !== pair[c]) return false;
  }
  return stack.length === 0 && !inStr;
};

const DEFAULT = [{ instance: "cache-1.internal:9121", job: "redis-orders" }];

export async function startPromFake(o: PromFakeOptions): Promise<PromFake> {
  const requests: PromFake["requests"] = [];
  const all = o.instances ?? DEFAULT;
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "", "http://x");
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const tenant = req.headers["x-scope-orgid"] as string | undefined;
    requests.push({ path: u.pathname, query: u.searchParams.get("query") ?? "", tenant });
    const a = o.auth;
    if (a?.bearer && req.headers.authorization !== `Bearer ${a.bearer}`) return send(401, { status: "error", errorType: "unauthorized", error: "unauthorized" });
    if (a?.basic && req.headers.authorization !== `Basic ${Buffer.from(a.basic).toString("base64")}`) return send(401, { status: "error", errorType: "unauthorized", error: "unauthorized" });
    if (a?.tenant && tenant !== a.tenant) return send(401, { status: "error", errorType: "unauthorized", error: "no org id" });
    if (u.pathname !== "/api/v1/query" && u.pathname !== "/api/v1/query_range") return send(404, { status: "error", error: "not found" });
    const q = u.searchParams.get("query");
    if (!q) return send(400, { status: "error", errorType: "bad_data", error: "invalid parameter \"query\": no expression found in input" });
    if (!balanced(q)) return send(400, { status: "error", errorType: "bad_data", error: "invalid parameter \"query\": parse error" });
    const job = /job="([^"]*)"/.exec(q)?.[1];
    const pick = all.filter((i) => !job || i.job === job);
    const labels = (i: (typeof all)[number]) => ({ instance: i.instance, job: i.job });
    const vector = (f: (i: (typeof all)[number]) => { metric?: Record<string, string>; v: string } | undefined) =>
      send(200, { status: "success", data: { resultType: "vector", result: pick.flatMap((i) => { const r = f(i); return r ? [{ metric: { ...labels(i), ...r.metric }, value: [1, r.v] }] : []; }) } });

    if (u.pathname.endsWith("/query")) {
      const wantRedis = o.flavor !== "dragonfly";
      const wantDf = o.flavor !== "redis";
      if (q.startsWith("redis_up")) return vector(() => (wantRedis ? { v: "1" } : undefined));
      if (q.startsWith("dragonfly_uptime_in_seconds")) return vector(() => (wantDf ? { v: "1000" } : undefined));
      if (q.startsWith("redis_instance_info")) {
        return vector((i) => ({ metric: { redis_version: "7.2.4", role: i.role ?? "master", redis_mode: "standalone", maxmemory_policy: "allkeys-lru", ...(o.valkey ? { valkey_version: "8.1.1" } : {}) }, v: "1" }));
      }
      if (q.startsWith("dragonfly_version")) return vector(() => ({ metric: { version: "df-v1.30.0" }, v: "1" }));
      if (q.startsWith("dragonfly_master")) return vector((i) => ({ v: i.role === "slave" ? "0" : "1" }));
      if (q.startsWith("redis_memory_max_bytes") || q.startsWith("dragonfly_memory_max_bytes")) return vector(() => ({ v: String(8 * 1024 ** 3) }));
      return send(200, { status: "success", data: { resultType: "vector", result: [] } });
    }

    const start = Number(u.searchParams.get("start"));
    const end = Number(u.searchParams.get("end"));
    const step = Number(u.searchParams.get("step"));
    if (!(start < end) || !(step > 0)) return send(400, { status: "error", errorType: "bad_data", error: "invalid parameter \"step\"" });
    const isMax = q.startsWith("max_over_time");
    let hi = 0;
    let lo = 0;
    const m = (name: string) => q.includes(name);
    if (m("redis_cpu_user_main_thread")) [hi, lo] = o.noMainThreadCpu ? [0, 0] : [72, 40];
    else if (m("redis_cpu_user_seconds")) [hi, lo] = [0, 0];
    else if (m("memory_used_bytes")) [hi, lo] = [62, 55];
    else if (m("connected_clients")) [hi, lo] = [120, 80];
    else if (m("evicted_keys")) [hi, lo] = [0, 0];
    else if (m("rejected_connections")) [hi, lo] = [0, 0];
    else if (m("keyspace_hits")) [hi, lo] = [96, 96];
    else if (m("commands_duration_seconds_total")) [hi, lo] = [1800, 300];
    else if (m('cmd=~"get|')) [hi, lo] = [2400, 2400];
    else if (m('cmd=~"set|')) [hi, lo] = [600, 600];
    else if (m("commands_processed_total")) [hi, lo] = [4500, 3000];
    else if (m("net_input_bytes") || m("net_output_bytes")) [hi, lo] = [9e6, 5e6];
    else return send(200, { status: "success", data: { resultType: "matrix", result: [] } });
    const value = isMax ? hi : lo;
    const retentionStart = end - (o.retentionDays ?? 365) * 86400;
    const values: [number, string][] = [];
    for (let t = start; t <= end; t += step) if (t >= retentionStart && !(o.noMainThreadCpu && hi === 0)) values.push([t, String(value)]);
    return send(200, { status: "success", data: { resultType: "matrix", result: values.length ? pick.map((i) => ({ metric: { instance: i.instance }, values })) : [] } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(() => r())) };
}
