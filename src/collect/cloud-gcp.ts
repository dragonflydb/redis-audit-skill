import { readFileSync } from "node:fs";
import { aggregate, type CloudData, type CloudNodeMetrics } from "./cloud-types.js";
import { getJson, HttpError } from "./http.js";
import { CollectError } from "./live.js";
import { defaultTokenDeps, gcpToken, type TokenDeps } from "./tokens.js";

export type GcpProduct = "redis" | "redis-cluster" | "valkey";

interface GcpOptions {
  project: string;
  location: string;
  instance: string;
  product?: GcpProduct | "auto";
  days: number;
  deps?: TokenDeps;
  log?: (l: string) => void;
}

// Hosts can be overridden through the environment (used by tests against a local fake; not a user-facing option).
const hosts = (env: Record<string, string | undefined>) => ({
  redis: env.DFLY_GCP_REDIS_URL ?? "https://redis.googleapis.com",
  memorystore: env.DFLY_GCP_MEMORYSTORE_URL ?? "https://memorystore.googleapis.com",
  monitoring: env.DFLY_GCP_MONITORING_URL ?? "https://monitoring.googleapis.com",
});

interface NodeSpec {
  total_gb: number;
  writable_gb: number;
  vcpu: number;
  default_clients: number;
  max_clients: number;
}
let table: { redis_cluster: Record<string, NodeSpec>; valkey: Record<string, NodeSpec> } | undefined;
export function gcpNodeTypes() {
  table ??= JSON.parse(readFileSync(new URL("../../data/gcp-node-types.json", import.meta.url), "utf8"));
  return table!;
}

type Stat = "Maximum" | "Average" | "Sum" | "Minimum";
/** One Cloud Monitoring query: a metric, how to align each hourly bucket, and which canonical dfly metric/statistic it feeds. */
interface Atomic {
  metric: string;
  aligner: "ALIGN_MAX" | "ALIGN_MEAN" | "ALIGN_SUM" | "ALIGN_MIN";
  canonical: string[];
  stat: Stat;
  scale?: number;
  /** restrict to primary nodes with the metric label `role` (retried without it if that returns nothing) */
  role?: boolean;
}

const A = (metric: string, aligner: Atomic["aligner"], stat: Stat, canonical: string | string[], extra: Partial<Atomic> = {}): Atomic => ({
  metric,
  aligner,
  stat,
  canonical: Array.isArray(canonical) ? canonical : [canonical],
  ...extra,
});
const MEM = ["DatabaseMemoryUsagePercentage", "DatabaseMemoryUsageCountedForEvictPercentage"];

/**
 * Units (Google metric descriptors): usage_ratio, *_utilization are ratios 0..1 (`10^2.%`): x100 for percent.
 * Redis cpu_utilization* are DELTA `s{CPU}` sampled every 60 s: seconds of CPU in the sample, so percent of one core = value / 60 * 100.
 * That conversion is derived from the units and the documented 60 s sampling, not stated by Google.
 */
const REDIS = "redis.googleapis.com/";
const REDIS_SPECS: Atomic[] = [
  A(`${REDIS}stats/memory/usage_ratio`, "ALIGN_MAX", "Maximum", MEM, { scale: 100, role: true }),
  A(`${REDIS}stats/memory/usage_ratio`, "ALIGN_MEAN", "Average", MEM, { scale: 100, role: true }),
  A(`${REDIS}stats/memory/system_memory_usage_ratio`, "ALIGN_MAX", "Maximum", "SystemMemoryUsagePercentage", { scale: 100, role: true }),
  A(`${REDIS}stats/memory/maxmemory`, "ALIGN_MAX", "Maximum", "MaxMemoryBytes", { role: true }),
  A(`${REDIS}stats/cpu_utilization_main_thread`, "ALIGN_MAX", "Maximum", "EngineCPUUtilization", { scale: 100 / 60, role: true }),
  A(`${REDIS}stats/cpu_utilization_main_thread`, "ALIGN_MEAN", "Average", "EngineCPUUtilization", { scale: 100 / 60, role: true }),
  A(`${REDIS}stats/cpu_utilization`, "ALIGN_MAX", "Maximum", "CPUUtilization", { scale: 100 / 60, role: true }),
  A(`${REDIS}stats/evicted_keys`, "ALIGN_SUM", "Sum", "Evictions", { role: true }),
  A(`${REDIS}stats/evicted_keys`, "ALIGN_MAX", "Maximum", "Evictions", { role: true }),
  A(`${REDIS}stats/cache_hit_ratio`, "ALIGN_MEAN", "Average", "CacheHitRate", { scale: 100, role: true }),
  A(`${REDIS}stats/cache_hit_ratio`, "ALIGN_MIN", "Minimum", "CacheHitRate", { scale: 100, role: true }),
  A(`${REDIS}clients/connected`, "ALIGN_MAX", "Maximum", "CurrConnections", { role: true }),
  A(`${REDIS}clients/connected`, "ALIGN_MEAN", "Average", "CurrConnections", { role: true }),
  A(`${REDIS}replication/master/slaves/lag`, "ALIGN_MAX", "Maximum", "ReplicationLag"),
  A(`${REDIS}stats/reject_connections_count`, "ALIGN_SUM", "Sum", "RejectedConnections", { role: true }),
];
const CLUSTER_SPECS: Atomic[] = [
  A(`${REDIS}cluster/memory/maximum_utilization`, "ALIGN_MAX", "Maximum", MEM, { scale: 100 }),
  A(`${REDIS}cluster/memory/average_utilization`, "ALIGN_MEAN", "Average", MEM, { scale: 100 }),
  A(`${REDIS}cluster/cpu/maximum_utilization`, "ALIGN_MAX", "Maximum", "CPUUtilization", { scale: 100, role: true }),
  A(`${REDIS}cluster/cpu/average_utilization`, "ALIGN_MEAN", "Average", "CPUUtilization", { scale: 100, role: true }),
  A(`${REDIS}cluster/stats/total_evicted_keys_count`, "ALIGN_SUM", "Sum", "Evictions"),
  A(`${REDIS}cluster/stats/total_evicted_keys_count`, "ALIGN_MAX", "Maximum", "Evictions"),
  A(`${REDIS}cluster/clients/total_connected_clients`, "ALIGN_MAX", "Maximum", "CurrConnections", { role: true }),
  A(`${REDIS}cluster/clients/total_connected_clients`, "ALIGN_MEAN", "Average", "CurrConnections", { role: true }),
  A(`${REDIS}cluster/replication/maximum_ack_lag`, "ALIGN_MAX", "Maximum", "ReplicationLag"),
];
const MS = "memorystore.googleapis.com/";
const VALKEY_SPECS: Atomic[] = [
  A(`${MS}instance/memory/maximum_utilization`, "ALIGN_MAX", "Maximum", MEM, { scale: 100 }),
  A(`${MS}instance/memory/average_utilization`, "ALIGN_MEAN", "Average", MEM, { scale: 100 }),
  A(`${MS}instance/cpu/maximum_utilization`, "ALIGN_MAX", "Maximum", "CPUUtilization", { scale: 100, role: true }),
  A(`${MS}instance/cpu/average_utilization`, "ALIGN_MEAN", "Average", "CPUUtilization", { scale: 100, role: true }),
  A(`${MS}instance/clients/total_connected_clients`, "ALIGN_MAX", "Maximum", "CurrConnections", { role: true }),
  A(`${MS}instance/clients/total_connected_clients`, "ALIGN_MEAN", "Average", "CurrConnections", { role: true }),
  A(`${MS}instance/stats/total_evicted_keys_count`, "ALIGN_SUM", "Sum", "Evictions"),
  A(`${MS}instance/stats/total_evicted_keys_count`, "ALIGN_MAX", "Maximum", "Evictions"),
  A(`${MS}instance/replication/maximum_ack_lag`, "ALIGN_MAX", "Maximum", "ReplicationLag"),
];

/**
 * Counters that become per-second rates and engine time per command. They are DELTA metrics sampled every 60 s, labelled per command,
 * so each is queried at 60 s and added across series. Google publishes no client-observed latency metric for any Memorystore product:
 * engine time per call is total microseconds / total calls (docs.cloud.google.com/monitoring/api/metrics_gcp_p_z and _i_o).
 * Standalone Redis has a `direction` label on traffic rather than separate in/out metrics, so its network rates are not read.
 */
interface RateMetrics {
  calls: string;
  usec: string;
  netIn?: string;
  netOut?: string;
}
const REDIS_RATES: RateMetrics = { calls: `${REDIS}commands/calls`, usec: `${REDIS}commands/total_time` };
const CLUSTER_RATES: RateMetrics = {
  calls: `${REDIS}cluster/commandstats/total_calls_count`,
  usec: `${REDIS}cluster/commandstats/total_usec_count`,
  netIn: `${REDIS}cluster/stats/total_net_input_bytes_count`,
  netOut: `${REDIS}cluster/stats/total_net_output_bytes_count`,
};
const VALKEY_RATES: RateMetrics = {
  calls: `${MS}instance/commandstats/total_calls_count`,
  usec: `${MS}instance/commandstats/total_usec_count`,
  netIn: `${MS}instance/stats/total_net_input_bytes_count`,
  netOut: `${MS}instance/stats/total_net_output_bytes_count`,
};

const PRODUCTS: Record<GcpProduct, { specs: Atomic[]; rates: RateMetrics; resourceType: string; idLabel: string; locLabel: string; hostKey: "redis" | "memorystore"; path: string }> = {
  redis: { specs: REDIS_SPECS, rates: REDIS_RATES, resourceType: "redis_instance", idLabel: "instance_id", locLabel: "region", hostKey: "redis", path: "instances" },
  "redis-cluster": { specs: CLUSTER_SPECS, rates: CLUSTER_RATES, resourceType: "redis.googleapis.com/Cluster", idLabel: "cluster_id", locLabel: "location", hostKey: "redis", path: "clusters" },
  valkey: { specs: VALKEY_SPECS, rates: VALKEY_RATES, resourceType: "memorystore.googleapis.com/Instance", idLabel: "instance_id", locLabel: "location", hostKey: "memorystore", path: "instances" },
};

function gcpError(e: unknown): never {
  if (e instanceof CollectError) throw e;
  if (e instanceof HttpError) {
    if (e.status === 401) throw new CollectError("Google rejected the access token", "GCP_AUTH_FAILED", ["tokens last about an hour: log in again, or re-export DFLY_GCP_ACCESS_TOKEN"]);
    if (e.status === 403) {
      throw new CollectError("Google denied a read call (missing permission or the API is not enabled)", "GCP_ACCESS_DENIED", [
        "print the read-only permissions needed with `dfly doctor iam-policy --cloud gcp`",
      ]);
    }
    if (e.status === 404) throw new CollectError("that instance was not found in this project and location", "GCP_NOT_FOUND", ["check --project, --location (a region such as us-central1) and --instance"]);
  }
  throw new CollectError("the Google Cloud request failed", "GCP_ERROR");
}

const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Cloud Monitoring `timeSeries.list` for one metric. Follows nextPageToken. Returns all point values and the earliest point time. */
interface SeriesOptions {
  /** alignment period in seconds (default one hour) */
  period?: number;
  /** add the series together (for example every command's call count, or both directions of traffic) */
  sumAcrossSeries?: boolean;
}

async function listSeries(
  base: string,
  token: string,
  project: string,
  filter: string,
  aligner: string,
  start: Date,
  end: Date,
  opts: SeriesOptions = {},
): Promise<{ values: number[]; earliest: number; series: number; points: { t: number; v: number }[] }> {
  const values: number[] = [];
  const points: { t: number; v: number }[] = [];
  let earliest = Infinity;
  let series = 0;
  let pageToken: string | undefined;
  do {
    const p = new URLSearchParams({
      filter,
      "interval.startTime": start.toISOString(),
      "interval.endTime": end.toISOString(),
      "aggregation.alignmentPeriod": `${opts.period ?? 3600}s`,
      "aggregation.perSeriesAligner": aligner,
      view: "FULL",
      pageSize: "100000",
    });
    if (opts.sumAcrossSeries) p.set("aggregation.crossSeriesReducer", "REDUCE_SUM");
    if (pageToken) p.set("pageToken", pageToken);
    const r = (await getJson(`${base}/v3/projects/${encodeURIComponent(project)}/timeSeries?${p}`, { token })) as {
      timeSeries?: { points?: { interval?: { endTime?: string }; value?: { doubleValue?: number; int64Value?: string } }[] }[];
      nextPageToken?: string;
    };
    for (const ts of r.timeSeries ?? []) {
      series++;
      for (const pt of ts.points ?? []) {
        const raw = pt.value?.doubleValue ?? (pt.value?.int64Value !== undefined ? Number(pt.value.int64Value) : undefined); // int64 arrives as a JSON string
        if (raw === undefined || !Number.isFinite(raw)) continue;
        values.push(raw);
        const t = Date.parse(pt.interval?.endTime ?? "");
        if (Number.isFinite(t)) {
          earliest = Math.min(earliest, t);
          points.push({ t, v: raw });
        }
      }
    }
    pageToken = r.nextPageToken || undefined;
  } while (pageToken);
  return { values, earliest, series, points };
}

const REDIS_VERSION: Record<string, string> = { REDIS_3_2: "3.2", REDIS_4_0: "4.0", REDIS_5_0: "5.0", REDIS_6_X: "6.x", REDIS_7_0: "7.0", REDIS_7_2: "7.2" };
const GIB = 1024 ** 3;

export async function collectGcp(opts: GcpOptions): Promise<{ data: CloudData; identifiers: string[] }> {
  const deps = opts.deps ?? defaultTokenDeps();
  const h = hosts(deps.env);
  const log = opts.log ?? (() => undefined);
  const tok = await gcpToken(deps);
  log(`google credentials: ${tok.source}`);
  const name = `projects/${opts.project}/locations/${opts.location}`;

  // 1. configuration, auto-detecting which Memorystore product this is
  const order: GcpProduct[] = opts.product && opts.product !== "auto" ? [opts.product] : ["redis", "redis-cluster", "valkey"];
  let product: GcpProduct | undefined;
  let cfg: Record<string, unknown> = {};
  try {
    for (const p of order) {
      const def = PRODUCTS[p];
      try {
        cfg = (await getJson(`${h[def.hostKey]}/v1/${name}/${def.path}/${encodeURIComponent(opts.instance)}`, { token: tok.token })) as Record<string, unknown>;
        product = p;
        break;
      } catch (e) {
        if (e instanceof HttpError && e.status === 404 && order.length > 1) continue;
        throw e;
      }
    }
  } catch (e) {
    gcpError(e);
  }
  if (!product) gcpError(new HttpError(404, "NOT_FOUND", ""));
  const def = PRODUCTS[product!];
  log(`product: ${product}`);

  const notes: string[] = [];
  const configs = ((cfg.redisConfigs ?? cfg.engineConfigs) as Record<string, string> | undefined) ?? {};
  const policy = configs["maxmemory-policy"];
  if (!policy) notes.push("maxmemory-policy was not returned by the API; it is unknown here, not assumed (Google's documented default is volatile-lru)");

  // 2. capacity
  let nodeType: string | undefined;
  let spec: NodeSpec | undefined;
  let shards = 1;
  let replicas: number | undefined = typeof cfg.replicaCount === "number" ? cfg.replicaCount : undefined;
  let memoryBytes: number | undefined;
  if (product === "redis") {
    const gb = Number(cfg.memorySizeGb);
    nodeType = `${String(cfg.tier ?? "?")} ${Number.isFinite(gb) ? `${gb} GiB` : ""}`.trim();
    const maxGb = Number(configs["maxmemory-gb"]);
    memoryBytes = (Number.isFinite(maxGb) && maxGb > 0 ? maxGb : gb) * GIB;
    if (replicas === undefined) replicas = cfg.tier === "BASIC" ? 0 : 1;
    shards = 1;
  } else {
    const raw = String(cfg.nodeType ?? "");
    const key = raw.toLowerCase().replace(/_/g, "-");
    nodeType = key || undefined;
    spec = (product === "redis-cluster" ? gcpNodeTypes().redis_cluster : gcpNodeTypes().valkey)[key];
    if (!spec) notes.push("node type is not in dfly's table; capacity-based checks are skipped");
    shards = Number(cfg.shardCount) || 1;
    memoryBytes = spec ? spec.writable_gb * GIB : undefined;
  }

  // 3. metrics: hourly buckets over the window
  const end = new Date();
  end.setUTCMinutes(0, 0, 0);
  const start = new Date(end.getTime() - opts.days * 86400_000);
  const base = h.monitoring;
  const resFilter = `resource.type = ${q(def.resourceType)} AND resource.labels.${def.idLabel} = ${q(opts.instance)} AND resource.labels.${def.locLabel} = ${q(opts.location)}`;
  const grouped = new Map<string, { stat: string; values: number[] }[]>();
  let earliest = Infinity;
  let failures = 0;
  let denied = 0;
  log(`reading ${opts.days} days of Cloud Monitoring (${def.specs.length} queries)`);
  for (const s of def.specs) {
    const mk = (withRole: boolean) => `metric.type = ${q(s.metric)} AND ${resFilter}${withRole ? ' AND metric.labels.role = "primary"' : ""}`;
    try {
      let r = await listSeries(base, tok.token, opts.project, mk(!!s.role), s.aligner, start, end);
      if (r.series === 0 && s.role) r = await listSeries(base, tok.token, opts.project, mk(false), s.aligner, start, end);
      if (r.values.length === 0) continue;
      earliest = Math.min(earliest, r.earliest);
      for (const c of s.canonical) {
        const list = grouped.get(c) ?? grouped.set(c, []).get(c)!;
        list.push({ stat: s.stat, values: s.scale ? r.values.map((v) => v * s.scale!) : r.values });
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 400 && s.aligner === "ALIGN_SUM") {
        // Valkey eviction kind is unverified: if Google rejects ALIGN_SUM for a CUMULATIVE metric, use ALIGN_DELTA.
        try {
          const r = await listSeries(base, tok.token, opts.project, mk(!!s.role), "ALIGN_DELTA", start, end);
          if (r.values.length) {
            earliest = Math.min(earliest, r.earliest);
            for (const c of s.canonical) (grouped.get(c) ?? grouped.set(c, []).get(c)!).push({ stat: s.stat, values: r.values });
          }
          continue;
        } catch {
          /* fall through to the failure count */
        }
      }
      if (e instanceof HttpError && (e.status === 403 || e.status === 401)) denied++;
      failures++;
    }
  }
  const metrics: CloudNodeMetrics = {};
  for (const [c, series] of grouped) metrics[c] = aggregate(series);

  // throughput, network and engine time per command, from minute-level counters added across commands
  const rateEarliest: number[] = [];
  const rateRead = async (metric: string): Promise<{ t: number; v: number }[] | undefined> => {
    const mk = (withRole: boolean) => `metric.type = ${q(metric)} AND ${resFilter}${withRole ? ' AND metric.labels.role = "primary"' : ""}`;
    try {
      let r = await listSeries(base, tok.token, opts.project, mk(true), "ALIGN_SUM", start, end, { period: 60, sumAcrossSeries: true });
      if (r.series === 0) r = await listSeries(base, tok.token, opts.project, mk(false), "ALIGN_SUM", start, end, { period: 60, sumAcrossSeries: true });
      if (r.points.length === 0) return undefined;
      rateEarliest.push(r.earliest);
      return r.points;
    } catch (e) {
      if (e instanceof HttpError && (e.status === 403 || e.status === 401)) denied++;
      failures++;
      return undefined;
    }
  };
  const perSecond = (pts: { t: number; v: number }[] | undefined) => {
    if (!pts?.length) return undefined;
    const first = Math.min(...pts.map((p) => p.t));
    const windowS = Math.max(60, (end.getTime() - first) / 1000);
    return { max: Math.max(...pts.map((p) => p.v)) / 60, avg: pts.reduce((a, p) => a + p.v, 0) / windowS, points: pts.length };
  };
  const calls = await rateRead(def.rates.calls);
  const usec = await rateRead(def.rates.usec);
  const ops = perSecond(calls);
  if (ops) metrics.OpsPerSec = ops;
  if (def.rates.netIn) {
    const n = perSecond(await rateRead(def.rates.netIn));
    if (n) metrics.NetInBytesPerSec = n;
  }
  if (def.rates.netOut) {
    const n = perSecond(await rateRead(def.rates.netOut));
    if (n) metrics.NetOutBytesPerSec = n;
  }
  if (calls && usec) {
    const hourly = (pts: { t: number; v: number }[]) => {
      const m = new Map<number, number>();
      for (const p of pts) m.set(Math.floor(p.t / 3600e3), (m.get(Math.floor(p.t / 3600e3)) ?? 0) + p.v);
      return m;
    };
    const hc = hourly(calls);
    const hu = hourly(usec);
    const ratios = [...hc].flatMap(([h, c]) => (c > 0 && hu.has(h) ? [hu.get(h)! / c] : []));
    const totalCalls = calls.reduce((a, p) => a + p.v, 0);
    if (ratios.length && totalCalls > 0) {
      metrics.CmdUsPerCall = { max: Math.max(...ratios), avg: usec.reduce((a, p) => a + p.v, 0) / totalCalls, points: ratios.length };
    }
  }
  if (rateEarliest.length) earliest = Math.min(earliest, ...rateEarliest);
  if (denied > 0 && grouped.size === 0 && Object.keys(metrics).length === 0) gcpError(new HttpError(403, "PERMISSION_DENIED", ""));
  if (failures > 0) notes.push(`${failures} metric quer${failures === 1 ? "y was" : "ies were"} rejected or unavailable and are left out`);
  if (metrics.CmdUsPerCall) notes.push("engine time per command is CPU time per call (total microseconds / total calls), not latency seen by clients: Google publishes no client-observed latency metric");
  const maxmem = metrics.MaxMemoryBytes?.max;
  if (maxmem) memoryBytes = maxmem; // the server's own maxmemory beats the configured size
  delete metrics.MaxMemoryBytes;

  const historyDays = Number.isFinite(earliest) ? Math.min(opts.days, Math.max(0, (end.getTime() - earliest) / 86400_000)) : 0;
  if (historyDays === 0) notes.push("Cloud Monitoring returned no datapoints in the window (wrong id/location, or no traffic yet)");
  else if (historyDays < opts.days - 1) notes.push(`only ${historyDays.toFixed(1)} days of metrics exist, fewer than the ${opts.days} requested`);
  if (product !== "redis") notes.push("metrics are aggregated across shards (maximum utilization is the busiest shard); per-shard values are not read");
  if (product === "redis" && metrics.EngineCPUUtilization) notes.push("engine CPU is derived from CPU-seconds per 60 s sample (percent of one core); Google does not document that conversion");

  const data: CloudData = {
    provider: "gcp",
    product: product === "redis" ? "memorystore-redis" : product === "redis-cluster" ? "memorystore-cluster" : "memorystore-valkey",
    fetched_at: new Date().toISOString(),
    requested_days: opts.days,
    history_days: Math.round(historyDays * 10) / 10,
    engine: product === "valkey" ? "valkey" : "redis",
    engine_version: product === "redis" ? REDIS_VERSION[String(cfg.redisVersion)] ?? String(cfg.redisVersion ?? "") : String(cfg.engineVersion ?? "") || undefined,
    node_type: nodeType,
    node_type_known: product === "redis" ? true : !!spec,
    vcpus: spec?.vcpu,
    max_clients: spec?.default_clients,
    node_maxmemory: memoryBytes,
    node_memory_gib: spec?.total_gb,
    cluster_mode: product === "redis" ? "disabled" : "enabled",
    shards,
    replicas_per_shard: replicas,
    parameters: { maxmemory_policy: policy, source: policy ? { maxmemory_policy: "read" } : {} },
    nodes: [{ id: "node-0", role: "primary", shard: 0, metrics }],
    notes,
  };
  return { data, identifiers: [opts.project, opts.instance, `${name}/${def.path}/${opts.instance}`, opts.location] };
}

export const GCP_PERMISSIONS = {
  note: "Minimal custom role (or the predefined roles roles/redis.viewer + roles/memorystore.viewer + roles/monitoring.viewer). Permission names are from Google's access-control pages; scope needed for the REST calls is https://www.googleapis.com/auth/cloud-platform.",
  permissions: ["redis.instances.get", "redis.clusters.get", "memorystore.instances.get", "monitoring.timeSeries.list"],
  predefined_roles: ["roles/redis.viewer", "roles/memorystore.viewer", "roles/monitoring.viewer"],
};
