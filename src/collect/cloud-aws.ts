import { readFileSync } from "node:fs";
import { CollectError } from "./live.js";

import { aggregate, alias, ratePerSecond, type CloudData, type CloudNode } from "./cloud-types.js";

interface NodeTypeInfo {
  maxmemory: number;
  memory_gib?: number;
  network_baseline_gbps?: number;
  network_burst_gbps?: number | null;
}

let nodeTypes: Record<string, NodeTypeInfo> | undefined;
export function nodeTypeTable(): Record<string, NodeTypeInfo> {
  if (!nodeTypes) {
    const url = new URL("../../data/elasticache-node-types.json", import.meta.url);
    nodeTypes = (JSON.parse(readFileSync(url, "utf8")) as { node_types: Record<string, NodeTypeInfo> }).node_types;
  }
  return nodeTypes;
}

/** Metrics and the statistics that matter for each. Names and units from the ElastiCache CloudWatch docs. */
const METRICS: { name: string; stats: ("Maximum" | "Average" | "Sum" | "Minimum")[] }[] = [
  { name: "EngineCPUUtilization", stats: ["Maximum", "Average"] },
  { name: "CPUUtilization", stats: ["Maximum", "Average"] },
  { name: "DatabaseMemoryUsagePercentage", stats: ["Maximum", "Average"] },
  { name: "DatabaseMemoryUsageCountedForEvictPercentage", stats: ["Maximum", "Average"] },
  { name: "BytesUsedForCache", stats: ["Maximum", "Average"] },
  { name: "Evictions", stats: ["Sum", "Maximum"] },
  { name: "CurrConnections", stats: ["Maximum", "Average"] },
  { name: "NewConnections", stats: ["Sum", "Maximum"] },
  { name: "ReplicationLag", stats: ["Maximum", "Average"] },
  { name: "CacheHitRate", stats: ["Average", "Minimum"] },
  { name: "SwapUsage", stats: ["Maximum"] },
  { name: "FreeableMemory", stats: ["Minimum", "Average"] },
  { name: "TrafficManagementActive", stats: ["Maximum", "Sum"] },
  { name: "NetworkBandwidthInAllowanceExceeded", stats: ["Sum", "Maximum"] },
  { name: "NetworkBandwidthOutAllowanceExceeded", stats: ["Sum", "Maximum"] },
  { name: "NetworkPacketsPerSecondAllowanceExceeded", stats: ["Sum", "Maximum"] },
  { name: "NetworkConntrackAllowanceExceeded", stats: ["Sum", "Maximum"] },
  { name: "NetworkBaselineUsageInPercentage", stats: ["Maximum"] },
  { name: "NetworkBaselineUsageOutPercentage", stats: ["Maximum"] },
  { name: "CPUCreditBalance", stats: ["Minimum", "Maximum"] },
  // throughput, latency, network: one sample per node per minute (docs.aws.amazon.com .../CacheMetrics.Redis.html and .../CacheMetrics.HostLevel.html)
  { name: "ProcessedCommands", stats: ["Sum", "Maximum"] },
  { name: "GetTypeCmds", stats: ["Sum", "Maximum"] },
  { name: "SetTypeCmds", stats: ["Sum", "Maximum"] },
  { name: "SuccessfulReadRequestLatency", stats: ["Average", "Maximum"] },
  { name: "SuccessfulWriteRequestLatency", stats: ["Average", "Maximum"] },
  { name: "NetworkBytesIn", stats: ["Sum", "Maximum"] },
  { name: "NetworkBytesOut", stats: ["Sum", "Maximum"] },
  { name: "RejectedConnections", stats: ["Sum", "Maximum"] },
];

const SDK_PACKAGES = ["@aws-sdk/client-elasticache", "@aws-sdk/client-cloudwatch", "@aws-sdk/credential-providers"];

interface AwsOptions {
  replicationGroup?: string;
  cacheCluster?: string;
  region?: string;
  profile?: string;
  days: number;
  /** override the AWS endpoint; for tests against an emulator */
  endpoint?: string;
  log?: (l: string) => void;
}

/** The AWS SDK is large, so it is loaded only when --cloud aws is used. */
async function loadSdk() {
  try {
    const [ec, cw, cp] = await Promise.all([
      import("@aws-sdk/client-elasticache"),
      import("@aws-sdk/client-cloudwatch"),
      import("@aws-sdk/credential-providers"),
    ]);
    return { ec, cw, cp };
  } catch {
    throw new CollectError("the AWS SDK packages are not installed", "CLOUD_SDK_MISSING", [
      `npx -y ${SDK_PACKAGES.map((p) => `-p ${p}`).join(" ")} -p @dragonflydb/dfly dfly doctor --cloud aws ...`,
      `or: npm i -g @dragonflydb/dfly ${SDK_PACKAGES.join(" ")}`,
    ]);
  }
}

function awsError(e: unknown): CollectError {
  const name = (e as { name?: string })?.name ?? "";
  if (/CredentialsProviderError|CredentialsError|TokenProviderError/.test(name)) {
    return new CollectError("no AWS credentials were found", "AWS_NO_CREDENTIALS", [
      "log in first (aws sso login --profile <name>), then pass --aws-profile <name>",
    ]);
  }
  if (/AccessDenied|UnauthorizedOperation|AuthorizationError/i.test(name)) {
    return new CollectError("AWS denied a read call", "AWS_ACCESS_DENIED", [
      "print the minimal read-only policy with `dfly doctor iam-policy --cloud aws`",
    ]);
  }
  if (/ReplicationGroupNotFound|CacheClusterNotFound/.test(name)) {
    return new CollectError("that replication group or cluster was not found in this region", "AWS_NOT_FOUND", [
      "check the id and --region",
    ]);
  }
  return new CollectError("the AWS request failed", "AWS_ERROR");
}

export async function collectAws(opts: AwsOptions): Promise<{ data: CloudData; identifiers: string[] }> {
  const log = opts.log ?? (() => undefined);
  if (!opts.replicationGroup && !opts.cacheCluster) {
    throw new CollectError("--replication-group or --cache-cluster is required", "BAD_FLAGS");
  }
  const { ec, cw, cp } = await loadSdk();
  const region = opts.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region) {
    throw new CollectError("no AWS region", "BAD_FLAGS", ["pass --region <name> or set AWS_REGION"]);
  }
  const credentials = opts.profile ? cp.fromIni({ profile: opts.profile }) : cp.fromNodeProviderChain();
  const common = { region, credentials, ...(opts.endpoint ? { endpoint: opts.endpoint } : {}) };
  const elasticache = new ec.ElastiCacheClient(common);
  const cloudwatch = new cw.CloudWatchClient(common);

  const notes: string[] = [];
  try {
    // 1. topology
    let nodeType: string | undefined;
    let engine: string | undefined;
    let clusterMode: string | undefined;
    let multiAz: string | undefined;
    let autoFailover: string | undefined;
    const members: { clusterId: string; nodeId: string; role: CloudNode["role"]; shard: number }[] = [];
    let shards = 1;

    if (opts.replicationGroup) {
      const r = await elasticache.send(new ec.DescribeReplicationGroupsCommand({ ReplicationGroupId: opts.replicationGroup }));
      const rg = r.ReplicationGroups?.[0];
      if (!rg) throw new CollectError("that replication group was not found", "AWS_NOT_FOUND", ["check the id and --region"]);
      nodeType = rg.CacheNodeType;
      clusterMode = rg.ClusterEnabled ? "enabled" : "disabled";
      multiAz = rg.MultiAZ;
      autoFailover = rg.AutomaticFailover;
      const groups = rg.NodeGroups ?? [];
      shards = Math.max(1, groups.length);
      groups.forEach((g, shard) => {
        for (const m of g.NodeGroupMembers ?? []) {
          if (!m.CacheClusterId) continue;
          members.push({
            clusterId: m.CacheClusterId,
            nodeId: m.CacheNodeId ?? "0001",
            role: m.CurrentRole === "primary" ? "primary" : m.CurrentRole === "replica" ? "replica" : "unknown",
            shard,
          });
        }
      });
      if (members.length === 0) for (const id of rg.MemberClusters ?? []) members.push({ clusterId: id, nodeId: "0001", role: "unknown", shard: 0 });
    } else {
      members.push({ clusterId: opts.cacheCluster!, nodeId: "0001", role: "unknown", shard: 0 });
    }

    // 2. engine version and parameter group (from a member cluster)
    let engineVersion: string | undefined;
    let paramGroup: string | undefined;
    const first = members[0];
    if (first) {
      const c = await elasticache.send(new ec.DescribeCacheClustersCommand({ CacheClusterId: first.clusterId }));
      const cc = c.CacheClusters?.[0];
      engineVersion = cc?.EngineVersion;
      engine = cc?.Engine;
      nodeType ??= cc?.CacheNodeType;
      paramGroup = cc?.CacheParameterGroup?.CacheParameterGroupName;
    }

    const parameters: CloudData["parameters"] = { source: {} };
    if (paramGroup) {
      try {
        let marker: string | undefined;
        do {
          const p = await elasticache.send(new ec.DescribeCacheParametersCommand({ CacheParameterGroupName: paramGroup, Marker: marker }));
          for (const x of p.Parameters ?? []) {
            if (x.ParameterName === "maxmemory-policy" && x.ParameterValue) {
              parameters.maxmemory_policy = x.ParameterValue;
              parameters.source.maxmemory_policy = "read";
            }
            if (x.ParameterName === "reserved-memory-percent" && x.ParameterValue !== undefined) {
              parameters.reserved_memory_percent = Number(x.ParameterValue);
              parameters.source.reserved_memory_percent = "read";
            }
          }
          marker = p.Marker;
        } while (marker);
      } catch {
        notes.push("the parameter group could not be read (missing permission or unsupported); maxmemory-policy and reserved-memory-percent are unknown, not assumed");
      }
    } else {
      notes.push("no parameter group was reported for the cluster; maxmemory-policy and reserved-memory-percent are unknown, not assumed");
    }

    // 3. CloudWatch, per node: hourly buckets over the window
    const end = new Date();
    end.setUTCMinutes(0, 0, 0);
    const start = new Date(end.getTime() - opts.days * 86400_000);
    const nodes: CloudNode[] = members.map((m, i) => ({ id: `node-${i}`, role: m.role, shard: m.shard, metrics: {} }));
    log(`reading ${opts.days} days of CloudWatch for ${members.length} node(s)`);

    type Q = { id: string; node: number; metric: string; stat: string };
    const queries: Q[] = [];
    members.forEach((_, ni) => METRICS.forEach((m) => m.stats.forEach((st) => queries.push({ id: `q${queries.length}`, node: ni, metric: m.name, stat: st }))));
    const results = new Map<string, { ts: number[]; values: number[] }>();
    for (let i = 0; i < queries.length; i += 400) {
      const chunk = queries.slice(i, i + 400);
      let token: string | undefined;
      do {
        const r = await cloudwatch.send(
          new cw.GetMetricDataCommand({
            StartTime: start,
            EndTime: end,
            NextToken: token,
            MetricDataQueries: chunk.map((q) => ({
              Id: q.id,
              ReturnData: true,
              MetricStat: {
                Period: 3600,
                Stat: q.stat,
                Metric: {
                  Namespace: "AWS/ElastiCache",
                  MetricName: q.metric,
                  Dimensions: [
                    { Name: "CacheClusterId", Value: members[q.node].clusterId },
                    { Name: "CacheNodeId", Value: members[q.node].nodeId },
                  ],
                },
              },
            })),
          }),
        );
        for (const d of r.MetricDataResults ?? []) {
          if (!d.Id) continue;
          const cur = results.get(d.Id) ?? { ts: [], values: [] };
          (d.Timestamps ?? []).forEach((t) => cur.ts.push(t.getTime()));
          cur.values.push(...(d.Values ?? []));
          results.set(d.Id, cur);
        }
        token = r.NextToken;
      } while (token);
    }

    let earliest = Infinity;
    const grouped = new Map<string, { stat: string; values: number[] }[]>();
    for (const q of queries) {
      const r = results.get(q.id);
      if (!r || r.values.length === 0) continue;
      earliest = Math.min(earliest, ...r.ts);
      const key = `${q.node}|${q.metric}`;
      (grouped.get(key) ?? grouped.set(key, []).get(key)!).push({ stat: q.stat, values: r.values });
    }
    for (const [key, series] of grouped) {
      const [ni, metric] = key.split("|");
      nodes[Number(ni)].metrics[metric] = aggregate(series);
    }
    // Provider-neutral rates and latency. ElastiCache counts are per 60 s sample (the docs do not say "delta": that is assumed, and said so in the checks).
    for (const n of nodes) {
      const m = n.metrics;
      const set = (to: string, v: ReturnType<typeof ratePerSecond>) => {
        if (v) m[to] = v;
      };
      set("OpsPerSec", ratePerSecond(m.ProcessedCommands));
      set("ReadOpsPerSec", ratePerSecond(m.GetTypeCmds));
      set("WriteOpsPerSec", ratePerSecond(m.SetTypeCmds));
      set("NetInBytesPerSec", ratePerSecond(m.NetworkBytesIn));
      set("NetOutBytesPerSec", ratePerSecond(m.NetworkBytesOut));
      alias(m, "SuccessfulReadRequestLatency", "ReadLatencyUs");
      alias(m, "SuccessfulWriteRequestLatency", "WriteLatencyUs");
    }
    const historyDays = Number.isFinite(earliest) ? Math.min(opts.days, Math.max(0, (end.getTime() - earliest) / 86400_000)) : 0;
    if (historyDays === 0) notes.push("CloudWatch returned no datapoints for these nodes in the window (wrong id/region, or metrics not yet published)");
    else if (historyDays < opts.days - 1) notes.push(`only ${historyDays.toFixed(1)} days of metrics exist, fewer than the ${opts.days} requested`);

    const info = nodeType ? nodeTypeTable()[nodeType] : undefined;
    if (nodeType && !info) notes.push("node type is not in dfly's table; capacity-based checks are skipped");
    const primaries = members.filter((m) => m.role === "primary").length || shards;
    const data: CloudData = {
      provider: "aws",
      fetched_at: new Date().toISOString(),
      requested_days: opts.days,
      history_days: Math.round(historyDays * 10) / 10,
      engine,
      engine_version: engineVersion,
      node_type: nodeType,
      node_type_known: !!info,
      node_maxmemory: info?.maxmemory,
      node_memory_gib: info?.memory_gib,
      network_baseline_gbps: info?.network_baseline_gbps,
      cluster_mode: clusterMode,
      shards,
      replicas_per_shard: primaries > 0 ? Math.max(0, Math.round((members.length - primaries) / primaries)) : undefined,
      multi_az: multiAz,
      auto_failover: autoFailover,
      parameters,
      nodes,
      notes,
    };
    return {
      data,
      identifiers: [opts.replicationGroup, opts.cacheCluster, ...members.map((m) => m.clusterId), paramGroup].filter((x): x is string => !!x),
    };
  } catch (e) {
    if (e instanceof CollectError) throw e;
    throw awsError(e);
  }
}

/** Minimal read-only policy for this mode. Action names follow the API operation names; not verified against AWS's IAM reference. */
export const AWS_READ_POLICY = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: [
        "elasticache:DescribeReplicationGroups",
        "elasticache:DescribeCacheClusters",
        "elasticache:DescribeCacheParameters",
        "cloudwatch:GetMetricData",
      ],
      Resource: "*",
    },
  ],
};
