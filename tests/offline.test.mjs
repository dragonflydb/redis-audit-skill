import { readFileSync } from "node:fs";
import { describe, expect, it } from "./test-expect.mjs";
import { CollectError } from "../skills/cache-audit/live.mjs";
import { COLLECT_SCRIPT, collectOffline } from "../skills/cache-audit/offline.mjs";
import { checkCommand } from "../skills/cache-audit/allowlist.mjs";
import { buildSnapshot } from "../skills/cache-audit/build.mjs";
import { evaluate } from "../skills/cache-audit/engine.mjs";
import { infoText } from "./test-helpers.mjs";
import { fixture } from "./test-fixtures.mjs";
const raw = fixture("redis-7.raw");
const get = (ev, id) => ev.findings.find((f) => f.rule === id);
describe("collect script", () => {
    it("only runs commands that the live allowlist permits", () => {
        const cmds = [...COLLECT_SCRIPT.matchAll(/^echo "### [^"]+";\s+run ([A-Z ]+)$/gm)].map((m) => m[1].trim().split(/\s+/));
        expect(cmds.length).toBeGreaterThanOrEqual(5);
        for (const c of cmds)
            expect(checkCommand(c).ok, c.join(" ")).toBe(true);
    });
    it("never contains a password", () => {
        expect(COLLECT_SCRIPT).not.toMatch(/(^|\s)-a\s|--pass|requirepass|AUTH_?\w*=|\bAUTH\s+\S/m);
        expect(COLLECT_SCRIPT).toContain("export REDISCLI_AUTH"); // told to set it themselves, never assigned here
    });
});
describe("collectOffline", () => {
    it("bare INFO dump: one sample, no rates, rate rules say insufficient_data (never 'all clear')", () => {
        const c = collectOffline(raw);
        expect(c.window_s).toBe(0);
        const snap = buildSnapshot(c, { host: "", warnings: [] });
        expect(snap.nodes[0].derived.single_sample).toBe(true);
        expect(snap.nodes[0].derived.evictions_per_sec).toBeUndefined();
        const ev = evaluate(snap);
        for (const id of ["MEM-EVICTING", "MEM-OOM-WRITES", "CPU-MAIN", "CONN-CHURN", "LAT-SLOWLOG"]) {
            expect(get(ev, id).status, id).toBe("insufficient_data");
        }
        expect(get(ev, "MEM-NEAR-MAX").status).toBe("ok"); // state-based rules still work
    });
    it("two reads with a WINDOW: rates are computed", () => {
        const a = infoText({ redis_version: "7.2.4", role: "master", total_commands_processed: 1000, evicted_keys: 0, used_memory: 900, maxmemory: 1000, used_cpu_sys_main_thread: 1, used_cpu_user_main_thread: 1 });
        const b = infoText({ redis_version: "7.2.4", role: "master", total_commands_processed: 1600, evicted_keys: 120, used_memory: 990, maxmemory: 1000, used_cpu_sys_main_thread: 2, used_cpu_user_main_thread: 4 });
        const bundle = `### INFO t0\n${a}### SLOWLOG LEN t0\n(integer) 3\n### DBSIZE\n(integer) 42\n### INFO t1\n${b}### SLOWLOG LEN t1\n5\n### WINDOW\n60\n`;
        const c = collectOffline(bundle);
        const snap = buildSnapshot(c, { host: "", warnings: [] });
        const d = snap.nodes[0].derived;
        expect(d.ops_per_sec).toBe(10);
        expect(d.evictions_per_sec).toBe(2);
        expect(c.extras0.slowlog_len).toBe(3);
        expect(c.extras1.slowlog_len).toBe(5);
        const ev = evaluate(snap);
        expect(get(ev, "MEM-EVICTING").status).toBe("firing");
        expect(get(ev, "LAT-SLOWLOG").status).toBe("firing");
    });
    it("rejects text that is not INFO output", () => {
        expect(() => collectOffline("hello world")).toThrow(CollectError);
    });
    it("rejects two reads without a window instead of guessing", () => {
        const a = infoText({ redis_version: "7.2.4" });
        expect(() => collectOffline(`### INFO t0\n${a}### INFO t1\n${a}`)).toThrow(/WINDOW/);
    });
    it("drops replica addresses even from a pasted INFO file", () => {
        const text = infoText({ redis_version: "7.2.4", role: "master", connected_slaves: 1 }, { replicas: ["ip=10.20.30.40,port=6380,state=online,offset=1,lag=0"] });
        const snap = buildSnapshot(collectOffline(text), { host: "", warnings: [] });
        expect(JSON.stringify(snap)).not.toMatch(/10\.20\.30\.40|6380/);
    });
});
