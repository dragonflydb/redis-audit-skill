import { describe, expect, it } from "./test-expect.mjs";
import { evaluate } from "../skills/kv-audit/engine.mjs";
import { buildSnapshot } from "../skills/kv-audit/build.mjs";
import { derive } from "../skills/kv-audit/derive.mjs";
import { parseExposition, shardMemory } from "../skills/kv-audit/redis-cloud-prom.mjs";
import { MB, scenario } from "./test-helpers.mjs";

const finding = (s) => evaluate(s).findings.find((f) => f.rule === "DF-FIT");
const fit = (s) => finding(scenario(s));
// A saturated command thread with plenty of memory and a clean command mix.
const cpuBound = { maxmemory: 8000 * MB, used: 800 * MB, cpuPct: 97, opsPerSec: 120_000, mix: { get: 100_000, set: 20_000 } };
const edited = (edit) => {
  const s = scenario(cpuBound);
  const n = s.nodes[0];
  edit(n);
  n.derived = derive(n.t0, n.t1, 60);
  return s;
};

describe("DF-FIT: Dragonfly is mentioned only on measured evidence", () => {
  it("fires when the command thread is saturated, memory is fine and nothing blocks", () => {
    const f = fit(cpuBound);
    expect(f.status).toBe("firing");
    expect(f.summary).toMatch(/load test/);
    expect(f.confidence).toBe("needs_history"); // one window, host cores unknown
    expect(f.caveat).toMatch(/idle cores are not measured/);
  });
  it("is silent on a quiet instance", () => {
    const f = fit({ ...cpuBound, cpuPct: 20, opsPerSec: 2000 });
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/^Dragonfly not indicated: .*not CPU-bound/);
  });
  it("is silent when memory is the limit", () => {
    const f = fit({ ...cpuBound, maxmemory: 1000 * MB, used: 990 * MB, evictPerSec: 100 });
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/memory pressure/);
  });
  it("a few KEYS calls do not hide the signal, but are named as a fix", () => {
    const f = fit({ ...cpuBound, mix: { get: 100_000, set: 20_000, keys: 5 } });
    expect(f.status).toBe("firing");
    expect(f.caveat).toMatch(/KEYS ran during the window but take .* command time: fix them too/);
  });
  it("is silent when O(N) commands take a real share of command time", () => {
    const f = fit({ ...cpuBound, mix: { get: 1000, keys: 1000 } }); // the helper charges 8 us per call for every command, so equal calls = equal time: 50%
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/self-inflicted.*O\(N\) commands are 50% of command time/);
  });
  it("is silent when the commands in use are unsupported on Dragonfly", () => {
    const f = fit({ ...cpuBound, mix: { get: 100_000, fcall: 500 } });
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/unsupported on Dragonfly: fcall/);
  });
});

describe("DF-FIT prerequisites", () => {
  it("requires measured memory usage, a configured limit and eviction counters", () => {
    for (const field of ["used_memory", "maxmemory", "evicted_keys"]) {
      const s = edited((n) => {
        for (const sample of [n.t0, n.t1]) {
          delete (field === "evicted_keys" ? sample.stats : sample.memory)[field];
          sample.memory.total_system_memory = 16000 * MB; // host RAM is not an instance limit
        }
      });
      expect(finding(s).status, field).toBe("insufficient_data");
      expect(finding(s).summary, field).toMatch(/memory|eviction/);
    }
  });
  it("cannot use another node's memory measurement to fill a gap", () => {
    const s = scenario(cpuBound);
    const missing = edited((n) => { delete n.t1.memory.maxmemory; }).nodes[0];
    s.nodes.push({ ...missing, id: "node-1" });
    expect(finding(s).status).toBe("insufficient_data");
  });
  it("keeps an incomplete cluster audit inconclusive", () => {
    const s = scenario(cpuBound);
    s.meta.warnings.push("some_primaries_unreachable");
    expect(finding(s).status).toBe("insufficient_data");
  });
  it("cannot call an incomplete cluster non-CPU-bound just because reachable primaries are quiet", () => {
    const s = scenario({ ...cpuBound, cpuPct: 5 });
    s.meta.warnings.push("some_primaries_unreachable");
    const f = finding(s);
    expect(f.status).toBe("insufficient_data");
    expect(f.summary).toMatch(/some primaries were unreachable/);
    expect(f.summary).not.toMatch(/not CPU-bound/);
  });
  it("recognises cluster mode even when INFO omits the cluster-enabled flag", () => {
    const s = edited((n) => { n.t1.mode = "cluster"; n.t1.cluster_enabled = false; });
    const f = finding(s);
    expect(f.status).toBe("insufficient_data");
    expect(f.summary).toMatch(/--all-nodes/);
  });
  it("does not label process CPU as a saturated command thread", () => {
    const s = edited((n) => {
      n.t0.cpu = { used_cpu_sys: 100, used_cpu_user: 100 };
      n.t1.cpu = { used_cpu_sys: 160, used_cpu_user: 190 };
    });
    expect(s.nodes[0].derived).toMatchObject({ cpu_main_pct: 250, cpu_source: "process" });
    expect(finding(s).status).toBe("insufficient_data");
    expect(finding(s).summary).toMatch(/command thread/);
    expect(finding(s).evidence).toMatchObject({ cpu_main_pct: "not measured", cpu_source: "none" });
    expect(finding(s).evidence.command_source).toBeUndefined();
  });
  it("requires the engine to be identified", () => {
    expect(finding(edited((n) => { n.t1.engine = "unknown"; })).status).toBe("insufficient_data");
  });
  it("requires application commands, not just the audit's reads", () => {
    const f = fit({ ...cpuBound, mix: { info: 10, "config|get": 10, "slowlog|len": 2, "latency|histogram": 2, dbsize: 2, ping: 1 } });
    expect(f.status).toBe("insufficient_data");
    expect(f.summary).toMatch(/application commands/);
  });
  it("does not use lifetime command counts as evidence of the sampled workload", () => {
    const s = edited((n) => { n.t0.commandstats = structuredClone(n.t1.commandstats); });
    expect(finding(s).status).toBe("insufficient_data");
  });
  it("requires a commandstats baseline before accepting derived command deltas", () => {
    const s = edited((n) => { n.t0.commandstats = {}; }); // an offline INFO read without commandstats
    expect(s.nodes[0].derived.command_window.get.calls).toBeGreaterThan(0);
    const f = finding(s);
    expect(f.status).toBe("insufficient_data");
    expect(f.evidence.application_commands).toBe(0);
  });
  it("accepts commands first seen in the second read when an initial baseline exists", () => {
    const s = edited((n) => { n.t0.commandstats = { info: { calls: 1, usec: 8 } }; });
    expect(finding(s).status).toBe("firing");
  });
  it("subtracts the audit's queue-size probes while preserving additional application calls", () => {
    const s = scenario({ ...cpuBound, mix: { info: 10, llen: 1 / 60, hlen: 1 / 60, zcard: 1 / 60 } });
    const n = s.nodes[0];
    n.probes.push(...["LLEN CELERY", "HLEN UNACKED", "ZCARD UNACKED_INDEX"].map((command) => ({ command, status: "ok" })));
    expect(finding(s).status).toBe("insufficient_data");
    n.t1.commandstats.llen.calls += 1000;
    n.t1.commandstats.llen.usec += 8000;
    n.derived = derive(n.t0, n.t1, 60);
    expect(finding(s).status).toBe("firing");
  });
  for (const status of ["error", "timeout"]) {
    it(`subtracts ${status} queue probes while preserving additional application calls`, () => {
      for (const cmd of ["llen", "hlen", "zcard"]) {
        const s = scenario({ ...cpuBound, mix: { info: 10, [cmd]: 1 / 60 } });
        const n = s.nodes[0];
        n.probes.push({ command: `${cmd.toUpperCase()} QUEUE`, status });
        expect(finding(s).status).toBe("insufficient_data");
        expect(finding(s).evidence.application_commands).toBe(0);
        n.t1.commandstats[cmd].calls += 10;
        n.t1.commandstats[cmd].usec += 80;
        n.derived = derive(n.t0, n.t1, 60);
        expect(finding(s).status).toBe("firing");
      }
    });
  }
  it("does not subtract denied or unsupported probes from application calls", () => {
    for (const status of ["denied", "unsupported"]) for (const cmd of ["llen", "hlen", "zcard"]) {
      const s = scenario({ ...cpuBound, mix: { info: 10, [cmd]: 1 / 60 } });
      s.nodes[0].probes.push({ command: `${cmd.toUpperCase()} QUEUE`, status });
      expect(finding(s).status).toBe("firing");
    }
  });
  it("checks the busy node's command coverage instead of borrowing it from a quiet node", () => {
    const s = scenario(cpuBound);
    s.nodes[0].t0.commandstats = structuredClone(s.nodes[0].t1.commandstats);
    s.nodes[0].derived = derive(s.nodes[0].t0, s.nodes[0].t1, 60);
    s.nodes.push({ ...scenario({ cpuPct: 5 }).nodes[0], id: "node-1" });
    expect(finding(s).status).toBe("insufficient_data");
  });
  for (const cmd of ["lcs", "object|freq", "client|unblock", "bf.insert"]) {
    it(`recognises the observed blocker ${cmd}`, () => {
      const f = fit({ ...cpuBound, mix: { get: 100_000, [cmd]: 5 } });
      expect(f.status).toBe("ok");
      expect(f.evidence.blockers).toContain(cmd.replace("|", " "));
    });
  }
  it("does not mistake supported CLIENT TRACKINGINFO for a blocker", () => {
    expect(fit({ ...cpuBound, mix: { get: 100_000, "client|trackinginfo": 5 } }).status).toBe("firing");
  });
  it("asks to investigate Lua blocking before a Dragonfly evaluation", () => {
    for (const cmd of ["eval", "evalsha"]) {
      const f = fit({ ...cpuBound, mix: { get: 1000, [cmd]: 100_000 }, errors0: { BUSY: 0 }, errors1: { BUSY: 5 } });
      expect(f.status, cmd).toBe("ok");
      expect(f.evidence.fix_first, cmd).toContain("LUA-RISK");
    }
  });
  it("does not attribute a GET-only workload's CPU to cached scripts without observed blocking", () => {
    const s = scenario({ ...cpuBound, mix: { get: 120_000 } });
    for (const sample of [s.nodes[0].t0, s.nodes[0].t1]) sample.memory.number_of_cached_scripts = 1001;
    const findings = evaluate(s).findings;
    expect(findings.find((f) => f.rule === "LUA-RISK")).toMatchObject({ status: "firing", evidence: { cached_scripts: 1001, busy_errors_delta: 0 } });
    expect(findings.find((f) => f.rule === "DF-FIT").status).toBe("firing");
  });
  it("does not let audit command time hide expensive application commands", () => {
    const f = fit({ ...cpuBound, mix: { get: 1000, keys: 1000, info: 100_000 } });
    expect(f.status).toBe("ok");
    expect(f.evidence.fix_first).toContain("50%");
  });
  it("does not let another node's traffic dilute the busy node's expensive commands", () => {
    const s = scenario({ ...cpuBound, mix: { get: 1000, keys: 1000 } });
    s.nodes.push({ ...scenario({ cpuPct: 50, mix: { get: 100_000 } }).nodes[0], id: "node-1" });
    expect(finding(s).status).toBe("ok");
    expect(finding(s).evidence.fix_first).toContain("50%");
  });
  it("records the source, node, window, memory limit and limited compatibility evidence", () => {
    const f = fit(cpuBound);
    expect(f.evidence).toMatchObject({ engine: "redis", cpu_source: "main_thread", cpu_scope: "node", cpu_node: "node-0", window_s: 60, memory_limit_bytes: 8000 * MB, application_commands: 2 });
    expect(f.summary).toMatch(/no blockers observed in the sampled commands/);
    expect(f.evidence.compatibility_reference).toMatch(/v2\.1\.0/);
    expect(f.caveat).toMatch(/command options|deployment/);
  });
});

describe("DF-FIT with Redis Cloud CPU", () => {
  const threadMetric = "namedprocess_namegroup_thread_cpu_seconds_total";
  const collect = (metric, scope, memory) => {
    const n = scenario(cpuBound).nodes[0];
    if (memory) for (const sample of [n.t0, n.t1]) {
      sample.memory.used_memory = memory.used;
      sample.memory.maxmemory = memory.maxmemory;
    }
    return buildSnapshot({
      t0: n.t0, t1: n.t1, window_s: 60, extras0: n.extras.t0, extras1: n.extras.t1, probes: n.probes,
      cpu_override: { pct: 97, source: "redis_cloud_prometheus", metric, shards: 2, scope },
      ...(memory ? { memory_from: memory } : {}),
    }, { host: "localhost", warnings: [] });
  };
  it("preserves and accepts main-thread CPU attributed to the audited database", () => {
    const s = collect(threadMetric, "database");
    expect(s.nodes[0].derived.cpu_metric).toBe(threadMetric);
    expect(finding(s)).toMatchObject({ status: "firing", evidence: { cpu_source: "redis_cloud_prometheus", cpu_metric: threadMetric, cpu_scope: "database" } });
  });
  it("rejects subscription-wide, process, and unspecified CPU sources", () => {
    for (const [metric, scope] of [[threadMetric, "subscription"], ["namedprocess_namegroup_cpu_seconds_total", "database"], [undefined, "database"], [threadMetric, undefined]]) {
      expect(finding(collect(metric, scope)).status, `${metric} / ${scope}`).toBe("insufficient_data");
    }
  });
  it("does not treat shard memory totals as proof of per-primary headroom", () => {
    const samples = [990, 100].flatMap((used, i) => [
      `redis_server_used_memory{db="7",redis="s${i}",role="master"} ${used * MB}`,
      `redis_server_maxmemory{db="7",redis="s${i}",role="master"} ${1000 * MB}`,
    ]).join("\n");
    const memory = shardMemory(parseExposition(samples));
    expect(memory.used / memory.maxmemory * 100).toBeCloseTo(54.5, 5); // hides the first primary's 99%
    const s = collect(threadMetric, "database", memory);
    const f = finding(s);
    expect(f.status).toBe("insufficient_data");
    expect(f.summary).toMatch(/database totals.*per-primary/);
    expect(s.nodes[0].derived).toMatchObject({ memory_scope: "database", memory_scope_shards: 2 });
  });
});

describe("DF-FIT and --cores", () => {
  it("a small host weakens the case and a given core count is reported as given, not measured", () => {
    const f = evaluate(scenario(cpuBound), { cores: 4 }).findings.find((x) => x.rule === "DF-FIT");
    expect(f.caveat).toMatch(/you gave 4 cores \(not measured\)/);
    expect(f.caveat).toMatch(/weak case/);
  });
});

describe("DF-FIT and io-threads", () => {
  it("suggests io-threads when off and asks to verify their use when configured", () => {
    const run = (cfg) => {
      const snap = scenario(cpuBound);
      snap.nodes[0].extras.t0.config = cfg;
      return evaluate(snap).findings.find((f) => f.rule === "DF-FIT");
    };
    expect(run({ "io-threads": "1" }).caveat).toMatch(/cheaper first step/);
    expect(run({ "io-threads": "4" }).caveat).toMatch(/already 4/);
  });
});
