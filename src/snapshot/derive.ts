import type { NodeSample } from "./schema.js";

export interface Derived {
  window_s: number;
  /** true when only one read exists (offline INFO dump): no rate can be computed */
  single_sample?: boolean;
  /** a restart, failover to another instance or CONFIG RESETSTAT happened between the two reads: no rate is valid */
  counters_reset?: boolean;
  ops_per_sec?: number;
  evictions_per_sec?: number;
  expired_per_sec?: number;
  hit_rate_window?: number;
  /** keyspace hits + misses per second in the window */
  reads_per_sec?: number;
  hit_rate_lifetime?: number;
  net_in_bytes_per_sec?: number;
  net_out_bytes_per_sec?: number;
  cpu_main_pct?: number;
  cpu_source?: "main_thread" | "process";
  conn_churn_per_sec?: number;
  rejected_connections_delta?: number;
  sync_full_delta?: number;
  sync_partial_err_delta?: number;
  oom_errors_delta?: number;
  expired_time_cap_delta?: number;
  used_pct_of_max?: number;
  evictable_pct_of_max?: number;
  keys_total?: number;
  keys_with_ttl_pct?: number;
  replica_byte_lag?: number[];
  command_window: Record<string, { calls: number; usec_per_call: number }>;
}

const d = (a?: number, b?: number): number | undefined => (a === undefined || b === undefined ? undefined : b - a);
/** Lifetime counters only ever grow. If one shrank, or uptime did, the server restarted, failed over or had its stats reset. */
const MONOTONIC = ["total_commands_processed", "total_connections_received", "total_net_input_bytes", "total_net_output_bytes", "evicted_keys", "expired_keys", "keyspace_hits", "keyspace_misses"] as const;
function countersWentBackwards(t0: NodeSample, t1: NodeSample): boolean {
  if (t0.uptime_s !== undefined && t1.uptime_s !== undefined && t1.uptime_s < t0.uptime_s) return true;
  return MONOTONIC.some((k) => {
    const a = t0.stats[k];
    const b = t1.stats[k];
    return a !== undefined && b !== undefined && b < a;
  });
}

const rate = (delta: number | undefined, s: number) => (delta === undefined || s <= 0 ? undefined : delta / s);

/** Rates always come from two reads. Lifetime counters are reported but never drive a verdict. */
export function derive(t0: NodeSample, t1: NodeSample, windowS: number): Derived {
  if (windowS <= 0) return deriveStatic(t1);
  if (countersWentBackwards(t0, t1)) return { ...deriveStatic(t1), window_s: windowS, counters_reset: true };
  const hits = d(t0.stats.keyspace_hits, t1.stats.keyspace_hits);
  const misses = d(t0.stats.keyspace_misses, t1.stats.keyspace_misses);
  const lifeHits = t1.stats.keyspace_hits;
  const lifeMisses = t1.stats.keyspace_misses;

  const mainSys = d(t0.cpu.used_cpu_sys_main_thread, t1.cpu.used_cpu_sys_main_thread);
  const mainUser = d(t0.cpu.used_cpu_user_main_thread, t1.cpu.used_cpu_user_main_thread);
  const procSys = d(t0.cpu.used_cpu_sys, t1.cpu.used_cpu_sys);
  const procUser = d(t0.cpu.used_cpu_user, t1.cpu.used_cpu_user);
  let cpu: number | undefined;
  let cpuSource: Derived["cpu_source"];
  if (mainSys !== undefined && mainUser !== undefined) {
    // one thread cannot use more than a core: anything above 100 is timing skew between the two reads
    cpu = Math.min(100, ((mainSys + mainUser) / windowS) * 100);
    cpuSource = "main_thread";
  } else if (procSys !== undefined && procUser !== undefined) {
    cpu = ((procSys + procUser) / windowS) * 100;
    cpuSource = "process";
  }

  const mem = t1.memory;
  const max = mem.maxmemory && mem.maxmemory > 0 ? mem.maxmemory : undefined;
  const evictable = mem.used_memory !== undefined ? mem.used_memory - (mem.mem_not_counted_for_evict ?? 0) : undefined;

  const keys = t1.keyspace.reduce((s, k) => s + k.keys, 0);
  const expires = t1.keyspace.reduce((s, k) => s + k.expires, 0);

  const primaryOffset = t1.replication.master_repl_offset;
  const replicaLag =
    t1.role === "master" && primaryOffset !== undefined
      ? t1.replication.replicas.filter((r) => r.offset !== undefined).map((r) => Math.max(0, primaryOffset - r.offset!))
      : undefined;

  const command_window: Derived["command_window"] = {};
  for (const [cmd, s1] of Object.entries(t1.commandstats)) {
    const s0 = t0.commandstats[cmd];
    const calls = s1.calls - (s0?.calls ?? 0);
    if (calls > 0) command_window[cmd] = { calls, usec_per_call: (s1.usec - (s0?.usec ?? 0)) / calls };
  }

  const oom0 = t0.errorstats.OOM ?? 0;
  const oom1 = t1.errorstats.OOM ?? 0;

  return {
    window_s: windowS,
    ops_per_sec: rate(d(t0.stats.total_commands_processed, t1.stats.total_commands_processed), windowS),
    evictions_per_sec: rate(d(t0.stats.evicted_keys, t1.stats.evicted_keys), windowS),
    expired_per_sec: rate(d(t0.stats.expired_keys, t1.stats.expired_keys), windowS),
    reads_per_sec: hits !== undefined && misses !== undefined ? rate(hits + misses, windowS) : undefined,
    hit_rate_window: hits !== undefined && misses !== undefined && hits + misses > 0 ? hits / (hits + misses) : undefined,
    hit_rate_lifetime:
      lifeHits !== undefined && lifeMisses !== undefined && lifeHits + lifeMisses > 0
        ? lifeHits / (lifeHits + lifeMisses)
        : undefined,
    net_in_bytes_per_sec: rate(d(t0.stats.total_net_input_bytes, t1.stats.total_net_input_bytes), windowS),
    net_out_bytes_per_sec: rate(d(t0.stats.total_net_output_bytes, t1.stats.total_net_output_bytes), windowS),
    cpu_main_pct: cpu,
    cpu_source: cpuSource,
    conn_churn_per_sec: rate(d(t0.stats.total_connections_received, t1.stats.total_connections_received), windowS),
    rejected_connections_delta: d(t0.stats.rejected_connections, t1.stats.rejected_connections),
    sync_full_delta: d(t0.stats.sync_full, t1.stats.sync_full),
    sync_partial_err_delta: d(t0.stats.sync_partial_err, t1.stats.sync_partial_err),
    oom_errors_delta: oom1 - oom0,
    expired_time_cap_delta: d(t0.stats.expired_time_cap_reached_count, t1.stats.expired_time_cap_reached_count),
    used_pct_of_max: max && mem.used_memory !== undefined ? (mem.used_memory / max) * 100 : undefined,
    evictable_pct_of_max: max && evictable !== undefined ? (evictable / max) * 100 : undefined,
    keys_total: keys,
    keys_with_ttl_pct: keys > 0 ? (expires / keys) * 100 : undefined,
    replica_byte_lag: replicaLag,
    command_window,
  };
}

/** Values that need no second read. Every rate is left undefined so no rule can mistake "unknown" for "zero". */
function deriveStatic(t1: NodeSample): Derived {
  const mem = t1.memory;
  const max = mem.maxmemory && mem.maxmemory > 0 ? mem.maxmemory : undefined;
  const evictable = mem.used_memory !== undefined ? mem.used_memory - (mem.mem_not_counted_for_evict ?? 0) : undefined;
  const keys = t1.keyspace.reduce((s, k) => s + k.keys, 0);
  const expires = t1.keyspace.reduce((s, k) => s + k.expires, 0);
  const primaryOffset = t1.replication.master_repl_offset;
  const lifeHits = t1.stats.keyspace_hits;
  const lifeMisses = t1.stats.keyspace_misses;
  return {
    window_s: 0,
    single_sample: true,
    hit_rate_lifetime:
      lifeHits !== undefined && lifeMisses !== undefined && lifeHits + lifeMisses > 0 ? lifeHits / (lifeHits + lifeMisses) : undefined,
    used_pct_of_max: max && mem.used_memory !== undefined ? (mem.used_memory / max) * 100 : undefined,
    evictable_pct_of_max: max && evictable !== undefined ? (evictable / max) * 100 : undefined,
    keys_total: keys,
    keys_with_ttl_pct: keys > 0 ? (expires / keys) * 100 : undefined,
    replica_byte_lag:
      t1.role === "master" && primaryOffset !== undefined
        ? t1.replication.replicas.filter((r) => r.offset !== undefined).map((r) => Math.max(0, primaryOffset - r.offset!))
        : undefined,
    command_window: {},
  };
}
