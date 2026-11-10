import type { Derived } from "./derive.js";
import { derive } from "./derive.js";
import type { NodeCollection, Extras } from "../collect/live.js";
import type { NodeSample, Probe } from "./schema.js";
import { SCHEMA } from "./schema.js";
import { VERSION } from "../version.js";
import type { Finding, Workload } from "../rules/types.js";
import type { CloudData } from "../collect/cloud-types.js";

export interface SnapshotNode {
  id: string;
  role?: string;
  /** hash slots owned (cluster mode only) */
  slots?: number;
  t0: NodeSample;
  t1: NodeSample;
  derived: Derived;
  extras: { t0: Extras; t1: Extras };
  probes: Probe[];
}

export interface Snapshot {
  schema: typeof SCHEMA;
  meta: {
    tool_version: string;
    modes: string[];
    captured_at: string;
    sample_s: number;
    engine: NodeSample["engine"];
    version?: string;
    provider_hint: string;
    warnings: string[];
    tls_verification_disabled?: boolean;
    workload?: Workload;
    threshold_overrides?: Record<string, number>;
  };
  nodes: SnapshotNode[];
  /** provider configuration and history (cloud mode). Cloud ids are never stored. */
  cloud?: CloudData;
  findings: Finding[];
  unavailable: { section: string; reason: string }[];
}

/** Provider is inferred from the host name pattern; only the hint survives, never the host. */
function providerHint(host: string): string {
  const h = host.toLowerCase();
  if (h.endsWith(".cache.amazonaws.com") || h.endsWith(".amazonaws.com")) return "aws-elasticache";
  if (h.endsWith(".redis.cache.windows.net") || h.endsWith(".redis.azure.net") || h.endsWith(".redisenterprise.cache.azure.net")) return "azure-cache";
  if (h.endsWith(".redislabs.com") || h.endsWith(".redns.redis-cloud.com")) return "redis-cloud";
  if (h.endsWith(".upstash.io")) return "upstash";
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return "local";
  return "self-hosted-or-unknown";
}

export function buildSnapshot(
  c: NodeCollection,
  ctx: { host: string; warnings: string[]; tlsInsecure?: boolean },
): Snapshot {
  const derived = derive(c.t0, c.t1, c.window_s);
  const warnings = [...ctx.warnings];
  if (c.auth_not_required) warnings.push("auth_not_required_by_server");
  return {
    schema: SCHEMA,
    meta: {
      tool_version: VERSION,
      modes: ["live"],
      captured_at: new Date().toISOString(),
      sample_s: Math.round(c.window_s * 10) / 10,
      engine: c.t1.engine,
      version: c.t1.version,
      provider_hint: providerHint(ctx.host),
      warnings,
      ...(ctx.tlsInsecure ? { tls_verification_disabled: true } : {}),
    },
    nodes: [
      {
        id: "node-0",
        role: c.t1.role,
        t0: c.t0,
        t1: c.t1,
        derived,
        extras: { t0: c.extras0, t1: c.extras1 },
        probes: c.probes,
      },
    ],
    findings: [],
    unavailable: c.probes
      .filter((p) => p.status !== "ok")
      .map((p) => ({ section: p.command, reason: p.status })),
  };
}

import type { ClusterCollection } from "../collect/cluster.js";

/** Cluster snapshot: addresses are used to connect and then dropped; nodes become node-0..N. */
export function buildClusterSnapshot(
  cc: ClusterCollection,
  ctx: { host: string; warnings: string[]; tlsInsecure?: boolean },
): Snapshot {
  const ok = cc.nodes.map((n, i) => ({ n, i })).filter((x) => x.n.collection);
  const first = buildSnapshot(ok[0].n.collection!, ctx);
  const nodes: SnapshotNode[] = ok.map(({ n, i }) => {
    const node = buildSnapshot(n.collection!, ctx).nodes[0];
    return { ...node, id: `node-${i}`, slots: n.slots };
  });
  const unavailable = [...first.unavailable];
  for (const [i, n] of cc.nodes.entries()) {
    if (n.error) unavailable.push({ section: `node-${i}`, reason: `unreachable (${n.error.code})` });
  }
  const warnings = [...first.meta.warnings];
  if (cc.nodes.some((n) => n.error)) warnings.push("some_primaries_unreachable");
  return { ...first, meta: { ...first.meta, modes: ["live", "all-nodes"], warnings }, nodes, unavailable };
}

/** Cloud-only snapshot: no INFO was read, so there are no nodes. Rules that need INFO report insufficient_data. */
export function buildCloudSnapshot(cloud: CloudData): Snapshot {
  const engine: NodeSample["engine"] = cloud.engine === "valkey" || cloud.engine === "redis" || cloud.engine === "dragonfly" ? cloud.engine : "unknown";
  return {
    schema: SCHEMA,
    meta: {
      tool_version: VERSION,
      modes: [`cloud-${cloud.provider}`],
      captured_at: cloud.fetched_at,
      sample_s: 0,
      engine,
      version: cloud.engine_version,
      provider_hint: cloudHint(cloud),
      warnings: [],
    },
    nodes: [],
    cloud,
    findings: [],
    unavailable: [
      { section: "INFO detail (commandstats, clients, keyspace, replication offsets)", reason: "not collected: add --url/--profile or --from-file to include it" },
    ],
  };
}

export function cloudHint(cloud: CloudData): string {
  switch (cloud.product) {
    case "memorystore-redis":
    case "memorystore-cluster":
    case "memorystore-valkey":
      return "gcp-memorystore";
    case "prometheus-redis":
    case "prometheus-dragonfly":
      return "self-managed (prometheus)";
    case "azure-cache":
      return "azure-cache";
    case "azure-managed-redis":
      return "azure-managed-redis";
    default:
      return "aws-elasticache";
  }
}
