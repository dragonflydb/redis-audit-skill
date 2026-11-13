import { derive } from "./derive.mjs";
import { SCHEMA } from "./schema.mjs";
import { VERSION } from "./version.mjs";
/** Provider is inferred from the host name pattern; only the hint survives, never the host. */
export function providerHint(host) {
    const h = host.toLowerCase();
    if (h.endsWith(".redislabs.com") || h.endsWith(".redns.redis-cloud.com") || h.endsWith(".redis-cloud.com") || h.endsWith(".db.redis.io"))
        return "redis-cloud";
    if (h.endsWith(".upstash.io"))
        return "upstash";
    if (h === "localhost" || h === "127.0.0.1" || h === "::1")
        return "local";
    return "self-hosted-or-unknown";
}
export function buildSnapshot(c, ctx) {
    const derived = derive(c.t0, c.t1, c.window_s);
    const warnings = [...ctx.warnings, ...(c.notes ?? [])];
    if (c.memory_from) {
        derived.memory_scope = c.memory_from.scope;
        derived.memory_scope_shards = c.memory_from.shards;
        warnings.push(`memory_limit_from_redis_cloud_prometheus: maxmemory and used memory are the sum over this database's ${c.memory_from.shards} primary shard(s) of redis_server_maxmemory and redis_server_used_memory, because INFO has no maxmemory`);
    }
    if (c.cpu_override) {
        // Redis Cloud answers INFO's CPU fields with 0.00; the provider's Prometheus endpoint has the real counters, per shard.
        derived.cpu_main_pct = c.cpu_override.pct;
        derived.cpu_source = c.cpu_override.source;
        derived.cpu_metric = c.cpu_override.metric;
        derived.cpu_scope_shards = c.cpu_override.shards;
        derived.cpu_scope = c.cpu_override.scope;
        warnings.push(c.cpu_override.scope === "database"
            ? `cpu_from_redis_cloud_prometheus: busiest of this database's ${c.cpu_override.shards} shard(s) (${c.cpu_override.metric})`
            : `cpu_from_redis_cloud_prometheus: busiest of ${c.cpu_override.shards} shard(s) in the whole subscription (${c.cpu_override.metric}); this database could not be singled out, so it may be another database's shard`);
    }
    if (c.auth_not_required)
        warnings.push("auth_not_required_by_server");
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
/** Cluster snapshot: addresses are used to connect and then dropped; nodes become node-0..N. */
export function buildClusterSnapshot(cc, ctx) {
    const ok = cc.nodes.map((n, i) => ({ n, i })).filter((x) => x.n.collection);
    const first = buildSnapshot(ok[0].n.collection, ctx);
    const nodes = ok.map(({ n, i }) => {
        const node = buildSnapshot(n.collection, ctx).nodes[0];
        return { ...node, id: `node-${i}`, slots: n.slots };
    });
    const unavailable = [...first.unavailable];
    for (const [i, n] of cc.nodes.entries()) {
        if (n.error)
            unavailable.push({ section: `node-${i}`, reason: `unreachable (${n.error.code})` });
    }
    const warnings = [...first.meta.warnings];
    if (cc.nodes.some((n) => n.error))
        warnings.push("some_primaries_unreachable");
    return { ...first, meta: { ...first.meta, modes: ["live", "all-nodes"], warnings }, nodes, unavailable };
}
/** Cloud-only snapshot: no INFO was read, so there are no nodes. Rules that need INFO report insufficient_data. */
export function buildCloudSnapshot(cloud) {
    const engine = cloud.engine === "redis" || cloud.engine === "dragonfly" ? cloud.engine : "unknown";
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
export function cloudHint(cloud) {
    return cloud.product === "prometheus-rediscloud" ? "redis-cloud" : "self-managed (prometheus)";
}
