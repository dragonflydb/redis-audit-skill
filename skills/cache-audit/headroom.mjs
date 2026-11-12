import { cpuLimitPct } from "./derive.mjs";
import { SRC } from "./sources.mjs";
import { cpuPeak, hasHistory, peak, sumRate, total } from "./cloud.mjs";
const r1 = (n) => Math.round(n * 10) / 10;
export const headroomRule = {
    id: "HEADROOM",
    title: "What breaks first if traffic grows",
    basis: "sourced",
    sources: [SRC.promAlerts, SRC.adminDocs],
    evaluate(c) {
        const cloud = c.snapshot.cloud;
        const useCloud = !!cloud && hasHistory(c);
        const hasNode = c.snapshot.nodes.length > 0;
        const d = c.node.derived;
        const margins = [];
        let hostCpuOnly = false;
        let cloudLoad;
        const memUsed = Math.max(d.used_pct_of_max ?? 0, d.evictable_pct_of_max ?? 0);
        const evicting = (d.evictions_per_sec ?? 0) > 0 || (c.node.t1.stats.current_eviction_exceeded_time ?? 0) > 0;
        if (useCloud) {
            // Peaks over the provider's history, taken from the hottest primary.
            const mem = peak(cloud, "DatabaseMemoryUsageCountedForEvictPercentage") ?? peak(cloud, "DatabaseMemoryUsagePercentage");
            const cpuInfo = cpuPeak(cloud);
            const cpu = cpuInfo?.value;
            hostCpuOnly = cpuInfo?.kind === "host";
            const peakOps = sumRate(cloud, "OpsPerSec", "max");
            if (peakOps !== undefined) {
                const r = sumRate(cloud, "ReadOpsPerSec", "avg");
                const w = sumRate(cloud, "WriteOpsPerSec", "avg");
                cloudLoad = { peakOps, readsPerWrite: r !== undefined && w !== undefined && w > 0 ? Math.max(1, Math.round(r / w)) : undefined };
            }
            const net = Math.max(peak(cloud, "NetworkBaselineUsageInPercentage") ?? 0, peak(cloud, "NetworkBaselineUsageOutPercentage") ?? 0);
            const ev = (total(cloud, "Evictions") ?? 0) > 0;
            if (mem !== undefined)
                margins.push({ resource: "memory", used_pct: ev ? 100 : mem, fits_x: ev ? 1 : 100 / Math.max(mem, 0.1) });
            if (cpu !== undefined)
                margins.push({ resource: "cpu", used_pct: cpu, fits_x: 100 / Math.max(cpu, 0.1) });
            if (net > 0)
                margins.push({ resource: "network", used_pct: net, fits_x: 100 / Math.max(net, 0.1) });
        }
        else {
            if (d.used_pct_of_max !== undefined) {
                margins.push({ resource: "memory", used_pct: evicting ? 100 : memUsed, fits_x: evicting ? 1 : 100 / Math.max(memUsed, 0.1) });
            }
            const cpuPct = cpuLimitPct(d);
            if (cpuPct !== undefined) {
                margins.push({ resource: "cpu", used_pct: cpuPct, fits_x: 100 / Math.max(cpuPct, 0.1) });
            }
        }
        const cl = c.node.t1.clients;
        if (hasNode && cl.connected_clients !== undefined && cl.maxclients) {
            const u = (cl.connected_clients / cl.maxclients) * 100;
            margins.push({ resource: "connections", used_pct: u, fits_x: 100 / Math.max(u, 0.1) });
        }
        if (margins.length === 0) {
            return { status: "insufficient_data", confidence: "snapshot_only", summary: "no memory, CPU or connection figures to compare" };
        }
        margins.sort((a, b) => a.fits_x - b.fits_x);
        const first = margins[0];
        const evidence = {
            breaks_first: first.resource,
            ...Object.fromEntries(margins.map((m) => [`${m.resource}_used_pct`, r1(m.used_pct)])),
            ...Object.fromEntries(margins.map((m) => [`${m.resource}_fits_x`, m.fits_x > 50 ? ">50" : r1(m.fits_x)])),
            network: margins.some((m) => m.resource === "network")
                ? useCloud && cloud.network_basis ? `from provider bandwidth metrics, relative to ${cloud.network_basis}` : "from the provider's NetworkBaselineUsage metrics (peak)"
                : useCloud ? `not measured for this provider/product (${cloud.provider}): compare observed bandwidth with the documented limit yourself` : "not measured (network limits are not read for this deployment: compare observed bandwidth with your plan's limit yourself)",
            evidence_source: useCloud ? `provider metrics, ${cloud.history_days} days, hottest primary` : `one ${d.window_s}s sample window`,
        };
        const memNote = first.resource === "memory"
            ? evicting
                ? (c.node.t1.memory.maxmemory_policy ?? "").toLowerCase() === "noeviction"
                    ? "memory is at its limit and, under noeviction, writes are being refused"
                    : "memory is already at its limit and evicting"
                : `memory grows with data, not traffic; at ${r1(first.used_pct)}% used it fits ${r1(first.fits_x)}x today's data`
            : `${first.resource} fits about ${first.fits_x > 50 ? "50+" : r1(first.fits_x)}x today's load`;
        const tight = first.fits_x < 1.5;
        return {
            status: tight ? "firing" : "ok",
            severity: first.fits_x < 1.1 ? "high" : tight ? "warn" : "info",
            confidence: useCloud ? "history_window" : "snapshot_only",
            summary: `${first.resource} breaks first: ${memNote}`,
            evidence,
            caveat: first.resource === "cpu" && hostCpuOnly
                ? "the provider reports CPU across all vCPUs, not the single Redis command thread, so the real margin is smaller than this when one thread is saturated (a 4 vCPU node with a pegged thread shows about 25%). Treat the multiple as an upper bound"
                : useCloud
                    ? "peaks are hourly maxima of the provider's per-minute metrics, so sub-minute bursts are not visible. Treat the multiples as estimates, not guarantees"
                    : "based on one sample window; network bandwidth, packet-rate limits and burst credits need provider metrics, and a quiet window understates peak load. Treat the multiples as estimates, not guarantees",
        };
    },
};
