import { RedisError } from "./resp.mjs";
import { CollectError, collectLive, openClient } from "./live.mjs";
/** Flat [k, v, k, v ...] array -> object. */
function pairs(arr) {
    const out = {};
    if (!Array.isArray(arr))
        return out;
    for (let i = 0; i + 1 < arr.length; i += 2) {
        if (typeof arr[i] === "string")
            out[arr[i]] = arr[i + 1];
    }
    return out;
}
const str = (v) => (typeof v === "string" ? v : "");
const int = (v) => (typeof v === "number" ? v : undefined);
/**
 * CLUSTER SHARDS (Redis 7+). Endpoint rules from the command docs: a null or empty `endpoint` means
 * "connect to the same address you used for this command, with the port returned"; "?" marks an unknown node.
 */
export function parseShards(reply, seed) {
    if (!Array.isArray(reply))
        return [];
    const out = [];
    for (const shard of reply) {
        const sh = pairs(shard);
        const ranges = Array.isArray(sh.slots) ? sh.slots : [];
        let slots = 0;
        for (let i = 0; i + 1 < ranges.length; i += 2) {
            slots += ranges[i + 1] - ranges[i] + 1;
        }
        for (const raw of Array.isArray(sh.nodes) ? sh.nodes : []) {
            const n = pairs(raw);
            const endpoint = str(n.endpoint);
            const host = endpoint || str(n.hostname) || str(n.ip) || seed.host;
            const port = seed.tls ? (int(n["tls-port"]) ?? int(n.port)) : (int(n.port) ?? int(n["tls-port"]));
            if (endpoint === "?" || !port) {
                // Retain unreadable primaries so snapshot building reports an incomplete audit.
                if (n.role === "master") out.push({ role: "master", slots, error: {
                    code: endpoint === "?" ? "UNKNOWN_ENDPOINT" : "MISSING_PORT",
                    message: "the primary has no usable announced endpoint or port",
                } });
                continue;
            }
            out.push({ role: str(n.role), host, port, slots: str(n.role) === "master" ? slots : 0, health: str(n.health) || undefined });
        }
    }
    return out;
}
async function discoverCluster(opts) {
    const { client } = await openClient(opts);
    try {
        const r = await client.send(["CLUSTER", "SHARDS"]);
        if (r instanceof RedisError) {
            throw new CollectError("this server is not running in cluster mode, or does not allow CLUSTER SHARDS", "NOT_CLUSTER", [
                "drop --all-nodes to evaluate this endpoint only",
            ]);
        }
        const nodes = parseShards(r, opts.target);
        if (nodes.length === 0)
            throw new CollectError("the cluster reported no reachable nodes", "NOT_CLUSTER");
        return nodes;
    }
    finally {
        client.close();
    }
}
/** Read every primary at the same time so their windows line up. Replicas are skipped; unreachable nodes are reported, not fatal. */
export async function collectCluster(opts) {
    const discovered = await discoverCluster(opts);
    const primaries = discovered.filter((n) => n.role === "master");
    opts.log?.(`cluster: ${primaries.length} primaries, ${discovered.length - primaries.length} replicas (replicas are not read)`);
    const results = await Promise.all(primaries.map(async (n) => {
        if (n.error)
            return n;
        try {
            const collection = await collectLive({ ...opts, target: { ...opts.target, host: n.host, port: n.port } });
            return { collection, role: "master", slots: n.slots };
        }
        catch (e) {
            const err = e instanceof CollectError ? { code: e.code, message: e.message } : { code: "UNKNOWN", message: "could not read this node" };
            return { role: "master", slots: n.slots, error: err };
        }
    }));
    if (results.every((r) => !r.collection)) {
        throw new CollectError("none of the cluster's primaries could be read", results[0]?.error?.code ?? "NOT_CLUSTER", [
            "the addresses the cluster announces may not be reachable from here (private IPs); run kv-audit inside that network",
        ]);
    }
    return { nodes: results, hosts: [...new Set(primaries.map((n) => n.host).filter(Boolean))] };
}
