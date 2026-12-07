/**
 * Defaults. Where a vendor publishes a number it is used as-is; otherwise the value is redis-audit's own
 * choice, the rule is marked basis: "heuristic", and users can override with --thresholds <file.json>.
 */
export const DEFAULT_THRESHOLDS = {
    mem_near_max_pct: 90, // awesome-prometheus-alerts RedisOutOfConfiguredMaxmemory
    cpu_warn_pct: 65, // vendor monitoring guidance: watch a single thread well below one core
    cpu_high_pct: 90, // vendor monitoring guidance: the thread is saturated
    conn_near_max_pct: 90, // awesome-prometheus-alerts RedisTooManyConnections
    hit_rate_floor: 0.8, // common cache-monitoring guidance
    frag_ratio: 1.5, // Datadog notify threshold
    allocator_frag_ratio: 1.1, // Redis MEMORY DOCTOR
    frag_min_bytes: 10 * 1024 * 1024, // Redis MEMORY DOCTOR ("a high ratio on a few MB is not an issue")
    ttl_coverage_min_pct: 50, // heuristic
    ttl_coverage_min_keys: 100, // heuristic
    cached_scripts_max: 1000, // Redis MEMORY DOCTOR
    fork_ms_per_gb_warn: 100, // Redis latency docs: ~10 ms/GB healthy, 240-420 ms/GB on old Xen
    fork_headroom_pct: 90, // heuristic: RSS plus copy-on-write above 90% of RAM leaves no margin; no vendor number
    fork_min_rss_bytes: 100 * 1024 * 1024, // heuristic: below this a fork time says nothing
    slow_on_command_usec: 1000, // heuristic: 1 ms per call for an O(N) command
    conn_churn_min_per_sec: 50, // heuristic
    oversized_peak_pct: 30, // product choice: no vendor publishes a downsizing threshold
    young_instance_s: 3600, // heuristic: a cache needs time to warm; no vendor figure
    hit_rate_min_reads_per_sec: 10, // heuristic: fewer reads than this say nothing about the hit rate
    oversized_min_uptime_days: 14, // heuristic: two weeks covers a weekly cycle
    oversized_cpu_pct: 30, // heuristic
    replication_lag_s: 5, // heuristic: no vendor gives a number
    cluster_skew_ratio: 1.5, // heuristic: no vendor publishes a number
    cluster_skew_min_ops: 100, // heuristic
    evict_samples_target: 10, // Redis eviction docs: 10 is close to true LRU (default 5)
    client_buffer_pct: 10, // heuristic: no source gives a number
    sidekiq_backlog_jobs: 10_000, // heuristic: no source gives a number; jobs waiting across the queues read
    sidekiq_retry_jobs: 1000, // heuristic: no source gives a number
    sidekiq_dead_near_cap_pct: 90, // Sidekiq's default dead_max_jobs is 10,000; past it the oldest dead jobs are dropped
    df_self_inflicted_share: 0.1, // heuristic: O(N) commands taking over 10% of command time are a real cause of the CPU, a few calls are not
    score_deduct_high: 40, // heuristic: points taken from an area for each distinct high-severity finding (health report)
    score_deduct_warn: 20, // heuristic
    score_deduct_info: 5, // heuristic
    code_deduct_high: 30, // heuristic: points taken from the code review row for each high-severity code finding
    code_deduct_medium: 15, // heuristic
    code_deduct_low: 5, // heuristic
    df_cpu_pct: 80, // a command thread at 80% of one core or more: one more traffic spike and it saturates; change with --thresholds
};
