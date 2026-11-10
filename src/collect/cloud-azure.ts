import { readFileSync } from "node:fs";
import { aggregate, type CloudData, type CloudNode, type CloudNodeMetrics } from "./cloud-types.js";
import { getJson, HttpError } from "./http.js";
import { CollectError } from "./live.js";
import { azureToken, defaultTokenDeps, type TokenDeps } from "./tokens.js";

interface AzureOptions {
  /** full ARM resource id: /subscriptions/{id}/resourceGroups/{rg}/providers/Microsoft.Cache/{redis|redisEnterprise}/{name} */
  resourceId: string;
  days: number;
  deps?: TokenDeps;
  log?: (l: string) => void;
}

interface Sku {
  family: string;
  capacity: number;
  memory_gb: number;
  vcpus: number | null;
  expected_network_mbps: number;
  max_clients: number;
}
let skus: Record<string, Sku> | undefined;
export function azureSkus(): Record<string, Sku> {
  skus ??= (JSON.parse(readFileSync(new URL("../../data/azure-skus.json", import.meta.url), "utf8")) as { azure_cache: Record<string, Sku> }).azure_cache;
  return skus!;
}

const GIB = 1024 ** 3;
// ARM api-versions: Azure Cache for Redis 2024-11-01 (REST reference); Azure Managed Redis 2026-09-01 (REST reference default).
const DEFAULT_API = { redis: "2024-11-01", redisenterprise: "2026-09-01" };
const METRICS_API = "2023-10-01";

export function parseResourceId(id: string): { subscription: string; resourceGroup: string; kind: "redis" | "redisenterprise"; name: string } {
  const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Cache\/(redis|redisEnterprise)\/([^/]+)\/?$/i.exec(id.trim());
  if (!m) {
    throw new CollectError("that is not a Microsoft.Cache/redis or redisEnterprise resource id", "VALIDATION_ERROR", [
      "/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis/<name>   (or .../redisEnterprise/<name>)",
      "or pass --subscription, --resource-group and --name",
    ]);
  }
  return { subscription: m[1], resourceGroup: m[2], kind: m[3].toLowerCase() as "redis" | "redisenterprise", name: m[4] };
}

function azError(e: unknown): never {
  if (e instanceof CollectError) throw e;
  if (e instanceof HttpError) {
    if (e.status === 401) throw new CollectError("Azure rejected the access token", "AZURE_AUTH_FAILED", ["tokens last up to an hour: run az login again, or re-export DFLY_AZURE_ACCESS_TOKEN"]);
    if (e.status === 403 || e.code === "AuthorizationFailed") {
      throw new CollectError("Azure denied a read call", "AZURE_ACCESS_DENIED", ["print the read-only roles and actions needed with `dfly doctor iam-policy --cloud azure`"]);
    }
    if (e.status === 404) throw new CollectError("that cache was not found (check the subscription, resource group and name)", "AZURE_NOT_FOUND", ["az redis list -o table   or   az redisenterprise list -o table"]);
  }
  throw new CollectError("the Azure request failed", "AZURE_ERROR");
}

interface Point {
  timeStamp?: string;
  average?: number;
  minimum?: number;
  maximum?: number;
  total?: number;
}
interface MetricValue {
  name?: { value?: string };
  errorCode?: string;
  timeseries?: { metadatavalues?: { name?: { value?: string }; value?: string }[]; data?: Point[] }[];
}

/** One Azure Monitor metrics call. Data is hourly (PT1H); only the requested aggregations are returned. */
async function fetchMetrics(arm: string, token: string, id: string, names: string[], start: Date, end: Date, filter?: string): Promise<MetricValue[]> {
  const p = new URLSearchParams({
    "api-version": METRICS_API,
    timespan: `${start.toISOString()}/${end.toISOString()}`,
    interval: "PT1H",
    metricnames: names.join(","), // documented limit: 20 metrics per call
    aggregation: "Average,Maximum,Minimum,Total",
  });
  if (filter) p.set("$filter", filter);
  const r = (await getJson(`${arm}${id}/providers/Microsoft.Insights/metrics?${p}`, { token })) as { value?: MetricValue[] };
  return r.value ?? [];
}

/** The docs do not say how large a timespan one call may cover, so if the full window is rejected, retry in smaller windows. */
async function fetchWindowed(arm: string, token: string, id: string, names: string[], start: Date, end: Date, filter?: string): Promise<MetricValue[]> {
  try {
    return await fetchMetrics(arm, token, id, names, start, end, filter);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 400)) throw e;
  }
  const out = new Map<string, MetricValue>();
  for (let t = start.getTime(); t < end.getTime(); t += 86400_000) {
    const part = await fetchMetrics(arm, token, id, names, new Date(t), new Date(Math.min(t + 86400_000, end.getTime())), filter);
    for (const m of part) {
      const key = m.name?.value ?? "";
      const cur = out.get(key);
      if (!cur) out.set(key, { ...m, timeseries: (m.timeseries ?? []).map((s) => ({ ...s, data: [...(s.data ?? [])] })) });
      else (m.timeseries ?? []).forEach((s, i) => (cur.timeseries![i] ??= { ...s, data: [] }).data!.push(...(s.data ?? [])));
    }
  }
  return [...out.values()];
}

const vals = (data: Point[] | undefined, k: keyof Point): number[] => (data ?? []).map((d) => d[k]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
const stamps = (data: Point[] | undefined) => (data ?? []).map((d) => Date.parse(d.timeStamp ?? "")).filter(Number.isFinite);

const POLICY: Record<string, string> = {
  VolatileLRU: "volatile-lru", AllKeysLRU: "allkeys-lru", VolatileLFU: "volatile-lfu", AllKeysLFU: "allkeys-lfu",
  VolatileRandom: "volatile-random", AllKeysRandom: "allkeys-random", VolatileTTL: "volatile-ttl", NoEviction: "noeviction",
};

export async function collectAzure(opts: AzureOptions): Promise<{ data: CloudData; identifiers: string[] }> {
  const deps = opts.deps ?? defaultTokenDeps();
  const log = opts.log ?? (() => undefined);
  const arm = deps.env.DFLY_AZURE_ARM_URL ?? "https://management.azure.com";
  const rid = parseResourceId(opts.resourceId);
  const id = `/subscriptions/${rid.subscription}/resourceGroups/${rid.resourceGroup}/providers/Microsoft.Cache/${rid.kind === "redis" ? "redis" : "redisEnterprise"}/${rid.name}`;
  const api = DEFAULT_API[rid.kind];
  const tok = await azureToken(deps);
  log(`azure credentials: ${tok.source}`);
  const notes: string[] = [];

  // 1. configuration
  let cfg: Record<string, any>;
  try {
    cfg = (await getJson(`${arm}${id}?api-version=${api}`, { token: tok.token })) as Record<string, any>;
  } catch (e) {
    azError(e);
  }
  const props = (cfg.properties ?? {}) as Record<string, any>;
  const isCache = rid.kind === "redis";
  let policy: string | undefined;
  let nodeType: string | undefined;
  let sku: Sku | undefined;
  let shards = 1;
  let replicas: number | undefined;
  let clusterMode: string | undefined;
  let engineVersion: string | undefined = props.redisVersion ? String(props.redisVersion) : undefined;

  if (isCache) {
    const s = (props.sku ?? cfg.sku ?? {}) as { name?: string; family?: string; capacity?: number };
    nodeType = s.family !== undefined && s.capacity !== undefined ? `${s.family}${s.capacity}` : undefined;
    sku = nodeType ? azureSkus()[nodeType] : undefined;
    if (nodeType && !sku) notes.push("SKU is not in dfly's table; capacity-based checks are skipped");
    shards = Number(props.shardCount) > 0 ? Number(props.shardCount) : 1;
    clusterMode = shards > 1 ? "enabled" : "disabled";
    const rep = props.replicasPerPrimary ?? props.replicasPerMaster;
    replicas = typeof rep === "number" ? rep : s.name === "Basic" ? 0 : undefined;
    if (replicas === undefined) notes.push("replica count was not returned; Standard/Premium normally have one replica");
    const conf = (props.redisConfiguration ?? {}) as Record<string, string>;
    policy = conf["maxmemory-policy"];
    if (!policy) notes.push("maxmemory-policy was not returned by the API; it is unknown here, not assumed (Azure's documented default is volatile-lru)");
    if (sku) notes.push("memory figures are the SKU's nominal size; Azure reserves 10% for maxmemory-reserved and 10% for maxfragmentationmemory-reserved by default, so usable memory is smaller");
  } else {
    nodeType = (cfg.sku as { name?: string } | undefined)?.name;
    notes.push("Azure Managed Redis SKU sizes and bandwidth are not in dfly's table (Microsoft does not publish a SKU-name to size mapping in text), so no capacity-based comparison or smaller-size suggestion is made");
    const ha = props.highAvailability;
    replicas = ha === "Disabled" ? 0 : ha === "Enabled" ? 1 : undefined;
    if (props.resourceState && props.resourceState !== "Running") notes.push(`the cluster resourceState is ${props.resourceState}, not Running`);
    try {
      const db = (await getJson(`${arm}${id}/databases/default?api-version=${api}`, { token: tok.token })) as { properties?: Record<string, string> };
      const ev = db.properties?.evictionPolicy;
      policy = ev ? (POLICY[ev] ?? ev.toLowerCase()) : undefined;
      clusterMode = db.properties?.clusteringPolicy === "NoCluster" ? "disabled" : db.properties?.clusteringPolicy ? "enabled" : undefined;
    } catch {
      notes.push("the database 'default' could not be read; eviction and clustering policy are unknown");
    }
  }

  // 2. metrics: hourly buckets
  const end = new Date();
  end.setUTCMinutes(0, 0, 0);
  const start = new Date(end.getTime() - opts.days * 86400_000);
  const clustered = isCache && shards > 1;
  const P = clustered ? "all" : "";
  const names = [`${P}usedmemorypercentage`, `${P}serverLoad`, `${P}percentProcessorTime`, `${P}evictedkeys`, `${P}connectedclients`, `${P}cachehits`, `${P}cachemisses`, `${P}cacheRead`, `${P}cacheWrite`];
  log(`reading ${opts.days} days of Azure Monitor${clustered ? " (per shard)" : ""}`);
  let mv: MetricValue[];
  try {
    mv = await fetchWindowed(arm, tok.token, id, names, start, end, clustered ? "ShardId eq '*'" : undefined);
  } catch (e) {
    azError(e);
  }
  // Throughput and latency go in a second call: if Azure rejects a name for this product, the checks above are unaffected.
  // Names: learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-cache-redis-metrics (and ...-redisenterprise-metrics).
  try {
    // clustered Azure Cache for Redis documents only the all-prefixed per-shard names, and cacheLatency has no such variant, so it is skipped there
    const extraNames = [`${P}operationsPerSecond`, `${P}getcommands`, `${P}setcommands`, ...(clustered ? [] : ["cacheLatency"])];
    const extra = await fetchWindowed(arm, tok.token, id, extraNames, start, end, clustered ? "ShardId eq '*'" : undefined);
    mv = [...mv, ...extra];
    if (clustered) notes.push("latency is not read for a clustered cache: Azure documents cacheLatency without a per-shard variant");
  } catch {
    notes.push("throughput and latency metrics could not be read for this cache; the checks that need them are skipped");
  }
  const byName = new Map(mv.map((m) => [m.name?.value ?? "", m]));
  const bad = mv.filter((m) => m.errorCode && m.errorCode !== "Success").length;
  if (bad) notes.push(`${bad} metric(s) returned an error code and are left out`);

  // One node per shard when clustered (the hottest shard sets the limit), otherwise a single node.
  const shardKeys = clustered ? [...new Set(mv.flatMap((m) => (m.timeseries ?? []).map((s) => s.metadatavalues?.[0]?.value ?? "0")))].sort() : ["0"];
  const nodes: CloudNode[] = [];
  let earliest = Infinity;
  const expectedMbps = sku?.expected_network_mbps;
  for (const [i, key] of shardKeys.entries()) {
    const metrics: CloudNodeMetrics = {};
    const series = (n: string): Point[] => {
      const m = byName.get(`${P}${n}`);
      const ts = (m?.timeseries ?? []).find((s) => !clustered || (s.metadatavalues?.[0]?.value ?? "0") === key) ?? (!clustered ? m?.timeseries?.[0] : undefined);
      return ts?.data ?? [];
    };
    const take = (target: string[], n: string, spec: [keyof Point, "Maximum" | "Average" | "Sum" | "Minimum"][], scale = 1) => {
      const d = series(n);
      earliest = Math.min(earliest, ...stamps(d));
      for (const t of target) {
        const list = spec.map(([k, stat]) => ({ stat, values: vals(d, k).map((v) => v * scale) })).filter((x) => x.values.length);
        if (list.length) metrics[t] = aggregate(list);
      }
    };
    const MEM = ["DatabaseMemoryUsagePercentage", "DatabaseMemoryUsageCountedForEvictPercentage"];
    take(MEM, "usedmemorypercentage", [["maximum", "Maximum"], ["average", "Average"]]);
    if (isCache) {
      take(["EngineCPUUtilization"], "serverLoad", [["maximum", "Maximum"], ["average", "Average"]]); // Redis-thread load
      take(["CPUUtilization"], "percentProcessorTime", [["maximum", "Maximum"], ["average", "Average"]]);
      take(["Evictions"], "evictedkeys", [["total", "Sum"], ["maximum", "Maximum"]]); // Total per interval
    } else {
      take(["EngineCPUUtilization"], "percentProcessorTime", [["maximum", "Maximum"], ["average", "Average"]]); // Microsoft: recommended over Server Load for Managed Redis
      // Managed Redis publishes evicted keys as a per-second rate (Average): approximate hourly count = rate x 3600.
      const ev = series("evictedkeys");
      const avg = vals(ev, "average");
      if (avg.length) metrics.Evictions = aggregate([{ stat: "Sum", values: avg.map((v) => v * 3600) }, { stat: "Maximum", values: avg }]);
    }
    take(["CurrConnections"], "connectedclients", [["maximum", "Maximum"], ["average", "Average"]]);
    // throughput: operationsPerSecond is already a rate (its maximum over an hour is the busiest minute). Get/set commands are a Total per
    // hour on Azure Cache for Redis and a per-second Average on Azure Managed Redis.
    take(["OpsPerSec"], "operationsPerSecond", [["maximum", "Maximum"], ["average", "Average"]]);
    for (const [name, to] of [["getcommands", "ReadOpsPerSec"], ["setcommands", "WriteOpsPerSec"]] as const) {
      const d = series(name);
      const avg = isCache ? vals(d, "total").map((v) => v / 3600) : vals(d, "average");
      if (avg.length) metrics[to] = aggregate([{ stat: "Average", values: [avg.reduce((a, b) => a + b, 0) / avg.length] }, { stat: "Maximum", values: [Math.max(...avg)] }]);
    }
    // latency: cacheLatency is average proxy/internode latency in microseconds (preview on Azure Cache for Redis); it exists only when there is traffic
    const lat = byName.get("cacheLatency")?.timeseries?.[0]?.data ?? [];
    if (vals(lat, "average").length) metrics.LatencyUs = aggregate([{ stat: "Average", values: vals(lat, "average") }, { stat: "Maximum", values: vals(lat, "maximum").length ? vals(lat, "maximum") : vals(lat, "average") }]);
    // network: cacheRead is data read from the cache (outbound), cacheWrite inbound, in bytes per second
    for (const [name, to] of [["cacheRead", "NetOutBytesPerSec"], ["cacheWrite", "NetInBytesPerSec"]] as const) {
      const d = series(name);
      if (vals(d, "maximum").length) metrics[to] = aggregate([{ stat: "Maximum", values: vals(d, "maximum") }, { stat: "Average", values: vals(d, "average").length ? vals(d, "average") : vals(d, "maximum") }]);
    }
    // hit rate per hour = hits / (hits + misses)
    const h = series("cachehits");
    const m = series("cachemisses");
    const rates = h.map((p, j) => {
      const hits = (isCache ? p.total : p.average) ?? 0;
      const miss = (isCache ? m[j]?.total : m[j]?.average) ?? 0;
      return hits + miss > 0 ? (hits / (hits + miss)) * 100 : undefined;
    }).filter((x): x is number => x !== undefined);
    if (rates.length) metrics.CacheHitRate = aggregate([{ stat: "Average", values: [rates.reduce((a, b) => a + b, 0) / rates.length] }, { stat: "Minimum", values: [Math.min(...rates)] }]);
    // network: cacheRead is data read from the cache (outbound), cacheWrite inbound; bytes/s vs Azure's expected (not guaranteed) bandwidth
    if (isCache && expectedMbps) {
      const toPct = (b: number) => ((b * 8) / 1e6 / expectedMbps) * 100;
      const rd = vals(series("cacheRead"), "maximum");
      const wr = vals(series("cacheWrite"), "maximum");
      if (rd.length) metrics.NetworkBaselineUsageOutPercentage = aggregate([{ stat: "Maximum", values: rd.map(toPct) }]);
      if (wr.length) metrics.NetworkBaselineUsageInPercentage = aggregate([{ stat: "Maximum", values: wr.map(toPct) }]);
    }
    nodes.push({ id: `node-${i}`, role: "primary", shard: i, metrics });
  }
  const historyDays = Number.isFinite(earliest) ? Math.min(opts.days, Math.max(0, (end.getTime() - earliest) / 86400_000)) : 0;
  if (historyDays === 0) notes.push("Azure Monitor returned no datapoints in the window (wrong resource, or the cache is new)");
  else if (historyDays < opts.days - 1) notes.push(`only ${historyDays.toFixed(1)} days of metrics exist, fewer than the ${opts.days} requested`);
  notes.push("usedmemorypercentage is described by Azure only as 'the percentage of cache memory used for key/value pairs'; whether it is relative to maxmemory or excludes the reserved memory is not stated");
  if (isCache && expectedMbps) notes.push("network usage is relative to Azure's 'expected network bandwidth' for the SKU, which Microsoft says is not guaranteed and has no SLA");
  if (clustered) notes.push("per-shard values come from the ShardId dimension; the exact $filter syntax is the generic Azure Monitor form and is not shown on the Redis metrics page");

  const data: CloudData = {
    provider: "azure",
    product: isCache ? "azure-cache" : "azure-managed-redis",
    fetched_at: new Date().toISOString(),
    requested_days: opts.days,
    history_days: Math.round(historyDays * 10) / 10,
    engine: "redis",
    engine_version: engineVersion,
    node_type: nodeType,
    node_type_known: !!sku,
    vcpus: sku?.vcpus ?? undefined,
    max_clients: sku?.max_clients,
    node_maxmemory: sku ? sku.memory_gb * GIB : undefined,
    node_memory_gib: sku?.memory_gb,
    network_baseline_gbps: expectedMbps ? expectedMbps / 1000 : undefined,
    network_basis: expectedMbps ? "Azure's expected (not guaranteed) network bandwidth for the SKU" : undefined,
    cluster_mode: clusterMode,
    shards,
    replicas_per_shard: replicas,
    parameters: { maxmemory_policy: policy, source: policy ? { maxmemory_policy: "read" } : {} },
    nodes,
    notes,
  };
  return { data, identifiers: [rid.subscription, rid.resourceGroup, rid.name, id] };
}

export const AZURE_PERMISSIONS = {
  note: "Built-in roles Reader + Monitoring Reader on the cache (or its resource group) are enough. Least-privilege custom role actions below come from Microsoft's RBAC reference; do NOT grant listKeys.",
  roles: ["Reader", "Monitoring Reader"],
  actions: ["Microsoft.Cache/redis/read", "Microsoft.Cache/redisEnterprise/read", "Microsoft.Cache/redisEnterprise/databases/read", "Microsoft.Insights/Metrics/Read (documented as Microsoft.Insights/Metrics/* under Monitoring Contributor)"],
  never_grant: ["Microsoft.Cache/redis/listKeys/action", "Microsoft.Cache/redisEnterprise/databases/listKeys/action"],
};
