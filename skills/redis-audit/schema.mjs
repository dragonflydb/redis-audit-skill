export const SCHEMA = "redis-audit.snapshot/v1";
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
];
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
];
export const CLIENT_FIELDS = ["connected_clients", "blocked_clients", "maxclients", "cluster_connections"];
export const CPU_FIELDS = [
    "used_cpu_sys",
    "used_cpu_user",
    "used_cpu_sys_main_thread",
    "used_cpu_user_main_thread",
];
export const PERSIST_FIELDS = [
    "aof_enabled",
    "rdb_last_cow_size",
    "aof_last_cow_size",
    "rdb_bgsave_in_progress",
];
