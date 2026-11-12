import { describe, expect, it } from "./test-expect.mjs";
import { evaluate } from "./engine.mjs";
import { MB, scenario } from "./test-helpers.mjs";

const fit = (s) => evaluate(scenario(s)).findings.find((f) => f.rule === "DF-FIT");
// A saturated command thread with plenty of memory and a clean command mix.
const cpuBound = { maxmemory: 8000 * MB, used: 800 * MB, cpuPct: 97, opsPerSec: 120_000, mix: { get: 100_000, set: 20_000 } };

describe("DF-FIT: Dragonfly is mentioned only on measured evidence", () => {
  it("fires when the command thread is saturated, memory is fine and nothing blocks", () => {
    const f = fit(cpuBound);
    expect(f.status).toBe("firing");
    expect(f.summary).toMatch(/load test/);
    expect(f.confidence).toBe("needs_history"); // one window, host cores unknown
    expect(f.caveat).toMatch(/idle cores are not measured/);
    expect(f.caveat).toMatch(/Sentinel and AOF/);
  });
  it("is silent on a quiet instance", () => {
    const f = fit({ ...cpuBound, cpuPct: 20, opsPerSec: 2000 });
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/^Dragonfly not indicated: .*not CPU-bound/);
  });
  it("is silent when memory is the limit", () => {
    const f = fit({ ...cpuBound, maxmemory: 1000 * MB, used: 990 * MB, evictPerSec: 100 });
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/memory, not CPU/);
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

describe("DF-FIT and --cores", () => {
  it("a small host weakens the case and a given core count is reported as given, not measured", () => {
    const f = evaluate(scenario(cpuBound), { cores: 4 }).findings.find((x) => x.rule === "DF-FIT");
    expect(f.caveat).toMatch(/you gave 4 cores \(not measured\)/);
    expect(f.caveat).toMatch(/weak case/);
  });
});

describe("DF-FIT and io-threads", () => {
  it("says io-threads is the cheaper first step when it is 1, and that the thread is the limit when it is already raised", () => {
    const run = (cfg) => {
      const snap = scenario(cpuBound);
      snap.nodes[0].extras.t0.config = cfg;
      return evaluate(snap).findings.find((f) => f.rule === "DF-FIT");
    };
    expect(run({ "io-threads": "1" }).caveat).toMatch(/cheaper first step/);
    expect(run({ "io-threads": "4" }).caveat).toMatch(/already 4/);
  });
});
