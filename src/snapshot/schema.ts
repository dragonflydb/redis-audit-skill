export const SCHEMA = "dfly.snapshot/v1";

interface ReplicaSample {
  state?: string;
  offset?: number;
  lag?: number;
}

/** One allowlisted read of a node. Only explicitly mapped fields ever appear here. */
export interface NodeSample {
  engine: "redis" | "valkey" | "dragonfly" | "unknown";
  version?: string;
  mode?: string;
  uptime_s?: number;
  io_threads_active?: number;
  /** Dragonfly: number of proactor threads that all execute commands (shared-nothing) */
  thread_count?: number;
  role?: string;
  cluster_enabled?: boolean;
  memory: Partial<Record<(typeof MEMORY_FIELDS)[number], number>> & { maxmemory_policy?: string };
  stats: Partial<Record<(typeof STATS_FIELDS)[number], number>>;
  clients: Partial<Record<(typeof CLIENT_FIELDS)[number], number>>;
  cpu: Partial<Record<(typeof CPU_FIELDS)[number], number>>;
  replication: {
    connected_slaves?: number;
    master_repl_offset?: number;
    repl_backlog_size?: number;
    master_link_status?: string;
    master_last_io_seconds_ago?: number;
    master_link_down_since_seconds?: number;
    slave_repl_offset?: number;
    replicas: ReplicaSample[];
  };
  persistence: Partial<Record<(typeof PERSIST_FIELDS)[number], number>> & {
    aof_last_bgrewrite_status?: string;
    rdb_last_bgsave_status?: string;
  };
  keyspace: { db: string; keys: number; expires: number; avg_ttl: number }[];
  commandstats: Record<string, { calls: number; usec: number; rejected_calls: number; failed_calls: number }>;
  errorstats: Record<string, number>;
  modules: string[];
}

export const MEMORY_FIELDS = [
  "used_memory",
  "used_memory_rss",
  "used_memory_peak",
  "used_memory_dataset",
  "used_memory_overhead",
  "used_memory_scripts",
  "maxmemory",
  "mem_fragmentation_ratio",
  "mem_fragmentation_bytes",
  "allocator_frag_ratio",
  "allocator_frag_bytes",
  "mem_not_counted_for_evict",
  "mem_clients_normal",
  "mem_clients_slaves",
  "mem_replication_backlog",
  "total_system_memory",
  "number_of_cached_scripts",
] as const;

export const STATS_FIELDS = [
  "total_commands_processed",
  "total_connections_received",
  "rejected_connections",
  "expired_keys",
  "evicted_keys",
  "evicted_clients",
  "keyspace_hits",
  "keyspace_misses",
  "total_net_input_bytes",
  "total_net_output_bytes",
  "sync_full",
  "sync_partial_ok",
  "sync_partial_err",
  "latest_fork_usec",
  "expired_time_cap_reached_count",
  "total_eviction_exceeded_time",
  "current_eviction_exceeded_time",
  "instantaneous_ops_per_sec",
  "oom_rejections",
] as const;

export const CLIENT_FIELDS = ["connected_clients", "blocked_clients", "maxclients", "cluster_connections"] as const;

export const CPU_FIELDS = [
  "used_cpu_sys",
  "used_cpu_user",
  "used_cpu_sys_main_thread",
  "used_cpu_user_main_thread",
] as const;

export const PERSIST_FIELDS = [
  "aof_enabled",
  "rdb_last_cow_size",
  "aof_last_cow_size",
  "rdb_bgsave_in_progress",
] as const;

export type ProbeStatus = "ok" | "denied" | "unsupported" | "timeout" | "error";

export interface Probe {
  command: string;
  status: ProbeStatus;
}
