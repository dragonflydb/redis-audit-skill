/** Commands cache-audit itself sends (or an admin tool would): never counted as the application's traffic or errors. Redis 7 names subcommands config|get. */
export const AUDIT_OWN_COMMANDS = new Set(["config", "info", "slowlog", "latency", "dbsize", "cluster", "ping", "role", "auth", "hello", "client", "command", "sentinel", "memory"]);
const d = (a, b) => (a === undefined || b === undefined ? undefined : b - a);
/** Lifetime counters only ever grow. If one shrank, or uptime did, the server restarted, failed over or had its stats reset. */
const MONOTONIC = ["total_commands_processed", "total_connections_received", "total_net_input_bytes", "total_net_output_bytes", "evicted_keys", "expired_keys", "keyspace_hits", "keyspace_misses"];
function countersWentBackwards(t0, t1) {
    if (t0.uptime_s !== undefined && t1.uptime_s !== undefined && t1.uptime_s < t0.uptime_s)
        return true;
    return MONOTONIC.some((k) => {
        const a = t0.stats[k];
        const b = t1.stats[k];
        return a !== undefined && b !== undefined && b < a;
    });
}
const rate = (delta, s) => (delta === undefined || s <= 0 ? undefined : delta / s);
/** Rates always come from two reads. Lifetime counters are reported but never drive a verdict. */
/**
 * Some managed services (Redis Cloud) answer every CPU counter in INFO with 0.00 for ever. A server that has been up for a minute
 * has used more CPU than that, so all-zero lifetime counters mean "not reported", never "idle".
 */
function cpuNotReported(t) {
    const c = t.cpu;
    const vals = [c.used_cpu_sys, c.used_cpu_user, c.used_cpu_sys_main_thread, c.used_cpu_user_main_thread].filter((v) => v !== undefined);
    return vals.length > 0 && vals.every((v) => v === 0) && (t.uptime_s ?? 0) >= 60;
}
export function derive(t0, t1, windowS) {
    if (windowS <= 0)
        return deriveStatic(t1);
    if (countersWentBackwards(t0, t1))
        return { ...deriveStatic(t1), window_s: windowS, counters_reset: true, single_sample: undefined };
    const hits = d(t0.stats.keyspace_hits, t1.stats.keyspace_hits);
    const misses = d(t0.stats.keyspace_misses, t1.stats.keyspace_misses);
    const lifeHits = t1.stats.keyspace_hits;
    const lifeMisses = t1.stats.keyspace_misses;
    const noCpu = cpuNotReported(t1);
    const mainSys = noCpu ? undefined : d(t0.cpu.used_cpu_sys_main_thread, t1.cpu.used_cpu_sys_main_thread);
    const mainUser = noCpu ? undefined : d(t0.cpu.used_cpu_user_main_thread, t1.cpu.used_cpu_user_main_thread);
    const procSys = noCpu ? undefined : d(t0.cpu.used_cpu_sys, t1.cpu.used_cpu_sys);
    const procUser = noCpu ? undefined : d(t0.cpu.used_cpu_user, t1.cpu.used_cpu_user);
    let cpu;
    let cpuSource;
    let cpuAll;
    let coresUsed;
    let threads;
    if (t1.engine === "dragonfly") {
        // Dragonfly executes commands on every thread (shared-nothing). Its "main thread" counter is one thread of N and says
        // nothing about the limit, so use the whole process averaged over the threads.
        threads = t1.thread_count && t1.thread_count > 0 ? t1.thread_count : undefined;
        if (procSys !== undefined && procUser !== undefined && threads !== undefined) {
            coresUsed = (procSys + procUser) / windowS;
            cpuAll = Math.min(100, (coresUsed / threads) * 100);
            cpuSource = "all_threads";
        }
    }
    else if (mainSys !== undefined && mainUser !== undefined) {
        // one thread cannot use more than a core: anything above 100 is timing skew between the two reads
        cpu = Math.min(100, ((mainSys + mainUser) / windowS) * 100);
        cpuSource = "main_thread";
    }
    else if (procSys !== undefined && procUser !== undefined) {
        cpu = ((procSys + procUser) / windowS) * 100;
        cpuSource = "process";
    }
    const mem = t1.memory;
    const max = mem.maxmemory && mem.maxmemory > 0 ? mem.maxmemory : undefined;
    const evictable = mem.used_memory !== undefined ? mem.used_memory - (mem.mem_not_counted_for_evict ?? 0) : undefined;
    const keys = t1.keyspace.reduce((s, k) => s + k.keys, 0);
    const expires = t1.keyspace.reduce((s, k) => s + k.expires, 0);
    const primaryOffset = t1.replication.master_repl_offset;
    const replicaLag = t1.role === "master" && primaryOffset !== undefined
        ? t1.replication.replicas.filter((r) => r.offset !== undefined).map((r) => Math.max(0, primaryOffset - r.offset))
        : undefined;
    const command_window = {};
    for (const [cmd, s1] of Object.entries(t1.commandstats)) {
        const s0 = t0.commandstats[cmd];
        const calls = s1.calls - (s0?.calls ?? 0);
        if (calls > 0)
            command_window[cmd] = { calls, usec_per_call: (s1.usec - (s0?.usec ?? 0)) / calls };
    }
    let rejected = 0;
    for (const [cmd, s1] of Object.entries(t1.commandstats)) {
        if (AUDIT_OWN_COMMANDS.has(cmd.split("|")[0]))
            continue;
        rejected += Math.max(0, s1.rejected_calls - (t0.commandstats[cmd]?.rejected_calls ?? 0));
    }
    // Redis counts refusals in errorstats; Dragonfly also exposes oom_rejections. Take whichever saw more.
    const oom = Math.max((t1.errorstats.OOM ?? 0) - (t0.errorstats.OOM ?? 0), d(t0.stats.oom_rejections, t1.stats.oom_rejections) ?? 0);
    return {
        window_s: windowS,
        ops_per_sec: rate(d(t0.stats.total_commands_processed, t1.stats.total_commands_processed), windowS),
        evictions_per_sec: rate(d(t0.stats.evicted_keys, t1.stats.evicted_keys), windowS),
        expired_per_sec: rate(d(t0.stats.expired_keys, t1.stats.expired_keys), windowS),
        reads_per_sec: hits !== undefined && misses !== undefined ? rate(hits + misses, windowS) : undefined,
        hit_rate_window: hits !== undefined && misses !== undefined && hits + misses > 0 ? hits / (hits + misses) : undefined,
        hit_rate_lifetime: lifeHits !== undefined && lifeMisses !== undefined && lifeHits + lifeMisses > 0
            ? lifeHits / (lifeHits + lifeMisses)
            : undefined,
        net_in_bytes_per_sec: rate(d(t0.stats.total_net_input_bytes, t1.stats.total_net_input_bytes), windowS),
        net_out_bytes_per_sec: rate(d(t0.stats.total_net_output_bytes, t1.stats.total_net_output_bytes), windowS),
        cpu_main_pct: cpu,
        cpu_all_threads_pct: cpuAll,
        cpu_cores_used: coresUsed,
        cpu_threads: threads,
        cpu_source: cpuSource,
        conn_churn_per_sec: rate(d(t0.stats.total_connections_received, t1.stats.total_connections_received), windowS),
        rejected_connections_delta: d(t0.stats.rejected_connections, t1.stats.rejected_connections),
        sync_full_delta: d(t0.stats.sync_full, t1.stats.sync_full),
        sync_partial_err_delta: d(t0.stats.sync_partial_err, t1.stats.sync_partial_err),
        oom_errors_delta: oom,
        rejected_per_sec: rate(rejected, windowS),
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
function deriveStatic(t1) {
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
        hit_rate_lifetime: lifeHits !== undefined && lifeMisses !== undefined && lifeHits + lifeMisses > 0 ? lifeHits / (lifeHits + lifeMisses) : undefined,
        used_pct_of_max: max && mem.used_memory !== undefined ? (mem.used_memory / max) * 100 : undefined,
        evictable_pct_of_max: max && evictable !== undefined ? (evictable / max) * 100 : undefined,
        keys_total: keys,
        keys_with_ttl_pct: keys > 0 ? (expires / keys) * 100 : undefined,
        replica_byte_lag: t1.role === "master" && primaryOffset !== undefined
            ? t1.replication.replicas.filter((r) => r.offset !== undefined).map((r) => Math.max(0, primaryOffset - r.offset))
            : undefined,
        command_window: {},
    };
}
/** The CPU figure that limits this engine: one thread for Redis, the average over all threads for Dragonfly. */
export function cpuLimitPct(d) {
    return d.cpu_all_threads_pct ?? d.cpu_main_pct;
}

/** Which commands read and which write, for the read/write mix. Commands not listed (EVAL, MULTI, PING...) count as neither. */
export const READ_CMDS = [
    "get", "mget", "getex", "strlen", "hget", "hmget", "hgetall", "hexists", "hlen", "lrange", "lindex", "llen", "smembers", "sismember", "scard",
    "zrange", "zrevrange", "zrangebyscore", "zrevrangebyscore", "zscore", "zrank", "zcard", "exists", "ttl", "pttl", "type", "xrange", "xrevrange", "xread", "xreadgroup", "xlen",
];
export const WRITE_CMDS = [
    "set", "setex", "psetex", "setnx", "mset", "append", "getset", "getdel", "incr", "incrby", "incrbyfloat", "decr", "decrby", "hset", "hmset", "hsetnx",
    "hincrby", "hdel", "lpush", "rpush", "lpop", "rpop", "lrem", "ltrim", "sadd", "srem", "spop", "zadd", "zincrby", "zrem", "xadd", "xack", "xtrim", "expire", "pexpire", "del", "unlink",
];
