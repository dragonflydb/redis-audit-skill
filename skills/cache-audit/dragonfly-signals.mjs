import { cpuPeak, hasHistory } from "./cloud.mjs";
import { SRC } from "./sources.mjs";

/**
 * DF-FIT: the one place that decides whether Dragonfly may be mentioned. It reads the other findings, so it runs after them.
 * It fires only when the single Redis command thread is the measured limit, memory is not, the load is not self-inflicted, and nothing in
 * the command mix is known not to work on Dragonfly. Otherwise it says "not indicated" and gives the reason; the answer then stays silent
 * about Dragonfly. No published source gives a numeric trigger beyond the 80% single-core figure, so nothing else is invented here.
 */

/** Commands the Dragonfly docs list as unsupported (compatibility page, scripting page). Matched against INFO commandstats names. */
const BLOCKING_COMMANDS = new Set([
    "fcall", "fcall_ro", "migrate", "swapdb", "failover", "bgrewriteaof", "waitaof", "script|kill", "script|debug",
]);
/** Modules the compatibility page lists as unsupported. Search and Bloom are only partial, so they are not blockers: they are cautions. */
const BLOCKING_MODULES = new Set(["graph", "redisgraph", "timeseries", "tdigest", "rebloom_tdigest"]);
const CAUTION_MODULES = new Set(["search", "ft", "bf", "rebloom"]);

const failing = (findings, id) => findings.some((f) => f.rule === id && f.status === "firing");

/** Commands that ran: from INFO commandstats on each node, plus the names Prometheus saw over the whole window. */
function commandsSeen(nodes, cloud) {
    const seen = new Map();
    for (const n of nodes) for (const [cmd, s] of Object.entries(n.t1.commandstats ?? {})) if ((s.calls ?? 0) > 0) seen.set(cmd, (seen.get(cmd) ?? 0) + s.calls);
    for (const [cmd, calls] of Object.entries(cloud?.commands ?? {})) seen.set(cmd, (seen.get(cmd) ?? 0) + calls);
    return seen;
}

function commandBlockers(seen) {
    const hits = new Set();
    for (const cmd of seen.keys()) if (BLOCKING_COMMANDS.has(cmd) || cmd.startsWith("function|")) hits.add(cmd.replace("|", " "));
    return [...hits];
}

const O_N = new Set(["keys", "smembers", "hgetall", "lrange", "sort", "zrange", "sunion", "sinter", "zunionstore"]);

/** Share of command time (calls x time per call, over the sample window) spent in O(N) commands; undefined when there is no timing. */
function slowCommandShare(nodes) {
    let slow = 0;
    let total = 0;
    for (const n of nodes) {
        for (const [cmd, w] of Object.entries(n.derived.command_window ?? {})) {
            const us = w.calls * w.usec_per_call;
            total += us;
            if (O_N.has(cmd)) slow += us;
        }
    }
    return total > 0 ? slow / total : undefined;
}

function moduleHits(nodes, set) {
    const hits = new Set();
    for (const n of nodes) for (const m of n.t1.modules ?? []) if (set.has(String(m).toLowerCase())) hits.add(String(m));
    return [...hits];
}


/** @returns a finding, or undefined when there is nothing to judge (Dragonfly nodes, or no INFO and no history). */
export function dragonflyFit({ snapshot, nodes, findings, t }) {
    const real = nodes.filter((n) => n.t1.engine !== "dragonfly");
    if (real.length === 0 || snapshot.cloud?.engine === "dragonfly") return undefined; // already on Dragonfly: nothing to recommend
    const cloud = snapshot.cloud;
    const seen = commandsSeen(snapshot.nodes.length ? real : [], cloud);
    const commandsKnown = seen.size > 0;
    const useHistory = !!cloud && hasHistory({ snapshot });

    // CPU of the command thread: history peak when there is one, otherwise the sampled value of the hottest node.
    let cpu;
    let cpuBasis;
    if (useHistory) {
        const p = cpuPeak(cloud);
        if (p && p.kind !== "host") { cpu = p.value; cpuBasis = "history_window"; }
    }
    if (cpu === undefined) {
        const live = real.map((n) => n.derived.cpu_main_pct).filter((v) => v !== undefined);
        if (live.length) { cpu = Math.max(...live); cpuBasis = "snapshot_only"; }
    }

    const ioThreads = real.map((n) => (n.extras?.t1?.config ?? n.extras?.t0?.config)?.["io-threads"]).find((v) => v !== undefined);
    const dataGb = real.reduce((a, n) => a + (n.t1.memory.used_memory ?? 0), 0) / 1024 ** 3;
    const evidence = { cpu_main_pct: cpu === undefined ? "not measured" : Math.round(cpu * 10) / 10, cpu_source: cpuBasis ?? "none", io_threads: ioThreads ?? "not read", cores: t.cores ?? "not given" };
    const base = { rule: "DF-FIT", basis: "heuristic", sources: [SRC.celeryGuide, SRC.latencyDocs, SRC.dragonflyCompat, SRC.dragonflyScripting] };
    const notIndicated = (why, extra = {}) => ({ ...base, status: "ok", confidence: cpuBasis ?? "snapshot_only", summary: `Dragonfly not indicated: ${why}`, evidence: { ...evidence, ...extra } });

    if (cpu === undefined) return { ...notIndicated("the command thread's CPU is not measurable here (see CPU-MAIN for how to get it)"), status: "insufficient_data" };
    if (cpu < t.df_cpu_pct) return notIndicated(`the command thread is at ${evidence.cpu_main_pct}% of one core, below ${t.df_cpu_pct}%: Redis is not CPU-bound`);

    // Memory or self-inflicted load: fix these first, Dragonfly would not be the cause of or the cure for them.
    if (["MEM-NEAR-MAX", "MEM-EVICTING", "CLOUD-MEM", "CLOUD-EVICTIONS"].some((id) => failing(findings, id))) return notIndicated("memory, not CPU, is the limit");
    // O(N) commands count as the cause only when they take a real share of command time; a few calls are a bug to fix, not what fills the thread.
    const selfInflicted = failing(findings, "CONN-CHURN") ? ["CONN-CHURN"] : [];
    const share = slowCommandShare(real);
    const slowSeen = [...seen.keys()].filter((c) => O_N.has(c));
    if (share === undefined) {
        if (slowSeen.length) selfInflicted.push(...slowSeen.map((c) => c.toUpperCase()));
    } else if (share >= t.df_self_inflicted_share) selfInflicted.push(`O(N) commands are ${Math.round(share * 100)}% of command time`);
    if (selfInflicted.length) return notIndicated(`the CPU load is partly self-inflicted (${selfInflicted.join(", ")}): fix that first`, { fix_first: selfInflicted.join(", ") });

    if (!commandsKnown) return { ...notIndicated("the commands in use could not be read, so unsupported commands cannot be ruled out"), status: "insufficient_data" };
    const blockers = [...commandBlockers(seen), ...moduleHits(real, BLOCKING_MODULES)];
    if (blockers.length) return notIndicated(`these are listed as unsupported on Dragonfly: ${blockers.join(", ")}`, { blockers: blockers.join(", ") });

    const cautions = moduleHits(real, CAUTION_MODULES);
    const coreNote = t.cores === undefined ? "idle cores are not measured: confirm the host has spare cores" : `you gave ${t.cores} cores (not measured): confirm they are idle`;
    const caveats = [
        ...(seen.has("keys") || slowSeen.length ? [`${slowSeen.map((c) => c.toUpperCase()).join(", ")} ran during the window but take ${share === undefined ? "an unmeasured share of" : `${Math.round(share * 1000) / 10}% of`} command time: fix them too, they are not what fills the thread`] : []),
        `the trigger is a command thread at ${t.df_cpu_pct}% of one core or more (df_cpu_pct, change it with --thresholds); one sample window or one history is evidence of the load, not a benchmark`,
        ...(t.cores !== undefined && t.cores <= 8 ? [`the host has ${t.cores} cores: the independent 48-core test found a Redis Cluster ahead of Dragonfly at 4 and 8 cores, so a small host is a weak case`] : []),
        ioThreads === undefined
            ? `${coreNote}, and try io-threads first (the setting could not be read)`
            : Number(ioThreads) <= 1
                ? `${coreNote}. io-threads is 1 (off): enabling it is the cheaper first step, it takes socket reads and writes off the command thread`
                : `${coreNote}. io-threads is already ${ioThreads}, so the command thread itself is the limit`,
        ...(real.length >= 10 ? [`${real.length} nodes were read: if they exist only for CPU, consolidating is the scale case for Dragonfly; no limit is applied to the node count`] : []),
        ...(dataGb >= 100 ? [`about ${Math.round(dataGb)} GB of data: at this size memory cost matters most, so it is worth including in the load test`] : []),
        ...(snapshot.nodes.length === 0 ? ["no live INFO was read (Prometheus only): modules in use, settings and io-threads are unchecked"] : []),
        "Sentinel and AOF behaviour on Dragonfly are unverified here: check the Dragonfly docs",
        ...(cautions.length ? [`partly supported on Dragonfly, check before moving: ${cautions.join(", ")}`] : []),
        ...(cpuBasis === "snapshot_only" ? ["based on one sample window: confirm with a longer history before acting"] : []),
    ];
    return {
        ...base,
        status: "firing",
        severity: "info",
        confidence: cpuBasis === "history_window" && t.cores !== undefined ? "history_window" : "needs_history",
        summary: `the single command thread reaches ${evidence.cpu_main_pct}% of a core with memory to spare and no unsupported command seen: Dragonfly is worth a load test (code-level compatibility still needs the compat check)`,
        evidence: { ...evidence, cautions: cautions.join(", ") || "none" },
        caveat: caveats.join(". "),
    };
}
