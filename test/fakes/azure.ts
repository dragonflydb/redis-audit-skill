import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the Azure ARM + Azure Monitor REST surface dfly uses, built from the documented contracts. It rejects requests that violate
 * a documented rule (api-version required and exact, timespan 'start/end', interval from the documented set, <= 20 metric names,
 * known aggregation tokens, bearer token required). It cannot prove the real service behaves identically.
 */
export interface AzureFakeOptions {
  profile: "oversized" | "pressured";
  /** first metrics request is throttled (HTTP 529 with Retry-After) */
  throttleFirst?: boolean;
  /** reject timespans longer than this many days with HTTP 400 (the docs do not state a limit) */
  maxSpanDays?: number;
  days?: number;
}
export interface AzureFake {
  env: Record<string, string>;
  requests: string[];
  close(): Promise<void>;
}

const TOKEN = "test-azure-token";
const SUB = "11111111-2222-3333-4444-555555555555";
export const RG = "acme-rg-prod";
const wave = (h: number, lo: number, hi: number) => lo + (hi - lo) * ((Math.sin((h / 24) * 2 * Math.PI) + 1) / 2);

const CACHES: Record<string, { kind: "redis" | "redisenterprise"; doc: Record<string, unknown>; shards: number }> = {
  "cache-p2": { kind: "redis", shards: 1, doc: { name: "cache-p2", properties: { sku: { name: "Premium", family: "P", capacity: 2 }, redisVersion: "6.0.14", shardCount: 0, replicasPerPrimary: 1, redisConfiguration: { "maxmemory-policy": "allkeys-lru", "maxmemory-reserved": "642", maxclients: "15000" }, provisioningState: "Succeeded" } } },
  "cache-c5": { kind: "redis", shards: 1, doc: { name: "cache-c5", properties: { sku: { name: "Standard", family: "C", capacity: 5 }, redisVersion: "6.0.14", redisConfiguration: {}, provisioningState: "Succeeded" } } },
  "cache-clustered": { kind: "redis", shards: 3, doc: { name: "cache-clustered", properties: { sku: { name: "Premium", family: "P", capacity: 2 }, redisVersion: "6.0.14", shardCount: 3, replicasPerPrimary: 1, redisConfiguration: { "maxmemory-policy": "volatile-lru" } } } },
  "mr-balanced": { kind: "redisenterprise", shards: 1, doc: { name: "mr-balanced", sku: { name: "Balanced_B5" }, properties: { redisVersion: "7.4", resourceState: "Running", provisioningState: "Succeeded", highAvailability: "Enabled", hostName: "x" } } },
};
const MR_DB = { properties: { evictionPolicy: "AllKeysLRU", clusteringPolicy: "OSSCluster", port: 10000, provisioningState: "Succeeded" } };

const BASE_METRICS = ["usedmemorypercentage", "serverLoad", "percentProcessorTime", "evictedkeys", "connectedclients", "cachehits", "cachemisses", "cacheRead", "cacheWrite", "operationsPerSecond", "usedmemory", "totalkeys"];

const entryShards = (shard: number, clustered: boolean) => (!clustered || shard === 1 ? 1 : 0.4); // in a clustered cache shard 1 is the hot one
const cap = (v: number) => Math.min(100, v);

function point(metric: string, h: number, p: "oversized" | "pressured", mr: boolean, shard: number, clustered = false): { average: number; maximum: number; minimum: number; total: number } {
  const o = p === "oversized";
  const hot = entryShards(shard, clustered);
  const r = (a: number, b: number, c: number, d: number) => wave(h, o ? a : c, o ? b : d);
  const name = metric.replace(/^all/, "");
  const mk = (v: number, total = v * 60) => ({ average: v * 0.8, maximum: v, minimum: v * 0.5, total });
  switch (name) {
    case "usedmemorypercentage": return mk(cap(r(11, 14, 88, 99) * (shard === 2 ? 0.9 : 1)));
    case "serverLoad": return mk(cap(r(4, 8, 70, 96) * hot));
    case "percentProcessorTime": return mk(cap(r(3, 6, 50, 80) * hot));
    case "evictedkeys": return o ? mk(0, 0) : mr ? { average: wave(h, 20, 90), maximum: 120, minimum: 0, total: 0 } : mk(wave(h, 30, 140), wave(h, 2000, 9000));
    case "connectedclients": return mk(Math.round(r(40, 70, 13000, 14500)));
    case "cachehits": return mr ? { average: r(900, 1000, 500, 700), maximum: 1200, minimum: 100, total: 0 } : mk(r(900, 1000, 500, 700), r(54000, 60000, 30000, 42000));
    case "cachemisses": return mr ? { average: r(30, 60, 300, 400), maximum: 500, minimum: 0, total: 0 } : mk(r(30, 60, 300, 400), r(1800, 3600, 18000, 24000));
    case "cacheRead": return mk(r(2e6, 5e6, 6e8, 9e8)); // bytes per second
    case "cacheWrite": return mk(r(1e6, 3e6, 2e8, 3e8));
    // throughput and latency. operationsPerSecond is a rate; get/set commands are a Total per hour on Azure Cache for Redis and a
    // per-second Average on Azure Managed Redis; cacheLatency is average microseconds.
    case "operationsPerSecond": return mk(r(200, 600, 40000, 90000), 0);
    case "getcommands": { const g = r(160, 480, 32000, 72000); return mr ? { average: g, maximum: g * 1.2, minimum: g * 0.5, total: 0 } : mk(g, g * 3600); }
    case "setcommands": { const x = r(40, 120, 8000, 18000); return mr ? { average: x, maximum: x * 1.2, minimum: x * 0.5, total: 0 } : mk(x, x * 3600); }
    case "cacheLatency": return mk(r(40, 90, 300, 1400), 0);
    default: return mk(1);
  }
}

export async function startAzureFake(o: AzureFakeOptions): Promise<AzureFake> {
  const requests: string[] = [];
  let throttled = false;
  const send = (res: import("node:http").ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const err = (res: import("node:http").ServerResponse, status: number, code: string) => send(res, status, { error: { code, message: "x" } });

  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return err(res, 401, "InvalidAuthenticationToken");
    const u = new URL(req.url ?? "", "http://x");
    const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Cache\/(redis|redisEnterprise)\/([^/]+)(\/databases\/default|\/providers\/Microsoft\.Insights\/metrics)?$/.exec(u.pathname);
    if (!m) return err(res, 404, "NotFound");
    const [, sub, rg, kindRaw, name, tail] = m;
    if (rg === "denied-rg") return err(res, 403, "AuthorizationFailed");
    const entry = CACHES[name];
    const kind = kindRaw === "redis" ? "redis" : "redisenterprise";
    if (sub !== SUB || rg !== RG || !entry || entry.kind !== kind) return err(res, 404, "ResourceNotFound");
    const api = u.searchParams.get("api-version");

    if (!tail) {
      if (api !== (kind === "redis" ? "2024-11-01" : "2026-09-01")) return err(res, 400, "NoRegisteredProviderFound");
      return send(res, 200, entry.doc);
    }
    if (tail === "/databases/default") {
      if (kind !== "redisenterprise" || api !== "2026-09-01") return err(res, 404, "ResourceNotFound");
      return send(res, 200, MR_DB);
    }
    // metrics
    if (api !== "2023-10-01") return err(res, 400, "BadRequest");
    if (o.throttleFirst && !throttled) {
      throttled = true;
      return send(res, 529, { error: { code: "Throttled", message: "x" } }, { "retry-after": "1" });
    }
    const span = /^([^/]+)\/([^/]+)$/.exec(u.searchParams.get("timespan") ?? "");
    if (!span || !Number.isFinite(Date.parse(span[1])) || !Number.isFinite(Date.parse(span[2]))) return err(res, 400, "InvalidTimespan");
    const start = Date.parse(span[1]);
    const end = Date.parse(span[2]);
    if (o.maxSpanDays && (end - start) / 86400e3 > o.maxSpanDays) return err(res, 400, "TimespanTooLong");
    if (!["PT15M", "PT1H", "P1D", "FULL", "PT1M", "PT5M"].includes(u.searchParams.get("interval") ?? "")) return err(res, 400, "InvalidInterval");
    const names = (u.searchParams.get("metricnames") ?? "").split(",").filter(Boolean);
    if (names.length === 0 || names.length > 20) return err(res, 400, "TooManyMetrics");
    const aggs = (u.searchParams.get("aggregation") ?? "").split(",").map((a) => a.toLowerCase());
    if (aggs.some((a) => !["average", "minimum", "maximum", "total", "count"].includes(a))) return err(res, 400, "InvalidAggregation");
    const clustered = entry.shards > 1;
    const filter = u.searchParams.get("$filter");
    if (clustered && (!names.every((n) => n.startsWith("all")) || filter !== "ShardId eq '*'")) return err(res, 400, "ClusteredCachesNeedInstanceBasedMetricsSplitByShard");
    if (!clustered && (names.some((n) => n.startsWith("all")) || filter)) return err(res, 400, "UnexpectedInstanceBasedMetrics");

    const now = Math.floor(Date.now() / 3600e3) * 3600e3;
    const first = Math.max(start, now - (o.days ?? 14) * 86400e3);
    const mr = kind === "redisenterprise";
    const value = names.map((n) => {
      const shardCount = clustered ? entry.shards : 1;
      const timeseries = Array.from({ length: shardCount }, (_, shard) => {
        const data: Record<string, unknown>[] = [];
        for (let t = Math.ceil(first / 3600e3) * 3600e3; t < Math.min(end, now); t += 3600e3) {
          const h = Math.round((now - t) / 3600e3);
          const pt = point(n, h, o.profile, mr, shard, clustered);
          const d: Record<string, unknown> = { timeStamp: new Date(t).toISOString() };
          if (aggs.includes("average")) d.average = pt.average;
          if (aggs.includes("maximum")) d.maximum = pt.maximum;
          if (aggs.includes("minimum")) d.minimum = pt.minimum;
          if (aggs.includes("total")) d.total = pt.total;
          data.push(d);
        }
        return { metadatavalues: clustered ? [{ name: { value: "shardid", localizedValue: "ShardId" }, value: String(shard) }] : [], data };
      });
      return { id: `x/${n}`, type: "Microsoft.Insights/metrics", name: { value: n, localizedValue: n }, unit: "Count", timeseries, errorCode: "Success" };
    });
    return send(res, 200, { cost: 0, timespan: `${span[1]}/${span[2]}`, interval: "PT1H", value, namespace: "Microsoft.Cache/redis", resourceregion: "eastus" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env: { DFLY_AZURE_ACCESS_TOKEN: TOKEN, DFLY_AZURE_ARM_URL: url },
    requests,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
export const rid = (name: string, kind: "redis" | "redisEnterprise" = "redis", rg = RG) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Cache/${kind}/${name}`;
export { SUB };
