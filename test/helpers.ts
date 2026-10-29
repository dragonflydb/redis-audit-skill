import { buildSnapshot, type Snapshot } from "../src/snapshot/build.js";
import { mapInfo } from "../src/snapshot/map-allowlist.js";
import { parseInfo } from "../src/snapshot/parse-info.js";
import type { NodeCollection } from "../src/collect/live.js";

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

type Flat = Record<string, string | number>;

const SECTION_OF: Record<string, string> = {};
for (const k of ["redis_version", "valkey_version", "redis_mode", "uptime_in_seconds", "io_threads_active"]) SECTION_OF[k] = "server";
for (const k of ["connected_clients", "blocked_clients", "maxclients"]) SECTION_OF[k] = "clients";
for (const k of ["used_memory", "used_memory_rss", "used_memory_peak", "used_memory_dataset", "maxmemory", "maxmemory_policy", "mem_fragmentation_ratio", "mem_fragmentation_bytes", "allocator_frag_ratio", "allocator_frag_bytes", "mem_not_counted_for_evict", "total_system_memory", "number_of_cached_scripts"]) SECTION_OF[k] = "memory";
for (const k of ["rdb_last_cow_size", "aof_enabled"]) SECTION_OF[k] = "persistence";
for (const k of ["total_commands_processed", "total_connections_received", "rejected_connections", "expired_keys", "evicted_keys", "keyspace_hits", "keyspace_misses", "total_net_input_bytes", "total_net_output_bytes", "sync_full", "sync_partial_err", "latest_fork_usec", "expired_time_cap_reached_count", "current_eviction_exceeded_time"]) SECTION_OF[k] = "stats";
for (const k of ["used_cpu_sys", "used_cpu_user", "used_cpu_sys_main_thread", "used_cpu_user_main_thread"]) SECTION_OF[k] = "cpu";
for (const k of ["role", "connected_slaves", "master_repl_offset", "repl_backlog_size", "master_link_status", "master_last_io_seconds_ago"]) SECTION_OF[k] = "replication";

export function infoText(flat: Flat, raw: { replicas?: string[]; keys?: number; expires?: number; commands?: Record<string, [number, number]>; errors?: Record<string, number> } = {}): string {
  const sections: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(flat)) (sections[SECTION_OF[k] ?? "stats"] ??= []).push(`${k}:${v}`);
  (sections.replication ??= []).push(...(raw.replicas ?? []).map((r, i) => `slave${i}:${r}`));
  if (raw.keys !== undefined) sections.keyspace = [`db0:keys=${raw.keys},expires=${raw.expires ?? 0},avg_ttl=0`];
  if (raw.commands) sections.commandstats = Object.entries(raw.commands).map(([c, [calls, usec]]) => `cmdstat_${c}:calls=${calls},usec=${usec},usec_per_call=${(usec / Math.max(calls, 1)).toFixed(2)},rejected_calls=0,failed_calls=0`);
  if (raw.errors) sections.errorstats = Object.entries(raw.errors).map(([c, n]) => `errorstat_${c}:count=${n}`);
  return Object.entries(sections).map(([s, l]) => `# ${s[0].toUpperCase()}${s.slice(1)}\r\n${l.join("\r\n")}`).join("\r\n") + "\r\n";
}

export interface Scenario {
  host?: string;
  uptimeDays?: number;
  policy?: string;
  maxmemory?: number;
  used?: number;
  peak?: number;
  rss?: number;
  hitsPerSec?: number;
  missesPerSec?: number;
  opsPerSec?: number;
  evictPerSec?: number;
  cpuPct?: number;
  clients?: number;
  maxclients?: number;
  keys?: number;
  expires?: number;
  /** command -> calls per second over the window */
  mix?: Record<string, number>;
  replicas?: { offset: number; state?: string }[];
  masterOffset?: number;
  backlog?: number;
  errors0?: Record<string, number>;
  errors1?: Record<string, number>;
  role?: string;
}

const WIN = 60;

export function scenario(s: Scenario = {}): Snapshot {
  const base: Flat = {
    redis_version: "7.2.4",
    uptime_in_seconds: Math.round((s.uptimeDays ?? 30) * 86400),
    redis_mode: "standalone",
    role: s.role ?? "master",
    maxmemory: s.maxmemory ?? 1000 * MB,
    maxmemory_policy: s.policy ?? "allkeys-lru",
    used_memory: s.used ?? 100 * MB,
    used_memory_rss: s.rss ?? Math.round((s.used ?? 100 * MB) * 1.1),
    used_memory_peak: s.peak ?? s.used ?? 100 * MB,
    mem_not_counted_for_evict: 0,
    connected_clients: s.clients ?? 50,
    maxclients: s.maxclients ?? 10000,
    total_connections_received: 1000,
    rejected_connections: 0,
    total_commands_processed: 1_000_000,
    evicted_keys: 0,
    expired_keys: 0,
    keyspace_hits: 800_000,
    keyspace_misses: 200_000,
    used_cpu_sys_main_thread: 100,
    used_cpu_user_main_thread: 100,
    sync_full: 1,
    sync_partial_err: 0,
    connected_slaves: s.replicas?.length ?? 0,
    master_repl_offset: s.masterOffset ?? 0,
    repl_backlog_size: s.backlog ?? 1 * MB,
  };
  const t0 = { ...base };
  const t1: Flat = {
    ...base,
    total_commands_processed: 1_000_000 + Math.round((s.opsPerSec ?? 2000) * WIN),
    evicted_keys: Math.round((s.evictPerSec ?? 0) * WIN),
    keyspace_hits: 800_000 + Math.round((s.hitsPerSec ?? 1600) * WIN),
    keyspace_misses: 200_000 + Math.round((s.missesPerSec ?? 400) * WIN),
    used_cpu_sys_main_thread: 100 + ((s.cpuPct ?? 5) / 100) * WIN * 0.3,
    used_cpu_user_main_thread: 100 + ((s.cpuPct ?? 5) / 100) * WIN * 0.7,
    total_connections_received: 1010,
  };
  const mix = s.mix ?? { get: 1600, set: 400 };
  const cmd = (scale: number) => Object.fromEntries(Object.entries(mix).map(([c, per]) => [c, [Math.round(per * scale), Math.round(per * scale * 8)] as [number, number]]));
  const rep = (s.replicas ?? []).map((r) => `ip=10.9.9.9,port=6379,state=${r.state ?? "online"},offset=${r.offset},lag=0`);
  const common = { replicas: rep, keys: s.keys ?? 1000, expires: s.expires ?? (s.keys ?? 1000) };
  const a = mapInfo(parseInfo(infoText(t0, { ...common, commands: cmd(0), errors: s.errors0 })));
  const b = mapInfo(parseInfo(infoText(t1, { ...common, commands: cmd(WIN), errors: s.errors1 })));
  const c: NodeCollection = {
    t0: a,
    t1: b,
    window_s: WIN,
    extras0: { slowlog_len: 0 },
    extras1: { slowlog_len: 0 },
    probes: [{ command: "SLOWLOG LEN", status: "ok" }],
  };
  return buildSnapshot(c, { host: s.host ?? "cache.internal", warnings: [] });
}
