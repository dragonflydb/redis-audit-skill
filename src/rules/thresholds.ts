import type { Thresholds } from "./types.js";

/**
 * Defaults. Where a vendor publishes a number it is used as-is; otherwise the value is dfly's own
 * choice, the rule is marked basis: "heuristic", and users can override with --thresholds <file.json>.
 */
export const DEFAULT_THRESHOLDS: Thresholds = {
  mem_near_max_pct: 90, // awesome-prometheus-alerts RedisOutOfConfiguredMaxmemory
  cpu_warn_pct: 65, // AWS monitoring best-practices blog
  cpu_high_pct: 90, // AWS EngineCPUUtilization guidance
  conn_near_max_pct: 90, // awesome-prometheus-alerts RedisTooManyConnections
  hit_rate_floor: 0.8, // AWS CacheHitRate description
  frag_ratio: 1.5, // Datadog notify threshold
  allocator_frag_ratio: 1.1, // Redis MEMORY DOCTOR
  frag_min_bytes: 10 * 1024 * 1024, // Redis MEMORY DOCTOR ("a high ratio on a few MB is not an issue")
  ttl_coverage_min_pct: 50, // heuristic
  ttl_coverage_min_keys: 100, // heuristic
  cached_scripts_max: 1000, // Redis MEMORY DOCTOR
  fork_ms_per_gb_warn: 100, // Redis latency docs: ~10 ms/GB healthy, 240-420 ms/GB on old Xen
  slow_on_command_usec: 1000, // heuristic: 1 ms per call for an O(N) command
  conn_churn_min_per_sec: 50, // heuristic
  oversized_peak_pct: 30, // product choice: no vendor publishes a downsizing threshold
  young_instance_s: 3600, // heuristic: a cache needs time to warm; no vendor figure
  hit_rate_min_reads_per_sec: 10, // heuristic: fewer reads than this say nothing about the hit rate
  oversized_min_uptime_days: 14, // matches AWS Compute Optimizer's 14-day lookback
  oversized_cpu_pct: 30, // heuristic
  oversized_candidate_max_pct: 70, // heuristic: keep the observed peak under 70% on the smaller node
  replication_lag_s: 5, // heuristic: AWS gives no number
  cluster_skew_ratio: 1.5, // heuristic: no vendor publishes a number (AWS only says uneven CPU points to a hot spot)
  cluster_skew_min_ops: 100, // heuristic
};
