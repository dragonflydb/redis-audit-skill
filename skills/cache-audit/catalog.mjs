import { cpuLimitPct, AUDIT_OWN_COMMANDS, READ_CMDS, WRITE_CMDS } from "./derive.mjs";
import { cloudOversized } from "./cloud.mjs";
import { SRC } from "./sources.mjs";
const MB = 1024 * 1024;
const GB = 1024 * MB;
const pct = (n, d = 1) => (n === undefined ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const idk = (summary, extra = {}) => ({
    status: "insufficient_data",
    confidence: "snapshot_only",
    summary,
    ...extra,
});
const ok = (summary, confidence = "confirmed_now", evidence) => ({
    status: "ok",
    confidence,
    summary,
    evidence,
});
const probeOk = (c, command) => c.node.probes.find((p) => p.command === command)?.status === "ok";
const O_N = ["keys", "smembers", "hgetall", "lrange", "sort", "zrange", "sunion", "sinter", "zunionstore"];
const lowerPolicy = (c) => c.node.t1.memory.maxmemory_policy ?? "";
export const RULES = [
    {
        id: "MEM-NEAR-MAX",
        title: "Memory is at or near maxmemory",
        basis: "sourced",
        sources: [SRC.promAlerts, SRC.evictionDocs],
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
            if (used === undefined)
                return idk("no memory limit and no system memory reported");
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
                    caveat: "with an allkeys-* policy a cache sitting at its limit is the normal steady state; judge it with eviction rate and hit rate",
                };
            }
            return ok(`memory is at ${pct(used)}% of ${basis.split(" ")[0]}`, "confirmed_now", evidence);
        },
    },
    {
        id: "MEM-EVICTING",
        title: "Keys are being evicted",
        basis: "sourced",
        sources: [SRC.datadog, SRC.evictionDocs],
        evaluate(c) {
            const r = c.node.derived.evictions_per_sec;
            if (r === undefined)
                return idk("evicted_keys is not reported");
            const evidence = {
                evictions_per_sec: pct(r, 2),
                policy: lowerPolicy(c),
                hit_rate_window: pct(c.node.derived.hit_rate_window, 3),
                workload: c.workload.class,
            };
            if (r <= 0)
                return ok("no evictions during the sample window", "confirmed_now", evidence);
            const healthyCache = c.workload.class === "cache" && (c.node.derived.hit_rate_window ?? 0) >= c.t.hit_rate_floor;
            return {
                status: "firing",
                severity: c.workload.class === "queue" || c.workload.class === "mixed" ? "high" : healthyCache ? "info" : "warn",
                confidence: "confirmed_now",
                summary: `${pct(r, 2)} keys/s evicted during the sample`,
                evidence,
                caveat: "evictions are expected for an LRU cache; they are a bug for a queue or a primary store. Severity follows the workload class. Read it with CACHE-HIT-RATE: evicting while most reads miss is a different problem from evicting while most reads hit",
            };
        },
    },
    {
        id: "CACHE-HIT-RATE",
        title: "A cache that mostly misses",
        basis: "heuristic",
        sources: [SRC.evictionDocs],
        evaluate(c) {
            const hr = c.node.derived.hit_rate_window;
            if (c.workload.class !== "cache")
                return ok(`workload is ${c.workload.class}: hit rate is not a health signal here`, "snapshot_only", { workload: c.workload.class });
            if (hr === undefined)
                return idk("no keyspace hits or misses during the sample window");
            const reads = c.node.derived.reads_per_sec ?? 0;
            const evicting = (c.node.derived.evictions_per_sec ?? 0) > 0;
            const evidence = { hit_rate_window: pct(hr, 3), hit_rate_lifetime: pct(c.node.derived.hit_rate_lifetime, 3), evictions_per_sec: pct(c.node.derived.evictions_per_sec, 2), reads_per_sec: pct(reads, 1) };
            if (reads < c.t.hit_rate_min_reads_per_sec)
                return idk(`only ${pct(reads, 1)} reads/s in the window: too little traffic to judge the hit rate`, { evidence });
            if (hr >= c.t.hit_rate_floor)
                return ok(`window hit rate ${pct(hr * 100, 1)}%`, "confirmed_now", evidence);
            return {
                status: "firing",
                severity: "warn",
                confidence: "confirmed_now",
                summary: evicting
                    ? `window hit rate ${pct(hr * 100, 1)}% while evicting ${pct(c.node.derived.evictions_per_sec ?? 0, 0)} keys/s: the cache is full and still not serving most reads`
                    : `window hit rate ${pct(hr * 100, 1)}%, below ${c.t.hit_rate_floor * 100}%`,
                evidence,
                caveat: "common causes: keys that are read but never written to the cache, keys that expire or are evicted before they are read again, or a cache that was just started. Judge it with the code (what is cached, and the TTL) before sizing anything",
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
            // rejected_calls counts every refusal before execution: OOM, but also ACL NOPERM, wrong arity, READONLY on a replica...
            // cache-audit's own introspection commands are excluded (an audit user is often not allowed CONFIG GET), and errorstats,
            // which Redis 6.2+ breaks down by error type, decides whether a rejection was about memory at all.
            let rejected = 0;
            for (const [cmd, s1] of Object.entries(c.node.t1.commandstats)) {
                if (AUDIT_OWN_COMMANDS.has(cmd.split("|")[0]))
                    continue;
                rejected += Math.max(0, s1.rejected_calls - (c.node.t0.commandstats[cmd]?.rejected_calls ?? 0));
            }
            const otherErrors = [];
            for (const [k, v] of Object.entries(c.node.t1.errorstats)) {
                const dlt = v - (c.node.t0.errorstats[k] ?? 0);
                if (k !== "OOM" && dlt > 0)
                    otherErrors.push(`${k} ${dlt}`);
            }
            const classified = otherErrors.length > 0 || oom > 0;
            const evidence = { oom_errors_delta: oom, rejected_calls_delta: rejected, other_errors: otherErrors.join(", ") || undefined, policy: lowerPolicy(c) };
            if (oom > 0) {
                return { status: "firing", severity: "high", confidence: "confirmed_now", summary: `${oom} writes refused with OOM during the sample (maxmemory reached under ${lowerPolicy(c) || "an unknown policy"})`, evidence };
            }
            const used = c.node.derived.used_pct_of_max ?? 0;
            if (rejected > 0 && !classified && lowerPolicy(c) === "noeviction" && used >= c.t.mem_near_max_pct) {
                // No error breakdown to go on, but the server is full and refuses calls under noeviction: the likely cause is memory.
                return {
                    status: "firing",
                    severity: "high",
                    confidence: "confirmed_now",
                    summary: `${rejected} calls rejected while memory is at ${pct(used, 0)}% of maxmemory under noeviction`,
                    evidence,
                    caveat: "this server does not break errors down by type (no errorstats), so memory is inferred from noeviction plus a full instance",
                };
            }
            if (rejected > 0) {
                return ok(`no OOM errors; ${rejected} application calls were rejected for other reasons${otherErrors.length ? ` (${otherErrors.join(", ")})` : ""}`, "confirmed_now", evidence);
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
            if (!policy)
                return idk("maxmemory-policy not reported");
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
            if (c.workload.class === "unknown")
                return idk("workload class is unknown, so the policy cannot be judged", { evidence: { policy } });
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
            if (keys === undefined || ttl === undefined)
                return idk("no keyspace information");
            if (c.workload.class !== "cache" && c.workload.class !== "mixed") {
                return idk(`workload looks like ${c.workload.class}; keys without a TTL may be intentional`, {
                    evidence: { keys, keys_with_ttl_pct: pct(ttl) },
                });
            }
            if (keys < c.t.ttl_coverage_min_keys)
                return ok(`only ${keys} keys; too few to judge`, "snapshot_only");
            const evidence = { keys, keys_with_ttl_pct: pct(ttl), keys_without_ttl_pct: pct(100 - ttl) };
            if (ttl < c.t.ttl_coverage_min_pct) {
                return {
                    status: "firing",
                    severity: "warn",
                    confidence: "snapshot_only",
                    summary: `${pct(100 - ttl, 0)}% of ${keys} keys have no TTL`,
                    evidence,
                    caveat: "sessions, locks, rate limits and queues are often meant to persist; confirm against the code before acting",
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
            // Below ~100 MB, client buffers and allocator overhead dominate RSS, so a high ratio is noise (seen at 2.5x on an empty
            // instance holding 2,900 client connections).
            if ((m.used_memory ?? 0) < 100 * MB)
                return ok("less than 100 MB allocated; fragmentation ratios are not meaningful at this size", "snapshot_only");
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
            if (ratio === undefined && allocRatio === undefined) {
                return c.node.t1.engine === "dragonfly"
                    ? idk("Dragonfly does not report Redis's fragmentation fields; compare used_memory_rss with used_memory instead")
                    : idk("fragmentation fields not reported");
            }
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
            if (m.used_memory === undefined || m.used_memory_rss === undefined)
                return idk("used_memory_rss not reported");
            if (m.used_memory < 5 * MB)
                return ok("too little memory in use to judge", "snapshot_only");
            const ratio = m.used_memory_rss / m.used_memory;
            if (ratio < 1) {
                return {
                    status: "firing",
                    severity: "high",
                    confidence: "confirmed_now",
                    summary: `RSS (${pct(m.used_memory_rss / MB, 0)} MB) is below used memory (${pct(m.used_memory / MB, 0)} MB): part of the dataset is likely swapped out`,
                    evidence: { rss_over_used: pct(ratio, 3) },
                    caveat: "swapping causes large latency spikes",
                };
            }
            return ok("RSS is not below used memory", "confirmed_now");
        },
    },
    {
        id: "FORK-HEADROOM",
        title: "Memory headroom for a background save",
        basis: "sourced",
        sources: [SRC.adminDocs, SRC.latencyDocs],
        evaluate(c) {
            if (c.node.t1.engine === "dragonfly")
                return ok("does not apply: Dragonfly snapshots without fork() or copy-on-write, so a save does not double memory", "snapshot_only");
            const m = c.node.t1.memory;
            const cow = c.node.t1.persistence.rdb_last_cow_size;
            const ram = m.total_system_memory;
            if (m.used_memory_rss === undefined || cow === undefined || !ram) {
                return idk("needs rdb_last_cow_size and total_system_memory; cloud mode supplies node RAM and FreeableMemory");
            }
            const need = ((m.used_memory_rss + cow) / ram) * 100;
            const evidence = { rss_plus_cow_pct_of_ram: pct(need), rdb_last_cow_mb: pct(cow / MB) };
            if (need > c.t.fork_headroom_pct) {
                return {
                    status: "firing",
                    severity: "warn",
                    confidence: "snapshot_only",
                    summary: `RSS plus last copy-on-write size is ${pct(need, 0)}% of RAM; a save under write load can exhaust it`,
                    evidence,
                    caveat: "Redis can use up to 2x memory during a save. In containers total_system_memory may be the host's RAM",
                };
            }
            return ok("enough RAM for the last save's copy-on-write", "snapshot_only", evidence);
        },
    },
    {
        id: "CPU-MAIN",
        title: "CPU saturation (the command thread; all threads on Dragonfly)",
        basis: "sourced",
        sources: [SRC.promAlerts, SRC.datadog],
        evaluate(c) {
            const dd = c.node.derived;
            if (c.node.t1.engine === "dragonfly") {
                const all = dd.cpu_all_threads_pct;
                if (all === undefined)
                    return idk("Dragonfly did not report process CPU and thread_count, so CPU saturation cannot be computed");
                const evidence = { cpu_all_threads_pct: pct(all), cores_busy: pct(dd.cpu_cores_used ?? 0, 2), threads: dd.cpu_threads, window_s: dd.window_s };
                const caveat = `Dragonfly runs commands on all ${dd.cpu_threads} threads (shared-nothing), so there is no single-thread ceiling and capacity grows with cores. An average can hide one overloaded thread, which a very hot key causes. CPU used by a load generator on the same machine is not included`;
                const summary = `all ${dd.cpu_threads} threads at ${pct(all, 0)}% on average (${pct(dd.cpu_cores_used ?? 0, 1)} of ${dd.cpu_threads} cores busy)`;
                if (all >= c.t.cpu_high_pct)
                    return { status: "firing", severity: "high", confidence: "confirmed_now", summary, evidence, caveat };
                if (all >= c.t.cpu_warn_pct)
                    return { status: "firing", severity: "warn", confidence: "confirmed_now", summary, evidence, caveat };
                return ok(summary, "confirmed_now", evidence);
            }
            const cpu = dd.cpu_main_pct;
            if (cpu === undefined)
                return idk("not measurable here: this deployment reports no CPU (Redis Cloud free and Upstash do not). To measure it, save the Prometheus that scrapes this Redis with `cache-audit login` (redis_exporter, or Redis Cloud Pro's port 8070 endpoint), or run on a host you can read");
            const src = c.node.derived.cpu_source;
            const evidence = { cpu_pct_of_one_core: pct(cpu), source: src, window_s: c.node.derived.window_s };
            const caveat = src === "redis_cloud_prometheus"
                ? `read from Redis Cloud's Prometheus endpoint: the busiest of ${c.node.derived.cpu_scope_shards ?? "?"} shard(s) of ${c.node.derived.cpu_scope === "database" ? "this database" : "the whole subscription (this database could not be singled out, so it may be another database's shard)"}. A shard runs commands on one thread, so one saturated core is its limit`
                : src === "process"
                    ? "this build does not report main-thread CPU, so process CPU is used; I/O and background threads are included"
                    : `command execution is single-threaded, so one saturated core is the limit regardless of vCPU count${c.node.t1.io_threads_active === 1
                        ? ". I/O threads are active and already take socket reads and writes off this thread"
                        : ". I/O threads (`io-threads`, Redis 6+) can take socket reads and writes off this thread and raise the ceiling; command execution stays on one thread either way"}`;
            if (cpu >= c.t.cpu_high_pct)
                return { status: "firing", severity: "high", confidence: "confirmed_now", summary: `main thread at ${pct(cpu, 0)}% of a core`, evidence, caveat };
            if (cpu >= c.t.cpu_warn_pct)
                return { status: "firing", severity: "warn", confidence: "confirmed_now", summary: `main thread at ${pct(cpu, 0)}% of a core`, evidence, caveat };
            return ok(`main thread at ${pct(cpu, 0)}% of a core`, "confirmed_now", evidence);
        },
    },
    {
        id: "CONN-NEAR-MAX",
        title: "Connection limit",
        basis: "sourced",
        sources: [SRC.promAlerts],
        evaluate(c) {
            const cl = c.node.t1.clients;
            const rej = c.node.derived.rejected_connections_delta ?? 0;
            if (cl.connected_clients === undefined || !cl.maxclients) {
                const cfg = c.node.probes.find((p) => p.command === "CONFIG GET maxclients");
                return idk(cfg && cfg.status !== "ok"
                    ? "maxclients is not in this server's INFO and CONFIG GET maxclients was not allowed for this user, so the connection limit is unknown"
                    : "connected_clients or maxclients not reported");
            }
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
            if (churn === undefined || live === undefined)
                return idk("connection counters not reported");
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
            const offenders = [];
            for (const name of O_N) {
                const w = cw[name];
                if (!w)
                    continue;
                if (name === "keys" || w.usec_per_call > c.t.slow_on_command_usec) {
                    offenders.push(`${name.toUpperCase()} ${w.calls} calls, ${pct(w.usec_per_call, 0)} us/call`);
                }
            }
            const h0 = c.node.extras.t0.histograms ?? {};
            const h1 = c.node.extras.t1.histograms ?? {};
            const slo = c.t.slo_ms;
            const over = [];
            if (slo !== undefined) {
                for (const cmd of Object.keys(h1)) {
                    const p99 = windowP(h0[cmd], h1[cmd], 0.99);
                    if (p99 !== undefined && p99 / 1000 > slo)
                        over.push(`${cmd} p99 ${pct(p99 / 1000, 2)} ms`);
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
                if (c.node.t1.engine === "dragonfly") {
                    const top = Object.entries(c.node.derived.command_window)
                        .sort((a, b) => b[1].calls - a[1].calls)
                        .slice(0, 4)
                        .map(([n, w]) => `${n.toUpperCase()} ${pct(w.usec_per_call, 1)} us`);
                    const note = `Dragonfly has no LATENCY HISTOGRAM, so p99 is not available; mean server time per call in the window: ${top.join(", ") || "no traffic"}`;
                    return slo === undefined
                        ? ok(`no slow O(N) commands. ${note}`, "confirmed_now")
                        : idk(`--slo-ms needs p99, which Dragonfly does not expose. ${note}. Measure p99 from the client side`);
                }
                const why = probe?.status === "unsupported"
                    ? "this server or provider does not support LATENCY HISTOGRAM (Redis before 7.0, or blocked by a managed service)"
                    : probe?.status === "denied"
                        ? "the ACL user is not allowed LATENCY HISTOGRAM (see `cache-audit doctor acl`)"
                        : probe && probe.status !== "ok"
                            ? `LATENCY HISTOGRAM failed (${probe.status})`
                            : probe
                                ? "the server returned no per-command histograms (no commands have run since latency tracking started, or latency-tracking is off)"
                                : "per-command histograms were not collected in this mode (offline files and cloud-only runs do not include them)";
                return idk(`per-command latency could not be judged: ${why}`, { evidence: { slo_ms: slo, histogram_probe: probe?.status } });
            }
            return ok(slo === undefined ? "no O(N) hot spots; no latency objective given (--slo-ms) so p99 was not judged" : `all command p99 within ${slo} ms`, "confirmed_now");
        },
    },
    {
        id: "THROUGHPUT",
        title: "Throughput in the sample",
        basis: "sourced",
        sources: [SRC.infoDocs],
        evaluate(c) {
            const d = c.node.derived;
            if (d.ops_per_sec === undefined)
                return idk("operations per second could not be computed");
            const cw = d.command_window;
            const sum = (names) => names.reduce((t, k) => t + (cw[k]?.calls ?? 0), 0);
            const reads = sum(READ_CMDS) / d.window_s;
            const writes = sum(WRITE_CMDS) / d.window_s;
            const cpu = cpuLimitPct(d);
            const saturated = cpu !== undefined && cpu >= c.t.cpu_high_pct;
            const mb = (b) => (b === undefined ? undefined : pct(b / 1e6, 2));
            const evidence = {
                ops_per_sec: Math.round(d.ops_per_sec),
                reads_per_sec: Math.round(reads),
                writes_per_sec: Math.round(writes),
                net_in_mb_per_sec: mb(d.net_in_bytes_per_sec),
                net_out_mb_per_sec: mb(d.net_out_bytes_per_sec),
                refused_per_sec: d.rejected_per_sec ? Math.round(d.rejected_per_sec) : undefined,
                cpu_pct: cpu === undefined ? undefined : pct(cpu),
            };
            const planLimit = c.node.t1.service?.max_ops_per_sec;
            if (planLimit !== undefined) {
                const usedPct = (d.ops_per_sec / planLimit) * 100;
                const planEvidence = { ...evidence, plan_limit_ops_per_sec: planLimit, pct_of_plan_limit: pct(usedPct) };
                if (usedPct >= c.t.conn_near_max_pct) {
                    return {
                        status: "firing",
                        severity: usedPct >= 100 ? "high" : "warn",
                        confidence: "confirmed_now",
                        summary: `${Math.round(d.ops_per_sec).toLocaleString("en-US")} ops/s is ${pct(usedPct, 0)}% of this plan's limit of ${planLimit.toLocaleString("en-US")} ops/s (max_ops_per_sec in INFO)`,
                        evidence: planEvidence,
                        caveat: "the limit is what the service reports; a service may throttle or reject requests at it. One sample window: a busier moment may exist",
                    };
                }
                evidence.plan_limit_ops_per_sec = planLimit;
                evidence.pct_of_plan_limit = planEvidence.pct_of_plan_limit;
            }
            return {
                status: "ok",
                confidence: "confirmed_now",
                summary: `${Math.round(d.ops_per_sec).toLocaleString("en-US")} ops/s in the sample${reads + writes > 0 ? ` (${Math.round(reads).toLocaleString("en-US")} reads and ${Math.round(writes).toLocaleString("en-US")} writes per second)` : ""}${saturated ? `; the command ${c.node.t1.engine === "dragonfly" ? "threads are" : "thread is"} saturated at this rate, so this is about the most this instance does on this hardware` : ""}`,
                evidence,
                caveat: "one sample window: a busier moment than this one may exist. Reads and writes cover common commands only (EVAL, MULTI and others count as neither)",
            };
        },
    },
    {
        id: "LAT-MEAN",
        title: "Mean server time per command",
        basis: "heuristic",
        sources: [SRC.latencyDocs, SRC.infoDocs],
        evaluate(c) {
            const cw = c.node.derived.command_window;
            let calls = 0;
            let usec = 0;
            const per = [];
            for (const [name, w] of Object.entries(cw)) {
                if (AUDIT_OWN_COMMANDS.has(name.split("|")[0]))
                    continue;
                calls += w.calls;
                usec += w.calls * w.usec_per_call;
                per.push({ cmd: name, calls: w.calls, usec: w.calls * w.usec_per_call });
            }
            if (calls === 0)
                return idk("no application commands ran in the sample, or per-command timing is not reported");
            const mean = usec / calls;
            const top = per.sort((a, b) => b.usec - a.usec).slice(0, 3).map((x) => `${x.cmd.toUpperCase()} ${pct((x.usec / usec) * 100, 0)}%`);
            const evidence = { mean_us_per_command: pct(mean, 2), commands: calls, most_time: top.join(", ") };
            const caveat = "this is the server's own execution time per command, from INFO command statistics. It leaves out network time and queueing, so a saturated server can look fast here while its clients wait; it is not a p99. Per-command p99 comes from LATENCY HISTOGRAM when the server offers it";
            return mean > c.t.slow_on_command_usec
                ? { status: "firing", severity: "warn", confidence: "confirmed_now", summary: `commands took ${pct(mean / 1000, 2)} ms on average inside the server (most time: ${top.join(", ")})`, evidence, caveat }
                : { status: "ok", confidence: "confirmed_now", summary: `commands took ${pct(mean, 1)} us on average inside the server (most time: ${top.join(", ")})`, evidence, caveat };
        },
    },
    {
        id: "LAT-SLOWLOG",
        title: "New slow-log entries",
        basis: "sourced",
        sources: [SRC.latencyDocs],
        evaluate(c) {
            if (!probeOk(c, "SLOWLOG LEN"))
                return idk("SLOWLOG LEN is not available on this server or for this user");
            const a = c.node.extras.t0.slowlog_len;
            const b = c.node.extras.t1.slowlog_len;
            if (a === undefined || b === undefined)
                return idk("slowlog length not read");
            // The slow log is a ring buffer of slowlog-max-len entries (per thread on Dragonfly, which sums them in SLOWLOG LEN).
            // Once full, the count stops growing while new slow commands still arrive, so "no change" proves nothing.
            // slowlog-max-len is 128 on Redis and 20 per thread on Dragonfly unless changed; it is read when the server allows CONFIG GET.
            const dragonfly = c.node.t1.engine === "dragonfly";
            const maxLen = c.node.extras.t0.slowlog_max_len ?? (dragonfly ? 20 : 128);
            const cap = maxLen * (dragonfly ? (c.node.t1.thread_count ?? 1) : 1);
            if (b === a && a >= cap) {
                return idk(`the slow log is full (${a} of ${cap} entries), so new slow commands replace old ones and the count cannot grow; cache-audit reads only the count`);
            }
            if (b > a) {
                // cache-audit's own reads (INFO, DBSIZE, MEMORY STATS...) land in the slow log too when the server is busy. They are visible in the
                // command stats of the window, so count the ones whose mean time was over the threshold and do not blame the workload for them.
                const thr = c.node.extras.t0.slowlog_slower_than_usec ?? 10_000;
                const cw = c.node.derived.command_window;
                // Redis 7 reports subcommands separately (config|get, slowlog|len); Dragonfly uses bare names.
                const own = Object.entries(cw)
                    .filter(([n]) => AUDIT_OWN_COMMANDS.has(n.split("|")[0]))
                    .map(([n, w]) => ({ n, w }))
                    .filter((x) => thr >= 0 && x.w.usec_per_call > thr);
                const ownCount = own.reduce((s, x) => s + x.w.calls, 0);
                const ownList = own.map((x) => `${x.n.toUpperCase()} ${pct(x.w.usec_per_call / 1000, 0)} ms`).join(", ");
                const app = b - a - ownCount;
                const evidence = { slowlog_len_before: a, slowlog_len_after: b, audit_own_slow_reads: ownCount, threshold_ms: pct(thr / 1000, 1) };
                if (app <= 0) {
                    return ok(`${b - a} new slow-log entries, all explained by cache-audit's own reads being slow on a busy server (${ownList}); none from the workload`, "confirmed_now", evidence);
                }
                return {
                    status: "firing",
                    severity: "warn",
                    confidence: "confirmed_now",
                    summary: `${app} commands from the workload crossed the ${pct(thr / 1000, 1)} ms slow-log threshold during the sample${ownCount ? ` (plus ${ownCount} of cache-audit's own reads)` : ""}`,
                    evidence,
                    caveat: "cache-audit reads only the count, never the entries, because entries contain keys and values; its own reads are subtracted using the window's command stats (an estimate)",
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
            if (c.node.t1.engine === "dragonfly")
                return ok("does not apply: Dragonfly snapshots without fork(), so there is no fork pause", "snapshot_only");
            const fork = c.node.t1.stats.latest_fork_usec;
            const rss = c.node.t1.memory.used_memory_rss;
            if (fork === undefined || rss === undefined || rss < c.t.fork_min_rss_bytes)
                return idk("no fork recorded, or the dataset is too small to judge");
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
        sources: [SRC.infoDocs, SRC.promAlerts, SRC.datadog],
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
            const count = (x) => Math.max(x.replicas.length, x.connected_slaves ?? 0);
            const before = count(n.t0.replication);
            const after = count(r);
            if (after < before) {
                return {
                    status: "firing",
                    severity: "high",
                    confidence: "confirmed_now",
                    summary: `${before - after} of ${before} replica(s) disconnected during the sample`,
                    evidence: { replicas_before: before, replicas_after: after, repl_backlog_size: r.repl_backlog_size },
                    caveat: "a replica that falls too far behind is dropped by the primary (client-output-buffer-limit replica) and then needs a full resync; a planned restart or failover looks the same, so check the replica",
                };
            }
            if (!after) {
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
            if (d === undefined && c.node.t1.engine === "dragonfly")
                return ok("does not apply: Dragonfly expires keys per shard and has no Redis active-expire time cap", "snapshot_only");
            if (d === undefined)
                return idk("expired_time_cap_reached_count not reported");
            return d > 0
                ? { status: "firing", severity: "warn", confidence: "confirmed_now", summary: "the active-expire cycle hit its time cap during the sample", evidence: { delta: d }, caveat: "often caused by many keys sharing one expiry time; add jitter to TTLs" }
                : ok("active expiry is keeping up", "confirmed_now");
        },
    },
    {
        id: "LUA-RISK",
        title: "Lua script cache or blocking",
        basis: "sourced",
        sources: [SRC.memoryDoctor],
        evaluate(c) {
            const scripts = c.node.t1.memory.number_of_cached_scripts;
            const busy = (c.node.t1.errorstats.BUSY ?? 0) - (c.node.t0.errorstats.BUSY ?? 0);
            const ev = c.node.derived.command_window.eval;
            if (scripts === undefined && !ev)
                return ok("no scripting activity seen", "snapshot_only");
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
            const seen = [];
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
        sources: [SRC.antiPatterns],
        evaluate(c) {
            const nodes = c.snapshot.nodes;
            if (nodes.length < 2) {
                return c.node.t1.cluster_enabled
                    ? idk("cluster mode: cache-audit read one endpoint only; add --all-nodes to compare shards")
                    : ok("not a cluster", "snapshot_only");
            }
            const metric = (f) => nodes.map((n) => f(n) ?? NaN);
            const skew = (v) => {
                const xs = v.filter((x) => Number.isFinite(x));
                if (xs.length < 2)
                    return undefined;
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
                const what = opsSkewed && !memSkewed
                    ? "traffic is uneven while data is spread evenly: a hot key or hot slot"
                    : memSkewed && !opsSkewed
                        ? "data is uneven while traffic is even: uneven slot assignment or very large keys"
                        : "both traffic and data are uneven";
                return {
                    status: "firing",
                    severity: "warn",
                    confidence: "confirmed_now",
                    summary: `${nodes[(ops?.hottest ?? mem?.hottest)].id} carries ${pct(ops?.ratio, 1)}x the mean traffic: ${what}`,
                    evidence,
                    caveat: "the hottest shard sets the cluster's headroom, not the average. cache-audit cannot name a hot key from INFO; review the code for candidates",
                };
            }
            return ok("load is spread evenly across shards", "confirmed_now", evidence);
        },
    },
    {
        id: "OVERSIZED",
        title: "Possibly larger than needed",
        basis: "heuristic",
        sources: [SRC.datadog],
        evaluate(c) {
            if (c.snapshot.cloud)
                return cloudOversized(c); // real history beats a single snapshot
            const n = c.node;
            const days = (n.t1.uptime_s ?? 0) / 86400;
            const max = n.t1.memory.maxmemory;
            const peak = n.t1.memory.used_memory_peak;
            if (!max || peak === undefined)
                return idk("needs maxmemory and used_memory_peak, ideally 14 days of provider metrics", { confidence: "needs_history" });
            if (days < c.t.oversized_min_uptime_days) {
                return idk(`uptime is ${pct(days, 1)} days; peaks since restart do not cover a full business cycle (need ${c.t.oversized_min_uptime_days}+, or use cloud mode for 14 days of metrics)`, {
                    confidence: "needs_history",
                    evidence: { uptime_days: pct(days, 1) },
                });
            }
            const peakPct = (peak / max) * 100;
            const cpu = cpuLimitPct(n.derived);
            if (cpu === undefined) {
                return idk("CPU was not measured in this read (a single offline dump has no rates), and a low memory peak alone cannot show an instance is oversized", { confidence: "needs_history" });
            }
            const evidence = { uptime_days: pct(days, 1), peak_pct_of_maxmemory: pct(peakPct), cpu_pct_now: pct(cpu), policy: lowerPolicy(c) };
            if (peakPct < c.t.oversized_peak_pct && cpu < c.t.cpu_warn_pct) {
                return {
                    status: "firing",
                    severity: "info",
                    confidence: "snapshot_only",
                    summary: `peak memory since restart was ${pct(peakPct, 0)}% of the limit over ${pct(days, 0)} days: possibly oversized (memory evidence only, low confidence)`,
                    evidence,
                    caveat: "this uses one snapshot. It does not see peak CPU, network or connections, or any memory the service reserves for itself. Confirm with 14 days of metrics before resizing. cache-audit gives no dollar figure",
                };
            }
            return ok("peak memory since restart does not suggest the instance is oversized", "snapshot_only", evidence);
        },
    },
];

/** Cumulative count at or below `ub`: the count of the nearest listed bucket that is not above it (0 if there is none). */
function cumulativeAt(h, ub) {
    let c = 0;
    for (const [bound, count] of h) {
        if (bound > ub)
            break;
        c = count;
    }
    return c;
}
/** The p-th percentile (usec upper bound) of the commands that ran between the two reads. */
export function windowP(h0, h1, p) {
    if (!h1 || h1.length === 0)
        return undefined;
    const before = [...(h0 ?? [])].sort((a, b) => a[0] - b[0]);
    const after = [...h1].sort((a, b) => a[0] - b[0]);
    const delta = after.map(([ub, c]) => [ub, c - cumulativeAt(before, ub)]);
    const total = delta[delta.length - 1][1];
    if (total <= 0)
        return undefined;
    const want = total * p;
    for (const [ub, c] of delta)
        if (c >= want)
            return ub;
    return delta[delta.length - 1][0];
}
