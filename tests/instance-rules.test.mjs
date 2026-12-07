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

describe("SIDEKIQ-QUEUES", () => {
  // Invented sizes; queue names are never stored, only counts and sizes.
  const quiet = { queues: 2, queues_read: 2, enqueued: 40, largest_queue: 30, retry: 3, schedule: 5, dead: 1 };
  const runSk = (s, t0, t1 = t0, engine) => {
    const snap = scenario(s);
    snap.nodes[0].extras.t0.sidekiq = t0;
    snap.nodes[0].extras.t1.sidekiq = t1;
    if (engine) for (const k of ["t0", "t1"]) snap.nodes[0][k].engine = engine;
    return evaluate(snap).findings.find((f) => f.rule === "SIDEKIQ-QUEUES");
  };
  it("says the sizes were not read when there is no Sidekiq data", () => {
    expect(run({})("SIDEKIQ-QUEUES").status).toBe("insufficient_data");
  });
  it("is fine when no Sidekiq queue or set has entries, whatever the policy", () => {
    const none = { queues: 0, queues_read: 0, enqueued: 0, largest_queue: 0, retry: 0, schedule: 0, dead: 0 };
    expect(runSk({ policy: "allkeys-lru" }, none).status).toBe("ok");
  });
  it("fires high when Sidekiq keys exist under an evicting policy, and is fine under noeviction", () => {
    const f = runSk({ policy: "allkeys-lru" }, quiet);
    expect(f.status).toBe("firing");
    expect(f.severity).toBe("high");
    expect(runSk({ policy: "noeviction" }, quiet).status).toBe("ok");
  });
  it("warns on a backlog at or over the threshold", () => {
    const f = runSk({ policy: "noeviction" }, { ...quiet, enqueued: 25_000, largest_queue: 24_000 });
    expect(f.status).toBe("firing");
    expect(f.severity).toBe("warn");
    expect(f.summary).toMatch(/25000 jobs are waiting/);
  });
  it("warns when jobs died during the sample window, or the dead set is near its default cap", () => {
    const grew = runSk({ policy: "noeviction" }, quiet, { ...quiet, dead: 9 });
    expect(grew.status).toBe("firing");
    expect(grew.severity).toBe("warn");
    expect(grew.summary).toMatch(/8 jobs died/);
    const full = runSk({ policy: "noeviction" }, { ...quiet, dead: 9_500 });
    expect(full.status).toBe("firing");
    expect(full.summary).toMatch(/dead set/);
  });
  it("notes a large retry set as info", () => {
    const f = runSk({ policy: "noeviction" }, { ...quiet, retry: 2_000 });
    expect(f.status).toBe("firing");
    expect(f.severity).toBe("info");
  });
  it("says when only some queues were read", () => {
    const f = runSk({ policy: "noeviction" }, { ...quiet, queues: 30, queues_read: 20 });
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/20 of 30 queues/);
  });
  it("still checks sizes on Dragonfly but leaves the eviction policy out", () => {
    expect(runSk({ policy: "allkeys-lru" }, quiet, quiet, "dragonfly").status).toBe("ok");
    expect(runSk({ policy: "allkeys-lru" }, { ...quiet, enqueued: 25_000 }, undefined, "dragonfly").severity).toBe("warn");
  });
  it("says it does not apply on a cluster-enabled node", () => {
    const snap = scenario({});
    for (const n of snap.nodes) n.t0.cluster_enabled = n.t1.cluster_enabled = true;
    const f = evaluate(snap).findings.find((x) => x.rule === "SIDEKIQ-QUEUES");
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/does not apply.*Redis Cluster/);
  });
});

describe("the allowlist for Sidekiq", () => {
  it("allows only Sidekiq's queue set, queue lists and job sets, by size", () => {
    expect(checkCommand(["SMEMBERS", "queues"]).ok).toBe(true);
    expect(checkCommand(["LLEN", "queue:default"]).ok).toBe(true);
    expect(checkCommand(["LLEN", "queue:low-priority.v2"]).ok).toBe(true);
    for (const k of ["retry", "schedule", "dead"]) expect(checkCommand(["ZCARD", k]).ok, k).toBe(true);
    expect(checkCommand(["SMEMBERS", "users"]).ok).toBe(false);
    expect(checkCommand(["SMEMBERS", "queues", "x"]).ok).toBe(false);
    expect(checkCommand(["LLEN", "queue:"]).ok).toBe(false);
    expect(checkCommand(["LLEN", "queue:a b"]).ok).toBe(false);
    expect(checkCommand(["LLEN", "queues"]).ok).toBe(false);
    expect(checkCommand(["LLEN", `queue:${"x".repeat(200)}`]).ok).toBe(false);
    expect(checkCommand(["ZCARD", "leaderboard"]).ok).toBe(false);
    expect(checkCommand(["LRANGE", "queue:default", "0", "-1"]).ok).toBe(false);
    expect(checkCommand(["ZRANGE", "dead", "0", "-1"]).ok).toBe(false);
  });
});
