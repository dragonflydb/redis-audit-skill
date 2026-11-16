import { describe, expect, it } from "./test-expect.mjs";
import { evaluate } from "../skills/redis-audit/engine.mjs";
import { checkCommand } from "../skills/redis-audit/allowlist.mjs";
import { MB, scenario } from "./test-helpers.mjs";

const run = (s, { config, broker, host } = {}) => {
  const snap = scenario({ host, ...s });
  if (config) snap.nodes[0].extras.t0.config = config; // the collector reads settings on the first read of the sample
  if (broker) snap.nodes[0].extras.t0.broker = broker;
  const ev = evaluate(snap);
  return (id) => ev.findings.find((f) => f.rule === id);
};

describe("PERSIST-CFG", () => {
  it("fires on appendfsync always, is fine otherwise, and says when settings were not read", () => {
    expect(run({}, { config: { appendonly: "yes", appendfsync: "always" } })("PERSIST-CFG").status).toBe("firing");
    expect(run({}, { config: { appendonly: "yes", appendfsync: "everysec" } })("PERSIST-CFG").status).toBe("ok");
    expect(run({})("PERSIST-CFG").status).toBe("insufficient_data");
  });
});

describe("MAXMEM-UNSET", () => {
  it("fires only on a self-hosted instance with no limit", () => {
    const f = run({ maxmemory: 0, host: "cache.internal" })("MAXMEM-UNSET");
    expect(f.status).toBe("firing");
    expect(f.severity).toBe("warn");
    expect(run({ maxmemory: 0, host: "localhost" })("MAXMEM-UNSET").severity).toBe("info");
    expect(run({ maxmemory: 0, host: "x.db.redis.io" })("MAXMEM-UNSET").status).toBe("ok"); // Redis Cloud: the service sets it
    expect(run({ maxmemory: 100 * MB })("MAXMEM-UNSET").status).toBe("ok");
  });
});

describe("EVICT-SAMPLES", () => {
  const evicting = { maxmemory: 1000 * MB, used: 990 * MB, evictPerSec: 100, policy: "allkeys-lru" };
  it("suggests more samples only while evicting under an LRU/LFU policy with a low value", () => {
    expect(run(evicting, { config: { "maxmemory-samples": "5" } })("EVICT-SAMPLES").status).toBe("firing");
    expect(run(evicting, { config: { "maxmemory-samples": "10" } })("EVICT-SAMPLES").status).toBe("ok");
    expect(run({ ...evicting, policy: "allkeys-random" }, { config: { "maxmemory-samples": "5" } })("EVICT-SAMPLES").status).toBe("ok");
    expect(run({ maxmemory: 1000 * MB, used: 100 * MB })("EVICT-SAMPLES").status).toBe("ok");
    expect(run(evicting)("EVICT-SAMPLES").status).toBe("insufficient_data");
  });
});

describe("BUF-OMEM", () => {
  it("is quiet when buffers are small", () => {
    expect(run({})("BUF-OMEM").status).toBe("ok");
  });
});

describe("CELERY-BROKER", () => {
  const broker = { celery_queue: 120, unacked_index: 3, unacked: 3 };
  it("fires when broker keys exist under an evicting policy, not under noeviction or without a queue", () => {
    expect(run({ policy: "allkeys-lru" }, { broker })("CELERY-BROKER").status).toBe("firing");
    expect(run({ policy: "noeviction" }, { broker })("CELERY-BROKER").status).toBe("ok");
    expect(run({ policy: "allkeys-lru" }, { broker: { celery_queue: 0, unacked_index: 0, unacked: 0 } })("CELERY-BROKER").status).toBe("ok");
    expect(run({})("CELERY-BROKER").status).toBe("insufficient_data");
  });
});

describe("CELERY-BROKER on a cluster", () => {
  it("says it does not apply on a cluster-enabled node, instead of reporting missing data", () => {
    const snap = scenario({});
    for (const n of snap.nodes) {
      n.t0.cluster_enabled = true;
      n.t1.cluster_enabled = true;
    }
    const f = evaluate(snap).findings.find((x) => x.rule === "CELERY-BROKER");
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/does not apply.*Redis Cluster/);
  });
  it("still reports missing data on a standalone node that has no queue sizes", () => {
    const f = run({})("CELERY-BROKER");
    expect(f.status).toBe("insufficient_data");
    expect(f.summary).not.toMatch(/cluster/i);
  });
});

describe("the allowlist", () => {
  it("allows the new settings and only Celery's default broker keys, by size", () => {
    expect(checkCommand(["CONFIG", "GET", "maxmemory-samples"]).ok).toBe(true);
    expect(checkCommand(["LLEN", "celery"]).ok).toBe(true);
    expect(checkCommand(["ZCARD", "unacked_index"]).ok).toBe(true);
    expect(checkCommand(["HLEN", "unacked"]).ok).toBe(true);
    expect(checkCommand(["LLEN", "session:42"]).ok).toBe(false);
    expect(checkCommand(["LRANGE", "celery", "0", "-1"]).ok).toBe(false);
    expect(checkCommand(["HGETALL", "unacked"]).ok).toBe(false);
  });
});
