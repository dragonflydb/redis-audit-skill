import { RULES } from "./catalog.mjs";
import { CLOUD_RULES } from "./cloud.mjs";
import { derive } from "./derive.mjs";
import { mapInfo } from "./map-allowlist.mjs";
import { parseInfo } from "./parse-info.mjs";
import { dragonflyFit } from "./dragonfly-signals.mjs";
import { headroomRule } from "./headroom.mjs";
import { INSTANCE_RULES } from "./instance-rules.mjs";
import { DEFAULT_THRESHOLDS } from "./thresholds.mjs";
import { classifyWorkload } from "./workload.mjs";
/** Rules that compare two reads. With one read they must say so instead of reporting "nothing happened". */
const NEEDS_TWO_READS = new Set([
    "MEM-EVICTING", "MEM-OOM-WRITES", "CPU-MAIN", "CONN-CHURN", "LAT-COMMANDS", "LAT-SLOWLOG",
    "EXPIRE-BACKLOG", "CROSSSLOT", "LUA-RISK", "LAT-FORK", "CACHE-HIT-RATE", "THROUGHPUT", "LAT-MEAN",
]);
/** Findings about the key mix or hit rate can reflect a fresh start rather than steady state. */
const YOUNG_SENSITIVE = new Set(["TTL-COVERAGE", "CACHE-HIT-RATE", "MEM-FRAG"]);
export const ALL_RULES = [...RULES, ...INSTANCE_RULES, headroomRule, ...CLOUD_RULES];
/** Rules that can answer from provider history alone, without INFO. */
const CLOUD_AWARE = new Set(["OVERSIZED", "HEADROOM"]);
function emptyNode() {
    const s = mapInfo(parseInfo(""));
    return { id: "node-0", t0: s, t1: s, derived: derive(s, s, 0), extras: { t0: {}, t1: {} }, probes: [] };
}
/** Deterministic: the same snapshot and thresholds always produce the same findings. Skills only explain them. */
export function evaluate(snapshot, overrides = {}) {
    const t = { ...DEFAULT_THRESHOLDS, ...overrides };
    const noInfo = snapshot.nodes.length === 0; // cloud-only: no INFO was read
    const nodes = noInfo ? [emptyNode()] : snapshot.nodes;
    const multi = nodes.length > 1;
    const rules = ALL_RULES.filter((r) => (r.scope !== "cloud" || !!snapshot.cloud) && (!r.providers || (!!snapshot.cloud && r.providers.includes(snapshot.cloud.provider))) && (!r.applies || (!!snapshot.cloud && r.applies(snapshot.cloud))));
    const workloads = nodes.map((n) => classifyWorkload(n));
    const workload = workloads[0];
    const run = (rule, i) => {
        const node = nodes[i];
        let outcome;
        try {
            outcome =
                noInfo && rule.scope !== "cloud" && !CLOUD_AWARE.has(rule.id)
                    ? {
                        status: "insufficient_data",
                        confidence: "snapshot_only",
                        summary: "no INFO was read (cloud mode only): add --url/--profile or --from-file to include server-level detail",
                    }
                    : node.derived.counters_reset && NEEDS_TWO_READS.has(rule.id)
                        ? {
                            status: "insufficient_data",
                            confidence: "snapshot_only",
                            summary: "the server restarted, failed over or had its stats reset during the sample, so no rate is valid; run `redis-audit doctor` again",
                        }
                        : node.derived.single_sample && NEEDS_TWO_READS.has(rule.id)
                            ? {
                                status: "insufficient_data",
                                confidence: "snapshot_only",
                                summary: "needs two reads of the server; this snapshot has only one (collect with the offline script or `redis-audit doctor`)",
                            }
                            : rule.evaluate({ snapshot, node, workload: workloads[i], t });
        }
        catch {
            outcome = {
                status: "insufficient_data",
                confidence: "snapshot_only",
                summary: "this rule could not run on the data collected",
            };
        }
        const up = node.t1.uptime_s;
        if (!noInfo && outcome.status === "firing" && YOUNG_SENSITIVE.has(rule.id) && up !== undefined && up < t.young_instance_s) {
            outcome = { ...outcome, caveat: `${outcome.caveat ? `${outcome.caveat}. ` : ""}This instance has been up only ${Math.round(up)}s: the key mix and hit rate may reflect a fresh start or warm-up, not steady state. Re-run later before acting` };
        }
        return { rule: rule.id, ...(multi && rule.scope !== "cluster" && rule.scope !== "cloud" ? { node: node.id } : {}), basis: rule.basis, sources: rule.sources, ...outcome };
    };
    const findings = [];
    for (const rule of rules) {
        if (rule.scope === "cluster" || rule.scope === "cloud") {
            findings.push(run(rule, 0));
            continue;
        }
        const per = nodes.map((_, i) => run(rule, i));
        if (!multi) {
            findings.push(per[0]);
            continue;
        }
        // One finding per rule: every firing node is reported; otherwise a single ok / insufficient_data line.
        const firing = per.filter((f) => f.status === "firing");
        if (rule.id === "HEADROOM") {
            const rank = (f) => Number(f.evidence?.[`${f.evidence?.breaks_first}_fits_x`] === ">50" ? 99 : f.evidence?.[`${f.evidence?.breaks_first}_fits_x`] ?? 99);
            findings.push([...per].sort((a, b) => rank(a) - rank(b))[0]);
        }
        else if (firing.length)
            findings.push(...firing);
        else if (per.some((f) => f.status === "insufficient_data"))
            findings.push({ ...per.find((f) => f.status === "insufficient_data"), node: undefined });
        else
            findings.push({ ...per[0], node: undefined, summary: `${per[0].summary} (${nodes[0].id} shown; ${per[0].status === "ok" ? "ok" : "same status"} on all ${nodes.length} nodes)` });
    }
    const fit = dragonflyFit({ snapshot, nodes, findings, t });
    if (fit)
        findings.push(fit);
    const counts = {
        firing: findings.filter((f) => f.status === "firing").length,
        ok: findings.filter((f) => f.status === "ok").length,
        insufficient_data: findings.filter((f) => f.status === "insufficient_data").length,
        total: rules.length + (fit ? 1 : 0),
    };
    return { workload, findings, counts };
}
const SEV = { high: 0, warn: 1, info: 2 };
/** Firing findings first, most severe first. */
export function sortFindings(findings) {
    const rank = (f) => (f.status === "firing" ? SEV[f.severity ?? "info"] : f.status === "insufficient_data" ? 4 : 5);
    return [...findings].sort((a, b) => rank(a) - rank(b));
}
