import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { ACCESS, accessView } from "./doctor-access.mjs";
import { dirname, resolve } from "node:path";
import { AxiError, compact } from "./axi.mjs";
import { collectLive, CollectError } from "./live.mjs";
import { collectCluster } from "./cluster.mjs";
import { discoverMaster, parseSentinels } from "./sentinel.mjs";
import { collectOffline, COLLECT_SCRIPT } from "./offline.mjs";
import { COMMAND_PLAN } from "./allowlist.mjs";
import { CredentialError, resolveTarget } from "./credentials.mjs";
import { buildClusterSnapshot, buildCloudSnapshot, buildSnapshot, cloudHint } from "./build.mjs";
import { collectPrometheus } from "./cloud-prometheus.mjs";
import { normalizeEndpoint } from "./redis-cloud-prom.mjs";
import { distinctive, genericLeaks, portHit, redactCheck } from "./redact-check.mjs";
import { flagHelp, parseFlags, wantsHelp } from "./flags.mjs";
import { aclFor } from "./doctor-access.mjs";
import { ALL_RULES, evaluate, sortFindings } from "./engine.mjs";
import { DEFAULT_THRESHOLDS } from "./thresholds.mjs";
import { SCHEMA } from "./schema.mjs";
export const DOCTOR_FLAGS = {
    cloud: { type: "string", desc: "prometheus: read 14 days of metrics from a Prometheus/Mimir that scrapes the cache (redis_exporter, Dragonfly or Redis Cloud Pro's endpoint), with your own credentials; no Redis password needed" },
    "prometheus-url": { type: "string", desc: "with --cloud prometheus: base URL of the query API (Prometheus, Mimir, Thanos, VictoriaMetrics, Grafana Cloud), without credentials; PROMETHEUS_URL is used when it is not given" },
    "prometheus-selector": { type: "string", desc: "label matchers that pick the one cache, e.g. job=\"redis-orders\" (required when several caches report to the same Prometheus)" },
    "prometheus-token-file": { type: "string", desc: "file holding a bearer token for the query API (or set REDIS_AUDIT_PROMETHEUS_TOKEN)" },
    "prometheus-basic-file": { type: "string", desc: "file holding user:password for HTTP basic auth to the query API" },
    "redis-cloud-prometheus": { type: "string", desc: "Redis Cloud Pro: the subscription's Prometheus endpoint (e.g. 10.0.0.12:8070, no password), read for shard CPU, which INFO does not give. Only reachable from the peered network. A profile saved with `redis-audit login` can carry it" },
    "prometheus-tenant": { type: "string", desc: "tenant id sent as X-Scope-OrgID (multi-tenant Mimir and Cortex)" },
    days: { type: "number", desc: "days of provider metrics to read (default 14, 1-60)" },
    live: { type: "boolean", desc: "with --cloud: also read the server itself (uses REDIS_URL or the other connection flags)" },
    "from-file": { type: "string", desc: "parse output of `redis-audit doctor script` (or a bare INFO ALL dump) instead of connecting; no network access" },
    url: { type: "string", desc: "redis:// or rediss:// URL without a password (passwords on the command line are refused; use --profile, --password-file or REDIS_URL)" },
    profile: { type: "string", desc: "named section in ~/.config/redis-audit/credentials (must be chmod 600)" },
    "password-file": { type: "string", desc: "file containing only the password" },
    "url-file": { type: "string", desc: "file containing only the URL" },
    "password-command": { type: "string", desc: "command that prints the password (e.g. a secrets manager)" },
    "env-file": { type: "string", desc: ".env file to read the URL from (never printed)" },
    "env-key": { type: "string", desc: "variable name in the env file (default REDIS_URL)" },
    user: { type: "string", desc: "ACL username" },
    "tls-ca": { type: "string", desc: "CA certificate file" },
    "tls-cert": { type: "string", desc: "client certificate (mTLS)" },
    "tls-key": { type: "string", desc: "client key (mTLS)" },
    "tls-servername": { type: "string", desc: "SNI/verification name; use when connecting through a port-forward" },
    "tls-insecure": { type: "boolean", desc: "skip certificate verification (recorded in the snapshot)" },
    sentinel: { type: "string", desc: "Sentinel addresses host:port,host:port; redis-audit asks them for the current master (the Redis URL's password is for the data node)" },
    "sentinel-master": { type: "string", desc: "master name as configured in Sentinel (required with --sentinel)" },
    "sentinel-password-file": { type: "string", desc: "file containing the Sentinel password (or set REDIS_AUDIT_SENTINEL_PASSWORD)" },
    "all-nodes": { type: "boolean", desc: "cluster mode: read every primary (found via CLUSTER SHARDS) and compare shards; addresses are never saved" },
    sample: { type: "number", desc: "seconds between the two reads (default 60, 1-300)" },
    timeout: { type: "number", desc: "per-command timeout in seconds (default 10)" },
    cores: { type: "number", desc: "CPU cores on the Redis host (the audit cannot see them): lets the Dragonfly check say whether cores sit idle" },
    "slo-ms": { type: "number", desc: "your p99 latency objective in ms; without it latency is only checked for O(N) commands" },
    thresholds: { type: "string", desc: "JSON file overriding rule thresholds (see `redis-audit doctor rules`)" },
    out: { type: "string", desc: "snapshot path (default ./redis-audit-snapshot-<UTC time>.json)" },
    json: { type: "boolean", desc: "print the snapshot JSON to stdout instead of the summary" },
};
const DOCTOR_HELP = `redis-audit doctor — collect a read-only snapshot of Redis, Valkey, or Dragonfly (self-hosted, managed, or scraped by your team's Prometheus).

Only read commands from a fixed allowlist are ever sent (see \`redis-audit doctor commands\`).
Key names, values, hosts, passwords and client names are never written to the snapshot.

usage:
  redis-audit doctor [flags]                      collect a snapshot
  redis-audit doctor view <file> [--full]         show a saved snapshot
  redis-audit doctor access [--deployment <id>]  what access each deployment needs
  redis-audit doctor --cloud prometheus --prometheus-url <url> --prometheus-selector 'job="redis"'   history from your Prometheus/Mimir (self-hosted, DevOps-managed, Redis Cloud Pro)
  redis-audit doctor --from-file <file>           parse a file made on a host that can reach the datastore (no network from redis-audit)
  redis-audit doctor script                       print the read-only shell script that makes that file
  redis-audit doctor commands                     list every command doctor can send
  redis-audit doctor rules                        list the checks, their thresholds and sources
  redis-audit doctor acl --provider <self|dragonfly|redis-cloud> [--version x.y]

flags:
${flagHelp(DOCTOR_FLAGS)}

examples:
  REDIS_URL=rediss://cache.example.com:6379 redis-audit doctor
  redis-audit doctor --profile audit --sample 120
  redis-audit doctor acl --provider redis-cloud`;
const round = (n, p = 2) => (n === undefined ? undefined : Math.round(n * 10 ** p) / 10 ** p);
const PRIVACY_LINE = "kept: memory, ops, hit rate, evictions, cpu, clients, replication, keyspace counts, command stats. removed: host, port, password, user, ip addresses, run id, file paths, key names, values, client names";
/** One row per rule and severity: on a cluster the same finding repeats once per node, so say how many nodes and show the first. */
export function groupByRule(firing) {
    const rows = [];
    for (const x of firing) {
        const row = rows.find((r) => r.rule === x.rule && r.severity === x.severity);
        if (row) row.nodes += 1;
        else rows.push({ rule: x.rule, severity: x.severity, confidence: x.confidence, summary: x.summary, nodes: 1, first: x.node });
    }
    return rows.map((r) => ({
        rule: r.rule,
        severity: r.severity,
        confidence: r.confidence,
        summary: r.nodes > 1 ? `${r.summary} (${r.nodes} nodes; ${r.first ?? "first node"} shown)` : r.summary,
    }));
}
function findingsSummary(snap) {
    const f = snap.findings;
    const firing = sortFindings(f).filter((x) => x.status === "firing");
    const ok = f.filter((x) => x.status === "ok").length;
    const idk = f.filter((x) => x.status === "insufficient_data");
    const rows = groupByRule(firing);
    const out = {
        count: `${rows.length} firing${rows.length === firing.length ? "" : ` (${firing.length} counting each node)`}, ${ok} ok, ${idk.length} insufficient data, of ${f.length} checks`,
    };
    out.firing =
        firing.length === 0
            ? "0 checks firing in this sample"
            : rows;
    if (idk.length)
        out.needs_more_data = idk.map((x) => x.rule);
    const caveats = [...new Set(firing.filter((x) => x.caveat?.includes("has been up only")).map((x) => x.rule))];
    if (caveats.length)
        out.young_instance = `${caveats.join(", ")}: this instance was started recently, so treat these as unconfirmed until a later run`;
    return out;
}
function cloudBlock(snap) {
    const c = snap.cloud;
    if (!c)
        return undefined;
    const pk = (m, stat = "max") => {
        const xs = c.nodes.filter((n) => n.role !== "replica").map((n) => n.metrics[m]?.[stat]).filter((x) => x !== undefined);
        return xs.length ? Math.max(...xs) : undefined;
    };
    return {
        node_type: c.node_type,
        layout: `${c.shards} shard(s), ${c.replicas_per_shard ?? "?"} replica(s) each, cluster mode ${c.cluster_mode ?? "?"}`,
        policy: c.parameters.maxmemory_policy ?? "not read",
        history_days: c.history_days,
        peaks: {
            memory_pct: round(pk("DatabaseMemoryUsageCountedForEvictPercentage") ?? pk("DatabaseMemoryUsagePercentage"), 1),
            engine_cpu_pct: round(pk("EngineCPUUtilization"), 1),
            connections: round(pk("CurrConnections"), 0),
            evictions_total: round(c.nodes.reduce((a, n) => a + (n.role === "replica" ? 0 : (n.metrics.Evictions?.sum ?? 0)), 0), 0),
        },
        notes: c.notes.length ? c.notes : undefined,
    };
}
export function summarize(snap, file) {
    if (snap.nodes.length === 0) {
        const fnd = findingsSummary(snap);
        return {
            snapshot: file,
            target: `${snap.meta.provider_hint} ${snap.meta.engine} ${snap.meta.version ?? "?"}`,
            cloud: cloudBlock(snap),
            ...fnd,
            unavailable: snap.unavailable,
            privacy: PRIVACY_LINE,
        };
    }
    const n = snap.nodes[0];
    const d = n.derived;
    // A cluster's headline must describe the cluster, not whichever node happened to be listed first: totals for traffic,
    // and the hottest node for anything that saturates per node (memory, CPU).
    const nodes = snap.nodes;
    const multi = nodes.length > 1;
    const sum = (f) => nodes.reduce((t, x) => t + (f(x) ?? 0), 0);
    const hottest = (f) => nodes.reduce((best, x) => (f(x) !== undefined && (best.v === undefined || f(x) > best.v) ? { v: f(x), id: x.id } : best), {});
    const memHot = hottest((x) => x.derived.used_pct_of_max);
    const cpuHot = hottest((x) => x.derived.cpu_main_pct);
    const allHot = hottest((x) => x.derived.cpu_all_threads_pct);
    const reads = sum((x) => x.derived.reads_per_sec);
    const hits = sum((x) => (x.derived.reads_per_sec ?? 0) * (x.derived.hit_rate_window ?? 0));
    const rejected = sum((x) => x.derived.rejected_per_sec);
    return {
        snapshot: file,
        target: `${snap.meta.engine} ${snap.meta.version ?? "?"}, ${multi ? `${nodes.length} primaries` : `role ${n.role ?? "?"}`}, provider ${snap.meta.provider_hint}`,
        window_s: snap.meta.sample_s,
        memory: multi
            ? {
                used_mb_total: round(sum((x) => x.t1.memory.used_memory) / 1048576, 1),
                fullest_node: memHot.id ? `${memHot.id} at ${round(memHot.v, 1)}% of its maxmemory` : "maxmemory not set",
                policy: n.t1.memory.maxmemory_policy,
            }
            : {
                used_mb: round((n.t1.memory.used_memory ?? 0) / 1048576, 1),
                maxmemory_mb: n.t1.memory.maxmemory ? round(n.t1.memory.maxmemory / 1048576, 1) : n.t1.memory.maxmemory === 0 ? "unlimited" : "not reported by this server",
                used_pct_of_max: round(d.used_pct_of_max, 1),
                policy: n.t1.memory.maxmemory_policy,
            },
        ops_per_sec: round(multi ? sum((x) => x.derived.ops_per_sec) : d.ops_per_sec, 1),
        rejected_calls_per_sec: rejected > 0 ? round(rejected, 1) : undefined,
        hit_rate_window: round(multi ? (reads > 0 ? hits / reads : undefined) : d.hit_rate_window, 3),
        hit_rate_lifetime: multi ? undefined : round(d.hit_rate_lifetime, 3),
        uptime_s: multi ? undefined : n.t1.uptime_s,
        evictions_per_sec: round(multi ? sum((x) => x.derived.evictions_per_sec) : d.evictions_per_sec, 2),
        cpu_main_pct: multi ? (cpuHot.id ? `${round(cpuHot.v, 1)} (hottest: ${cpuHot.id})` : undefined) : round(d.cpu_main_pct, 1),
        cpu_all_threads_pct: multi
            ? allHot.id ? `${round(allHot.v, 1)} (hottest: ${allHot.id})` : undefined
            : d.cpu_all_threads_pct !== undefined ? `${round(d.cpu_all_threads_pct, 1)} (${round(d.cpu_cores_used, 1)} of ${d.cpu_threads} cores busy)` : undefined,
        clients: multi ? `${sum((x) => x.t1.clients.connected_clients)} across ${nodes.length} nodes` : `${n.t1.clients.connected_clients ?? "?"} of ${n.t1.clients.maxclients ?? "?"}`,
        replication: multi ? `${sum((x) => x.t1.replication.connected_slaves)} replicas across ${nodes.length} primaries` : `${n.t1.role ?? "?"}, ${n.t1.replication.connected_slaves ?? 0} replicas`,
        workload: snap.meta.workload ? `${snap.meta.workload.class}${snap.meta.workload.evidence.length ? ` (${snap.meta.workload.evidence[0]})` : ""}` : undefined,
        ...(snap.nodes.length > 1
            ? {
                nodes: snap.nodes.map((x) => ({
                    id: x.id,
                    slots: x.slots,
                    used_pct_of_max: round(x.derived.used_pct_of_max, 1),
                    ops_per_sec: round(x.derived.ops_per_sec, 0),
                    cpu_main_pct: round(x.derived.cpu_main_pct, 0),
                    cpu_all_threads_pct: round(x.derived.cpu_all_threads_pct, 0),
                })),
            }
            : {}),
        ...(snap.cloud ? { cloud: cloudBlock(snap) } : {}),
        ...findingsSummary(snap),
        unavailable: snap.unavailable.length ? snap.unavailable : "none",
        warnings: snap.meta.warnings.length ? snap.meta.warnings : undefined,
        privacy: PRIVACY_LINE,
    };
}
function toAxi(e) {
    if (e instanceof CredentialError) {
        const usage = e.code === "NO_TARGET" || e.code === "BAD_URL" || e.code === "SECRET_IN_ARGV";
        throw new AxiError(e.message, usage ? "VALIDATION_ERROR" : e.code, e.help);
    }
    if (e instanceof CollectError)
        throw new AxiError(e.message, e.code, e.help);
    if (e instanceof AxiError)
        throw e;
    throw new AxiError("unexpected failure while collecting", "UNKNOWN");
}
export async function doctorCommand(args) {
    return doctorInner(args);
}
/** Every doctor subcommand declares its own flags, arguments and help, so all of them reject bad input the same way. */
const SUBS = {
    view: {
        summary: "show a saved snapshot (the same summary `redis-audit doctor` prints; --full for every field)",
        usage: "redis-audit doctor view <file> [--full]",
        flags: { full: { type: "boolean", desc: "print every field of the snapshot" } },
        positionals: 1,
        examples: ["redis-audit doctor view redis-audit-snapshot-20261109T085742Z.json", "redis-audit doctor view redis-audit-snapshot-20261109T085742Z.json --full"],
        run: (f, p) => viewSnapshot(p[0], !!f.full),
    },
    rules: {
        summary: "every check, whether its threshold is sourced or heuristic, and the default thresholds",
        usage: "redis-audit doctor rules [--full]",
        flags: { full: { type: "boolean", desc: "also print each check's sources" } },
        examples: ["redis-audit doctor rules", "redis-audit doctor rules --full"],
        run: (f) => rulesView(!!f.full),
    },
    commands: {
        summary: "every command doctor can send to a server (all read-only), and what it never sends",
        usage: "redis-audit doctor commands",
        flags: {},
        examples: ["redis-audit doctor commands"],
        run: () => commandsView(),
    },
    access: {
        summary: "what access redis-audit needs for each way a cache is run, what it never needs, and how far each path was tested",
        usage: "redis-audit doctor access [--deployment <id>]",
        flags: { deployment: { type: "string", desc: `one of: ${Object.keys(ACCESS).join(", ")}` } },
        examples: ["redis-audit doctor access", "redis-audit doctor access --deployment redis-cloud", "redis-audit doctor access --deployment sre-managed"],
        run: (f) => accessView(f.deployment),
    },
    acl: {
        summary: "the minimal read-only user for an audit (no key access, no CONFIG)",
        usage: "redis-audit doctor acl --provider <self|dragonfly|redis-cloud> [--version x.y]",
        flags: {
            provider: { type: "string", desc: "self | dragonfly | redis-cloud (required)" },
            version: { type: "string", desc: "server version, e.g. 7.2 (default 7)" },
        },
        examples: ["redis-audit doctor acl --provider self", "redis-audit doctor acl --provider redis-cloud"],
        run: (f) => aclView(f),
    },
    script: {
        summary: "print a read-only shell script that collects what `redis-audit doctor --from-file` parses, for hosts redis-audit cannot reach",
        usage: "redis-audit doctor script > collect.sh",
        flags: {},
        examples: ["redis-audit doctor script > collect.sh && sh collect.sh > bundle.txt && redis-audit doctor --from-file bundle.txt"],
        run: () => {
            process.stdout.write(COLLECT_SCRIPT);
            return {};
        },
    },
};
const subHelp = (name, s) => `redis-audit doctor ${name} — ${s.summary}\n\nusage:\n  ${s.usage}\n\nflags:\n${flagHelp(s.flags)}\n\nexamples:\n${s.examples.map((e) => `  ${e}`).join("\n")}\n`;
async function doctorInner(args) {
    const sub = args[0];
    if (sub && !sub.startsWith("-")) {
        const s = SUBS[sub];
        if (!s) {
            throw new AxiError(`unknown doctor subcommand: ${sub}`, "VALIDATION_ERROR", [
                `subcommands: ${Object.keys(SUBS).join(", ")} (or none, to collect a snapshot). Run \`redis-audit doctor --help\``,
            ]);
        }
        if (wantsHelp(args)) {
            process.stdout.write(subHelp(sub, s));
            return {};
        }
        const { flags, positionals } = parseFlags(`doctor ${sub}`, args.slice(1), s.flags, s.positionals ?? 0);
        return s.run(flags, positionals);
    }
    if (wantsHelp(args)) {
        process.stdout.write(DOCTOR_HELP);
        return {};
    }
    const { flags } = parseFlags("doctor", args, DOCTOR_FLAGS);
    const sampleS = flags.sample ?? 60;
    if (sampleS < 1 || sampleS > 300) {
        throw new AxiError("--sample must be between 1 and 300 seconds", "VALIDATION_ERROR", ["redis-audit doctor --sample 60"]);
    }
    try {
        let collection;
        let cluster;
        let host = "";
        let port;
        let password;
        let username;
        const warnings = [];
        const fromFile = flags["from-file"];
        let sentinelSecret;
        let cloudData;
        let cloudIds = [];
        let promSecrets = [];
        const cloudFlag = flags.cloud;
        if (cloudFlag !== undefined && cloudFlag !== "prometheus") {
            throw new AxiError(`--cloud ${cloudFlag} is not supported`, "VALIDATION_ERROR", ["supported: --cloud prometheus"]);
        }
        const days = flags.days ?? 14;
        if (days < 1 || days > 60)
            throw new AxiError("--days must be between 1 and 60", "VALIDATION_ERROR", ["redis-audit doctor --cloud prometheus ... --days 14"]);
        const timeoutS = flags.timeout ?? 10;
        if (timeoutS < 1 || timeoutS > 120)
            throw new AxiError("--timeout must be between 1 and 120 seconds", "VALIDATION_ERROR", ["redis-audit doctor --timeout 10"]);
        // With --cloud, the server itself is read only when a connection is named explicitly (or --live).
        const liveFlagNames = ["url", "profile", "password-file", "url-file", "password-command", "env-file", "sentinel", "all-nodes", "live"];
        const wantsLive = !cloudFlag || !!fromFile || liveFlagNames.some((k) => flags[k] !== undefined);
        if (cloudFlag === "prometheus") {
            const url = flags["prometheus-url"] ?? process.env.PROMETHEUS_URL;
            if (!url)
                throw new AxiError("--cloud prometheus needs --prometheus-url (or PROMETHEUS_URL in the environment)", "VALIDATION_ERROR", ["redis-audit doctor --cloud prometheus --prometheus-url https://prometheus.internal:9090 --prometheus-selector 'job=\"redis\"'"]);
            const got = await collectPrometheus({
                url,
                selector: flags["prometheus-selector"],
                tokenFile: flags["prometheus-token-file"],
                basicFile: flags["prometheus-basic-file"],
                tenant: flags["prometheus-tenant"],
                days,
                log: (l) => process.stderr.write(`${l}\n`),
            });
            cloudData = got.data;
            cloudIds = got.identifiers;
        }
        if (!wantsLive) {
            // cloud only: no server connection
        }
        else if (fromFile) {
            let text;
            try {
                text = readFileSync(fromFile, "utf8");
            }
            catch {
                throw new AxiError("could not read that file", "BAD_FILE", ["check the path: redis-audit doctor --from-file <file>"]);
            }
            collection = collectOffline(text);
        }
        else {
            const target = resolveTarget({
                url: flags.url,
                user: flags.user,
                profile: flags.profile,
                passwordFile: flags["password-file"],
                urlFile: flags["url-file"],
                passwordCommand: flags["password-command"],
                envFile: flags["env-file"],
                envKey: flags["env-key"],
            });
            if (flags.user && !target.password) {
                throw new AxiError("--user needs a password to authenticate with", "VALIDATION_ERROR", [
                    "redis-audit login <name> (saves the user and password), then redis-audit doctor --profile <name>",
                    "or add --password-file <path> or --password-command <cmd>",
                ]);
            }
            ({ host, port, password, username } = target);
            // A login that also holds a Prometheus: read its 14 days of history too, so history and the live server are judged together.
            // Best effort: a history that cannot be read never stops the live audit.
            if (!cloudFlag && target.promQuery) {
                const q = target.promQuery;
                try {
                    const got = await collectPrometheus({
                        url: q.url,
                        selector: flags["prometheus-selector"] ?? q.selector,
                        basic: q.basic,
                        token: q.token,
                        tenant: flags["prometheus-tenant"] ?? q.tenant,
                        days,
                        log: (l) => process.stderr.write(`${l}\n`),
                    });
                    cloudData = got.data;
                    cloudIds = got.identifiers;
                }
                catch (e) {
                    // the detail (which jobs exist, what was refused) goes to stderr for the person; the snapshot only learns that it failed
                    process.stderr.write(`prometheus history not read: ${e.message}${e.help?.length ? ` (${e.help.join("; ")})` : ""}\n`);
                    warnings.push("prometheus_history_unavailable");
                }
                promSecrets = [q.basic ? q.basic.slice(q.basic.indexOf(":") + 1) : undefined, q.token].filter(Boolean);
            }
            const shardCpuEndpoint = flags["redis-cloud-prometheus"] ?? target.prometheus;
            const liveOpts = {
                target,
                sampleS,
                timeoutMs: timeoutS * 1000,
                tlsCa: flags["tls-ca"],
                tlsCert: flags["tls-cert"],
                tlsKey: flags["tls-key"],
                tlsServername: flags["tls-servername"],
                tlsInsecure: flags["tls-insecure"],
                shardCpuUrl: shardCpuEndpoint ? normalizeEndpoint(shardCpuEndpoint) : undefined,
                log: (l) => process.stderr.write(`${l}\n`),
            };
            if (flags.sentinel) {
                if (!flags["sentinel-master"]) {
                    throw new AxiError("--sentinel-master is required with --sentinel", "VALIDATION_ERROR", ["redis-audit doctor --sentinel h1:26379,h2:26379 --sentinel-master <name>"]);
                }
                const pwFile = flags["sentinel-password-file"];
                let sentinelPw = process.env.REDIS_AUDIT_SENTINEL_PASSWORD;
                if (pwFile) {
                    try {
                        sentinelPw = readFileSync(pwFile, "utf8").trim();
                    }
                    catch {
                        throw new AxiError("could not read the Sentinel password file", "CREDENTIAL_FILE");
                    }
                }
                const addr = await discoverMaster(parseSentinels(flags.sentinel), flags["sentinel-master"], liveOpts, sentinelPw);
                liveOpts.target = { ...target, host: addr.host, port: addr.port };
                host = addr.host;
                port = addr.port;
                sentinelSecret = sentinelPw;
            }
            if (flags["all-nodes"])
                cluster = await collectCluster(liveOpts);
            else
                collection = await collectLive(liveOpts);
        }
        const ctx = { host, warnings, tlsInsecure: flags["tls-insecure"] };
        const snap = cluster ? buildClusterSnapshot(cluster, ctx) : collection ? buildSnapshot(collection, ctx) : buildCloudSnapshot(cloudData);
        if (cloudData && snap.nodes.length > 0) {
            snap.cloud = cloudData;
            snap.meta.modes = [...snap.meta.modes, `cloud-${cloudData.provider}`];
            snap.meta.provider_hint = cloudHint(cloudData);
        }
        if (fromFile) {
            snap.meta.modes = ["offline"];
            snap.meta.provider_hint = "offline-file";
            if (collection && collection.window_s <= 0)
                snap.meta.warnings.push("single_sample_no_rates");
        }
        if (snap.nodes.some((n) => n.derived.counters_reset))
            snap.meta.warnings.push("counters_reset_during_sample");
        const overrides = loadThresholds(flags.thresholds, flags["slo-ms"], flags.cores);
        const ev = evaluate(snap, overrides);
        snap.findings = ev.findings;
        snap.meta.workload = ev.workload;
        if (Object.keys(overrides).length)
            snap.meta.threshold_overrides = overrides;
        const text = JSON.stringify(snap, null, 2);
        // Self-check before anything is written: nothing the caller knows to be secret may appear.
        // Secrets are always checked. Names (hosts, users, ids) are checked only when distinctive: a host called "redis" or a user
        // called "default" is also ordinary snapshot vocabulary ("engine": "redis"), and the snapshot never reads these values anyway.
        const check = redactCheck(text, [
            { label: "password", value: password },
            { label: "username", value: username && distinctive(username) ? username : undefined },
            { label: "host", value: distinctive(host) ? host : undefined },
            { label: "sentinel-password", value: sentinelSecret },
            ...promSecrets.map((v, i) => ({ label: `prometheus-secret-${i}`, value: v })),
            ...cloudIds.filter(distinctive).map((v, i) => ({ label: `cloud-id-${i}`, value: v })),
            ...(cluster?.hosts ?? []).filter(distinctive).map((h, i) => ({ label: `node-host-${i}`, value: h })),
        ]);
        const leaks = genericLeaks(text);
        if (!check.ok || leaks.length > 0 || portHit(text, port)) {
            throw new AxiError("snapshot failed its privacy check and was not written", "PRIVACY_CHECK_FAILED", [
                "this is a bug in redis-audit; nothing was saved. Report it without sharing the data",
            ]);
        }
        if (flags.json) {
            process.stdout.write(`${text}\n`);
            return {};
        }
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        const defaultName = `redis-audit-snapshot-${stamp}.json`;
        let file = resolve(flags.out ?? defaultName);
        // --out may name a directory (an agent often passes one): put the default file name inside it.
        try {
            if (statSync(file).isDirectory())
                file = resolve(file, defaultName);
        }
        catch {
            /* does not exist yet: it is a file path */
        }
        // A regular file is written beside the target and renamed, so a failure never leaves a half-written file or removes one that
        // was already there. A device or pipe (--out /dev/null to see only the summary) is written to directly.
        const tmp = `${file}.${process.pid}.tmp`;
        try {
            mkdirSync(dirname(file), { recursive: true });
            const existing = statSync(file, { throwIfNoEntry: false });
            if (existing && !existing.isFile()) {
                writeFileSync(file, `${text}\n`);
            }
            else {
                writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
                renameSync(tmp, file);
            }
        }
        catch {
            rmSync(tmp, { force: true });
            throw new AxiError("could not write the snapshot file", "WRITE_FAILED", ["pass --out <path> to a writable location"]);
        }
        return compact({
            ...summarize(snap, file),
            help: [
                `Run \`redis-audit doctor view ${file} --full\` to see every field`,
                "Run `redis-audit instructions --ref snapshot-report` for how an agent should explain these findings",
            ],
        });
    }
    catch (e) {
        return toAxi(e);
    }
}
function loadThresholds(path, sloMs, cores) {
    const out = {};
    if (path) {
        let raw;
        try {
            raw = JSON.parse(readFileSync(path, "utf8"));
        }
        catch {
            throw new AxiError("could not read the thresholds file as JSON", "VALIDATION_ERROR", ["see `redis-audit doctor rules` for threshold names"]);
        }
        const known = new Set([...Object.keys(DEFAULT_THRESHOLDS), "slo_ms", "cores"]);
        for (const [k, v] of Object.entries(raw)) {
            if (!known.has(k)) {
                throw new AxiError(`unknown threshold ${k}`, "VALIDATION_ERROR", [`valid thresholds: ${[...known].join(", ")}`]);
            }
            if (typeof v !== "number" || !Number.isFinite(v)) {
                throw new AxiError(`threshold ${k} must be a number`, "VALIDATION_ERROR");
            }
            out[k] = v;
        }
    }
    if (sloMs !== undefined)
        out.slo_ms = sloMs;
    if (cores !== undefined)
        out.cores = cores;
    return out;
}
function rulesView(full) {
    return {
        rules: ALL_RULES.map((r) => ({ id: r.id, basis: r.basis, title: r.title })),
        count: `${ALL_RULES.length} checks`,
        thresholds: DEFAULT_THRESHOLDS,
        ...(full ? { sources: Object.fromEntries(ALL_RULES.map((r) => [r.id, r.sources])) } : {}),
        help: [
            "basis=sourced means the threshold comes from a vendor doc or a widely used alert rule; heuristic means it is redis-audit's own choice",
            "Override with `redis-audit doctor --thresholds <file.json>` or `--slo-ms <ms>`",
            ...(full ? [] : ["Run `redis-audit doctor rules --full` for each check's sources"]),
        ],
    };
}
function commandsView() {
    return {
        commands: COMMAND_PLAN,
        count: `${COMMAND_PLAN.length} commands, all read-only`,
        never_sent: ["SLOWLOG GET", "CLIENT LIST", "KEYS", "SCAN", "MONITOR", "OBJECT", "MEMORY USAGE", "DEBUG", "FLUSH*", "CONFIG SET", "any write"],
        help: ["Run `redis-audit doctor acl --provider <self|dragonfly|redis-cloud>` for a read-only user that can run exactly these"],
    };
}
const ACL_PROVIDERS = ["self", "dragonfly", "redis-cloud"];
function aclView(f) {
    const provider = f.provider;
    if (!provider || !ACL_PROVIDERS.includes(provider)) {
        throw new AxiError(provider ? `unknown --provider ${provider}` : "--provider is required", "VALIDATION_ERROR", [
            `redis-audit doctor acl --provider <${ACL_PROVIDERS.join("|")}>`,
        ]);
    }
    return { ...aclFor(provider, "redis", f.version) };
}
function viewSnapshot(path, full) {
    if (!path)
        throw new AxiError("a snapshot file is required", "VALIDATION_ERROR", ["redis-audit doctor view <file> [--full]"]);
    let snap;
    try {
        snap = JSON.parse(readFileSync(path, "utf8"));
    }
    catch {
        throw new AxiError("could not read that file as a redis-audit snapshot", "BAD_SNAPSHOT", ["collect one with `redis-audit doctor`"]);
    }
    if (snap.schema !== SCHEMA)
        throw new AxiError(`not a ${SCHEMA} file`, "BAD_SNAPSHOT", ["collect one with `redis-audit doctor`"]);
    if (full)
        return snap;
    return { ...summarize(snap, path), help: [`Run \`redis-audit doctor view ${path} --full\` for every field`] };
}
