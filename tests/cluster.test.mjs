import { describe, expect, it } from "./test-expect.mjs";
import { createServer } from "node:net";
import { collectCluster, parseShards } from "../skills/kv-audit/cluster.mjs";
import { collectLive } from "../skills/kv-audit/live.mjs";
import { buildClusterSnapshot, buildSnapshot } from "../skills/kv-audit/build.mjs";
import { evaluate } from "../skills/kv-audit/engine.mjs";
import { parseReply } from "../skills/kv-audit/resp.mjs";
import { MB, infoText, scenario } from "./test-helpers.mjs";
const node = (o) => Object.entries(o).flat();
const shard = (slots, nodes) => ["slots", slots, "nodes", nodes];
describe("parseShards (CLUSTER SHARDS semantics from the Redis docs)", () => {
    const seed = { host: "seed.example.com", tls: false };
    it("reads primaries, replicas, slot counts and ports", () => {
        const r = [
            shard([0, 5460], [node({ id: "a", port: 7001, ip: "10.0.0.1", endpoint: "10.0.0.1", role: "master", health: "online" }), node({ id: "b", port: 7004, ip: "10.0.0.4", endpoint: "10.0.0.4", role: "replica", health: "online" })]),
            shard([5461, 10922], [node({ id: "c", port: 7002, ip: "10.0.0.2", endpoint: "10.0.0.2", role: "master" })]),
        ];
        const n = parseShards(r, seed);
        expect(n.filter((x) => x.role === "master").map((x) => [x.host, x.port, x.slots])).toEqual([
            ["10.0.0.1", 7001, 5461],
            ["10.0.0.2", 7002, 5462],
        ]);
        expect(n.find((x) => x.role === "replica")?.slots).toBe(0);
    });
    it("empty or null endpoint means: use the address we connected to, with the returned port", () => {
        const r = [shard([0, 16383], [node({ id: "a", port: 7001, endpoint: "", role: "master" }), node({ id: "b", port: 7002, endpoint: null, role: "master" })])];
        expect(parseShards(r, seed).map((x) => [x.host, x.port])).toEqual([["seed.example.com", 7001], ["seed.example.com", 7002]]);
    });
    it("retains a primary whose endpoint is '?' as unavailable", () => {
        const r = [shard([0, 100], [node({ id: "a", port: 7001, endpoint: "?", role: "master" })])];
        expect(parseShards(r, seed)).toMatchObject([{ role: "master", slots: 101, error: { code: "UNKNOWN_ENDPOINT" } }]);
    });
    it("retains primaries with missing or zero ports as unavailable, while skipping unknown replicas", () => {
        for (const port of [undefined, 0]) {
            const r = [shard([0, 100], [node({ endpoint: "private.example.com", role: "master", ...(port === undefined ? {} : { port }) })])];
            expect(parseShards(r, seed)).toMatchObject([{ role: "master", slots: 101, error: { code: "MISSING_PORT" } }]);
        }
        const r = [shard([0, 100], [node({ endpoint: "?", role: "replica", port: 7001 })])];
        expect(parseShards(r, seed)).toEqual([]);
    });
    it("prefers tls-port when the seed uses TLS", () => {
        const r = [shard([0, 10], [node({ id: "a", port: 7001, "tls-port": 7101, endpoint: "h", role: "master" })])];
        expect(parseShards(r, { host: "h", tls: true })[0].port).toBe(7101);
        expect(parseShards(r, { host: "h", tls: false })[0].port).toBe(7001);
    });
});

// Exercise discovery, live collection, snapshot building and DF-FIT together, including skipped-primary diagnostics.
async function fakeCluster(extraNodes = [], includeReachable = true, cpuPct = 100) {
    const encode = (v) => Array.isArray(v) ? `*${v.length}\r\n${v.map(encode).join("")}`
        : typeof v === "number" ? `:${v}\r\n` : `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
    const info = (i) => infoText({
        redis_version: "7.4.12", redis_mode: "cluster", role: "master", uptime_in_seconds: 1000 + i,
        maxmemory: 1000 * MB, used_memory: 100 * MB, maxmemory_policy: "noeviction",
        used_cpu_sys_main_thread: 100 + i * cpuPct / 200, used_cpu_user_main_thread: 100 + i * cpuPct / 200,
        total_commands_processed: 100 + i * 10000, total_connections_received: 10, rejected_connections: 0,
        connected_clients: 2, maxclients: 10000, evicted_keys: 0,
    }, { commands: { get: [100 + i * 10000, 800 + i * 80000] } }) + "# Cluster\r\ncluster_enabled:1\r\n";
    const sockets = new Set();
    const received = [];
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
        let pending = Buffer.alloc(0);
        let reads = 0;
        socket.on("data", (chunk) => {
            pending = Buffer.concat([pending, chunk]);
            let parsed;
            while ((parsed = parseReply(pending))) {
                pending = pending.subarray(parsed.next);
                const [cmd, sub] = parsed.value;
                received.push(cmd);
                let reply = [];
                if (cmd === "PING") reply = "PONG";
                else if (cmd === "INFO") reply = info(reads++);
                else if (cmd === "CLUSTER" && sub === "SHARDS") reply = [
                    ...(includeReachable ? [shard([0, 9999], [node({ endpoint: "127.0.0.1", port: server.address().port, role: "master" })])] : []),
                    ...extraNodes.map((n) => shard([10000, 16383], [node(n)])),
                ];
                else if (cmd === "CLUSTER" && sub === "INFO") reply = "cluster_state:ok\r\n";
                else if (cmd === "DBSIZE" || cmd === "SLOWLOG") reply = 0;
                socket.write(encode(reply));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        opts: { target: { host: "127.0.0.1", port: server.address().port, tls: false }, sampleS: 0, timeoutMs: 1000 },
        received,
        close: () => new Promise((resolve) => {
            for (const s of sockets) s.destroy();
            server.close(resolve);
        }),
    };
}

describe("cluster discovery and DF-FIT", () => {
    for (const cpuPct of [95, 5]) it(`requires discovery before judging a single cluster endpoint at ${cpuPct}% CPU`, async () => {
        const fake = await fakeCluster([{ endpoint: "?", port: 7001, role: "master" }], true, cpuPct);
        try {
            const c = await collectLive(fake.opts);
            const s = buildSnapshot(c, { host: "127.0.0.1", warnings: [] });
            expect(s.nodes[0].t1.cluster_enabled).toBe(true);
            expect(s.meta.modes).not.toContain("all-nodes");
            expect(s.meta.warnings).not.toContain("some_primaries_unreachable");
            const f = evaluate(s).findings.find((f) => f.rule === "DF-FIT");
            expect(f.status).toBe("insufficient_data");
            expect(f.summary).toMatch(/--all-nodes/);
        } finally {
            await fake.close();
        }
    });
    for (const cpuPct of [95, 5]) it(`keeps an unreadable primary inconclusive when reachable CPU is ${cpuPct}%`, async () => {
        for (const [missing, code] of [[{ endpoint: "?", port: 7001 }, "UNKNOWN_ENDPOINT"], [{ endpoint: "private-primary.example.com" }, "MISSING_PORT"]]) {
            const fake = await fakeCluster([{ ...missing, role: "master" }], true, cpuPct);
            try {
                const c = await collectCluster(fake.opts);
                expect(c.nodes).toHaveLength(2);
                expect(c.nodes[1].error.code).toBe(code);
                expect(c.hosts).toEqual(["127.0.0.1"]);
                expect(fake.received.filter((cmd) => cmd === "INFO")).toHaveLength(2);
                const s = buildClusterSnapshot(c, { host: "127.0.0.1", warnings: [] });
                expect(s.meta.warnings).toContain("some_primaries_unreachable");
                expect(s.unavailable).toContainEqual({ section: "node-1", reason: `unreachable (${code})` });
                expect(evaluate(s).findings.find((f) => f.rule === "DF-FIT").status).toBe("insufficient_data");
                expect(JSON.stringify(s)).not.toMatch(/127\.0\.0\.1|private-primary\.example\.com/);
            } finally {
                await fake.close();
            }
        }
    });
    it("still recommends from a complete busy primary even when a replica has no endpoint", async () => {
        const fake = await fakeCluster([{ endpoint: "?", port: 7001, role: "replica" }]);
        try {
            const c = await collectCluster(fake.opts);
            const s = buildClusterSnapshot(c, { host: "127.0.0.1", warnings: [] });
            expect(c.nodes).toHaveLength(1);
            expect(s.meta.warnings).not.toContain("some_primaries_unreachable");
            expect(evaluate(s).findings.find((f) => f.rule === "DF-FIT").status).toBe("firing");
        } finally {
            await fake.close();
        }
    });
    it("fails clearly when no primary has a usable endpoint", async () => {
        const fake = await fakeCluster([{ endpoint: "?", port: 7001, role: "master" }], false);
        try {
            await expect(collectCluster(fake.opts)).rejects.toMatchObject({ code: "UNKNOWN_ENDPOINT" });
            expect(fake.received).not.toContain("INFO");
        } finally {
            await fake.close();
        }
    });
});
function cluster(perNode, unreachable = []) {
    const nodes = perNode.map((p, i) => {
        if (unreachable.includes(i))
            return { role: "master", slots: 5000, error: { code: "UNREACHABLE", message: "connection refused" } };
        const s = scenario({ ...p, host: `10.0.0.${i + 1}` }).nodes[0];
        const collection = { t0: s.t0, t1: s.t1, window_s: s.derived.window_s, extras0: s.extras.t0, extras1: s.extras.t1, probes: s.probes };
        return { collection, role: "master", slots: 5461 };
    });
    const snap = buildClusterSnapshot({ nodes }, { host: "seed.internal", warnings: [] });
    const ev = evaluate(snap);
    snap.findings = ev.findings;
    return snap;
}
const find = (s, id) => s.findings.find((f) => f.rule === id);
describe("cluster snapshot", () => {
    it("cannot call the cluster quiet when a primary's CPU is missing or unusable", () => {
        for (const invalid of [{ cpu_source: "process" }, { cpu_main_pct: undefined }, { cpu_main_pct: 100.01 }]) {
            const s = cluster([{ cpuPct: 5 }, { cpuPct: 95 }]);
            for (const n of s.nodes) n.t1.cluster_enabled = true;
            Object.assign(s.nodes[1].derived, invalid);
            const f = evaluate(s).findings.find((f) => f.rule === "DF-FIT");
            expect(f.status).toBe("insufficient_data");
            expect(f.summary).toMatch(/CPU is missing or unusable/);
            expect(f.evidence).toMatchObject({ cpu_main_pct: 5, cpu_node: "node-0" });
        }
    });
    it("preserves fully measured quiet verdicts and a known busy primary's signal", () => {
        const quiet = find(cluster([{ cpuPct: 5 }, { cpuPct: 10 }]), "DF-FIT");
        expect(quiet.status).toBe("ok");
        expect(quiet.summary).toMatch(/not CPU-bound/);
        const busy = cluster([{ cpuPct: 95 }, { cpuPct: 10 }]);
        busy.nodes[1].derived.cpu_source = "process";
        expect(evaluate(busy).findings.find((f) => f.rule === "DF-FIT").status).toBe("firing");
    });
    it("has no addresses and numbers nodes node-0..N", () => {
        const s = cluster([{ opsPerSec: 1000 }, { opsPerSec: 1000 }, { opsPerSec: 1000 }]);
        expect(s.nodes.map((n) => n.id)).toEqual(["node-0", "node-1", "node-2"]);
        expect(JSON.stringify(s)).not.toMatch(/10\.0\.0\.\d|seed\.internal/);
        expect(s.meta.modes).toContain("all-nodes");
    });
    it("hot key: traffic is skewed while data is even", () => {
        const f = find(cluster([{ opsPerSec: 9000 }, { opsPerSec: 1000 }, { opsPerSec: 1000 }]), "CLUSTER-SKEW");
        expect(f.status).toBe("firing");
        expect(f.summary).toMatch(/node-0/);
        expect(f.summary).toMatch(/hot key or hot slot/);
    });
    it("uneven slots/big keys: data is skewed while traffic is even", () => {
        const f = find(cluster([{ opsPerSec: 2000, used: 900 * MB }, { opsPerSec: 2000, used: 100 * MB }, { opsPerSec: 2000, used: 100 * MB }]), "CLUSTER-SKEW");
        expect(f.status).toBe("firing");
        expect(f.summary).toMatch(/uneven slot assignment or very large keys/);
    });
    it("even load is fine; tiny load is not judged", () => {
        expect(find(cluster([{ opsPerSec: 2000 }, { opsPerSec: 2100 }, { opsPerSec: 1900 }]), "CLUSTER-SKEW").status).toBe("ok");
        expect(find(cluster([{ opsPerSec: 30 }, { opsPerSec: 2 }, { opsPerSec: 1 }]), "CLUSTER-SKEW").summary).toMatch(/too low to judge/);
    });
    it("reports one finding per rule, naming the node when it fires", () => {
        const s = cluster([{ used: 995 * MB, evictPerSec: 300, policy: "allkeys-lru" }, { used: 100 * MB }, { used: 100 * MB }]);
        const ev = s.findings.filter((f) => f.rule === "MEM-EVICTING");
        expect(ev).toHaveLength(1);
        expect(ev[0].node).toBe("node-0");
        expect(s.findings.filter((f) => f.rule === "CPU-MAIN")).toHaveLength(1);
    });
    it("headroom is taken from the hottest shard", () => {
        const h = find(cluster([{ used: 100 * MB, cpuPct: 5 }, { used: 970 * MB, cpuPct: 5 }, { used: 100 * MB, cpuPct: 5 }]), "HEADROOM");
        expect(h.node).toBe("node-1");
        expect(h.evidence?.breaks_first).toBe("memory");
    });
    it("an unreachable primary is reported, not fatal, and is never silently ignored", () => {
        const s = cluster([{ opsPerSec: 1000 }, { opsPerSec: 1000 }, { opsPerSec: 1000 }], [2]);
        expect(s.nodes).toHaveLength(2);
        expect(s.unavailable).toContainEqual({ section: "node-2", reason: "unreachable (UNREACHABLE)" });
        expect(s.meta.warnings).toContain("some_primaries_unreachable");
    });
});
