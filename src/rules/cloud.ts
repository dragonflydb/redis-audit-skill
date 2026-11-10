import { azureSkus } from "../collect/cloud-azure.js";
import { nodeTypeTable } from "../collect/cloud-aws.js";
import type { CloudData } from "../collect/cloud-types.js";
import { gcpNodeTypes } from "../collect/cloud-gcp.js";
import { SRC } from "./sources.js";
import type { Outcome, Rule, RuleContext } from "./types.js";

const pct = (n: number | undefined, d = 1) => (n === undefined ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const idk = (summary: string, extra: Partial<Outcome> = {}): Outcome => ({ status: "insufficient_data", confidence: "needs_history", summary, ...extra });
const okH = (summary: string, evidence?: Outcome["evidence"]): Outcome => ({ status: "ok", confidence: "history_window", summary, evidence });

/** Primaries carry the load; replicas are standby. If roles are unknown every node counts. */
function loadNodes(cloud: CloudData) {
  const prim = cloud.nodes.filter((n) => n.role === "primary");
  return prim.length ? prim : cloud.nodes;
}

/** Highest value of a metric statistic across the load-bearing nodes (the hottest shard sets the limit). */
export function peak(cloud: CloudData, metric: string, stat: "max" | "min" | "avg" | "sum" = "max"): number | undefined {
  const xs = loadNodes(cloud).map((n) => n.metrics[metric]?.[stat]).filter((x): x is number => x !== undefined);
  return xs.length ? Math.max(...xs) : undefined;
}
/**
 * A rate summed across the load-bearing nodes: the throughput of the whole (possibly sharded) cache. The average is exact; the busiest
 * minute of several shards is an upper bound, because the shards need not peak in the same minute.
 */
export function sumRate(cloud: CloudData, metric: string, stat: "max" | "avg"): number | undefined {
  const xs = loadNodes(cloud).map((n) => n.metrics[metric]?.[stat]).filter((x): x is number => x !== undefined);
  return xs.length ? xs.reduce((a, b) => a + b, 0) : undefined;
}
export function total(cloud: CloudData, metric: string): number | undefined {
  const xs = loadNodes(cloud).map((n) => n.metrics[metric]?.sum).filter((x): x is number => x !== undefined);
  return xs.length ? xs.reduce((a, b) => a + b, 0) : undefined;
}

/** Engine (Redis-thread) CPU when the provider reports it; otherwise host CPU, and the caller must say which. */
export function cpuPeak(cloud: CloudData): { value: number; kind: "engine" | "host" } | undefined {
  const e = peak(cloud, "EngineCPUUtilization");
  if (e !== undefined) return { value: e, kind: "engine" };
  const h = peak(cloud, "CPUUtilization");
  return h !== undefined ? { value: h, kind: "host" } : undefined;
}

export const hasHistory = (c: RuleContext, minDays = 1) => !!c.snapshot.cloud && c.snapshot.cloud.history_days >= minDays;
const days = (cloud: CloudData) => pct(cloud.history_days, 1);

const NEED = "needs cloud mode (--cloud aws) with metric history";

/**
 * Next smaller node type, from dfly's verified table. First choice: the next size down in the same family.
 * If the node is already the smallest size, a general-purpose sibling of the same generation and size (r7g.large -> m7g.large)
 * has less memory. That sibling relationship is a naming convention, NOT stated in the ElastiCache docs, so it is labelled.
 */
export function smallerNodeType(
  current: string,
): { type: string; maxmemory: number; network_baseline_gbps?: number; kind: "same family" | "sibling family" } | undefined {
  const table = nodeTypeTable();
  const cur = table[current];
  if (!cur) return undefined;
  const family = current.slice(0, current.lastIndexOf(".") + 1);
  const same = Object.entries(table)
    .filter(([t, v]) => t.startsWith(family) && v.maxmemory < cur.maxmemory)
    .sort((a, b) => b[1].maxmemory - a[1].maxmemory)[0];
  if (same) return { type: same[0], maxmemory: same[1].maxmemory, network_baseline_gbps: same[1].network_baseline_gbps, kind: "same family" };
  const sib = /^cache\.r(\d+g?d?)\.(.+)$/.exec(current);
  if (sib) {
    const t = `cache.m${sib[1]}.${sib[2]}`;
    const v = table[t];
    if (v && v.maxmemory < cur.maxmemory) return { type: t, maxmemory: v.maxmemory, network_baseline_gbps: v.network_baseline_gbps, kind: "sibling family" };
  }
  return undefined;
}

interface Candidate {
  type: string;
  kind: string;
  memPct: number;
  netPct?: number;
  cpuPct?: number;
  clientsPct?: number;
  notes: string[];
}

const GIB = 1024 ** 3;

/** The next smaller option for this provider, from dfly's verified tables, with the observed peak projected onto it. */
function candidateFor(c: RuleContext, p: { mem: number; cpu?: number; cpuKind?: "engine" | "host"; net: number; conns?: number }): Candidate | "unknown" | undefined {
  const cloud = c.snapshot.cloud!;
  const limit = c.t.oversized_candidate_max_pct;
  const cur = cloud.node_type;
  if (!cur) return "unknown";

  if (cloud.provider === "aws") {
    const cand = smallerNodeType(cur);
    const row = nodeTypeTable()[cur];
    if (!cand || !row) return undefined;
    const memPct = (((p.mem / 100) * row.maxmemory) / cand.maxmemory) * 100;
    const netPct = row.network_baseline_gbps && cand.network_baseline_gbps && p.net ? p.net * (row.network_baseline_gbps / cand.network_baseline_gbps) : undefined;
    return { type: cand.type, kind: cand.kind, memPct, netPct, notes: [`vCPU count of ${cand.type} is not in dfly's table, so engine CPU may be higher there`, ...(cand.kind === "sibling family" ? ["the r-to-m sibling pairing (same generation and size) is a naming convention, not something the ElastiCache docs state"] : [])] };
  }

  if (cloud.provider === "azure" && cloud.product === "azure-cache") {
    const t = azureSkus();
    const row = t[cur];
    if (!row) return "unknown";
    const cand = Object.entries(t).filter(([, v]) => v.family === row.family && v.memory_gb < row.memory_gb).sort((a, b) => b[1].memory_gb - a[1].memory_gb)[0];
    if (!cand) return undefined;
    const [type, v] = cand;
    return {
      type: `${type} (${v.memory_gb} GB)`,
      kind: "same family",
      memPct: p.mem * (row.memory_gb / v.memory_gb),
      netPct: p.net ? p.net * (row.expected_network_mbps / v.expected_network_mbps) : undefined,
      clientsPct: p.conns !== undefined ? (p.conns / v.max_clients) * 100 : undefined,
      notes: [
        ...(v.vcpus === null ? [`${type} has a shared core: CPU-heavy workloads can be throttled`] : []),
        "memory is the SKU's nominal size; Azure reserves 10% + 10% by default, so real headroom is smaller",
        "Microsoft labels the bandwidth figures 'expected', not guaranteed",
      ],
    };
  }

  if (cloud.provider === "gcp") {
    if (cloud.product === "memorystore-redis") {
      const curGib = cloud.node_maxmemory ? cloud.node_maxmemory / GIB : undefined;
      if (!curGib) return "unknown";
      const peakGib = (p.mem / 100) * curGib;
      const candGib = Math.max(1, Math.ceil(peakGib / (limit / 100)));
      if (candGib >= curGib) return undefined;
      const prefix = cur.replace(/\s*[\d.]+ GiB$/, "");
      return { type: `${prefix} ${candGib} GiB`, kind: "same tier, smaller size", memPct: (peakGib / candGib) * 100, notes: ["Google does not state per-size network throughput or CPU for Memorystore for Redis, so only memory is checked", "Standard tier reserves 10% of capacity as a replication buffer"] };
    }
    const tbl = cloud.product === "memorystore-cluster" ? gcpNodeTypes().redis_cluster : gcpNodeTypes().valkey;
    const key = cur;
    const row = tbl[key];
    if (!row) return "unknown";
    const allowCustom = cloud.cluster_mode === "disabled" && cloud.product === "memorystore-valkey";
    const options = Object.entries(tbl)
      .filter(([k, v]) => v.writable_gb < row.writable_gb && (allowCustom || !k.startsWith("custom-")))
      .map(([k, v]) => ({ k, v, mem: (p.mem * row.writable_gb) / v.writable_gb, cpu: p.cpu !== undefined ? p.cpu * (row.vcpu / v.vcpu) : undefined }))
      .filter((o) => o.mem < limit && (o.cpu === undefined || o.cpu < limit))
      .sort((a, b) => a.v.writable_gb - b.v.writable_gb);
    const best = options[0];
    if (!best) return undefined;
    return {
      type: best.k,
      kind: "smaller node type",
      memPct: best.mem,
      cpuPct: best.cpu,
      clientsPct: p.conns !== undefined ? (p.conns / best.v.default_clients) * 100 : undefined,
      notes: [`${best.k} has ${best.v.vcpu} vCPU (documented); CPU was scaled by the vCPU ratio${p.cpuKind === "host" ? " from host CPU utilization" : ""}`, "Google does not state per-node network bandwidth for these types, so network is not checked", ...(allowCustom ? [] : ["custom-* node types are excluded: they are for cluster-mode-disabled instances only"])],
    };
  }
  return "unknown";
}

export function cloudOversized(c: RuleContext): Outcome {
  const cloud = c.snapshot.cloud!;
  if (cloud.history_days < c.t.oversized_min_uptime_days) {
    return idk(`only ${days(cloud)} days of provider metrics exist; ${c.t.oversized_min_uptime_days} are needed to judge peaks`, { evidence: { history_days: cloud.history_days } });
  }
  const mem = peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage") ?? peak(cloud, "DatabaseMemoryUsagePercentage");
  const cpu = cpuPeak(cloud);
  const net = Math.max(peak(cloud, "NetworkBaselineUsageInPercentage") ?? 0, peak(cloud, "NetworkBaselineUsageOutPercentage") ?? 0);
  const evictions = total(cloud, "Evictions") ?? 0;
  const throttled = (peak(cloud, "TrafficManagementActive") ?? 0) > 0;
  const conns = peak(cloud, "CurrConnections");
  if (mem === undefined || cpu === undefined) return idk("the provider returned no memory or CPU history for these nodes", { evidence: { history_days: cloud.history_days } });

  const evidence: Outcome["evidence"] = {
    provider: cloud.provider,
    history_days: cloud.history_days,
    node_type: cloud.node_type,
    peak_memory_pct: pct(mem),
    [cpu.kind === "engine" ? "peak_engine_cpu_pct" : "peak_host_cpu_pct"]: pct(cpu.value),
    peak_network_pct: net ? pct(net) : undefined,
    evictions_14d: evictions,
    traffic_management_active: throttled,
    shards: cloud.shards,
  };
  const idle = mem < c.t.oversized_peak_pct && cpu.value < c.t.oversized_cpu_pct && net < 50 && evictions === 0 && !throttled;
  if (!idle) return { status: "ok", confidence: "history_window", summary: `peaks over ${days(cloud)} days do not suggest oversizing (memory ${pct(mem, 0)}%, ${cpu.kind} CPU ${pct(cpu.value, 0)}%)`, evidence };

  const cand = candidateFor(c, { mem, cpu: cpu.value, cpuKind: cpu.kind, net, conns });
  if (cand === "unknown" || cand === undefined) {
    return {
      status: "firing",
      severity: "info",
      confidence: "history_window",
      summary: `peaks over ${days(cloud)} days are low (memory ${pct(mem, 0)}%, ${cpu.kind} CPU ${pct(cpu.value, 0)}%), but dfly knows no smaller option to compare against`,
      evidence,
      caveat: `${cand === "unknown" ? "this size is not in dfly's verified capacity table. " : "this is already the smallest option dfly knows. "}Look at the provider's next size down manually; dfly gives no cost figure`,
    };
  }
  const e2 = { ...evidence, candidate_node_type: cand.type, candidate_kind: cand.kind, peak_memory_pct_on_candidate: pct(cand.memPct), peak_network_pct_on_candidate: pct(cand.netPct), peak_cpu_pct_on_candidate: pct(cand.cpuPct), peak_connections_pct_on_candidate: pct(cand.clientsPct) };
  const limit = c.t.oversized_candidate_max_pct;
  const tooTight = cand.memPct >= limit || (cand.netPct !== undefined && cand.netPct >= limit) || (cand.cpuPct !== undefined && cand.cpuPct >= limit) || (cand.clientsPct !== undefined && cand.clientsPct >= limit);
  if (tooTight) {
    return { status: "ok", confidence: "history_window", summary: `peaks are low, but the observed peak would not fit comfortably on ${cand.type} (${pct(cand.memPct, 0)}% memory)`, evidence: e2 };
  }
  return {
    status: "firing",
    severity: "info",
    confidence: "history_window",
    summary: `over ${days(cloud)} days peak memory was ${pct(mem, 0)}% and ${cpu.kind} CPU ${pct(cpu.value, 0)}% on ${cloud.node_type}; the same peak would be about ${pct(cand.memPct, 0)}% of ${cand.type}'s memory`,
    evidence: e2,
    caveat: `${cand.notes.join("; ")}. Also check failover headroom and growth plans, and benchmark before resizing. dfly gives no cost figure`,
  };
}

const R = (id: string, title: string, basis: Rule["basis"], sources: string[], evaluate: Rule["evaluate"], providers?: Rule["providers"], applies?: Rule["applies"]): Rule => ({ id, scope: "cloud", title, basis, sources, evaluate, providers, applies });

export const CLOUD_RULES: Rule[] = [
  R("CLOUD-MEM", "Memory peak over the history window", "sourced", [SRC.promAlerts, SRC.awsMetrics], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const p = peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage") ?? peak(cloud, "DatabaseMemoryUsagePercentage");
    if (p === undefined) return idk("no memory metric returned");
    const evidence = { peak_pct: pct(p), avg_pct: pct(peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage", "avg")), history_days: cloud.history_days, policy: cloud.parameters.maxmemory_policy };
    return p > c.t.mem_near_max_pct
      ? { status: "firing", severity: "high", confidence: "history_window", summary: `memory peaked at ${pct(p, 0)}% over ${days(cloud)} days`, evidence, caveat: "under an allkeys-* policy a cache at its limit is normal: read this together with CLOUD-EVICTIONS and hit rate" }
      : okH(`memory peaked at ${pct(p, 0)}% over ${days(cloud)} days`, evidence);
  }),
  R("CLOUD-EVICTIONS", "Evictions over the history window", "sourced", [SRC.awsMonitor, SRC.datadog], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const t = total(cloud, "Evictions");
    if (t === undefined) return idk("no Evictions metric returned");
    const evidence = { evictions_total: Math.round(t), max_in_one_hour_bucket: Math.round(peak(cloud, "Evictions") ?? 0), min_cache_hit_rate_pct: pct(peak(cloud, "CacheHitRate", "min")), history_days: cloud.history_days };
    return t > 0
      ? { status: "firing", severity: "warn", confidence: "history_window", summary: `${Math.round(t)} keys evicted over ${days(cloud)} days`, evidence, caveat: "expected for an LRU cache, a bug for a queue or primary store; compare with hit rate" }
      : okH(`no evictions over ${days(cloud)} days`, evidence);
  }),
  R("CLOUD-CPU", "CPU peak over the history window", "sourced", [SRC.awsMonitor, SRC.awsBlogMonitoring, SRC.azureServerLoad], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const cpu = cpuPeak(cloud);
    if (!cpu) return idk("no CPU metric returned");
    const avg = cpu.kind === "engine" ? peak(cloud, "EngineCPUUtilization", "avg") : peak(cloud, "CPUUtilization", "avg");
    const evidence = { [cpu.kind === "engine" ? "peak_engine_cpu_pct" : "peak_host_cpu_pct"]: pct(cpu.value), avg_pct: pct(avg), peak_host_cpu_pct: pct(peak(cloud, "CPUUtilization")), history_days: cloud.history_days, provider: cloud.provider };
    const caveat = cpu.kind === "engine"
      ? "this is the Redis/Valkey thread's load; hourly maxima can hide sub-minute spikes"
      : "the provider reports host CPU utilization across all vCPUs, not the single Redis thread, so a saturated engine thread can hide behind a lower number; hourly maxima can hide sub-minute spikes";
    if (cpu.value >= c.t.cpu_high_pct) return { status: "firing", severity: "high", confidence: "history_window", summary: `${cpu.kind} CPU reached ${pct(cpu.value, 0)}% over ${days(cloud)} days`, evidence, caveat };
    if (cpu.value >= c.t.cpu_warn_pct) return { status: "firing", severity: "warn", confidence: "history_window", summary: `${cpu.kind} CPU reached ${pct(cpu.value, 0)}% over ${days(cloud)} days`, evidence, caveat };
    // The host-vs-engine limitation matters most when the number looks reassuring, so it travels with the ok verdict too.
    return { ...okH(`${cpu.kind} CPU peaked at ${pct(cpu.value, 0)}% over ${days(cloud)} days`, evidence), ...(cpu.kind === "host" ? { caveat } : {}) };
  }),
  R("NET-THROTTLE", "Network allowance exceeded or traffic shaping active", "sourced", [SRC.awsMetrics, "https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheMetrics.HostLevel.html"], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const by = {
      bandwidth_in: total(cloud, "NetworkBandwidthInAllowanceExceeded"),
      bandwidth_out: total(cloud, "NetworkBandwidthOutAllowanceExceeded"),
      packets_per_sec: total(cloud, "NetworkPacketsPerSecondAllowanceExceeded"),
      conntrack: total(cloud, "NetworkConntrackAllowanceExceeded"),
    };
    const known = Object.values(by).some((v) => v !== undefined) || peak(cloud, "TrafficManagementActive") !== undefined;
    if (!known) return idk("no network allowance metrics returned");
    const sum = Object.values(by).reduce<number>((a, b) => a + (b ?? 0), 0);
    const tm = (peak(cloud, "TrafficManagementActive") ?? 0) > 0;
    const evidence = { ...Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v === undefined ? undefined : Math.round(v)])), traffic_management_active: tm, peak_baseline_usage_pct: pct(Math.max(peak(cloud, "NetworkBaselineUsageInPercentage") ?? 0, peak(cloud, "NetworkBaselineUsageOutPercentage") ?? 0)), history_days: cloud.history_days };
    return sum > 0 || tm
      ? { status: "firing", severity: "warn", confidence: "history_window", summary: `the node's network allowance was exceeded ${Math.round(sum)} times over ${days(cloud)} days${tm ? " and traffic management was active" : ""}: packets were queued or dropped`, evidence, caveat: "AWS: occasional spikes with no application impact need no action; sustained ones mean the node type's network limit is too small" }
      : okH(`no network allowance exceedances over ${days(cloud)} days`, evidence);
  }, ["aws"]),
  R("BURST-CREDITS", "Burstable node CPU credits", "heuristic", [SRC.awsMonitor, "https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheNodes.SupportedTypes.html"], (c) => {
    const cloud = c.snapshot.cloud;
    if (!cloud) return idk(NEED);
    if (!/^cache\.t[34]g?\./.test(cloud.node_type ?? "")) return okH("not a burstable node type");
    if (!hasHistory(c)) return idk(NEED);
    const lo = peak(cloud, "CPUCreditBalance", "min");
    const hi = peak(cloud, "CPUCreditBalance", "max");
    if (lo === undefined || hi === undefined || hi <= 0) return idk("no CPUCreditBalance returned");
    const evidence = { min_credit_balance: pct(lo), max_credit_balance: pct(hi), node_type: cloud.node_type };
    return lo < hi * 0.05
      ? { status: "firing", severity: "warn", confidence: "history_window", summary: `CPU credit balance fell to ${pct(lo, 0)} (peak ${pct(hi, 0)}): the node runs at baseline CPU when credits are gone`, evidence, caveat: "burstable nodes suit light or spiky use; sustained load wants a non-burstable type" }
      : okH("CPU credits never ran low", evidence);
  }, ["aws"]),
  R("CLOUD-SWAP", "Low freeable memory or swapping", "sourced", [SRC.awsMonitor], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const free = peak(cloud, "FreeableMemory", "min");
    const swap = peak(cloud, "SwapUsage");
    if (free === undefined && swap === undefined) return idk("no FreeableMemory or SwapUsage returned");
    const evidence = { min_freeable_mb: free === undefined ? undefined : Math.round(free / 1048576), max_swap_mb: swap === undefined ? undefined : Math.round(swap / 1048576), history_days: cloud.history_days };
    const bad = (free !== undefined && free < 100 * 1048576) || (swap !== undefined && free !== undefined && swap > free);
    return bad
      ? { status: "firing", severity: "high", confidence: "history_window", summary: "the host ran short of memory or swapped", evidence, caveat: "AWS guidance: FreeableMemory under about 100 MB, or SwapUsage above FreeableMemory, indicates memory pressure" }
      : okH("no host memory pressure over the window", evidence);
  }, ["aws"]),
  R("CLOUD-REPL-LAG", "Replication lag over the history window", "heuristic", [SRC.awsMetrics, SRC.datadog], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const lags = cloud.nodes.map((n) => n.metrics.ReplicationLag?.max).filter((x): x is number => x !== undefined);
    if (!lags.length) return cloud.replicas_per_shard === 0 ? okH("no replicas") : idk("no ReplicationLag returned");
    const p = Math.max(...lags);
    return p > c.t.replication_lag_s
      ? { status: "firing", severity: "warn", confidence: "history_window", summary: `replication lag reached ${pct(p, 2)} s`, evidence: { max_lag_s: pct(p, 3) }, caveat: "AWS publishes no threshold; this limit is dfly's default and configurable. Unit read as seconds" }
      : okH(`replication lag peaked at ${pct(p, 3)} s`, { max_lag_s: pct(p, 3) });
  }),
  R("CLOUD-SYSMEM", "System memory pressure (Memorystore for Redis)", "sourced", ["https://docs.cloud.google.com/memorystore/docs/redis/memory-management-best-practices"], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const p = peak(cloud, "SystemMemoryUsagePercentage");
    if (p === undefined) return idk("the system memory usage ratio was not returned");
    const evidence = { peak_system_memory_pct: pct(p), history_days: cloud.history_days };
    return p > 80
      ? { status: "firing", severity: "high", confidence: "history_window", summary: `system memory usage reached ${pct(p, 0)}% over ${days(cloud)} days`, evidence, caveat: "Google: above 80% the instance is under memory pressure, 100% fails writes with -OOM, and exports and maintenance want 50% or less" }
      : okH(`system memory usage peaked at ${pct(p, 0)}% over ${days(cloud)} days`, evidence);
  }, ["gcp"], (cloud) => cloud.product === "memorystore-redis"),
  R("CLOUD-CONN", "Connections against the documented limit", "sourced", [SRC.promAlerts, SRC.awsParams, "https://learn.microsoft.com/en-us/azure/azure-cache-for-redis/cache-configure", "https://docs.cloud.google.com/memorystore/docs/cluster/cluster-node-specification"], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const rejected = total(cloud, "RejectedConnections");
    if (rejected !== undefined && rejected > 0) {
      return {
        status: "firing",
        severity: "high",
        confidence: "history_window",
        summary: `${Math.round(rejected)} connections were rejected over ${days(cloud)} days: the connection limit was reached`,
        evidence: { rejected_connections: Math.round(rejected), peak_connections: peak(cloud, "CurrConnections") === undefined ? undefined : Math.round(peak(cloud, "CurrConnections")!), limit: cloud.max_clients },
        caveat: "clients that are refused retry, which adds load. A client built per request is the usual cause",
      };
    }
    const p = peak(cloud, "CurrConnections");
    if (p === undefined) return idk("no connection metric returned");
    if (!cloud.max_clients) return idk("this node type's connection limit is not in dfly's verified table", { evidence: { peak_connections: Math.round(p) } });
    const used = (p / cloud.max_clients) * 100;
    const evidence = { peak_connections: Math.round(p), limit: cloud.max_clients, peak_pct: pct(used), history_days: cloud.history_days };
    return used > c.t.conn_near_max_pct
      ? { status: "firing", severity: "high", confidence: "history_window", summary: `${Math.round(p)} connections peaked at ${pct(used, 0)}% of the ${cloud.max_clients} limit`, evidence, caveat: "limits assume a lightly loaded cache (Azure); TLS connections cost more CPU" }
      : okH(`connections peaked at ${pct(used, 0)}% of the limit`, evidence);
  }),
  R("CLOUD-THROUGHPUT", "Throughput over the history window", "sourced", [SRC.awsMetrics, SRC.gcpMetrics, SRC.azureMonitor, SRC.providerMetrics], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const peakOps = sumRate(cloud, "OpsPerSec", "max");
    const avgOps = sumRate(cloud, "OpsPerSec", "avg");
    if (peakOps === undefined) {
      return idk(`no throughput metric was returned: ${cloud.provider === "aws" ? "ProcessedCommands is node-based only (ElastiCache Serverless is not read here)" : "the provider did not publish one for this product, or it could not be read"}`);
    }
    const cpu = cpuPeak(cloud);
    const ceiling = cpu?.kind === "engine" && cpu.value >= 20 ? peakOps / (cpu.value / 100) : undefined;
    const mb = (b: number | undefined) => (b === undefined ? undefined : pct(b / 1e6, 2));
    const evidence = {
      peak_ops_per_sec: Math.round(peakOps),
      avg_ops_per_sec: avgOps === undefined ? undefined : Math.round(avgOps),
      burst_ratio: avgOps ? pct(peakOps / avgOps, 1) : undefined,
      read_ops_per_sec_avg: sumRate(cloud, "ReadOpsPerSec", "avg") === undefined ? undefined : Math.round(sumRate(cloud, "ReadOpsPerSec", "avg")!),
      write_ops_per_sec_avg: sumRate(cloud, "WriteOpsPerSec", "avg") === undefined ? undefined : Math.round(sumRate(cloud, "WriteOpsPerSec", "avg")!),
      net_in_peak_mb_per_sec: mb(sumRate(cloud, "NetInBytesPerSec", "max")),
      net_out_peak_mb_per_sec: mb(sumRate(cloud, "NetOutBytesPerSec", "max")),
      peak_engine_cpu_pct: cpu?.kind === "engine" ? pct(cpu.value) : undefined,
      implied_ops_ceiling_if_cpu_bound: ceiling === undefined ? undefined : Math.round(ceiling),
      history_days: cloud.history_days,
    };
    const shown = Math.round(peakOps).toLocaleString("en-US");
    const caveat = [
      loadNodes(cloud).length > 1 ? "summed across shards: the busiest minute is an upper bound because shards need not peak together" : undefined,
      cloud.provider === "aws" ? "ElastiCache publishes command counts once a minute and its documentation does not say they are per-minute deltas, so rates are derived on that assumption" : undefined,
      ceiling !== undefined ? "the ceiling estimate assumes throughput scales linearly with engine CPU and that CPU is the only limit; it is a rough pointer for a load test, not a measurement" : undefined,
    ].filter(Boolean).join(". ");
    return {
      status: "ok",
      confidence: "history_window",
      summary: `peak ${shown} ops/s${avgOps === undefined ? "" : ` (average ${Math.round(avgOps).toLocaleString("en-US")})`} over ${days(cloud)} days${ceiling === undefined ? "" : `; at ${pct(cpu!.value, 0)}% engine CPU that implies about ${Math.round(ceiling).toLocaleString("en-US")} ops/s if CPU is the limit`}`,
      evidence,
      caveat: caveat || undefined,
    };
  }),
  R("CLOUD-LATENCY", "Server-side latency over the history window", "heuristic", [SRC.awsMetrics, SRC.gcpMetrics, SRC.azureMonitor, SRC.latencyDocs], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const read = peak(cloud, "ReadLatencyUs", "max");
    const write = peak(cloud, "WriteLatencyUs", "max");
    const overall = peak(cloud, "LatencyUs", "max");
    const engine = peak(cloud, "CmdUsPerCall", "max");
    const request = [read, write, overall].filter((x): x is number => x !== undefined);
    if (request.length === 0 && engine === undefined) {
      return idk(`no latency metric was returned: ${cloud.provider === "gcp" ? "Google publishes none for Memorystore" : "this product or tier does not publish one, or it could not be read"}. Connect with --live to measure per-command latency from the server`);
    }
    const worstRequest = request.length ? Math.max(...request) : undefined;
    const worst = worstRequest ?? engine!;
    const objectiveUs = c.t.slo_ms !== undefined ? c.t.slo_ms * 1000 : c.t.slow_on_command_usec;
    const evidence = {
      read_latency_peak_us: read === undefined ? undefined : Math.round(read),
      read_latency_avg_us: peak(cloud, "ReadLatencyUs", "avg") === undefined ? undefined : Math.round(peak(cloud, "ReadLatencyUs", "avg")!),
      write_latency_peak_us: write === undefined ? undefined : Math.round(write),
      write_latency_avg_us: peak(cloud, "WriteLatencyUs", "avg") === undefined ? undefined : Math.round(peak(cloud, "WriteLatencyUs", "avg")!),
      latency_peak_us: overall === undefined ? undefined : Math.round(overall),
      engine_us_per_call_peak: engine === undefined ? undefined : Math.round(engine),
      engine_us_per_call_avg: peak(cloud, "CmdUsPerCall", "avg") === undefined ? undefined : pct(peak(cloud, "CmdUsPerCall", "avg"), 1),
      objective_us: Math.round(objectiveUs),
      objective_source: c.t.slo_ms !== undefined ? "--slo-ms" : "dfly's default (slow_on_command_usec)",
    };
    const kind = worstRequest !== undefined ? "request latency" : "engine time per command";
    const caveat =
      worstRequest !== undefined
        ? "this is time inside the cache as the provider measures it, averaged per minute, not what a client sees (network and queueing add to it); a busy minute's average hides its slowest requests. It is not a p99"
        : "this is CPU time per command (total microseconds divided by total calls), not latency seen by clients; no provider-published request latency exists for this product";
    return worst > objectiveUs
      ? { status: "firing", severity: c.t.slo_ms !== undefined ? "high" : "warn", confidence: "history_window", summary: `${kind} peaked at ${pct(worst / 1000, 2)} ms against ${c.t.slo_ms !== undefined ? `your ${c.t.slo_ms} ms objective` : `a ${pct(objectiveUs / 1000, 1)} ms default`} over ${days(cloud)} days`, evidence, caveat }
      : { ...okH(`${kind} peaked at ${pct(worst / 1000, 2)} ms over ${days(cloud)} days${c.t.slo_ms === undefined ? " (no objective given: --slo-ms sets yours)" : ""}`, evidence), caveat };
  }),
  R("CLOUD-SKEW", "Uneven load across shards (provider history)", "heuristic", [SRC.antiPatterns, SRC.awsMetrics, "https://learn.microsoft.com/en-us/azure/azure-cache-for-redis/cache-how-to-monitor"], (c) => {
    if (!hasHistory(c)) return idk(NEED);
    const cloud = c.snapshot.cloud!;
    const nodes = loadNodes(cloud);
    if (nodes.length < 2) return okH("the provider reported one node or an aggregate, so shards cannot be compared (GCP Cluster/Valkey report the busiest shard)");
    const cpuMetric = nodes.some((n) => n.metrics.EngineCPUUtilization) ? "EngineCPUUtilization" : "CPUUtilization";
    const stat = (metric: string) => {
      const v = nodes.map((n) => n.metrics[metric]?.max);
      const xs = v.filter((x): x is number => x !== undefined);
      if (xs.length < 2) return undefined;
      const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
      return mean > 0 ? { ratio: Math.max(...xs) / mean, mean, max: Math.max(...xs), hottest: nodes[v.indexOf(Math.max(...xs))].id } : undefined;
    };
    const cpu = stat(cpuMetric);
    const mem = stat("DatabaseMemoryUsageCountedForEvictPercentage") ?? stat("DatabaseMemoryUsagePercentage");
    const evidence = { shards: nodes.length, cpu_peak_max_over_mean: pct(cpu?.ratio, 2), memory_peak_max_over_mean: pct(mem?.ratio, 2), hottest_by_cpu: cpu?.hottest, cpu_metric: cpuMetric, history_days: cloud.history_days };
    const cpuSkew = !!cpu && cpu.mean >= 10 && cpu.ratio > c.t.cluster_skew_ratio;
    const memSkew = !!mem && mem.mean >= 10 && mem.ratio > c.t.cluster_skew_ratio;
    if (cpuSkew || memSkew) {
      const what = cpuSkew && !memSkew ? "traffic is uneven while data is spread evenly: a hot key or hot slot" : memSkew && !cpuSkew ? "data is uneven while traffic is even: uneven slot assignment or very large keys" : "both traffic and data are uneven";
      return { status: "firing", severity: "warn", confidence: "history_window", summary: `${cpuSkew ? cpu!.hottest : mem!.hottest} peaked at ${pct(cpuSkew ? cpu!.max : mem!.max, 0)}% against a mean of ${pct(cpuSkew ? cpu!.mean : mem!.mean, 0)}% across ${nodes.length} shards: ${what}`, evidence, caveat: "the hottest shard sets the cluster's headroom, not the average. Provider metrics cannot name a hot key: review the code for candidates" };
    }
    return okH("peak load is spread evenly across shards", evidence);
  }),
];
