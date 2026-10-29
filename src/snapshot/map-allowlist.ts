import { type InfoSections, num, parseKv } from "./parse-info.js";
import {
  CLIENT_FIELDS,
  CPU_FIELDS,
  MEMORY_FIELDS,
  PERSIST_FIELDS,
  STATS_FIELDS,
  type NodeSample,
} from "./schema.js";

function pick<T extends readonly string[]>(src: Record<string, string> | undefined, fields: T) {
  const out: Record<string, number> = {};
  for (const f of fields) {
    const v = num(src?.[f]);
    if (v !== undefined) out[f] = v;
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
    version: server.valkey_version ?? server.redis_version ?? server.dragonfly_version,
    mode: server.redis_mode,
    uptime_s: num(server.uptime_in_seconds),
    io_threads_active: num(server.io_threads_active),
    role: repl.role,
    cluster_enabled: info.cluster?.cluster_enabled === "1",
    memory: { ...pick(mem, MEMORY_FIELDS), ...(mem.maxmemory_policy ? { maxmemory_policy: mem.maxmemory_policy } : {}) },
    stats: pick(info.stats, STATS_FIELDS),
    clients: pick(info.clients, CLIENT_FIELDS),
    cpu: pick(info.cpu, CPU_FIELDS),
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

  for (const [k, v] of Object.entries(info.errorstats ?? {})) {
    if (!k.startsWith("errorstat_")) continue;
    const c = num(parseKv(v).count);
    if (c !== undefined) sample.errorstats[k.slice(10)] = c;
  }

  for (const [k, v] of Object.entries(info.modules ?? {})) {
    if (!k.startsWith("module")) continue;
    const name = parseKv(v).name;
    if (name) sample.modules.push(name);
  }

  return sample;
}
