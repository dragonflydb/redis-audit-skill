import { type InfoSections, num, parseKv } from "./parse-info.js";
import {
  CLIENT_FIELDS,
  CPU_FIELDS,
  MEMORY_FIELDS,
  PERSIST_FIELDS,
  STATS_FIELDS,
  type NodeSample,
} from "./schema.js";

/**
 * `nonNegative`: counters and gauges can never be below zero. Dragonfly reports -1 for fields it does not track
 * (rejected_connections, instantaneous_*_kbps); a -1 there means "not reported", never a value.
 */
const ERROR_CODES = new Set([
  "OOM", "BUSY", "BUSYKEY", "CROSSSLOT", "MOVED", "ASK", "NOPERM", "READONLY", "WRONGTYPE", "ERR", "NOSCRIPT", "LOADING", "MASTERDOWN",
  "EXECABORT", "NOAUTH", "WRONGPASS", "TRYAGAIN", "CLUSTERDOWN", "MISCONF", "NOREPLICAS", "NOGROUP", "UNBLOCKED", "NOTBUSY", "OTHER",
]);

function pick<T extends readonly string[]>(src: Record<string, string> | undefined, fields: T, nonNegative = false) {
  const out: Record<string, number> = {};
  for (const f of fields) {
    const v = num(src?.[f]);
    if (v !== undefined && !(nonNegative && v < 0)) out[f] = v;
  }
  return out as Partial<Record<T[number], number>>;
}

/**
 * Allowlist mapper: builds a NodeSample from parsed INFO by reading only fields named in schema.ts.
 * Anything not named here (tcp_port, run_id, config_file, executable, master_host, slaveN ip/port,
 * client names, paths) is dropped by construction rather than by a deny list.
 */
export function mapInfo(info: InfoSections): NodeSample {
  const server = info.server ?? {};
  const mem = info.memory ?? {};
  const repl = info.replication ?? {};
  const pers = info.persistence ?? {};

  const engine: NodeSample["engine"] =
    server.server_name?.toLowerCase() === "valkey" || server.valkey_version
      ? "valkey"
      : server.dragonfly_version
        ? "dragonfly"
        : server.redis_version
          ? "redis"
          : "unknown";

  const replicas = Object.entries(repl)
    .filter(([k]) => /^slave\d+$/.test(k))
    .map(([, v]) => {
      const kv = parseKv(v);
      return { state: kv.state, offset: num(kv.offset), lag: num(kv.lag) };
    });

  const sample: NodeSample = {
    engine,
    // Valkey and Dragonfly keep a Redis-compatible redis_version (7.2.4, 7.4.0) for client libraries: their own field is the real one
    version: server.valkey_version ?? server.dragonfly_version ?? server.redis_version,
    mode: server.redis_mode,
    uptime_s: num(server.uptime_in_seconds),
    io_threads_active: num(server.io_threads_active),
    thread_count: engine === "dragonfly" ? num(server.thread_count) : undefined,
    role: repl.role,
    cluster_enabled: info.cluster?.cluster_enabled === "1",
    memory: { ...pick(mem, MEMORY_FIELDS), ...(mem.maxmemory_policy ? { maxmemory_policy: mem.maxmemory_policy } : {}) },
    stats: pick(info.stats, STATS_FIELDS, true),
    clients: pick(info.clients, CLIENT_FIELDS, true),
    cpu: pick(info.cpu, CPU_FIELDS, true),
    replication: {
      connected_slaves: num(repl.connected_slaves),
      master_repl_offset: num(repl.master_repl_offset),
      repl_backlog_size: num(repl.repl_backlog_size),
      master_link_status: repl.master_link_status,
      master_last_io_seconds_ago: num(repl.master_last_io_seconds_ago),
      master_link_down_since_seconds: num(repl.master_link_down_since_seconds),
      slave_repl_offset: num(repl.slave_repl_offset),
      replicas,
    },
    persistence: {
      ...pick(pers, PERSIST_FIELDS),
      ...(pers.aof_last_bgrewrite_status ? { aof_last_bgrewrite_status: pers.aof_last_bgrewrite_status } : {}),
      ...(pers.rdb_last_bgsave_status ? { rdb_last_bgsave_status: pers.rdb_last_bgsave_status } : {}),
    },
    keyspace: [],
    commandstats: {},
    errorstats: {},
    modules: [],
  };

  for (const [db, v] of Object.entries(info.keyspace ?? {})) {
    if (!/^db\d+$/.test(db)) continue;
    const kv = parseKv(v);
    sample.keyspace.push({
      db,
      keys: num(kv.keys) ?? 0,
      expires: num(kv.expires) ?? 0,
      avg_ttl: num(kv.avg_ttl) ?? 0,
    });
  }

  for (const [k, v] of Object.entries(info.commandstats ?? {})) {
    if (!k.startsWith("cmdstat_")) continue;
    const kv = parseKv(v);
    sample.commandstats[k.slice(8)] = {
      calls: num(kv.calls) ?? 0,
      usec: num(kv.usec) ?? 0,
      rejected_calls: num(kv.rejected_calls) ?? 0,
      failed_calls: num(kv.failed_calls) ?? 0,
    };
  }

  // Error names come from the server (and EVAL can invent them), so only a fixed list of standard codes is kept; anything
  // else is summed under OTHER. Dragonfly lists them as bare lines ("Out of memory:2040") rather than errorstat_X:count=N.
  for (const [k, v] of Object.entries(info.errorstats ?? {})) {
    const redisStyle = k.startsWith("errorstat_");
    const count = num(redisStyle ? parseKv(v).count : v);
    if (count === undefined) continue;
    const name = redisStyle ? k.slice(10) : /^out of memory$/i.test(k) ? "OOM" : "OTHER";
    const key = ERROR_CODES.has(name) ? name : "OTHER";
    sample.errorstats[key] = (sample.errorstats[key] ?? 0) + count;
  }

  for (const [k, v] of Object.entries(info.modules ?? {})) {
    if (!k.startsWith("module")) continue;
    const name = parseKv(v).name;
    if (name) sample.modules.push(name);
  }

  return sample;
}
