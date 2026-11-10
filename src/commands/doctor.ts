import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { ACCESS, accessView } from "./doctor-access.js";
import { dirname, resolve } from "node:path";
import { AxiError } from "axi-sdk-js";
import { collectLive, CollectError, type NodeCollection } from "../collect/live.js";
import { collectCluster, type ClusterCollection } from "../collect/cluster.js";
import { discoverMaster, parseSentinels } from "../collect/sentinel.js";
import { iamAuth } from "../redis/iam-aws.js";
import { trackDoctor, type Mode } from "../telemetry.js";
import { collectOffline, COLLECT_SCRIPT } from "../collect/offline.js";
import { COMMAND_PLAN } from "../redis/allowlist.js";
import { CredentialError, resolveTarget } from "../redis/credentials.js";
import { buildClusterSnapshot, buildCloudSnapshot, buildSnapshot, cloudHint, type Snapshot } from "../snapshot/build.js";
import { AWS_READ_POLICY, collectAws } from "../collect/cloud-aws.js";
import type { CloudData } from "../collect/cloud-types.js";
import { collectGcp, GCP_PERMISSIONS, type GcpProduct } from "../collect/cloud-gcp.js";
import { AZURE_PERMISSIONS, collectAzure } from "../collect/cloud-azure.js";
import { collectPrometheus } from "../collect/cloud-prometheus.js";
import { distinctive, genericLeaks, portHit, redactCheck } from "../snapshot/redact-check.js";
import { compact } from "../output/compact.js";
import { flagHelp, parseFlags, wantsHelp, type FlagSpecs } from "../output/flags.js";
import { aclFor, type AclProvider } from "./doctor-acl.js";
import { ALL_RULES, evaluate, sortFindings } from "../rules/engine.js";
import { DEFAULT_THRESHOLDS } from "../rules/thresholds.js";
import type { Thresholds } from "../rules/types.js";

export const DOCTOR_FLAGS: FlagSpecs = {
  "aws-iam": { type: "boolean", desc: "ElastiCache IAM auth: use a short-lived token as the password (needs TLS, --aws-cache-name and --user)" },
  "aws-cache-name": { type: "string", desc: "replication group id or serverless cache name, for --aws-iam (case does not matter)" },
  serverless: { type: "boolean", desc: "with --aws-iam: the cache is ElastiCache Serverless" },
  cloud: { type: "string", desc: "aws | gcp | azure | prometheus: read configuration and 14 days of metrics from the provider (or from a Prometheus/Mimir that scrapes the server) with your own credentials; no Redis password needed" },
  "prometheus-url": { type: "string", desc: "with --cloud prometheus: base URL of the query API (Prometheus, Mimir, Thanos, VictoriaMetrics, Grafana Cloud), without credentials; PROMETHEUS_URL is used when it is not given" },
  "prometheus-selector": { type: "string", desc: "label matchers that pick the one cache, e.g. job=\"redis-orders\" (required when several caches report to the same Prometheus)" },
  "prometheus-token-file": { type: "string", desc: "file holding a bearer token for the query API (or set DFLY_PROMETHEUS_TOKEN)" },
  "prometheus-basic-file": { type: "string", desc: "file holding user:password for HTTP basic auth to the query API" },
  "prometheus-tenant": { type: "string", desc: "tenant id sent as X-Scope-OrgID (multi-tenant Mimir and Cortex)" },
  project: { type: "string", desc: "GCP project id (with --cloud gcp)" },
  location: { type: "string", desc: "GCP region, e.g. us-central1 (with --cloud gcp)" },
  instance: { type: "string", desc: "Memorystore instance or cluster id (with --cloud gcp)" },
  "gcp-product": { type: "string", desc: "redis | redis-cluster | valkey (default: detect)" },
  "azure-resource-id": { type: "string", desc: "ARM id of the cache: /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis|redisEnterprise/<name> (with --cloud azure)" },
  subscription: { type: "string", desc: "Azure subscription id (alternative to --azure-resource-id)" },
  "resource-group": { type: "string", desc: "Azure resource group (alternative to --azure-resource-id)" },
  name: { type: "string", desc: "Azure cache name (alternative to --azure-resource-id)" },
  "azure-product": { type: "string", desc: "redis (Azure Cache for Redis, default) | redisEnterprise (Azure Managed Redis)" },
  "replication-group": { type: "string", desc: "ElastiCache replication group id (with --cloud aws)" },
  "cache-cluster": { type: "string", desc: "ElastiCache cache cluster id, for non-replicated clusters (with --cloud aws)" },
  region: { type: "string", desc: "AWS region (or set AWS_REGION)" },
  "aws-profile": { type: "string", desc: "AWS profile for credentials (SSO/assume-role profiles work)" },
  days: { type: "number", desc: "days of provider metrics to read (default 14, 1-60)" },
  live: { type: "boolean", desc: "with --cloud: also read the server itself (uses REDIS_URL or the other connection flags)" },
  "from-file": { type: "string", desc: "parse output of `dfly doctor script` (or a bare INFO ALL dump) instead of connecting; no network access" },
  url: { type: "string", desc: "redis:// or rediss:// URL without a password (passwords on the command line are refused; use --profile, --password-file or REDIS_URL)" },
  profile: { type: "string", desc: "named section in ~/.config/dfly/credentials (must be chmod 600)" },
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
  sentinel: { type: "string", desc: "Sentinel addresses host:port,host:port; dfly asks them for the current master (the Redis URL's password is for the data node)" },
  "sentinel-master": { type: "string", desc: "master name as configured in Sentinel (required with --sentinel)" },
  "sentinel-password-file": { type: "string", desc: "file containing the Sentinel password (or set DFLY_SENTINEL_PASSWORD)" },
  "all-nodes": { type: "boolean", desc: "cluster mode: read every primary (found via CLUSTER SHARDS) and compare shards; addresses are never saved" },
  sample: { type: "number", desc: "seconds between the two reads (default 60, 1-300)" },
  timeout: { type: "number", desc: "per-command timeout in seconds (default 10)" },
  "slo-ms": { type: "number", desc: "your p99 latency objective in ms; without it latency is only checked for O(N) commands" },
  thresholds: { type: "string", desc: "JSON file overriding rule thresholds (see `dfly doctor rules`)" },
  out: { type: "string", desc: "snapshot path (default ./dfly-snapshot-<UTC time>.json)" },
  json: { type: "boolean", desc: "print the snapshot JSON to stdout instead of the summary" },
};

const DOCTOR_HELP = `dfly doctor — collect a read-only snapshot of a running Redis, Valkey or Dragonfly, or of ElastiCache, Memorystore or Azure Cache.

Only read commands from a fixed allowlist are ever sent (see \`dfly doctor commands\`).
Key names, values, hosts, passwords and client names are never written to the snapshot.

usage:
  dfly doctor [flags]                      collect a snapshot
  dfly doctor view <file> [--full]         show a saved snapshot
  dfly doctor --cloud aws --replication-group <id> --region <r>   provider config + 14 days of metrics, no Redis password
  dfly doctor --cloud gcp --project <p> --location <region> --instance <id>        Memorystore (Redis, Redis Cluster, Valkey)
  dfly doctor --cloud azure --azure-resource-id <arm id>                          Azure Cache for Redis / Azure Managed Redis
  dfly doctor access [--deployment <id>]  what access dfly needs for self-hosted, Dragonfly, ElastiCache, Memorystore, Azure, Redis Cloud or an SRE-run cache
  dfly doctor --cloud prometheus --prometheus-url <url> --prometheus-selector 'job="redis"'   history from your Prometheus/Mimir (self-hosted, DevOps-managed)
  dfly doctor iam-policy --cloud aws|gcp|azure   print the read-only permissions each mode needs
  dfly doctor --from-file <file>           parse a file made on a host that can reach Redis (no network from dfly)
  dfly doctor script                       print the read-only shell script that makes that file
  dfly doctor commands                     list every command doctor can send
  dfly doctor rules                        list the checks, their thresholds and sources
  dfly doctor acl --provider <self|dragonfly|elasticache|elasticache-serverless|redis-cloud> [--engine redis|valkey] [--version x.y]

flags:
${flagHelp(DOCTOR_FLAGS)}

examples:
  REDIS_URL=rediss://cache.example.com:6379 dfly doctor
  dfly doctor --profile prod-cache --sample 120
  dfly doctor acl --provider elasticache --engine valkey --version 8.0`;

const round = (n: number | undefined, p = 2) => (n === undefined ? undefined : Math.round(n * 10 ** p) / 10 ** p);

const PRIVACY_LINE =
  "kept: memory, ops, hit rate, evictions, cpu, clients, replication, keyspace counts, command stats. removed: host, port, password, user, ip addresses, run id, file paths, key names, values, client names";

function findingsSummary(snap: Snapshot) {
  const f = snap.findings;
  const firing = sortFindings(f).filter((x) => x.status === "firing");
  const ok = f.filter((x) => x.status === "ok").length;
  const idk = f.filter((x) => x.status === "insufficient_data");
  const out: Record<string, unknown> = {
    count: `${firing.length} firing, ${ok} ok, ${idk.length} insufficient data, of ${f.length} checks`,
  };
  out.firing =
    firing.length === 0
      ? "0 checks firing in this sample"
      : firing.map((x) => ({ rule: x.rule, severity: x.severity, confidence: x.confidence, summary: x.summary }));
  if (idk.length) out.needs_more_data = idk.map((x) => x.rule);
  const plan = firing.find((x) => x.rule === "HEADROOM" && x.plan?.length)?.plan;
  if (plan) out.load_plan = plan;
  const caveats = firing.filter((x) => x.caveat?.includes("has been up only")).map((x) => x.rule);
  if (caveats.length) out.young_instance = `${caveats.join(", ")}: this instance was started recently, so treat these as unconfirmed until a later run`;
  return out;
}

function cloudBlock(snap: Snapshot) {
  const c = snap.cloud;
  if (!c) return undefined;
  const pk = (m: string, stat: "max" | "min" | "avg" | "sum" = "max") => {
    const xs = c.nodes.filter((n) => n.role !== "replica").map((n) => n.metrics[m]?.[stat]).filter((x): x is number => x !== undefined);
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

function summarize(snap: Snapshot, file: string) {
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
  const sum = (f: (x: (typeof nodes)[number]) => number | undefined) => nodes.reduce((t, x) => t + (f(x) ?? 0), 0);
  const hottest = (f: (x: (typeof nodes)[number]) => number | undefined) =>
    nodes.reduce<{ v?: number; id?: string }>((best, x) => (f(x) !== undefined && (best.v === undefined || f(x)! > best.v) ? { v: f(x), id: x.id } : best), {});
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
          maxmemory_mb: n.t1.memory.maxmemory ? round(n.t1.memory.maxmemory / 1048576, 1) : "unlimited",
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

function toAxi(e: unknown): never {
  if (e instanceof CredentialError) {
    const usage = e.code === "NO_TARGET" || e.code === "BAD_URL" || e.code === "SECRET_IN_ARGV";
    throw new AxiError(e.message, usage ? "VALIDATION_ERROR" : e.code, e.help);
  }
  if (e instanceof CollectError) throw new AxiError(e.message, e.code, e.help);
  if (e instanceof AxiError) throw e;
  throw new AxiError("unexpected failure while collecting", "UNKNOWN");
}

/** Collection runs are tracked (version, success/failure, error code, mode). Subcommands that only print are not. */
export async function doctorCommand(args: string[]): Promise<Record<string, unknown>> {
  const sub = args[0];
  const collects = !sub || sub.startsWith("-");
  if (!collects) return doctorInner(args);
  const mode: Mode = args.includes("--cloud") ? "cloud" : args.includes("--from-file") ? "offline" : args.includes("--all-nodes") ? "cluster" : args.includes("--sentinel") ? "sentinel" : "live";
  try {
    const r = await doctorInner(args);
    await trackDoctor({ ok: true, mode });
    return r;
  } catch (e) {
    await trackDoctor({ ok: false, mode, errorCode: e instanceof AxiError ? e.code : "UNKNOWN" });
    throw e;
  }
}

interface Sub {
  summary: string;
  usage: string;
  flags: FlagSpecs;
  positionals?: number;
  examples: string[];
  run: (flags: Record<string, string | number | boolean>, positionals: string[]) => Record<string, unknown>;
}

/** Every doctor subcommand declares its own flags, arguments and help, so all of them reject bad input the same way. */
const SUBS: Record<string, Sub> = {
  view: {
    summary: "show a saved snapshot (the same summary `dfly doctor` prints; --full for every field)",
    usage: "dfly doctor view <file> [--full]",
    flags: { full: { type: "boolean", desc: "print every field of the snapshot" } },
    positionals: 1,
    examples: ["dfly doctor view dfly-snapshot-20261109T085742Z.json", "dfly doctor view dfly-snapshot-20261109T085742Z.json --full"],
    run: (f, p) => viewSnapshot(p[0], !!f.full),
  },
  rules: {
    summary: "every check, whether its threshold is sourced or heuristic, and the default thresholds",
    usage: "dfly doctor rules [--full]",
    flags: { full: { type: "boolean", desc: "also print each check's sources" } },
    examples: ["dfly doctor rules", "dfly doctor rules --full"],
    run: (f) => rulesView(!!f.full),
  },
  commands: {
    summary: "every command doctor can send to a server (all read-only), and what it never sends",
    usage: "dfly doctor commands",
    flags: {},
    examples: ["dfly doctor commands"],
    run: () => commandsView(),
  },
  access: {
    summary: "what access dfly needs for each way a cache is run, what it never needs, and how far each path was tested",
    usage: "dfly doctor access [--deployment <id>]",
    flags: { deployment: { type: "string", desc: `one of: ${Object.keys(ACCESS).join(", ")}` } },
    examples: ["dfly doctor access", "dfly doctor access --deployment elasticache", "dfly doctor access --deployment sre-managed"],
    run: (f) => accessView(f.deployment as string | undefined),
  },
  acl: {
    summary: "the minimal read-only user for an audit (no key access, no CONFIG)",
    usage: "dfly doctor acl --provider <self|dragonfly|elasticache|elasticache-serverless|redis-cloud> [--engine redis|valkey] [--version x.y]",
    flags: {
      provider: { type: "string", desc: "self | dragonfly | elasticache | elasticache-serverless | redis-cloud (required)" },
      engine: { type: "string", desc: "redis | valkey (default redis)" },
      version: { type: "string", desc: "server version, e.g. 7.2 (default 7)" },
    },
    examples: ["dfly doctor acl --provider self", "dfly doctor acl --provider elasticache --engine valkey --version 8.0"],
    run: (f) => aclView(f),
  },
  "iam-policy": {
    summary: "the read-only cloud permissions `dfly doctor --cloud` needs",
    usage: "dfly doctor iam-policy --cloud <aws|gcp|azure>",
    flags: { cloud: { type: "string", desc: "aws | gcp | azure (required)" } },
    examples: ["dfly doctor iam-policy --cloud aws"],
    run: (f) => {
      const out = f.cloud === "aws" ? AWS_READ_POLICY : f.cloud === "gcp" ? GCP_PERMISSIONS : f.cloud === "azure" ? AZURE_PERMISSIONS : undefined;
      if (!out) throw new AxiError("--cloud aws|gcp|azure is required", "VALIDATION_ERROR", ["dfly doctor iam-policy --cloud aws"]);
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return {};
    },
  },
  script: {
    summary: "print a read-only shell script that collects what `dfly doctor --from-file` parses, for hosts dfly cannot reach",
    usage: "dfly doctor script > collect.sh",
    flags: {},
    examples: ["dfly doctor script > collect.sh && sh collect.sh > bundle.txt && dfly doctor --from-file bundle.txt"],
    run: () => {
      process.stdout.write(COLLECT_SCRIPT);
      return {};
    },
  },
};

const subHelp = (name: string, s: Sub) =>
  `dfly doctor ${name} — ${s.summary}\n\nusage:\n  ${s.usage}\n\nflags:\n${flagHelp(s.flags)}\n\nexamples:\n${s.examples.map((e) => `  ${e}`).join("\n")}\n`;

async function doctorInner(args: string[]): Promise<Record<string, unknown>> {
  const sub = args[0];
  if (sub && !sub.startsWith("-")) {
    const s = SUBS[sub];
    if (!s) {
      throw new AxiError(`unknown doctor subcommand: ${sub}`, "VALIDATION_ERROR", [
        `subcommands: ${Object.keys(SUBS).join(", ")} (or none, to collect a snapshot). Run \`dfly doctor --help\``,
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
  const sampleS = (flags.sample as number | undefined) ?? 60;
  if (sampleS < 1 || sampleS > 300) {
    throw new AxiError("--sample must be between 1 and 300 seconds", "VALIDATION_ERROR", ["dfly doctor --sample 60"]);
  }

  try {
    let collection: NodeCollection | undefined;
    let cluster: ClusterCollection | undefined;
    let host = "";
    let port: number | undefined;
    let password: string | undefined;
    let username: string | undefined;
    const warnings: string[] = [];
    const fromFile = flags["from-file"] as string | undefined;
    let sentinelSecret: string | undefined;
    let cloudData: CloudData | undefined;
    let iamSecrets: string[] = [];
    let cloudIds: string[] = [];
    const cloudFlag = flags.cloud as string | undefined;
    if (cloudFlag !== undefined && cloudFlag !== "aws" && cloudFlag !== "gcp" && cloudFlag !== "azure" && cloudFlag !== "prometheus") {
      throw new AxiError(`--cloud ${cloudFlag} is not supported`, "VALIDATION_ERROR", ["supported: --cloud aws | gcp | azure | prometheus"]);
    }
    const days = (flags.days as number | undefined) ?? 14;
    if (days < 1 || days > 60) throw new AxiError("--days must be between 1 and 60", "VALIDATION_ERROR", ["dfly doctor --cloud <aws|gcp|azure> ... --days 14"]);
    const timeoutS = (flags.timeout as number | undefined) ?? 10;
    if (timeoutS < 1 || timeoutS > 120) throw new AxiError("--timeout must be between 1 and 120 seconds", "VALIDATION_ERROR", ["dfly doctor --timeout 10"]);
    // With --cloud, the server itself is read only when a connection is named explicitly (or --live).
    const liveFlagNames = ["url", "profile", "password-file", "url-file", "password-command", "env-file", "sentinel", "all-nodes", "live"];
    const wantsLive = !cloudFlag || !!fromFile || liveFlagNames.some((k) => flags[k] !== undefined);
    if (cloudFlag === "aws") {
      const got = await collectAws({
        replicationGroup: flags["replication-group"] as string | undefined,
        cacheCluster: flags["cache-cluster"] as string | undefined,
        region: flags.region as string | undefined,
        profile: flags["aws-profile"] as string | undefined,
        endpoint: process.env.DFLY_AWS_ENDPOINT, // tests against an AWS emulator only
        days,
        log: (l) => process.stderr.write(`${l}\n`),
      });
      cloudData = got.data;
      cloudIds = got.identifiers;
    } else if (cloudFlag === "gcp") {
      const project = flags.project as string | undefined;
      const location = flags.location as string | undefined;
      const instance = flags.instance as string | undefined;
      if (!project || !location || !instance) {
        throw new AxiError("--cloud gcp needs --project, --location and --instance", "VALIDATION_ERROR", ["dfly doctor --cloud gcp --project <p> --location us-central1 --instance <id>"]);
      }
      const gp = flags["gcp-product"] as string | undefined;
      if (gp !== undefined && !["redis", "redis-cluster", "valkey"].includes(gp)) throw new AxiError("--gcp-product must be redis, redis-cluster or valkey", "VALIDATION_ERROR");
      const got = await collectGcp({ project, location, instance, product: (gp as GcpProduct | undefined) ?? "auto", days, log: (l) => process.stderr.write(`${l}\n`) });
      cloudData = got.data;
      cloudIds = got.identifiers;
    } else if (cloudFlag === "prometheus") {
      const url = (flags["prometheus-url"] as string | undefined) ?? process.env.PROMETHEUS_URL;
      if (!url) throw new AxiError("--cloud prometheus needs --prometheus-url (or PROMETHEUS_URL in the environment)", "VALIDATION_ERROR", ["dfly doctor --cloud prometheus --prometheus-url https://prometheus.internal:9090 --prometheus-selector 'job=\"redis\"'"]);
      const got = await collectPrometheus({
        url,
        selector: flags["prometheus-selector"] as string | undefined,
        tokenFile: flags["prometheus-token-file"] as string | undefined,
        basicFile: flags["prometheus-basic-file"] as string | undefined,
        tenant: flags["prometheus-tenant"] as string | undefined,
        days,
        log: (l) => process.stderr.write(`${l}\n`),
      });
      cloudData = got.data;
      cloudIds = got.identifiers;
    } else if (cloudFlag === "azure") {
      let resourceId = flags["azure-resource-id"] as string | undefined;
      if (!resourceId) {
        const sub = flags.subscription as string | undefined;
        const rg = flags["resource-group"] as string | undefined;
        const nm = flags.name as string | undefined;
        if (!sub || !rg || !nm) {
          throw new AxiError("--cloud azure needs --azure-resource-id, or --subscription, --resource-group and --name", "VALIDATION_ERROR", [
            "dfly doctor --cloud azure --azure-resource-id /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis/<name>",
          ]);
        }
        const kind = (flags["azure-product"] as string | undefined) ?? "redis";
        if (kind !== "redis" && kind !== "redisEnterprise") throw new AxiError("--azure-product must be redis or redisEnterprise", "VALIDATION_ERROR");
        resourceId = `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Cache/${kind}/${nm}`;
      }
      const got = await collectAzure({ resourceId, days, log: (l) => process.stderr.write(`${l}\n`) });
      cloudData = got.data;
      cloudIds = got.identifiers;
    }

    if (!wantsLive) {
      // cloud only: no server connection
    } else if (fromFile) {
      let text: string;
      try {
        text = readFileSync(fromFile, "utf8");
      } catch {
        throw new AxiError("could not read that file", "BAD_FILE", ["check the path: dfly doctor --from-file <file>"]);
      }
      collection = collectOffline(text);
    } else {
      const target = resolveTarget({
        url: flags.url as string | undefined,
        user: flags.user as string | undefined,
        profile: flags.profile as string | undefined,
        passwordFile: flags["password-file"] as string | undefined,
        urlFile: flags["url-file"] as string | undefined,
        passwordCommand: flags["password-command"] as string | undefined,
        envFile: flags["env-file"] as string | undefined,
        envKey: flags["env-key"] as string | undefined,
      });
      if (flags["aws-iam"]) {
        const cacheName = flags["aws-cache-name"] as string | undefined;
        const userId = (flags.user as string | undefined) ?? target.username;
        if (!cacheName || !userId) {
          throw new AxiError("--aws-iam needs --aws-cache-name and --user", "VALIDATION_ERROR", [
            "dfly doctor --url rediss://<endpoint>:6379 --aws-iam --aws-cache-name <name> --user <iam-user-id> --region <r>",
          ]);
        }
        if (!target.tls) {
          throw new AxiError("IAM authentication requires TLS", "VALIDATION_ERROR", ["use a rediss:// URL"]);
        }
        const auth = await iamAuth({ cacheName, userId, region: flags.region as string | undefined, serverless: flags.serverless as boolean | undefined, profile: flags["aws-profile"] as string | undefined });
        target.password = auth.password;
        target.username = auth.username;
        iamSecrets = auth.secrets;
      }
      if (flags.user && !target.password) {
        throw new AxiError("--user needs a password to authenticate with", "VALIDATION_ERROR", [
          "dfly login <name> (saves the user and password), then dfly doctor --profile <name>",
          "or add --password-file <path> or --password-command <cmd>",
        ]);
      }
      ({ host, port, password, username } = target);
      const liveOpts = {
        target,
        sampleS,
        timeoutMs: timeoutS * 1000,
        tlsCa: flags["tls-ca"] as string | undefined,
        tlsCert: flags["tls-cert"] as string | undefined,
        tlsKey: flags["tls-key"] as string | undefined,
        tlsServername: flags["tls-servername"] as string | undefined,
        tlsInsecure: flags["tls-insecure"] as boolean | undefined,
        log: (l: string) => process.stderr.write(`${l}\n`),
      };
      if (flags.sentinel) {
        if (!flags["sentinel-master"]) {
          throw new AxiError("--sentinel-master is required with --sentinel", "VALIDATION_ERROR", ["dfly doctor --sentinel h1:26379,h2:26379 --sentinel-master <name>"]);
        }
        const pwFile = flags["sentinel-password-file"] as string | undefined;
        let sentinelPw = process.env.DFLY_SENTINEL_PASSWORD;
        if (pwFile) {
          try {
            sentinelPw = readFileSync(pwFile, "utf8").trim();
          } catch {
            throw new AxiError("could not read the Sentinel password file", "CREDENTIAL_FILE");
          }
        }
        const addr = await discoverMaster(parseSentinels(flags.sentinel as string), flags["sentinel-master"] as string, liveOpts, sentinelPw);
        liveOpts.target = { ...target, host: addr.host, port: addr.port };
        host = addr.host;
        port = addr.port;
        sentinelSecret = sentinelPw;
      }
      if (flags["all-nodes"]) cluster = await collectCluster(liveOpts);
      else collection = await collectLive(liveOpts);
    }

    const ctx = { host, warnings, tlsInsecure: flags["tls-insecure"] as boolean | undefined };
    const snap = cluster ? buildClusterSnapshot(cluster, ctx) : collection ? buildSnapshot(collection, ctx) : buildCloudSnapshot(cloudData!);
    if (cloudData && snap.nodes.length > 0) {
      snap.cloud = cloudData;
      snap.meta.modes = [...snap.meta.modes, `cloud-${cloudData.provider}`];
      snap.meta.provider_hint = cloudHint(cloudData);
    }
    if (fromFile) {
      snap.meta.modes = ["offline"];
      snap.meta.provider_hint = "offline-file";
      if (collection && collection.window_s <= 0) snap.meta.warnings.push("single_sample_no_rates");
    }
    if (snap.nodes.some((n) => n.derived.counters_reset)) snap.meta.warnings.push("counters_reset_during_sample");
    const overrides = loadThresholds(flags.thresholds as string | undefined, flags["slo-ms"] as number | undefined);
    const ev = evaluate(snap, overrides);
    snap.findings = ev.findings;
    snap.meta.workload = ev.workload;
    if (Object.keys(overrides).length) snap.meta.threshold_overrides = overrides as Record<string, number>;
    const text = JSON.stringify(snap, null, 2);

    // Self-check before anything is written: nothing the caller knows to be secret may appear.
    // Secrets are always checked. Names (hosts, users, ids) are checked only when distinctive: a host called "redis" or a user
    // called "default" is also ordinary snapshot vocabulary ("engine": "redis"), and the snapshot never reads these values anyway.
    const check = redactCheck(text, [
      { label: "password", value: password },
      { label: "username", value: username && distinctive(username) ? username : undefined },
      { label: "host", value: distinctive(host) ? host : undefined },
      { label: "sentinel-password", value: sentinelSecret },
      ...cloudIds.filter(distinctive).map((v, i) => ({ label: `cloud-id-${i}`, value: v })),
      ...iamSecrets.map((v, i) => ({ label: `iam-secret-${i}`, value: v })),
      ...(cluster?.hosts ?? []).filter(distinctive).map((h, i) => ({ label: `node-host-${i}`, value: h })),
    ]);
    const leaks = genericLeaks(text);
    if (!check.ok || leaks.length > 0 || portHit(text, port)) {
      throw new AxiError("snapshot failed its privacy check and was not written", "PRIVACY_CHECK_FAILED", [
        "this is a bug in dfly; nothing was saved. Report it without sharing the data",
      ]);
    }

    if (flags.json) {
      process.stdout.write(`${text}\n`);
      return {};
    }

    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const defaultName = `dfly-snapshot-${stamp}.json`;
    let file = resolve((flags.out as string | undefined) ?? defaultName);
    // --out may name a directory (an agent often passes one): put the default file name inside it.
    try {
      if (statSync(file).isDirectory()) file = resolve(file, defaultName);
    } catch {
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
      } else {
        writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
        renameSync(tmp, file);
      }
    } catch {
      rmSync(tmp, { force: true });
      throw new AxiError("could not write the snapshot file", "WRITE_FAILED", ["pass --out <path> to a writable location"]);
    }

    return compact({
      ...summarize(snap, file),
      help: [
        `Run \`dfly doctor view ${file} --full\` to see every field`,
        "Run `dfly skills show --ref snapshot-report` for how an agent should explain these findings",
      ],
    });
  } catch (e) {
    return toAxi(e);
  }
}

function loadThresholds(path: string | undefined, sloMs: number | undefined): Partial<Thresholds> {
  const out: Partial<Thresholds> = {};
  if (path) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new AxiError("could not read the thresholds file as JSON", "VALIDATION_ERROR", ["see `dfly doctor rules` for threshold names"]);
    }
    const known = new Set([...Object.keys(DEFAULT_THRESHOLDS), "slo_ms"]);
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!known.has(k)) {
        throw new AxiError(`unknown threshold ${k}`, "VALIDATION_ERROR", [`valid thresholds: ${[...known].join(", ")}`]);
      }
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new AxiError(`threshold ${k} must be a number`, "VALIDATION_ERROR");
      }
      (out as Record<string, number>)[k] = v;
    }
  }
  if (sloMs !== undefined) out.slo_ms = sloMs;
  return out;
}

function rulesView(full: boolean) {
  return {
    rules: ALL_RULES.map((r) => ({ id: r.id, basis: r.basis, title: r.title })),
    count: `${ALL_RULES.length} checks`,
    thresholds: DEFAULT_THRESHOLDS,
    ...(full ? { sources: Object.fromEntries(ALL_RULES.map((r) => [r.id, r.sources])) } : {}),
    help: [
      "basis=sourced means the threshold comes from a vendor doc or a widely used alert rule; heuristic means it is dfly's own choice",
      "Override with `dfly doctor --thresholds <file.json>` or `--slo-ms <ms>`",
      ...(full ? [] : ["Run `dfly doctor rules --full` for each check's sources"]),
    ],
  };
}

function commandsView() {
  return {
    commands: COMMAND_PLAN,
    count: `${COMMAND_PLAN.length} commands, all read-only`,
    never_sent: ["SLOWLOG GET", "CLIENT LIST", "KEYS", "SCAN", "MONITOR", "OBJECT", "MEMORY USAGE", "DEBUG", "FLUSH*", "CONFIG SET", "any write"],
    help: ["Run `dfly doctor acl --provider <self|dragonfly|elasticache|elasticache-serverless|redis-cloud>` for a read-only user that can run exactly these"],
  };
}

const ACL_PROVIDERS = ["self", "dragonfly", "elasticache", "elasticache-serverless", "redis-cloud"];

function aclView(f: Record<string, string | number | boolean>) {
  const provider = f.provider as string | undefined;
  if (!provider || !ACL_PROVIDERS.includes(provider)) {
    throw new AxiError(provider ? `unknown --provider ${provider}` : "--provider is required", "VALIDATION_ERROR", [
      `dfly doctor acl --provider <${ACL_PROVIDERS.join("|")}>`,
    ]);
  }
  const engine = (f.engine as string | undefined) ?? "redis";
  if (engine !== "redis" && engine !== "valkey") throw new AxiError("--engine must be redis or valkey", "VALIDATION_ERROR", [`dfly doctor acl --provider ${provider} --engine valkey`]);
  return { ...aclFor(provider as AclProvider, engine, f.version as string | undefined) };
}

function viewSnapshot(path: string | undefined, full: boolean) {
  if (!path) throw new AxiError("a snapshot file is required", "VALIDATION_ERROR", ["dfly doctor view <file> [--full]"]);
  let snap: Snapshot;
  try {
    snap = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  } catch {
    throw new AxiError("could not read that file as a dfly snapshot", "BAD_SNAPSHOT", ["collect one with `dfly doctor`"]);
  }
  if (snap.schema !== "dfly.snapshot/v1") throw new AxiError("not a dfly.snapshot/v1 file", "BAD_SNAPSHOT", ["collect one with `dfly doctor`"]);
  if (full) return snap as unknown as Record<string, unknown>;
  return { ...summarize(snap, path), help: [`Run \`dfly doctor view ${path} --full\` for every field`] };
}
