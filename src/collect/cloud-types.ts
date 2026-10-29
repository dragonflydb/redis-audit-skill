/** Cloud identifiers are used to query the provider and are NOT written to the snapshot. */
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
  provider: "aws" | "gcp" | "azure";
  /** the provider product, e.g. elasticache, memorystore-redis, memorystore-cluster, memorystore-valkey, azure-cache, azure-managed-redis */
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

