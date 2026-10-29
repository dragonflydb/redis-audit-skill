import { RedisError, type Reply } from "../redis/resp.js";
import type { Resolved } from "../redis/credentials.js";
import { CollectError, collectLive, openClient, type LiveOptions, type NodeCollection } from "./live.js";

export interface ClusterNode {
  role: string;
  host: string;
  port: number;
  slots: number;
  health?: string;
}

/** Flat [k, v, k, v ...] array -> object. */
function pairs(arr: Reply): Record<string, Reply> {
  const out: Record<string, Reply> = {};
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i + 1 < arr.length; i += 2) {
    if (typeof arr[i] === "string") out[arr[i] as string] = arr[i + 1];
  }
  return out;
}

const str = (v: Reply | undefined): string => (typeof v === "string" ? v : "");
const int = (v: Reply | undefined): number | undefined => (typeof v === "number" ? v : undefined);

/**
 * CLUSTER SHARDS (Redis 7+/Valkey 7.2+). Endpoint rules from the command docs: a null or empty `endpoint` means
 * "connect to the same address you used for this command, with the port returned"; "?" marks an unknown node.
 */
export function parseShards(reply: Reply, seed: Pick<Resolved, "host" | "tls">): ClusterNode[] {
  if (!Array.isArray(reply)) return [];
  const out: ClusterNode[] = [];
  for (const shard of reply) {
    const sh = pairs(shard);
    const ranges = Array.isArray(sh.slots) ? sh.slots : [];
    let slots = 0;
    for (let i = 0; i + 1 < ranges.length; i += 2) {
      slots += (ranges[i + 1] as number) - (ranges[i] as number) + 1;
    }
    for (const raw of Array.isArray(sh.nodes) ? sh.nodes : []) {
      const n = pairs(raw);
      const endpoint = str(n.endpoint);
      if (endpoint === "?") continue; // misconfigured announced hostname: treat as unknown
      const host = endpoint || str(n.hostname) || str(n.ip) || seed.host;
      const port = seed.tls ? (int(n["tls-port"]) ?? int(n.port)) : (int(n.port) ?? int(n["tls-port"]));
      if (!port) continue;
      out.push({ role: str(n.role), host, port, slots: str(n.role) === "master" ? slots : 0, health: str(n.health) || undefined });
    }
  }
  return out;
}

export async function discoverCluster(opts: LiveOptions): Promise<ClusterNode[]> {
  const { client } = await openClient(opts);
  try {
    const r = await client.send(["CLUSTER", "SHARDS"]);
    if (r instanceof RedisError) {
      throw new CollectError("this server is not running in cluster mode, or does not allow CLUSTER SHARDS", "NOT_CLUSTER", [
        "drop --all-nodes to evaluate this endpoint only",
      ]);
    }
    const nodes = parseShards(r, opts.target);
    if (nodes.length === 0) throw new CollectError("the cluster reported no reachable nodes", "NOT_CLUSTER");
    return nodes;
  } finally {
    client.close();
  }
}

export interface ClusterCollection {
  /** addresses used to connect. Kept only so the privacy check can prove they were dropped. */
  hosts: string[];
  nodes: { collection?: NodeCollection; role: string; slots: number; error?: { code: string; message: string } }[];
}

/** Read every primary at the same time so their windows line up. Replicas are skipped; unreachable nodes are reported, not fatal. */
export async function collectCluster(opts: LiveOptions): Promise<ClusterCollection> {
  const discovered = await discoverCluster(opts);
  const primaries = discovered.filter((n) => n.role === "master");
  opts.log?.(`cluster: ${primaries.length} primaries, ${discovered.length - primaries.length} replicas (replicas are not read)`);
  const results = await Promise.all(
    primaries.map(async (n) => {
      try {
        const collection = await collectLive({ ...opts, target: { ...opts.target, host: n.host, port: n.port } });
        return { collection, role: "master", slots: n.slots };
      } catch (e) {
        const err = e instanceof CollectError ? { code: e.code, message: e.message } : { code: "UNKNOWN", message: "could not read this node" };
        return { role: "master", slots: n.slots, error: err };
      }
    }),
  );
  if (results.every((r) => !r.collection)) {
    throw new CollectError("none of the cluster's primaries could be read", results[0].error?.code ?? "UNREACHABLE", [
      "the addresses the cluster announces may not be reachable from here (private IPs); run dfly inside that network",
    ]);
  }
  return { nodes: results, hosts: [...new Set(primaries.map((n) => n.host))] };
}
