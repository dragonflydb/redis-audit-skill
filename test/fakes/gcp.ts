import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the Google Cloud REST surface dfly uses, built from the documented contracts. It REJECTS requests that violate a documented
 * rule (single metric type per filter, alignmentPeriod >= 60s, pageSize <= 100000, view required, bearer token required), so tests
 * check the requests dfly builds. It cannot prove the real service behaves identically.
 */
type Profile = "oversized" | "pressured";
export interface GcpFakeOptions {
  profile: Profile;
  /** Valkey eviction metric rejects ALIGN_SUM (as a CUMULATIVE metric would) */
  valkeyEvictRejectsSum?: boolean;
  /** metric.labels.role filter returns nothing (label absent) */
  noRoleLabel?: boolean;
  days?: number;
}
export interface GcpFake {
  env: Record<string, string>;
  requests: string[];
  close(): Promise<void>;
}

const TOKEN = "test-token";
const wave = (h: number, lo: number, hi: number) => lo + (hi - lo) * ((Math.sin((h / 24) * 2 * Math.PI) + 1) / 2);

const INSTANCES: Record<string, Record<string, unknown>> = {
  "my-redis": { name: "x", tier: "STANDARD_HA", memorySizeGb: 16, redisVersion: "REDIS_7_0", redisConfigs: { "maxmemory-policy": "allkeys-lru" }, replicaCount: 1, readReplicasMode: "READ_REPLICAS_DISABLED", transitEncryptionMode: "SERVER_AUTHENTICATION", authEnabled: true },
};
const CLUSTERS: Record<string, Record<string, unknown>> = {
  "my-cluster": { name: "x", shardCount: 3, replicaCount: 1, nodeType: "REDIS_HIGHMEM_XLARGE", sizeGb: 174, transitEncryptionMode: "TRANSIT_ENCRYPTION_MODE_DISABLED", state: "ACTIVE", redisConfigs: {} },
};
const VALKEY: Record<string, Record<string, unknown>> = {
  "my-valkey": { name: "x", shardCount: 2, replicaCount: 1, nodeType: "HIGHMEM_XLARGE", engineVersion: "VALKEY_8_0", engineConfigs: {}, mode: "CLUSTER", state: "ACTIVE" },
};

// metric -> [resource.type, id label, loc label, value generator by aligner]. Values are in the metric's native units.
function value(metric: string, aligner: string, h: number, p: Profile, periodS = 3600): { v: number; int?: boolean } | undefined {
  const o = p === "oversized";
  const r = (lo1: number, hi1: number, lo2: number, hi2: number) => wave(h, o ? lo1 : lo2, o ? hi1 : hi2);
  // DELTA counters: commands per second x seconds in the period. Engine microseconds per call and bytes per command are fixed per profile.
  const calls = r(200, 600, 40000, 90000) * periodS;
  switch (metric) {
    case "redis.googleapis.com/commands/calls":
    case "redis.googleapis.com/cluster/commandstats/total_calls_count":
    case "memorystore.googleapis.com/instance/commandstats/total_calls_count":
      return { v: Math.round(calls), int: true };
    case "redis.googleapis.com/commands/total_time":
    case "redis.googleapis.com/cluster/commandstats/total_usec_count":
    case "memorystore.googleapis.com/instance/commandstats/total_usec_count":
      return { v: Math.round(calls * (o ? 40 : 110)), int: true };
    case "redis.googleapis.com/cluster/stats/total_net_input_bytes_count":
    case "memorystore.googleapis.com/instance/stats/total_net_input_bytes_count":
      return { v: Math.round(calls * 150), int: true };
    case "redis.googleapis.com/cluster/stats/total_net_output_bytes_count":
    case "memorystore.googleapis.com/instance/stats/total_net_output_bytes_count":
      return { v: Math.round(calls * 600), int: true };
    case "redis.googleapis.com/stats/memory/usage_ratio":
    case "redis.googleapis.com/cluster/memory/maximum_utilization":
    case "redis.googleapis.com/cluster/memory/average_utilization":
    case "memorystore.googleapis.com/instance/memory/maximum_utilization":
    case "memorystore.googleapis.com/instance/memory/average_utilization":
      return { v: r(0.1, 0.14, 0.88, 0.99) * (aligner === "ALIGN_MEAN" ? 0.9 : 1) };
    case "redis.googleapis.com/stats/memory/system_memory_usage_ratio":
      return { v: r(0.15, 0.2, 0.82, 0.95) };
    case "redis.googleapis.com/stats/memory/maxmemory":
      return { v: 16 * 1024 ** 3, int: true };
    case "redis.googleapis.com/stats/cpu_utilization_main_thread":
    case "redis.googleapis.com/stats/cpu_utilization":
      return { v: r(1.8, 4.8, 40, 56) * (aligner === "ALIGN_MEAN" ? 0.6 : 1) }; // CPU-seconds in a 60 s sample
    case "redis.googleapis.com/cluster/cpu/maximum_utilization":
    case "redis.googleapis.com/cluster/cpu/average_utilization":
    case "memorystore.googleapis.com/instance/cpu/maximum_utilization":
    case "memorystore.googleapis.com/instance/cpu/average_utilization":
      return { v: r(0.03, 0.08, 0.7, 0.93) * (aligner === "ALIGN_MEAN" ? 0.7 : 1) };
    case "redis.googleapis.com/stats/evicted_keys":
    case "redis.googleapis.com/cluster/stats/total_evicted_keys_count":
    case "memorystore.googleapis.com/instance/stats/total_evicted_keys_count":
      return { v: o ? 0 : aligner === "ALIGN_SUM" ? wave(h, 2000, 9000) : wave(h, 40, 150), int: true };
    case "redis.googleapis.com/stats/cache_hit_ratio":
      return { v: r(0.93, 0.97, 0.6, 0.8) };
    case "redis.googleapis.com/clients/connected":
    case "redis.googleapis.com/cluster/clients/total_connected_clients":
    case "memorystore.googleapis.com/instance/clients/total_connected_clients":
      return { v: Math.round(r(40, 70, 800, 1500)), int: true };
    case "redis.googleapis.com/replication/master/slaves/lag":
    case "redis.googleapis.com/cluster/replication/maximum_ack_lag":
    case "memorystore.googleapis.com/instance/replication/maximum_ack_lag":
      return { v: r(0, 1, 0, 2), int: metric.startsWith("redis.googleapis.com/replication") };
    case "redis.googleapis.com/stats/reject_connections_count":
      return { v: 0, int: true };
    default:
      return undefined;
  }
}

const RESOURCES: Record<string, { type: string; idLabel: string; id: string }> = {
  "redis.googleapis.com/commands": { type: "redis_instance", idLabel: "instance_id", id: "my-redis" },
  "redis.googleapis.com/stats": { type: "redis_instance", idLabel: "instance_id", id: "my-redis" },
  "redis.googleapis.com/clients": { type: "redis_instance", idLabel: "instance_id", id: "my-redis" },
  "redis.googleapis.com/replication": { type: "redis_instance", idLabel: "instance_id", id: "my-redis" },
  "redis.googleapis.com/cluster": { type: "redis.googleapis.com/Cluster", idLabel: "cluster_id", id: "my-cluster" },
  "memorystore.googleapis.com/instance": { type: "memorystore.googleapis.com/Instance", idLabel: "instance_id", id: "my-valkey" },
};

function listen(server: Server): Promise<string> {
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

export async function startGcpFake(o: GcpFakeOptions): Promise<GcpFake> {
  const requests: string[] = [];
  const err = (res: import("node:http").ServerResponse, status: number, st: string, msg = "") => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: status, status: st, message: msg } }));
  };
  const authed = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): boolean => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      err(res, 401, "UNAUTHENTICATED");
      return false;
    }
    return true;
  };
  const config = (table: Record<string, Record<string, unknown>>, kind: string) =>
    createServer((req, res) => {
      requests.push(`${kind} ${req.url}`);
      if (!authed(req, res)) return;
      const m = /^\/v1\/projects\/([^/]+)\/locations\/([^/]+)\/(instances|clusters)\/([^/?]+)$/.exec(req.url ?? "");
      if (!m) return err(res, 404, "NOT_FOUND");
      if (m[1] === "denied-project") return err(res, 403, "PERMISSION_DENIED", "caller lacks redis.instances.get");
      const want = kind === "redis" ? ["instances", "clusters"] : ["instances"];
      const tbl = m[3] === "clusters" ? CLUSTERS : kind === "memorystore" ? VALKEY : INSTANCES;
      void want;
      const doc = tbl[decodeURIComponent(m[4])];
      if (!doc) return err(res, 404, "NOT_FOUND");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(doc));
    });

  const monitoring = createServer((req, res) => {
    requests.push(`monitoring ${req.url}`);
    if (!authed(req, res)) return;
    const u = new URL(req.url ?? "", "http://x");
    const m = /^\/v3\/projects\/([^/]+)\/timeSeries$/.exec(u.pathname);
    if (!m) return err(res, 404, "NOT_FOUND");
    if (m[1] === "denied-project") return err(res, 403, "PERMISSION_DENIED");
    const q = u.searchParams;
    // documented constraints
    const filter = q.get("filter") ?? "";
    const metrics = [...filter.matchAll(/metric\.type\s*=\s*"([^"]+)"/g)].map((x) => x[1]);
    if (metrics.length !== 1) return err(res, 400, "INVALID_ARGUMENT", "filter must specify a single metric type");
    const start = Date.parse(q.get("interval.startTime") ?? "");
    const end = Date.parse(q.get("interval.endTime") ?? "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return err(res, 400, "INVALID_ARGUMENT", "interval");
    const period = /^(\d+)s$/.exec(q.get("aggregation.alignmentPeriod") ?? "");
    if (!period || Number(period[1]) < 60) return err(res, 400, "INVALID_ARGUMENT", "alignmentPeriod must be at least 60 seconds");
    const aligner = q.get("aggregation.perSeriesAligner") ?? "";
    if (!["ALIGN_MAX", "ALIGN_MEAN", "ALIGN_SUM", "ALIGN_MIN", "ALIGN_DELTA", "ALIGN_RATE"].includes(aligner)) return err(res, 400, "INVALID_ARGUMENT", "aligner");
    const reducer = q.get("aggregation.crossSeriesReducer");
    if (reducer !== null && !["REDUCE_SUM", "REDUCE_MEAN", "REDUCE_MAX", "REDUCE_MIN"].includes(reducer)) return err(res, 400, "INVALID_ARGUMENT", "crossSeriesReducer");
    if (q.get("view") !== "FULL" && q.get("view") !== "HEADERS") return err(res, 400, "INVALID_ARGUMENT", "view is required");
    if (Number(q.get("pageSize") ?? "100000") > 100000) return err(res, 400, "INVALID_ARGUMENT", "pageSize");
    const metric = metrics[0];
    const family = Object.keys(RESOURCES).find((k) => metric.startsWith(k));
    if (!family || value(metric, aligner, 0, o.profile) === undefined) return err(res, 400, "INVALID_ARGUMENT", "Cannot find metric(s) that match type");
    if (o.valkeyEvictRejectsSum && metric === "memorystore.googleapis.com/instance/stats/total_evicted_keys_count" && aligner === "ALIGN_SUM") {
      return err(res, 400, "INVALID_ARGUMENT", "aligner not valid for this metric kind");
    }
    // resource filter: must name the fake's instance and the matching resource type, else no series
    const res0 = RESOURCES[family];
    const rt = /resource\.type\s*=\s*"([^"]+)"/.exec(filter)?.[1];
    const rid = new RegExp(`resource\\.labels\\.${res0.idLabel}\\s*=\\s*"([^"]+)"`).exec(filter)?.[1];
    if (rt !== res0.type || rid !== res0.id) {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end("{}");
    }
    if (o.noRoleLabel && /metric\.labels\.role/.test(filter)) {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end("{}");
    }
    // points, newest first (as the API returns them), paginated at 500 points to exercise nextPageToken
    const now = Math.floor(Date.now() / 3600e3) * 3600e3;
    const first = Math.max(start, now - (o.days ?? 14) * 86400e3);
    const step = Number(period[1]) * 1000;
    const pts: unknown[] = [];
    for (let t = Math.floor(now / step) * step; t > first; t -= step) {
      if (t > end) continue;
      const h = (now - t) / 3600e3;
      const val = value(metric, aligner, h, o.profile, step / 1000)!;
      pts.push({ interval: { startTime: new Date(t - step).toISOString(), endTime: new Date(t).toISOString() }, value: val.int ? { int64Value: String(Math.round(val.v)) } : { doubleValue: val.v } });
    }
    const page = Number(q.get("pageToken") ?? "0");
    const slice = pts.slice(page, page + 500);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ timeSeries: [{ metric: { type: metric }, resource: { type: res0.type }, metricKind: "GAUGE", valueType: "DOUBLE", points: slice }], ...(page + 500 < pts.length ? { nextPageToken: String(page + 500) } : {}) }));
  });

  const servers = [config(INSTANCES, "redis"), config(VALKEY, "memorystore"), monitoring];
  const urls = await Promise.all(servers.map(listen));
  return {
    env: { DFLY_GCP_ACCESS_TOKEN: TOKEN, DFLY_GCP_REDIS_URL: urls[0], DFLY_GCP_MEMORYSTORE_URL: urls[1], DFLY_GCP_MONITORING_URL: urls[2] },
    requests,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
    },
  };
}
