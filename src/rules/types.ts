import type { Snapshot, SnapshotNode } from "../snapshot/build.js";

export type Status = "firing" | "ok" | "insufficient_data";
export type Severity = "info" | "warn" | "high";
/**
 * confirmed_now: measured in this sample window.
 * snapshot_only: true of this moment, but one snapshot cannot say how typical it is.
 * needs_history: cannot be concluded without a time series (e.g. 14 days of CloudWatch).
 * history_window: measured over the provider's time series (cloud mode), not just this moment.
 */
export type Confidence = "confirmed_now" | "snapshot_only" | "needs_history" | "history_window";
/** sourced: threshold comes from a vendor doc or widely used alert rule. heuristic: dfly's own choice, configurable. */
export type Basis = "sourced" | "heuristic";

export type Evidence = Record<string, number | string | boolean | null | undefined>;

export interface Outcome {
  status: Status;
  severity?: Severity;
  confidence: Confidence;
  summary: string;
  evidence?: Evidence;
  /** Why a false positive is possible, shown with the finding so nobody is misled. */
  caveat?: string;
  /** Steps for a human to run in a TEST environment. dfly never runs these. */
  plan?: string[];
}

export interface Finding extends Outcome {
  rule: string;
  /** which node this finding is about; omitted for single-node snapshots and for cluster-wide findings */
  node?: string;
  basis: Basis;
  sources: string[];
}

export type WorkloadClass = "cache" | "queue" | "mixed" | "unknown";

export interface Workload {
  class: WorkloadClass;
  evidence: string[];
}

export interface Thresholds {
  mem_near_max_pct: number;
  cpu_warn_pct: number;
  cpu_high_pct: number;
  conn_near_max_pct: number;
  hit_rate_floor: number;
  frag_ratio: number;
  allocator_frag_ratio: number;
  frag_min_bytes: number;
  ttl_coverage_min_pct: number;
  ttl_coverage_min_keys: number;
  cached_scripts_max: number;
  fork_ms_per_gb_warn: number;
  slow_on_command_usec: number;
  conn_churn_min_per_sec: number;
  oversized_peak_pct: number;
  oversized_min_uptime_days: number;
  /** below this uptime, key mix and hit rate may only reflect a fresh start */
  young_instance_s: number;
  /** hit rate below this on a cache, with real read traffic, means the cache is not serving reads */
  hit_rate_min_reads_per_sec: number;
  /** peak engine CPU below this counts as idle enough to consider a smaller node (cloud history) */
  oversized_cpu_pct: number;
  /** the observed peak must fit on the smaller node below this memory/network percentage */
  oversized_candidate_max_pct: number;
  /** max replication lag in seconds before it is reported (AWS: "set the threshold according to your application") */
  replication_lag_s: number;
  /** optional application latency objective; without it latency findings only report O(N) commands */
  slo_ms?: number;
  /** max/mean ratio above which per-node load is called skewed (needs --all-nodes) */
  cluster_skew_ratio: number;
  /** ignore skew when the mean load is below this many ops/s: tiny numbers are noise */
  cluster_skew_min_ops: number;
}

export interface RuleContext {
  snapshot: Snapshot;
  node: SnapshotNode;
  workload: Workload;
  t: Thresholds;
}

export interface Rule {
  id: string;
  /** "cluster" rules compare nodes and run once; the default runs once per node. */
  scope?: "cluster" | "cloud";
  /** for cloud rules: only run for these providers (e.g. AWS network allowances do not exist on GCP or Azure) */
  providers?: ("aws" | "gcp" | "azure")[];
  /** for cloud rules: finer filter, e.g. only for one product of a provider */
  applies?: (cloud: import("../collect/cloud-types.js").CloudData) => boolean;
  title: string;
  basis: Basis;
  sources: string[];
  evaluate(ctx: RuleContext): Outcome;
}
