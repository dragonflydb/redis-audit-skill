/**
 * Cloud identifiers are used to query the provider and are NOT written to the snapshot.
 *
 * Every provider's metrics are stored under one provider-neutral vocabulary, so a check never needs to know which provider it is reading.
 * Besides the CloudWatch-style names the checks already use (EngineCPUUtilization, DatabaseMemoryUsagePercentage, Evictions...):
 *   OpsPerSec, ReadOpsPerSec, WriteOpsPerSec    commands per second (max = busiest minute, avg = over the window)
 *   NetInBytesPerSec, NetOutBytesPerSec         network bytes per second
 *   ReadLatencyUs, WriteLatencyUs, LatencyUs    server-side request latency in microseconds (provider-reported; LatencyUs when not split)
 *   CmdUsPerCall                                mean engine time per command in microseconds (not client-observed latency)
 *   RejectedConnections                         connections turned away
 */
export interface CloudNodeMetrics {
  [metric: string]: { max?: number; min?: number; avg?: number; sum?: number; points: number };
}

export interface CloudNode {
  id: string; // node-0..N
  role: "primary" | "replica" | "unknown";
  shard: number;
  metrics: CloudNodeMetrics;
}

export interface CloudData {
  provider: "aws" | "gcp" | "azure" | "prometheus";
  /** the provider product, e.g. elasticache, prometheus-redis, prometheus-dragonfly, memorystore-redis, memorystore-cluster, memorystore-valkey, azure-cache, azure-managed-redis */
  product?: string;
  fetched_at: string;
  requested_days: number;
  /** days of history actually present (a cluster younger than requested_days has less) */
  history_days: number;
  engine?: string;
  engine_version?: string;
  node_type?: string;
  node_type_known: boolean;
  /** vCPUs per node, when the provider documents them for this node type */
  vcpus?: number;
  /** connection limit per node, when documented */
  max_clients?: number;
  node_maxmemory?: number;
  node_memory_gib?: number;
  network_baseline_gbps?: number;
  /** what the network usage percentages are relative to, so the number is never read as more than it is */
  network_basis?: string;
  cluster_mode?: string;
  shards: number;
  replicas_per_shard?: number;
  multi_az?: string;
  auto_failover?: string;
  parameters: {
    maxmemory_policy?: string;
    reserved_memory_percent?: number;
    /** only values actually read from the parameter group are recorded; nothing is assumed from defaults */
    source: Record<string, "read">;
  };
  nodes: CloudNode[];
  notes: string[];
}

/** Aggregate per-period datapoints: peak of the maxima, mean of the averages, total of the sums, floor of the minima. */
export function aggregate(series: { stat: string; values: number[] }[]): CloudNodeMetrics[string] {
  const out: CloudNodeMetrics[string] = { points: 0 };
  for (const { stat, values } of series) {
    if (!values.length) continue;
    out.points = Math.max(out.points, values.length);
    if (stat === "Maximum") out.max = Math.max(...values);
    else if (stat === "Minimum") out.min = Math.min(...values);
    else if (stat === "Average") out.avg = values.reduce((a, b) => a + b, 0) / values.length;
    else if (stat === "Sum") out.sum = values.reduce((a, b) => a + b, 0);
  }
  return out;
}


/**
 * Per-second rates from a provider's per-period counts. `periodS` is the provider's sample period (60 s on ElastiCache), so the busiest
 * sample / periodS is the busiest minute's rate; `sum` over `points` hourly buckets gives the average over the window.
 */
export function ratePerSecond(m: CloudNodeMetrics[string] | undefined, periodS = 60, bucketS = 3600): CloudNodeMetrics[string] | undefined {
  if (!m) return undefined;
  const out: CloudNodeMetrics[string] = { points: m.points };
  if (m.max !== undefined) out.max = m.max / periodS;
  if (m.sum !== undefined && m.points > 0) out.avg = m.sum / (m.points * bucketS);
  return out.max !== undefined || out.avg !== undefined ? out : undefined;
}

/** Copy `from` to `to` on a node when the provider reported it (average and maximum only). */
export function alias(metrics: CloudNodeMetrics, from: string, to: string): void {
  const m = metrics[from];
  if (m && (m.avg !== undefined || m.max !== undefined)) metrics[to] = { avg: m.avg, max: m.max, points: m.points };
}
