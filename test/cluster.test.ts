import { describe, expect, it } from "vitest";
import { parseShards } from "../src/collect/cluster.js";
import { buildClusterSnapshot, type Snapshot } from "../src/snapshot/build.js";
import { evaluate } from "../src/rules/engine.js";
import { MB, scenario } from "./helpers.js";
import type { Reply } from "../src/redis/resp.js";
import type { ClusterCollection } from "../src/collect/cluster.js";
import type { NodeCollection } from "../src/collect/live.js";

const node = (o: Record<string, Reply>): Reply => Object.entries(o).flat() as Reply;
const shard = (slots: number[], nodes: Reply[]): Reply => ["slots", slots, "nodes", nodes];

describe("parseShards (CLUSTER SHARDS semantics from the Redis docs)", () => {
  const seed = { host: "seed.example.com", tls: false };

  it("reads primaries, replicas, slot counts and ports", () => {
    const r = [
      shard([0, 5460], [node({ id: "a", port: 7001, ip: "10.0.0.1", endpoint: "10.0.0.1", role: "master", health: "online" }), node({ id: "b", port: 7004, ip: "10.0.0.4", endpoint: "10.0.0.4", role: "replica", health: "online" })]),
      shard([5461, 10922], [node({ id: "c", port: 7002, ip: "10.0.0.2", endpoint: "10.0.0.2", role: "master" })]),
    ] as Reply;
    const n = parseShards(r, seed);
    expect(n.filter((x) => x.role === "master").map((x) => [x.host, x.port, x.slots])).toEqual([
      ["10.0.0.1", 7001, 5461],
      ["10.0.0.2", 7002, 5462],
    ]);
    expect(n.find((x) => x.role === "replica")?.slots).toBe(0);
  });

  it("empty or null endpoint means: use the address we connected to, with the returned port", () => {
    const r = [shard([0, 16383], [node({ id: "a", port: 7001, endpoint: "", role: "master" }), node({ id: "b", port: 7002, endpoint: null as unknown as string, role: "master" })])] as Reply;
    expect(parseShards(r, seed).map((x) => [x.host, x.port])).toEqual([["seed.example.com", 7001], ["seed.example.com", 7002]]);
  });

  it("skips nodes whose endpoint is '?' (unknown)", () => {
    const r = [shard([0, 100], [node({ id: "a", port: 7001, endpoint: "?", role: "master" })])] as Reply;
    expect(parseShards(r, seed)).toEqual([]);
  });

  it("prefers tls-port when the seed uses TLS", () => {
    const r = [shard([0, 10], [node({ id: "a", port: 7001, "tls-port": 7101, endpoint: "h", role: "master" })])] as Reply;
    expect(parseShards(r, { host: "h", tls: true })[0].port).toBe(7101);
    expect(parseShards(r, { host: "h", tls: false })[0].port).toBe(7001);
  });
});

function cluster(perNode: Parameters<typeof scenario>[0][], unreachable: number[] = []): Snapshot {
  const nodes: ClusterCollection["nodes"] = perNode.map((p, i) => {
    if (unreachable.includes(i)) return { role: "master", slots: 5000, error: { code: "UNREACHABLE", message: "connection refused" } };
    const s = scenario({ ...p, host: `10.0.0.${i + 1}` }).nodes[0];
    const collection: NodeCollection = { t0: s.t0, t1: s.t1, window_s: s.derived.window_s, extras0: s.extras.t0, extras1: s.extras.t1, probes: s.probes };
    return { collection, role: "master", slots: 5461 };
  });
  const snap = buildClusterSnapshot({ nodes }, { host: "seed.internal", warnings: [] });
  const ev = evaluate(snap);
  snap.findings = ev.findings;
  return snap;
}
const find = (s: Snapshot, id: string) => s.findings.find((f) => f.rule === id)!;

describe("cluster snapshot", () => {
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
