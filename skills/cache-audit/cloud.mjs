import { SRC } from "./sources.mjs";
const pct = (n, d = 1) => (n === undefined ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const idk = (summary, extra = {}) => ({ status: "insufficient_data", confidence: "needs_history", summary, ...extra });
const okH = (summary, evidence) => ({ status: "ok", confidence: "history_window", summary, evidence });
/** Primaries carry the load; replicas are standby. If roles are unknown every node counts. */
function loadNodes(cloud) {
    const prim = cloud.nodes.filter((n) => n.role === "primary");
    return prim.length ? prim : cloud.nodes;
}
/** Highest value of a metric statistic across the load-bearing nodes (the hottest shard sets the limit). */
export function peak(cloud, metric, stat = "max") {
    const xs = loadNodes(cloud).map((n) => n.metrics[metric]?.[stat]).filter((x) => x !== undefined);
    return xs.length ? Math.max(...xs) : undefined;
}
/**
 * A rate summed across the load-bearing nodes: the throughput of the whole (possibly sharded) cache. The average is exact; the busiest
 * minute of several shards is an upper bound, because the shards need not peak in the same minute.
 */
export function sumRate(cloud, metric, stat) {
    const xs = loadNodes(cloud).map((n) => n.metrics[metric]?.[stat]).filter((x) => x !== undefined);
    return xs.length ? xs.reduce((a, b) => a + b, 0) : undefined;
}
export function total(cloud, metric) {
    const xs = loadNodes(cloud).map((n) => n.metrics[metric]?.sum).filter((x) => x !== undefined);
    return xs.length ? xs.reduce((a, b) => a + b, 0) : undefined;
}
/** Engine (Redis-thread) CPU when the provider reports it; otherwise host CPU, and the caller must say which. */
export function cpuPeak(cloud) {
    const e = peak(cloud, "EngineCPUUtilization");
    if (e !== undefined)
        return { value: e, kind: "engine" };
    const h = peak(cloud, "CPUUtilization");
    return h !== undefined ? { value: h, kind: "host" } : undefined;
}
export const hasHistory = (c, minDays = 1) => !!c.snapshot.cloud && c.snapshot.cloud.history_days >= minDays;
const days = (cloud) => pct(cloud.history_days, 1);
const NEED = "needs cloud mode (--cloud prometheus) with metric history";
export function cloudOversized(c) {
    const cloud = c.snapshot.cloud;
    if (cloud.history_days < c.t.oversized_min_uptime_days) {
        return idk(`only ${days(cloud)} days of provider metrics exist; ${c.t.oversized_min_uptime_days} are needed to judge peaks`, { evidence: { history_days: cloud.history_days } });
    }
    const mem = peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage") ?? peak(cloud, "DatabaseMemoryUsagePercentage");
    const cpu = cpuPeak(cloud);
    const evictions = total(cloud, "Evictions") ?? 0;
    if (mem === undefined || cpu === undefined)
        return idk("the metrics returned no memory or CPU history for these nodes", { evidence: { history_days: cloud.history_days } });
    const evidence = {
        provider: cloud.provider,
        history_days: cloud.history_days,
        peak_memory_pct: pct(mem),
        [cpu.kind === "engine" ? "peak_engine_cpu_pct" : "peak_host_cpu_pct"]: pct(cpu.value),
        evictions_14d: evictions,
        shards: cloud.shards,
    };
    const idle = mem < c.t.oversized_peak_pct && cpu.value < c.t.oversized_cpu_pct && evictions === 0;
    if (!idle)
        return { status: "ok", confidence: "history_window", summary: `peaks over ${days(cloud)} days do not suggest oversizing (memory ${pct(mem, 0)}%, ${cpu.kind} CPU ${pct(cpu.value, 0)}%)`, evidence };
    return {
        status: "firing",
        severity: "info",
        confidence: "history_window",
        summary: `peaks over ${days(cloud)} days are low (memory ${pct(mem, 0)}%, ${cpu.kind} CPU ${pct(cpu.value, 0)}%) with no evictions: the instance may be larger than it needs to be`,
        evidence,
        caveat: "cache-audit does not know this deployment's plan sizes, so it names no smaller option: check the next size down yourself, along with failover headroom and growth plans, and benchmark before resizing. cache-audit gives no cost figure",
    };
}
const R = (id, title, basis, sources, evaluate, providers, applies) => ({ id, scope: "cloud", title, basis, sources, evaluate, providers, applies });
export const CLOUD_RULES = [
    R("CLOUD-MEM", "Memory peak over the history window", "sourced", [SRC.promAlerts], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const p = peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage") ?? peak(cloud, "DatabaseMemoryUsagePercentage");
        if (p === undefined)
            return idk("no memory metric returned");
        const evidence = { peak_pct: pct(p), avg_pct: pct(peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage", "avg")), history_days: cloud.history_days, policy: cloud.parameters.maxmemory_policy };
        return p > c.t.mem_near_max_pct
            ? { status: "firing", severity: "high", confidence: "history_window", summary: `memory peaked at ${pct(p, 0)}% over ${days(cloud)} days`, evidence, caveat: "under an allkeys-* policy a cache at its limit is normal: read this together with CLOUD-EVICTIONS and hit rate" }
            : okH(`memory peaked at ${pct(p, 0)}% over ${days(cloud)} days`, evidence);
    }),
    R("CLOUD-EVICTIONS", "Evictions over the history window", "sourced", [SRC.datadog], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const t = total(cloud, "Evictions");
        if (t === undefined)
            return idk("no Evictions metric returned");
        const evidence = { evictions_total: Math.round(t), max_in_one_hour_bucket: Math.round(peak(cloud, "Evictions") ?? 0), min_cache_hit_rate_pct: pct(peak(cloud, "CacheHitRate", "min")), history_days: cloud.history_days };
        return t > 0
            ? { status: "firing", severity: "warn", confidence: "history_window", summary: `${Math.round(t)} keys evicted over ${days(cloud)} days`, evidence, caveat: "expected for an LRU cache, a bug for a queue or primary store; compare with hit rate" }
            : okH(`no evictions over ${days(cloud)} days`, evidence);
    }),
    R("CLOUD-CPU", "CPU peak over the history window", "sourced", [SRC.promAlerts], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const cpu = cpuPeak(cloud);
        if (!cpu)
            return idk("no CPU metric returned");
        const avg = cpu.kind === "engine" ? peak(cloud, "EngineCPUUtilization", "avg") : peak(cloud, "CPUUtilization", "avg");
        const evidence = { [cpu.kind === "engine" ? "peak_engine_cpu_pct" : "peak_host_cpu_pct"]: pct(cpu.value), avg_pct: pct(avg), peak_host_cpu_pct: pct(peak(cloud, "CPUUtilization")), history_days: cloud.history_days, provider: cloud.provider };
        const caveat = cpu.kind === "engine"
            ? "this is the Redis thread's load; hourly maxima can hide sub-minute spikes"
            : "the provider reports host CPU utilization across all vCPUs, not the single Redis thread, so a saturated engine thread can hide behind a lower number; hourly maxima can hide sub-minute spikes";
        if (cpu.value >= c.t.cpu_high_pct)
            return { status: "firing", severity: "high", confidence: "history_window", summary: `${cpu.kind} CPU reached ${pct(cpu.value, 0)}% over ${days(cloud)} days`, evidence, caveat };
        if (cpu.value >= c.t.cpu_warn_pct)
            return { status: "firing", severity: "warn", confidence: "history_window", summary: `${cpu.kind} CPU reached ${pct(cpu.value, 0)}% over ${days(cloud)} days`, evidence, caveat };
        // The host-vs-engine limitation matters most when the number looks reassuring, so it travels with the ok verdict too.
        return { ...okH(`${cpu.kind} CPU peaked at ${pct(cpu.value, 0)}% over ${days(cloud)} days`, evidence), ...(cpu.kind === "host" ? { caveat } : {}) };
    }),
    R("CLOUD-REPL-LAG", "Replication lag over the history window", "heuristic", [SRC.datadog], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const lags = cloud.nodes.map((n) => n.metrics.ReplicationLag?.max).filter((x) => x !== undefined);
        if (!lags.length)
            return cloud.replicas_per_shard === 0 ? okH("no replicas") : idk("no ReplicationLag returned");
        const p = Math.max(...lags);
        return p > c.t.replication_lag_s
            ? { status: "firing", severity: "warn", confidence: "history_window", summary: `replication lag reached ${pct(p, 2)} s`, evidence: { max_lag_s: pct(p, 3) }, caveat: "No vendor publishes a threshold; this limit is cache-audit's default and configurable. Unit read as seconds" }
            : okH(`replication lag peaked at ${pct(p, 3)} s`, { max_lag_s: pct(p, 3) });
    }),
    R("CLOUD-CONN", "Connections against the documented limit", "sourced", [SRC.promAlerts], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const rejected = total(cloud, "RejectedConnections");
        if (rejected !== undefined && rejected > 0) {
            return {
                status: "firing",
                severity: "high",
                confidence: "history_window",
                summary: `${Math.round(rejected)} connections were rejected over ${days(cloud)} days: the connection limit was reached`,
                evidence: { rejected_connections: Math.round(rejected), peak_connections: peak(cloud, "CurrConnections") === undefined ? undefined : Math.round(peak(cloud, "CurrConnections")), limit: cloud.max_clients },
                caveat: "clients that are refused retry, which adds load. A client built per request is the usual cause",
            };
        }
        const p = peak(cloud, "CurrConnections");
        if (p === undefined)
            return idk("no connection metric returned");
        if (!cloud.max_clients)
            return idk("this node type's connection limit is not in cache-audit's verified table", { evidence: { peak_connections: Math.round(p) } });
        const used = (p / cloud.max_clients) * 100;
        const evidence = { peak_connections: Math.round(p), limit: cloud.max_clients, peak_pct: pct(used), history_days: cloud.history_days };
        return used > c.t.conn_near_max_pct
            ? { status: "firing", severity: "high", confidence: "history_window", summary: `${Math.round(p)} connections peaked at ${pct(used, 0)}% of the ${cloud.max_clients} limit`, evidence, caveat: "TLS connections cost more CPU" }
            : okH(`connections peaked at ${pct(used, 0)}% of the limit`, evidence);
    }),
    R("CLOUD-THROUGHPUT", "Throughput over the history window", "sourced", [SRC.providerMetrics], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const peakOps = sumRate(cloud, "OpsPerSec", "max");
        const avgOps = sumRate(cloud, "OpsPerSec", "avg");
        if (peakOps === undefined) {
            return idk("no throughput metric was returned: the metrics source did not publish one, or it could not be read");
        }
        const cpu = cpuPeak(cloud);
        const ceiling = cpu?.kind === "engine" && cpu.value >= 20 ? peakOps / (cpu.value / 100) : undefined;
        const mb = (b) => (b === undefined ? undefined : pct(b / 1e6, 2));
        const evidence = {
            peak_ops_per_sec: Math.round(peakOps),
            avg_ops_per_sec: avgOps === undefined ? undefined : Math.round(avgOps),
            burst_ratio: avgOps ? pct(peakOps / avgOps, 1) : undefined,
            read_ops_per_sec_avg: sumRate(cloud, "ReadOpsPerSec", "avg") === undefined ? undefined : Math.round(sumRate(cloud, "ReadOpsPerSec", "avg")),
            write_ops_per_sec_avg: sumRate(cloud, "WriteOpsPerSec", "avg") === undefined ? undefined : Math.round(sumRate(cloud, "WriteOpsPerSec", "avg")),
            net_in_peak_mb_per_sec: mb(sumRate(cloud, "NetInBytesPerSec", "max")),
            net_out_peak_mb_per_sec: mb(sumRate(cloud, "NetOutBytesPerSec", "max")),
            peak_engine_cpu_pct: cpu?.kind === "engine" ? pct(cpu.value) : undefined,
            implied_ops_ceiling_if_cpu_bound: ceiling === undefined ? undefined : Math.round(ceiling),
            history_days: cloud.history_days,
        };
        const shown = Math.round(peakOps).toLocaleString("en-US");
        const caveat = [
            loadNodes(cloud).length > 1 ? "summed across shards: the busiest minute is an upper bound because shards need not peak together" : undefined,
            ceiling !== undefined ? "the ceiling estimate assumes throughput scales linearly with engine CPU and that CPU is the only limit; it is a rough pointer for a load test, not a measurement" : undefined,
        ].filter(Boolean).join(". ");
        return {
            status: "ok",
            confidence: "history_window",
            summary: `peak ${shown} ops/s${avgOps === undefined ? "" : ` (average ${Math.round(avgOps).toLocaleString("en-US")})`} over ${days(cloud)} days${ceiling === undefined ? "" : `; at ${pct(cpu.value, 0)}% engine CPU that implies about ${Math.round(ceiling).toLocaleString("en-US")} ops/s if CPU is the limit`}`,
            evidence,
            caveat: caveat || undefined,
        };
    }),
    R("CLOUD-LATENCY", "Server-side latency over the history window", "heuristic", [SRC.latencyDocs], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const read = peak(cloud, "ReadLatencyUs", "max");
        const write = peak(cloud, "WriteLatencyUs", "max");
        const overall = peak(cloud, "LatencyUs", "max");
        const engine = peak(cloud, "CmdUsPerCall", "max");
        const request = [read, write, overall].filter((x) => x !== undefined);
        if (request.length === 0 && engine === undefined) {
            return idk(`no latency metric was returned: the metrics source did not publish one, or it could not be read. Connect with --live to measure per-command latency from the server`);
        }
        const worstRequest = request.length ? Math.max(...request) : undefined;
        const worst = worstRequest ?? engine;
        const objectiveUs = c.t.slo_ms !== undefined ? c.t.slo_ms * 1000 : c.t.slow_on_command_usec;
        const evidence = {
            read_latency_peak_us: read === undefined ? undefined : Math.round(read),
            read_latency_avg_us: peak(cloud, "ReadLatencyUs", "avg") === undefined ? undefined : Math.round(peak(cloud, "ReadLatencyUs", "avg")),
            write_latency_peak_us: write === undefined ? undefined : Math.round(write),
            write_latency_avg_us: peak(cloud, "WriteLatencyUs", "avg") === undefined ? undefined : Math.round(peak(cloud, "WriteLatencyUs", "avg")),
            latency_peak_us: overall === undefined ? undefined : Math.round(overall),
            engine_us_per_call_peak: engine === undefined ? undefined : Math.round(engine),
            engine_us_per_call_avg: peak(cloud, "CmdUsPerCall", "avg") === undefined ? undefined : pct(peak(cloud, "CmdUsPerCall", "avg"), 1),
            objective_us: Math.round(objectiveUs),
            objective_source: c.t.slo_ms !== undefined ? "--slo-ms" : "cache-audit's default (slow_on_command_usec)",
        };
        const kind = worstRequest !== undefined ? "request latency" : "engine time per command";
        const caveat = worstRequest !== undefined
            ? cloud.product === "prometheus-rediscloud"
                ? "this is the p99 of Redis Cloud's proxy latency histogram over 5-minute windows (peak = the worst window), for the whole database; it is time at the proxy, not what a client sees (network adds to it)"
                : "this is time inside the cache as the provider measures it, averaged per minute, not what a client sees (network and queueing add to it); a busy minute's average hides its slowest requests. It is not a p99"
            : "this is CPU time per command (total microseconds divided by total calls), not latency seen by clients; no provider-published request latency exists for this product";
        return worst > objectiveUs
            ? { status: "firing", severity: c.t.slo_ms !== undefined ? "high" : "warn", confidence: "history_window", summary: `${kind} peaked at ${pct(worst / 1000, 2)} ms against ${c.t.slo_ms !== undefined ? `your ${c.t.slo_ms} ms objective` : `a ${pct(objectiveUs / 1000, 1)} ms default`} over ${days(cloud)} days`, evidence, caveat }
            : { ...okH(`${kind} peaked at ${pct(worst / 1000, 2)} ms over ${days(cloud)} days${c.t.slo_ms === undefined ? " (no objective given: --slo-ms sets yours)" : ""}`, evidence), caveat };
    }),
    R("CLOUD-SKEW", "Uneven load across shards (provider history)", "heuristic", [SRC.antiPatterns], (c) => {
        if (!hasHistory(c))
            return idk(NEED);
        const cloud = c.snapshot.cloud;
        const nodes = loadNodes(cloud);
        if (nodes.length < 2)
            return okH("the provider reported one node or an aggregate, so shards cannot be compared");
        const cpuMetric = nodes.some((n) => n.metrics.EngineCPUUtilization) ? "EngineCPUUtilization" : "CPUUtilization";
        const stat = (metric) => {
            const v = nodes.map((n) => n.metrics[metric]?.max);
            const xs = v.filter((x) => x !== undefined);
            if (xs.length < 2)
                return undefined;
            const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
            return mean > 0 ? { ratio: Math.max(...xs) / mean, mean, max: Math.max(...xs), hottest: nodes[v.indexOf(Math.max(...xs))].id } : undefined;
        };
        const cpu = stat(cpuMetric);
        const mem = stat("DatabaseMemoryUsageCountedForEvictPercentage") ?? stat("DatabaseMemoryUsagePercentage");
        const evidence = { shards: nodes.length, cpu_peak_max_over_mean: pct(cpu?.ratio, 2), memory_peak_max_over_mean: pct(mem?.ratio, 2), hottest_by_cpu: cpu?.hottest, cpu_metric: cpuMetric, history_days: cloud.history_days };
        const cpuSkew = !!cpu && cpu.mean >= 10 && cpu.ratio > c.t.cluster_skew_ratio;
        const memSkew = !!mem && mem.mean >= 10 && mem.ratio > c.t.cluster_skew_ratio;
        if (cpuSkew || memSkew) {
            const what = cpuSkew && !memSkew ? "traffic is uneven while data is spread evenly: a hot key or hot slot" : memSkew && !cpuSkew ? "data is uneven while traffic is even: uneven slot assignment or very large keys" : "both traffic and data are uneven";
            return { status: "firing", severity: "warn", confidence: "history_window", summary: `${cpuSkew ? cpu.hottest : mem.hottest} peaked at ${pct(cpuSkew ? cpu.max : mem.max, 0)}% against a mean of ${pct(cpuSkew ? cpu.mean : mem.mean, 0)}% across ${nodes.length} shards: ${what}`, evidence, caveat: "the hottest shard sets the cluster's headroom, not the average. Provider metrics cannot name a hot key: review the code for candidates" };
        }
        return okH("peak load is spread evenly across shards", evidence);
    }),
];

/** Aggregate per-period datapoints: peak of the maxima, mean of the averages, total of the sums, floor of the minima. */
export function aggregate(series) {
    const out = { points: 0 };
    for (const { stat, values } of series) {
        if (!values.length)
            continue;
        out.points = Math.max(out.points, values.length);
        if (stat === "Maximum")
            out.max = Math.max(...values);
        else if (stat === "Minimum")
            out.min = Math.min(...values);
        else if (stat === "Average")
            out.avg = values.reduce((a, b) => a + b, 0) / values.length;
        else if (stat === "Sum")
            out.sum = values.reduce((a, b) => a + b, 0);
    }
    return out;
}
