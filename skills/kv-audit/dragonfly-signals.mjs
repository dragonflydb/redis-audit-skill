import { hasHistory } from "./cloud.mjs";
import { AUDIT_OWN_COMMANDS } from "./derive.mjs";
import { BROKER_KEYS } from "./instance-rules.mjs";
import { SRC } from "./sources.mjs";

/**
 * DF-FIT: decides whether to recommend a Dragonfly evaluation, after checking the other findings.
 * Requires scoped command-thread CPU, measured memory headroom and application commands from the same collection path.
 * This is a hypothesis for a staging test, not proof of the bottleneck or application compatibility.
 */

/** Known blockers from https://www.dragonflydb.io/docs/command-reference/compatibility, checked 2026-11-13.
 * This list is not a complete compatibility check; command options and deployment requirements need separate review. */
const COMPATIBILITY_REFERENCE = "Dragonfly v2.1.0 / Redis 8.6.4, checked 2026-11-13";
const BLOCKING_COMMANDS = new Set([
    "fcall", "fcall_ro", "migrate", "swapdb", "failover", "bgrewriteaof", "waitaof", "script|kill", "script|debug",
    "lcs", "object|encoding", "object|freq", "object|idletime", "object|refcount",
    "client|getredir", "client|no-evict", "client|no-touch", "client|reply", "client|unblock",
    "bf.insert", "bf.card", "bf.debug", "cf.loadchunk", "cf.scandump",
    "command|docs", "command|getkeys", "command|getkeysandflags", "command|list", "lolwut", "pfdebug", "pfselftest",
    "memory|doctor", "memory|purge", "module|load", "module|loadex", "module|unload",
]);
/** Modules the compatibility page lists as unsupported. Search and Bloom are only partial, so they are not blockers: they are cautions. */
const BLOCKING_MODULES = new Set(["graph", "redisgraph", "timeseries", "tdigest", "rebloom_tdigest"]);
const CAUTION_MODULES = new Set(["search", "ft", "bf", "rebloom"]);

const failing = (findings, id) => findings.some((f) => f.rule === id && f.status === "firing");
const nonNegative = (v) => Number.isFinite(v) && v >= 0;
const applicationCommand = (cmd) => !AUDIT_OWN_COMMANDS.has(cmd.toLowerCase().split("|")[0]);
const hasCommandBaseline = (n) => Object.keys(n.t0.commandstats ?? {}).length > 0;
const byCpu = (nodes, value) => nodes.filter((n) => nonNegative(value(n)) && value(n) <= 100).sort((a, b) => value(b) - value(a));
const CLOUD_THREAD_METRIC = "namedprocess_namegroup_thread_cpu_seconds_total";
const QUEUE_PROBES = new Set(Object.values(BROKER_KEYS).map(([cmd]) => cmd.toLowerCase()));
const round1 = (v) => Math.round(v * 10) / 10;

/** Lowercase names of the commands with a positive call count. */
const called = (counts) => [...new Set(Object.entries(counts ?? {}).filter(([, calls]) => Number.isFinite(calls) && calls > 0).map(([cmd]) => cmd.toLowerCase()))];

/** Commands a live node ran during its sample window; undefined without a commandstats baseline, whose deltas would be lifetime counts. */
function sampledCommands(n) {
    if (!hasCommandBaseline(n)) return undefined;
    // The audit's queue-size probes ran inside the window, and failed or timed-out ones may have executed too: count only calls beyond them.
    const probes = (n.probes ?? []).filter((p) => ["ok", "error", "timeout"].includes(p.status)).map((p) => p.command.split(" ")[0].toLowerCase());
    const own = (cmd) => (QUEUE_PROBES.has(cmd) ? probes.filter((p) => p === cmd).length : 0);
    return called(Object.fromEntries(Object.entries(n.derived.command_window ?? {}).map(([cmd, w]) => [cmd, w.calls - own(cmd.toLowerCase())])));
}

function commandBlockers(names) {
    return [...new Set(names)].filter((cmd) => BLOCKING_COMMANDS.has(cmd) || /^(function\||graph\.|ts\.|tdigest\.)/.test(cmd)).map((cmd) => cmd.replace("|", " "));
}

const O_N = new Set(["keys", "smembers", "hgetall", "lrange", "sort", "zrange", "sunion", "sinter", "zunionstore"]);

/** Share of command time (calls x time per call, over the sample window) spent in O(N) commands; undefined when there is no timing. */
function slowCommandShare(n) {
    let slow = 0;
    let total = 0;
    for (const [cmd, w] of Object.entries(n.derived.command_window ?? {})) {
        if (!applicationCommand(cmd)) continue;
        const us = w.calls * w.usec_per_call;
        if (!nonNegative(us)) return undefined;
        total += us;
        if (O_N.has(cmd.toLowerCase())) slow += us;
    }
    return total > 0 ? slow / total : undefined;
}

function moduleHits(nodes, set) {
    const hits = new Set();
    for (const n of nodes) for (const m of n.t1.modules ?? []) if (set.has(String(m).toLowerCase())) hits.add(String(m));
    return [...hits];
}

/** The busiest primary in the provider's history whose main-thread CPU is scoped to that node, with that history's commands and memory. */
function fromHistory(snapshot) {
    const cloud = snapshot.cloud;
    if (cloud?.engine !== "redis" || !hasHistory({ snapshot })) return undefined;
    const primaries = cloud.nodes.filter((n) => n.role === "primary");
    const cpu = (n) => n.metrics.EngineCPUUtilization;
    const usable = byCpu(primaries.filter((n) => cpu(n)?.source === "main_thread" && cpu(n).scope === "node"), (n) => cpu(n).max);
    const node = usable[0];
    if (!node) return undefined;
    return {
        node, pct: cpu(node).max, basis: "history_window", complete: usable.length === primaries.length,
        // History cannot distinguish our queue-size probes from identical application calls.
        commands: node.commands && called(node.commands).filter((cmd) => !QUEUE_PROBES.has(cmd)),
        memory: primaries.map((n) => ({
            node: n.id,
            used_pct: n.metrics.DatabaseMemoryUsageCountedForEvictPercentage?.max ?? n.metrics.DatabaseMemoryUsagePercentage?.max,
            evictions: n.metrics.Evictions?.sum,
        })),
        memoryBasis: "history ratios against each node's configured maxmemory",
        evidence: {
            engine: cloud.engine, engine_version: cloud.engine_version, cpu_main_pct: round1(cpu(node).max),
            cpu_source: cloud.product, cpu_metric: "EngineCPUUtilization", cpu_scope: "node", cpu_node: node.id,
            history_requested_days: cloud.requested_days, history_cpu_points: cpu(node).points, command_source: "command history on the CPU node",
        },
    };
}

/** The busiest live Redis node whose sample window has main-thread CPU for that node (or for its database on Redis Cloud), with its commands and every node's memory. */
function fromLive(real) {
    const usable = byCpu(real.filter((n) => {
        const d = n.derived;
        return n.t1.engine === "redis" && d.window_s > 0 && !d.counters_reset && !d.single_sample &&
            (d.cpu_source === "main_thread" || (d.cpu_source === "redis_cloud_prometheus" && d.cpu_scope === "database" && d.cpu_metric === CLOUD_THREAD_METRIC));
    }), (n) => n.derived.cpu_main_pct);
    const node = usable[0];
    if (!node) return undefined;
    const d = node.derived;
    return {
        node, pct: d.cpu_main_pct, basis: "snapshot_only", complete: usable.length === real.length,
        commands: sampledCommands(node),
        memory: real.map((n) => {
            const m = n.t1.memory;
            const used_pct = nonNegative(m.used_memory) && Number.isFinite(m.maxmemory) && m.maxmemory > 0 ? m.used_memory / m.maxmemory * 100 : undefined;
            return { node: n.id, used_pct, limit_bytes: m.maxmemory, evictions: n.derived.evictions_per_sec };
        }),
        memoryBasis: "maxmemory",
        ioThreads: (node.extras?.t1?.config ?? node.extras?.t0?.config)?.["io-threads"],
        evidence: {
            engine: node.t1.engine, engine_version: node.t1.version, cpu_main_pct: round1(d.cpu_main_pct),
            cpu_source: d.cpu_source, cpu_metric: d.cpu_metric ?? "used_cpu_*_main_thread", cpu_scope: d.cpu_scope ?? "node", cpu_node: node.id,
            window_s: d.window_s, command_source: "sampled command deltas on the CPU node",
        },
    };
}

/** @returns a finding, or undefined when the audited engine is already Dragonfly. */
export function dragonflyFit({ snapshot, findings, t }) {
    const real = snapshot.nodes.filter((n) => n.t1.engine !== "dragonfly");
    const cloud = snapshot.cloud;
    if ((snapshot.nodes.length && real.length === 0) || cloud?.engine === "dragonfly") return undefined;
    // CPU, the CPU node's commands and memory all come from the provider history or all from the live sample, so one never fills the other's gaps.
    const m = fromHistory(snapshot) ?? fromLive(real);
    const historical = m?.basis === "history_window";
    // Eligibility needs the CPU node's workload; commands from other nodes still count as compatibility blockers.
    const applicationCommands = (m?.commands ?? []).filter(applicationCommand);
    const evidence = {
        ...(m?.evidence ?? { engine: snapshot.meta.engine, cpu_main_pct: "not measured", cpu_source: "none" }),
        application_commands: applicationCommands.length,
        compatibility_reference: COMPATIBILITY_REFERENCE,
        io_threads: m?.ioThreads ?? "not read", cores: t.cores ?? "not given",
    };
    const base = { rule: "DF-FIT", basis: "heuristic", sources: [SRC.celeryGuide, SRC.latencyDocs, SRC.dragonflyCompat, SRC.dragonflyScripting] };
    const notIndicated = (why, extra = {}) => ({ ...base, status: "ok", confidence: m?.basis ?? "snapshot_only", summary: `Dragonfly not indicated: ${why}`, evidence: { ...evidence, ...extra } });
    const memoryPressure = () => notIndicated("memory pressure is present: resolve it before evaluating CPU scaling");
    const insufficient = (why) => ({ ...notIndicated(why), status: "insufficient_data" });

    if (snapshot.meta.warnings?.includes("some_primaries_unreachable")) return insufficient("some primaries were unreachable, so this audit cannot establish memory headroom or command coverage for the whole target");
    if (!historical && real.some((n) => n.t1.cluster_enabled || n.t1.mode === "cluster") && !snapshot.meta.modes?.includes("all-nodes"))
        return insufficient("cluster mode: add --all-nodes to measure memory headroom and command coverage across every primary before evaluating Dragonfly");
    if (!m) return insufficient("the command thread's CPU needs a known engine and measurements scoped to this node or database; process CPU, subscription-wide totals and database averages cannot establish it");
    if (m.pct < t.df_cpu_pct) {
        if (!m.complete) return insufficient("main-thread CPU is missing or unusable on some audited primaries, so low CPU on the measured nodes cannot rule out a bottleneck");
        return notIndicated(`the command thread is at ${evidence.cpu_main_pct}% of one core, below ${t.df_cpu_pct}%: Redis is not CPU-bound`);
    }
    if (!m.commands) return insufficient(historical
        ? "application command history is missing for the primary whose CPU was measured; aggregate command counts cannot establish its workload"
        : "the initial INFO read has no commandstats baseline, so application command activity cannot be measured");

    // Resolve observed memory pressure before recommending a CPU-scaling experiment.
    if (["MEM-NEAR-MAX", "MEM-EVICTING", "MEM-OOM-WRITES", "CLOUD-MEM", "CLOUD-EVICTIONS"].some((id) => failing(findings, id))) return memoryPressure();
    if (!historical && real.some((n) => n.derived.memory_scope === "database"))
        return insufficient("memory is only available as database totals; per-primary usage and limits are needed to establish memory headroom");
    // Missing memory or eviction data is not headroom.
    if (!m.memory.length || m.memory.some((r) => !nonNegative(r.used_pct) || !nonNegative(r.evictions)))
        return insufficient("memory headroom and evictions must be measured against a configured limit on every audited node");
    const fullest = m.memory.reduce((a, b) => a.used_pct >= b.used_pct ? a : b);
    Object.assign(evidence, {
        memory_node: fullest.node, memory_used_pct: round1(fullest.used_pct),
        memory_limit_bytes: fullest.limit_bytes, memory_limit_basis: m.memoryBasis, memory_source: m.basis,
    });
    if (m.memory.some((r) => r.used_pct > t.mem_near_max_pct || r.evictions > 0))
        return memoryPressure();
    // O(N) commands count as the cause only when they take a real share of command time; a few calls are a bug to fix, not what fills the thread.
    const selfInflicted = failing(findings, "CONN-CHURN") ? ["CONN-CHURN"] : [];
    if (real.some((n) => (n.t1.errorstats.BUSY ?? 0) > (n.t0.errorstats.BUSY ?? 0))) selfInflicted.push("LUA-RISK");
    const share = historical ? undefined : slowCommandShare(m.node);
    const slowSeen = m.commands.filter((c) => O_N.has(c));
    if (share === undefined) {
        if (slowSeen.length) selfInflicted.push(...slowSeen.map((c) => c.toUpperCase()));
    } else if (share >= t.df_self_inflicted_share) selfInflicted.push(`O(N) commands are ${Math.round(share * 100)}% of command time`);
    if (selfInflicted.length) return notIndicated(`the CPU load is partly self-inflicted (${selfInflicted.join(", ")}): fix that first`, { fix_first: selfInflicted.join(", ") });

    // Commands seen on any node, sampled live or in history, can block a move.
    const everyCommand = [...real.flatMap((n) => sampledCommands(n) ?? []), ...[cloud?.commands, ...(cloud?.nodes ?? []).map((n) => n.commands)].flatMap((c) => called(c))];
    const blockers = [...commandBlockers(everyCommand), ...moduleHits(real, BLOCKING_MODULES)];
    if (blockers.length) return notIndicated(`these are listed as unsupported on Dragonfly: ${blockers.join(", ")}`, { blockers: blockers.join(", ") });
    if (!applicationCommands.length)
        return insufficient("application commands could not be distinguished from audit probes in the CPU measurement's sample or history");

    const cautions = moduleHits(real, CAUTION_MODULES);
    const dataGb = real.reduce((a, n) => a + (n.t1.memory.used_memory ?? 0), 0) / 1024 ** 3;
    const coreNote = t.cores === undefined ? "idle cores are not measured: confirm the host has spare cores" : `you gave ${t.cores} cores (not measured): confirm they are idle`;
    const caveats = [
        ...(slowSeen.length ? [`${slowSeen.map((c) => c.toUpperCase()).join(", ")} ran during the window but take ${share === undefined ? "an unmeasured share of" : `${Math.round(share * 1000) / 10}% of`} command time: fix them too, they are not what fills the thread`] : []),
        `the trigger is a command thread at ${t.df_cpu_pct}% of one core or more (df_cpu_pct, change it with --thresholds); one sample window or one history is evidence of the load, not a benchmark`,
        ...(t.cores !== undefined && t.cores <= 8 ? [`the host has ${t.cores} cores: the independent 48-core test found a Redis Cluster ahead of Dragonfly at 4 and 8 cores, so a small host is a weak case`] : []),
        m.ioThreads === undefined
            ? `${coreNote}, and try io-threads first (the setting could not be read)`
            : Number(m.ioThreads) <= 1
                ? `${coreNote}. io-threads is 1 (off): enabling it is the cheaper first step, it takes socket reads and writes off the command thread`
                : `${coreNote}. io-threads is already ${m.ioThreads}: verify they are active and review the workload before attributing the bottleneck to command execution`,
        ...(real.length >= 10 ? [`${real.length} nodes were read: if they exist only for CPU, consolidating is the scale case for Dragonfly; no limit is applied to the node count`] : []),
        ...(dataGb >= 100 ? [`about ${Math.round(dataGb)} GB of data: at this size memory cost matters most, so it is worth including in the load test`] : []),
        ...(snapshot.nodes.length === 0 ? ["no live INFO was read (Prometheus only): modules in use, settings and io-threads are unchecked"] : []),
        ...(cautions.length ? [`partly supported on Dragonfly, check before moving: ${cautions.join(", ")}`] : []),
        historical
            ? "limited to returned history samples; continuous coverage and whether CPU and memory peaks coincide have not been verified"
            : "based on one sample window: confirm with a longer history before acting",
        "no blockers observed in these commands is not full compatibility: review command options, scripts, modules and deployment requirements against the target Dragonfly version, then benchmark in staging",
    ];
    return {
        ...base,
        status: "firing",
        severity: "info",
        confidence: "needs_history",
        summary: `the measured command thread reaches ${evidence.cpu_main_pct}% of a core with memory headroom and no blockers observed in the sampled commands: Dragonfly is worth a load test (code-level compatibility still needs the compat check)`,
        evidence: { ...evidence, cautions: cautions.join(", ") || "none" },
        caveat: caveats.join(". "),
    };
}
