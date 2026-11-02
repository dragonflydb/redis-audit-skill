import { cloudOversized } from "./cloud.js";
import { windowP } from "./histogram.js";
import { SRC } from "./sources.js";
import type { Outcome, Rule, RuleContext } from "./types.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const pct = (n: number | undefined, d = 1) => (n === undefined ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const idk = (summary: string, extra: Partial<Outcome> = {}): Outcome => ({
  status: "insufficient_data",
  confidence: "snapshot_only",
  summary,
  ...extra,
});
const ok = (summary: string, confidence: Outcome["confidence"] = "confirmed_now", evidence?: Outcome["evidence"]): Outcome => ({
  status: "ok",
  confidence,
  summary,
  evidence,
});
const probeOk = (c: RuleContext, command: string) => c.node.probes.find((p) => p.command === command)?.status === "ok";
const O_N = ["keys", "smembers", "hgetall", "lrange", "sort", "zrange", "sunion", "sinter", "zunionstore"];
const lowerPolicy = (c: RuleContext) => c.node.t1.memory.maxmemory_policy ?? "";

export const RULES: Rule[] = [
  {
    id: "MEM-NEAR-MAX",
    title: "Memory is at or near maxmemory",
    basis: "sourced",
    sources: [SRC.promAlerts, SRC.awsMetrics, SRC.evictionDocs],
    evaluate(c) {
      const d = c.node.derived;
      const m = c.node.t1.memory;
      const over = c.node.t1.stats.current_eviction_exceeded_time;
      let used = d.used_pct_of_max;
      let basis = "maxmemory";
      if (used === undefined && m.used_memory !== undefined && m.total_system_memory) {
        used = (m.used_memory / m.total_system_memory) * 100;
        basis = "total_system_memory (maxmemory is unlimited; in a container this may be the host's RAM)";
      }
      if (used === undefined) return idk("no memory limit and no system memory reported");
      // Redis only evicts while over its limit, so evictions during the window prove pressure even when
      // the end-of-window reading is lower (client buffers are freed when clients disconnect).
      const evicting = (d.evictions_per_sec ?? 0) > 0;
      const evidence = {
        used_pct: pct(used),
        limit_basis: basis,
        policy: lowerPolicy(c),
        evictions_per_sec: pct(d.evictions_per_sec, 2),
        current_eviction_exceeded_time_ms: over,
      };
      if (used > c.t.mem_near_max_pct || (over ?? 0) > 0 || evicting) {
        const severe = lowerPolicy(c) === "noeviction" || c.workload.class === "queue";
        return {
          status: "firing",
          severity: severe ? "high" : "warn",
          confidence: "confirmed_now",
          summary: evicting && used <= c.t.mem_near_max_pct
            ? `at its memory limit: keys were evicted during the sample (${pct(used)}% of ${basis.split(" ")[0]} at the end of the window)`
            : `memory is at ${pct(used)}% of ${basis.split(" ")[0]}`,
          evidence,
          caveat:
            "with an allkeys-* policy a cache sitting at its limit is the normal steady state; judge it with eviction rate and hit rate",
        };
      }
      return ok(`memory is at ${pct(used)}% of ${basis.split(" ")[0]}`, "confirmed_now", evidence);
    },
  },
  {
    id: "MEM-EVICTING",
    title: "Keys are being evicted",
    basis: "sourced",
    sources: [SRC.awsMonitor, SRC.datadog, SRC.evictionDocs],
    evaluate(c) {
      const r = c.node.derived.evictions_per_sec;
      if (r === undefined) return idk("evicted_keys is not reported");
      const evidence = {
        evictions_per_sec: pct(r, 2),
        policy: lowerPolicy(c),
        hit_rate_window: pct(c.node.derived.hit_rate_window, 3),
        workload: c.workload.class,
      };
      if (r <= 0) return ok("no evictions during the sample window", "confirmed_now", evidence);
      const healthyCache =
        c.workload.class === "cache" && (c.node.derived.hit_rate_window ?? 0) >= c.t.hit_rate_floor;
      return {
        status: "firing",
        severity: c.workload.class === "queue" || c.workload.class === "mixed" ? "high" : healthyCache ? "info" : "warn",
        confidence: "confirmed_now",
        summary: `${pct(r, 2)} keys/s evicted during the sample`,
        evidence,
        caveat:
          "evictions are expected for an LRU cache; they are a bug for a queue or a primary store. Severity follows the workload class. Read it with CACHE-HIT-RATE: evicting while most reads miss is a different problem from evicting while most reads hit",
      };
    },
  },
  {
    id: "CACHE-HIT-RATE",
    title: "A cache that mostly misses",
    basis: "heuristic",
    sources: [SRC.awsMonitor, SRC.evictionDocs],
    evaluate(c) {
      const hr = c.node.derived.hit_rate_window;
      if (c.workload.class !== "cache") return ok(`workload is ${c.workload.class}: hit rate is not a health signal here`, "snapshot_only", { workload: c.workload.class });
      if (hr === undefined) return idk("no keyspace hits or misses during the sample window");
      const reads = c.node.derived.reads_per_sec ?? 0;
      const evicting = (c.node.derived.evictions_per_sec ?? 0) > 0;
      const evidence = { hit_rate_window: pct(hr, 3), hit_rate_lifetime: pct(c.node.derived.hit_rate_lifetime, 3), evictions_per_sec: pct(c.node.derived.evictions_per_sec, 2), reads_per_sec: pct(reads, 1) };
      if (reads < c.t.hit_rate_min_reads_per_sec) return idk(`only ${pct(reads, 1)} reads/s in the window: too little traffic to judge the hit rate`, { evidence });
      if (hr >= c.t.hit_rate_floor) return ok(`window hit rate ${pct(hr * 100, 1)}%`, "confirmed_now", evidence);
      return {
        status: "firing",
        severity: "warn",
        confidence: "confirmed_now",
        summary: evicting
          ? `window hit rate ${pct(hr * 100, 1)}% while evicting ${pct(c.node.derived.evictions_per_sec ?? 0, 0)} keys/s: the cache is full and still not serving most reads`
          : `window hit rate ${pct(hr * 100, 1)}%, below ${c.t.hit_rate_floor * 100}%`,
        evidence,
        caveat:
          "common causes: keys that are read but never written to the cache, keys that expire or are evicted before they are read again, or a cache that was just started. Judge it with the code (what is cached, and the TTL) before sizing anything",
      };
    },
  },
  {
    id: "MEM-OOM-WRITES",
    title: "Writes are being rejected for lack of memory",
    basis: "sourced",
    sources: [SRC.evictionDocs, SRC.infoDocs],
    evaluate(c) {
      const oom = c.node.derived.oom_errors_delta ?? 0;
      let rejected = 0;
      for (const [cmd, s1] of Object.entries(c.node.t1.commandstats)) {
        rejected += s1.rejected_calls - (c.node.t0.commandstats[cmd]?.rejected_calls ?? 0);
      }
      if (oom > 0 || rejected > 0) {
        return {
          status: "firing",
          severity: "high",
          confidence: "confirmed_now",
          summary: `${oom} OOM errors and ${rejected} rejected calls during the sample`,
          evidence: { oom_errors_delta: oom, rejected_calls_delta: rejected, policy: lowerPolicy(c) },
        };
      }
      return ok("no OOM errors or rejected calls during the sample", "confirmed_now");
    },
  },
  {
    id: "POLICY-MISMATCH",
    title: "maxmemory-policy does not fit how the instance is used",
    basis: "sourced",
    sources: [SRC.evictionDocs, SRC.bullmq, SRC.slackQueue],
    evaluate(c) {
      const policy = lowerPolicy(c);
      if (!policy) return idk("maxmemory-policy not reported");
      const keys = c.node.derived.keys_total ?? 0;
      const ttlPct = c.node.derived.keys_with_ttl_pct ?? 0;
      if (policy.startsWith("volatile-") && keys >= c.t.ttl_coverage_min_keys && ttlPct < 1) {
        return {
          status: "firing",
          severity: "high",
          confidence: "snapshot_only",
          summary: `${policy} only evicts keys that have a TTL, but almost none do`,
          evidence: { policy, keys, keys_with_ttl_pct: pct(ttlPct) },
          caveat: "with no evictable keys this behaves like noeviction and writes fail at the limit",
        };
      }
      if (c.workload.class === "unknown") return idk("workload class is unknown, so the policy cannot be judged", { evidence: { policy } });
      if (policy === "noeviction" && c.workload.class === "cache") {
        return {
          status: "firing",
          severity: "high",
          confidence: "snapshot_only",
          summary: "noeviction on what looks like a cache: writes fail when memory fills instead of evicting",
          evidence: { policy, workload: c.workload.class },
          caveat: "if this instance is actually a primary store or queue, noeviction is correct",
        };
      }
      if (policy.startsWith("allkeys-") && (c.workload.class === "queue" || c.workload.class === "mixed")) {
        return {
          status: "firing",
          severity: "high",
          confidence: "snapshot_only",
          summary: `${policy} can silently evict queued jobs`,
          evidence: { policy, workload: c.workload.class },
          caveat: "queues (Sidekiq, BullMQ) need noeviction, or a separate instance from the cache",
        };
      }
      return ok(`${policy} fits a ${c.workload.class} workload`, "snapshot_only", { policy, workload: c.workload.class });
    },
  },
  {
    id: "TTL-COVERAGE",
    title: "Most keys have no TTL on a cache workload",
    basis: "heuristic",
    sources: [SRC.gitlabTtl, SRC.antiPatterns],
    evaluate(c) {
      const keys = c.node.derived.keys_total;
      const ttl = c.node.derived.keys_with_ttl_pct;
      if (keys === undefined || ttl === undefined) return idk("no keyspace information");
      if (c.workload.class !== "cache" && c.workload.class !== "mixed") {
        return idk(`workload looks like ${c.workload.class}; keys without a TTL may be intentional`, {
          evidence: { keys, keys_with_ttl_pct: pct(ttl) },
        });
      }
      if (keys < c.t.ttl_coverage_min_keys) return ok(`only ${keys} keys; too few to judge`, "snapshot_only");
      const evidence = { keys, keys_with_ttl_pct: pct(ttl), keys_without_ttl_pct: pct(100 - ttl) };
      if (ttl < c.t.ttl_coverage_min_pct) {
        return {
          status: "firing",
          severity: "warn",
          confidence: "snapshot_only",
          summary: `${pct(100 - ttl, 0)}% of ${keys} keys have no TTL`,
          evidence,
          caveat:
            "sessions, locks, rate limits and queues are often meant to persist; confirm against the code (cache-code-review) before acting",
        };
      }
      return ok(`${pct(ttl, 0)}% of keys have a TTL`, "snapshot_only", evidence);
    },
  },
  {
    id: "MEM-FRAG",
    title: "Memory fragmentation",
    basis: "sourced",
    sources: [SRC.memoryDoctor, SRC.infoDocs, SRC.datadog],
    evaluate(c) {
      const m = c.node.t1.memory;
      if ((m.used_memory ?? 0) < 5 * MB) return ok("less than 5 MB allocated; fragmentation is not meaningful", "snapshot_only");
      const allocRatio = m.allocator_frag_ratio;
      const allocBytes = m.allocator_frag_bytes ?? 0;
      const ratio = m.mem_fragmentation_ratio;
      const bytes = m.mem_fragmentation_bytes ?? 0;
      const evidence = { allocator_frag_ratio: allocRatio, allocator_frag_mb: pct(allocBytes / MB), mem_fragmentation_ratio: ratio, mem_fragmentation_mb: pct(bytes / MB) };
      if ((allocRatio ?? 0) > c.t.allocator_frag_ratio && allocBytes > c.t.frag_min_bytes) {
        return { status: "firing", severity: "warn", confidence: "snapshot_only", summary: `allocator fragmentation ${allocRatio} wastes ${pct(allocBytes / MB, 0)} MB`, evidence };
      }
      if ((ratio ?? 0) > c.t.frag_ratio && bytes > c.t.frag_min_bytes) {
        return { status: "firing", severity: "warn", confidence: "snapshot_only", summary: `RSS is ${ratio}x used memory (${pct(bytes / MB, 0)} MB extra)`, evidence };
      }
      if (ratio === undefined && allocRatio === undefined) return idk("fragmentation fields not reported");
      return ok("fragmentation is within normal range", "snapshot_only", evidence);
    },
  },
  {
    id: "MEM-SWAP",
    title: "Server may be swapping",
    basis: "sourced",
    sources: [SRC.infoDocs, SRC.datadog],
    evaluate(c) {
      const m = c.node.t1.memory;
      if (m.used_memory === undefined || m.used_memory_rss === undefined) return idk("used_memory_rss not reported");
      if (m.used_memory < 5 * MB) return ok("too little memory in use to judge", "snapshot_only");
      const ratio = m.used_memory_rss / m.used_memory;
      if (ratio < 1) {
        return {
          status: "firing",
          severity: "high",
          confidence: "confirmed_now",
          summary: `RSS (${pct(m.used_memory_rss / MB, 0)} MB) is below used memory (${pct(m.used_memory / MB, 0)} MB): part of the dataset is likely swapped out`,
          evidence: { rss_over_used: pct(ratio, 3) },
          caveat: "swapping causes large latency spikes; managed services also expose SwapUsage in CloudWatch",
        };
      }
      return ok("RSS is not below used memory", "confirmed_now");
    },
  },
  {
    id: "FORK-HEADROOM",
    title: "Memory headroom for a background save",
    basis: "sourced",
    sources: [SRC.adminDocs, SRC.awsMemory, SRC.latencyDocs],
    evaluate(c) {
      const m = c.node.t1.memory;
      const cow = c.node.t1.persistence.rdb_last_cow_size;
      const ram = m.total_system_memory;
      if (m.used_memory_rss === undefined || cow === undefined || !ram) {
        return idk("needs rdb_last_cow_size and total_system_memory; cloud mode supplies node RAM and FreeableMemory");
      }
      const need = ((m.used_memory_rss + cow) / ram) * 100;
      const evidence = { rss_plus_cow_pct_of_ram: pct(need), rdb_last_cow_mb: pct(cow / MB) };
      if (need > 90) {
        return {
          status: "firing",
          severity: "warn",
          confidence: "snapshot_only",
          summary: `RSS plus last copy-on-write size is ${pct(need, 0)}% of RAM; a save under write load can exhaust it`,
          evidence,
          caveat: "Redis can use up to 2x memory during a save; ElastiCache falls back to a slower forkless save when memory is short. In containers total_system_memory may be the host's RAM",
        };
      }
      return ok("enough RAM for the last save's copy-on-write", "snapshot_only", evidence);
    },
  },
  {
    id: "CPU-MAIN",
    title: "Main thread CPU",
    basis: "sourced",
    sources: [SRC.awsMonitor, SRC.awsBlogMonitoring, SRC.azureServerLoad],
    evaluate(c) {
      const cpu = c.node.derived.cpu_main_pct;
      if (cpu === undefined) return idk("CPU counters not reported");
      const src = c.node.derived.cpu_source;
      const evidence = { cpu_pct_of_one_core: pct(cpu), source: src, window_s: c.node.derived.window_s };
      const caveat =
        src === "process"
          ? "this build does not report main-thread CPU, so process CPU is used; I/O and background threads are included"
          : "command execution is single-threaded, so one saturated core is the limit regardless of vCPU count";
      if (cpu >= c.t.cpu_high_pct) return { status: "firing", severity: "high", confidence: "confirmed_now", summary: `main thread at ${pct(cpu, 0)}% of a core`, evidence, caveat };
      if (cpu >= c.t.cpu_warn_pct) return { status: "firing", severity: "warn", confidence: "confirmed_now", summary: `main thread at ${pct(cpu, 0)}% of a core`, evidence, caveat };
      return ok(`main thread at ${pct(cpu, 0)}% of a core`, "confirmed_now", evidence);
    },
  },
  {
    id: "CONN-NEAR-MAX",
    title: "Connection limit",
    basis: "sourced",
    sources: [SRC.promAlerts, SRC.awsParams],
    evaluate(c) {
      const cl = c.node.t1.clients;
      const rej = c.node.derived.rejected_connections_delta ?? 0;
      if (cl.connected_clients === undefined || !cl.maxclients) return idk("connected_clients or maxclients not reported");
      const used = (cl.connected_clients / cl.maxclients) * 100;
      const evidence = { connected: cl.connected_clients, maxclients: cl.maxclients, used_pct: pct(used), rejected_delta: rej };
      if (used > c.t.conn_near_max_pct || rej > 0) {
        return { status: "firing", severity: "high", confidence: "confirmed_now", summary: `${cl.connected_clients} of ${cl.maxclients} connections used, ${rej} rejected`, evidence };
      }
      return ok(`${cl.connected_clients} of ${cl.maxclients} connections used`, "confirmed_now", evidence);
    },
  },
  {
    id: "CONN-CHURN",
    title: "Clients open new connections constantly",
    basis: "heuristic",
    sources: [SRC.transloadit, SRC.antiPatterns],
    evaluate(c) {
      const churn = c.node.derived.conn_churn_per_sec;
      const live = c.node.t1.clients.connected_clients;
      if (churn === undefined || live === undefined) return idk("connection counters not reported");
      const evidence = { new_connections_per_sec: pct(churn), connected: live };
      if (churn >= c.t.conn_churn_min_per_sec && churn >= live) {
        return {
          status: "firing",
          severity: "warn",
          confidence: "confirmed_now",
          summary: `${pct(churn, 0)} new connections per second against ${live} live`,
          evidence,
          caveat: "typical of no connection pooling or a reconnect storm; serverless functions that connect per invocation look the same and may be expected",
        };
      }
      return ok("connection turnover looks normal", "confirmed_now", evidence);
    },
  },
  {
    id: "LAT-COMMANDS",
    title: "Slow or O(N) commands in the sample",
    basis: "sourced",
    sources: [SRC.latencyDocs, SRC.antiPatterns],
    evaluate(c) {
      const cw = c.node.derived.command_window;
      const offenders: string[] = [];
      for (const name of O_N) {
        const w = cw[name];
        if (!w) continue;
        if (name === "keys" || w.usec_per_call > c.t.slow_on_command_usec) {
          offenders.push(`${name.toUpperCase()} ${w.calls} calls, ${pct(w.usec_per_call, 0)} us/call`);
        }
      }
      const h0 = c.node.extras.t0.histograms ?? {};
      const h1 = c.node.extras.t1.histograms ?? {};
      const slo = c.t.slo_ms;
      const over: string[] = [];
      if (slo !== undefined) {
        for (const cmd of Object.keys(h1)) {
          const p99 = windowP(h0[cmd], h1[cmd], 0.99);
          if (p99 !== undefined && p99 / 1000 > slo) over.push(`${cmd} p99 ${pct(p99 / 1000, 2)} ms`);
        }
      }
      if (offenders.length || over.length) {
        return {
          status: "firing",
          severity: over.length || offenders.some((o) => o.startsWith("KEYS")) ? "high" : "warn",
          confidence: "confirmed_now",
          summary: [...offenders, ...over].slice(0, 5).join("; "),
          evidence: { o_n_commands: offenders.length, slo_ms: slo, over_slo: over.length },
          caveat: "small bounded collections make HGETALL/SMEMBERS cheap; this only flags them when they are measurably slow. Server-side time excludes network and queueing",
        };
      }
      if (Object.keys(h1).length === 0) {
        // Say WHY, from what was recorded, instead of guessing a cause.
        const probe = c.node.probes.find((p) => p.command === "LATENCY HISTOGRAM");
        const why =
          probe?.status === "unsupported"
            ? "this server or provider does not support LATENCY HISTOGRAM (Redis before 7.0, or blocked by a managed service)"
            : probe?.status === "denied"
              ? "the ACL user is not allowed LATENCY HISTOGRAM (see `dfly doctor acl`)"
              : probe && probe.status !== "ok"
                ? `LATENCY HISTOGRAM failed (${probe.status})`
                : probe
                  ? "the server returned no per-command histograms (no commands have run since latency tracking started, or latency-tracking is off; it defaults to off on ElastiCache)"
                  : "per-command histograms were not collected in this mode (offline files and cloud-only runs do not include them)";
        return idk(`per-command latency could not be judged: ${why}`, { evidence: { slo_ms: slo, histogram_probe: probe?.status } });
      }
      return ok(slo === undefined ? "no O(N) hot spots; no latency objective given (--slo-ms) so p99 was not judged" : `all command p99 within ${slo} ms`, "confirmed_now");
    },
  },
  {
    id: "LAT-SLOWLOG",
    title: "New slow-log entries",
    basis: "sourced",
    sources: [SRC.latencyDocs],
    evaluate(c) {
      if (!probeOk(c, "SLOWLOG LEN")) return idk("SLOWLOG LEN is not available on this server or for this user");
      const a = c.node.extras.t0.slowlog_len;
      const b = c.node.extras.t1.slowlog_len;
      if (a === undefined || b === undefined) return idk("slowlog length not read");
      if (b > a) {
        return {
          status: "firing",
          severity: "warn",
          confidence: "confirmed_now",
          summary: `${b - a} commands crossed the slow-log threshold during the sample`,
          evidence: { slowlog_len_before: a, slowlog_len_after: b },
          caveat: "dfly reads only the count, never the entries, because entries contain keys and values",
        };
      }
      return ok("no new slow-log entries during the sample", "confirmed_now", { slowlog_len: b });
    },
  },
  {
    id: "LAT-FORK",
    title: "Slow fork for background saves",
    basis: "sourced",
    sources: [SRC.latencyDocs],
    evaluate(c) {
      const fork = c.node.t1.stats.latest_fork_usec;
      const rss = c.node.t1.memory.used_memory_rss;
      if (fork === undefined || rss === undefined || rss < 100 * MB) return idk("no fork recorded, or the dataset is too small to judge");
      const msPerGb = fork / 1000 / (rss / GB);
      const evidence = { latest_fork_ms: pct(fork / 1000), ms_per_gb: pct(msPerGb, 0) };
      if (msPerGb > c.t.fork_ms_per_gb_warn) {
        return { status: "firing", severity: "warn", confidence: "snapshot_only", summary: `last fork took ${pct(fork / 1000, 0)} ms (${pct(msPerGb, 0)} ms per GB)`, evidence, caveat: "forking blocks the server; healthy hardware is about 10 ms per GB, old Xen guests 240-420 ms per GB" };
      }
      return ok("fork time is within the healthy range", "snapshot_only", evidence);
    },
  },
  {
    id: "REPL-LAG",
    title: "Replication health",
    basis: "sourced",
    sources: [SRC.infoDocs, SRC.promAlerts, SRC.datadog, SRC.awsMetrics],
    evaluate(c) {
      const n = c.node;
      const r = n.t1.replication;
      const isReplica = n.t1.role === "slave" || n.t1.role === "replica";
      if (isReplica) {
        const down = r.master_link_status !== undefined && r.master_link_status !== "up";
        const evidence = { master_link_status: r.master_link_status, last_io_s: r.master_last_io_seconds_ago, down_for_s: r.master_link_down_since_seconds };
        return down
          ? { status: "firing", severity: "high", confidence: "confirmed_now", summary: "replica link to the primary is down", evidence }
          : ok("replica link is up", "confirmed_now", evidence);
      }
      if (!r.replicas.length && !(r.connected_slaves && r.connected_slaves > 0)) {
        return ok("no replicas attached", "confirmed_now");
      }
      const backlog = r.repl_backlog_size;
      const lag = n.derived.replica_byte_lag ?? [];
      const maxLag = lag.length ? Math.max(...lag) : undefined;
      const notOnline = r.replicas.filter((x) => x.state && x.state !== "online").length;
      const evidence = { replicas: r.replicas.length, max_byte_lag: maxLag, repl_backlog_size: backlog, not_online: notOnline, sync_full_delta: n.derived.sync_full_delta, sync_partial_err_delta: n.derived.sync_partial_err_delta };
      if (notOnline > 0 || (maxLag !== undefined && backlog !== undefined && maxLag > backlog)) {
        return { status: "firing", severity: "high", confidence: "confirmed_now", summary: notOnline > 0 ? `${notOnline} replica(s) not online` : `a replica is ${maxLag} bytes behind, more than the ${backlog}-byte backlog: a full resync is likely`, evidence };
      }
      if ((n.derived.sync_full_delta ?? 0) > 0 || (n.derived.sync_partial_err_delta ?? 0) > 0) {
        return { status: "firing", severity: "warn", confidence: "confirmed_now", summary: "full or failed partial resyncs during the sample", evidence, caveat: "one full sync right after a restart or failover is normal; repeated ones mean the backlog is too small or the link is flapping" };
      }
      return ok("replicas are online and within the backlog", "confirmed_now", evidence);
    },
  },
  {
    id: "EXPIRE-BACKLOG",
    title: "Active expiry cannot keep up",
    basis: "sourced",
    sources: [SRC.infoDocs, SRC.latencyDocs],
    evaluate(c) {
      const d = c.node.derived.expired_time_cap_delta;
      if (d === undefined) return idk("expired_time_cap_reached_count not reported");
      return d > 0
        ? { status: "firing", severity: "warn", confidence: "confirmed_now", summary: "the active-expire cycle hit its time cap during the sample", evidence: { delta: d }, caveat: "often caused by many keys sharing one expiry time; add jitter to TTLs" }
        : ok("active expiry is keeping up", "confirmed_now");
    },
  },
  {
    id: "LUA-RISK",
    title: "Lua script cache or blocking",
    basis: "sourced",
    sources: [SRC.memoryDoctor, SRC.awsBlogMonitoring],
    evaluate(c) {
      const scripts = c.node.t1.memory.number_of_cached_scripts;
      const busy = (c.node.t1.errorstats.BUSY ?? 0) - (c.node.t0.errorstats.BUSY ?? 0);
      const ev = c.node.derived.command_window.eval;
      if (scripts === undefined && !ev) return ok("no scripting activity seen", "snapshot_only");
      const evidence = { cached_scripts: scripts, busy_errors_delta: busy, eval_usec_per_call: ev ? pct(ev.usec_per_call, 0) : undefined };
      if ((scripts ?? 0) > c.t.cached_scripts_max || busy > 0) {
        return { status: "firing", severity: busy > 0 ? "high" : "warn", confidence: "confirmed_now", summary: busy > 0 ? "clients hit BUSY while a script was running" : `${scripts} cached scripts: EVAL is probably called with changing script text`, evidence, caveat: "short, parameterised scripts that use KEYS/ARGV are good practice" };
      }
      return ok("script cache and blocking look fine", "snapshot_only", evidence);
    },
  },
  {
    id: "CROSSSLOT",
    title: "Cluster routing errors",
    basis: "sourced",
    sources: [SRC.antiPatterns, SRC.infoDocs],
    evaluate(c) {
      let n = 0;
      const seen: string[] = [];
      for (const k of ["CROSSSLOT", "MOVED", "ASK"]) {
        const d = (c.node.t1.errorstats[k] ?? 0) - (c.node.t0.errorstats[k] ?? 0);
        if (d > 0) {
          n += d;
          seen.push(`${k} x${d}`);
        }
      }
      return n > 0
        ? { status: "firing", severity: "warn", confidence: "confirmed_now", summary: seen.join(", "), evidence: { errors: n }, caveat: "CROSSSLOT means a multi-key command spans slots; MOVED/ASK during resharding or from a client that is not cluster-aware" }
        : ok("no routing errors during the sample", "confirmed_now");
    },
  },
  {
    id: "CLUSTER-SKEW",
    scope: "cluster",
    title: "Uneven load across shards",
    basis: "heuristic",
    sources: [SRC.antiPatterns, SRC.awsMetrics],
    evaluate(c) {
      const nodes = c.snapshot.nodes;
      if (nodes.length < 2) {
        return c.node.t1.cluster_enabled
          ? idk("cluster mode: dfly read one endpoint only; add --all-nodes to compare shards")
          : ok("not a cluster", "snapshot_only");
      }
      const metric = (f: (n: (typeof nodes)[number]) => number | undefined) => nodes.map((n) => f(n) ?? NaN);
      const skew = (v: number[]) => {
        const xs = v.filter((x) => Number.isFinite(x));
        if (xs.length < 2) return undefined;
        const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
        return mean > 0 ? { ratio: Math.max(...xs) / mean, mean, max: Math.max(...xs), hottest: v.indexOf(Math.max(...xs)) } : undefined;
      };
      const ops = skew(metric((n) => n.derived.ops_per_sec));
      const mem = skew(metric((n) => n.t1.memory.used_memory));
      const net = skew(metric((n) => (n.derived.net_in_bytes_per_sec ?? 0) + (n.derived.net_out_bytes_per_sec ?? 0)));
      const evidence = {
        shards: nodes.length,
        ops_skew_max_over_mean: pct(ops?.ratio, 2),
        memory_skew_max_over_mean: pct(mem?.ratio, 2),
        network_skew_max_over_mean: pct(net?.ratio, 2),
        hottest_node_by_ops: ops ? nodes[ops.hottest].id : undefined,
      };
      if (!ops || ops.mean < c.t.cluster_skew_min_ops) {
        return ok(`load is too low to judge skew (mean ${pct(ops?.mean, 0) ?? 0} ops/s per shard)`, "confirmed_now", evidence);
      }
      const opsSkewed = ops.ratio > c.t.cluster_skew_ratio;
      const memSkewed = (mem?.ratio ?? 1) > c.t.cluster_skew_ratio;
      if (opsSkewed || memSkewed) {
        const what =
          opsSkewed && !memSkewed
            ? "traffic is uneven while data is spread evenly: a hot key or hot slot"
            : memSkewed && !opsSkewed
              ? "data is uneven while traffic is even: uneven slot assignment or very large keys"
              : "both traffic and data are uneven";
        return {
          status: "firing",
          severity: "warn",
          confidence: "confirmed_now",
          summary: `${nodes[(ops?.hottest ?? mem?.hottest) as number].id} carries ${pct(ops?.ratio, 1)}x the mean traffic: ${what}`,
          evidence,
          caveat: "the hottest shard sets the cluster's headroom, not the average. dfly cannot name a hot key from INFO; use cache-code-review to find candidates in the code",
        };
      }
      return ok("load is spread evenly across shards", "confirmed_now", evidence);
    },
  },
  {
    id: "OVERSIZED",
    title: "Possibly larger than needed",
    basis: "heuristic",
    sources: [SRC.awsIdle, SRC.awsMemory],
    evaluate(c) {
      if (c.snapshot.cloud) return cloudOversized(c); // real history beats a single snapshot
      const n = c.node;
      const days = (n.t1.uptime_s ?? 0) / 86400;
      const max = n.t1.memory.maxmemory;
      const peak = n.t1.memory.used_memory_peak;
      if (!max || peak === undefined) return idk("needs maxmemory and used_memory_peak, ideally 14 days of provider metrics", { confidence: "needs_history" });
      if (days < c.t.oversized_min_uptime_days) {
        return idk(`uptime is ${pct(days, 1)} days; peaks since restart do not cover a full business cycle (need ${c.t.oversized_min_uptime_days}+, or use cloud mode for 14 days of metrics)`, {
          confidence: "needs_history",
          evidence: { uptime_days: pct(days, 1) },
        });
      }
      const peakPct = (peak / max) * 100;
      const cpu = n.derived.cpu_main_pct ?? 0;
      const evidence = { uptime_days: pct(days, 1), peak_pct_of_maxmemory: pct(peakPct), cpu_pct_now: pct(cpu), policy: lowerPolicy(c) };
      if (peakPct < c.t.oversized_peak_pct && cpu < c.t.cpu_warn_pct) {
        return {
          status: "firing",
          severity: "info",
          confidence: "snapshot_only",
          summary: `peak memory since restart was ${pct(peakPct, 0)}% of the limit over ${pct(days, 0)} days: possibly oversized (memory evidence only, low confidence)`,
          evidence,
          caveat: "this uses one snapshot. It does not see peak CPU, network or connections, or the provider's memory reserve (ElastiCache keeps 25% by default). Confirm with 14 days of provider metrics before resizing. dfly gives no dollar figure",
        };
      }
      return ok("peak memory since restart does not suggest the instance is oversized", "snapshot_only", evidence);
    },
  },
];

export const RULE_IDS = RULES.map((r) => r.id);
