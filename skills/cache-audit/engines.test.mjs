import { readFileSync } from "node:fs";
import net from "node:net";
import { describe, expect, it } from "./test-expect.mjs";
import { RespClient } from "./resp.mjs";
import { windowP } from "./histogram.mjs";
import { evaluate } from "./engine.mjs";
import { buildSnapshot } from "./build.mjs";
import { mapInfo } from "./map-allowlist.mjs";
import { parseInfo } from "./parse-info.mjs";
import { fixture } from "./test-fixtures.mjs";
// Two real `INFO ALL` reads, 10 s apart, taken while load/spike.sh was running against each engine (2026-11-09):
// Redis 7.4.12 and Dragonfly df-v2.1 with 8 threads.
const read = (engine, t) => mapInfo(parseInfo(fixture(`engines/${engine}.${t}`)));
function snapshotOf(engine, extras = {}) {
    const c = {
        t0: read(engine, "t0"),
        t1: read(engine, "t1"),
        window_s: 10,
        extras0: { slowlog_len: 0 },
        extras1: { slowlog_len: 0 },
        probes: [{ command: "SLOWLOG LEN", status: "ok" }],
        ...extras,
    };
    return buildSnapshot(c, { host: "cache.internal", warnings: [] });
}
const finding = (snap, rule) => evaluate(snap).findings.find((f) => f.rule === rule);
describe("engine detection uses each engine's own version field", () => {
    it.each([
        ["redis", "redis", "7.4.12"],
        ["dragonfly", "dragonfly", "df-v2.1"],
    ])("%s", (fixture, engine, version) => {
        const s = read(fixture, "t1");
        expect(s.engine).toBe(engine);
        expect(s.version).toBe(version); // not the Redis-compatible redis_version (7.2.4 / 7.4.0)
    });
    it("Dragonfly's -1 'not tracked' values are dropped, never used as numbers", () => {
        const s = read("dragonfly", "t1");
        expect(s.stats.rejected_connections).toBeUndefined();
        expect(s.thread_count).toBe(8);
    });
});
describe("CPU saturation is judged the way each engine executes commands", () => {
    it("Redis: the main thread, as a share of one core", () => {
        const snap = snapshotOf("redis");
        expect(snap.nodes[0].derived.cpu_source).toBe("main_thread");
        expect(snap.nodes[0].derived.cpu_all_threads_pct).toBeUndefined();
        expect(finding(snap, "CPU-MAIN").summary).toMatch(/main thread at \d+% of a core/);
    });
    it("Dragonfly: all threads averaged; its one-of-N 'main thread' counter is never presented as a limit", () => {
        const snap = snapshotOf("dragonfly");
        const d = snap.nodes[0].derived;
        expect(d.cpu_source).toBe("all_threads");
        expect(d.cpu_main_pct).toBeUndefined();
        expect(d.cpu_threads).toBe(8);
        expect(d.cpu_all_threads_pct).toBeGreaterThan(0);
        expect(d.cpu_all_threads_pct).toBeLessThanOrEqual(100);
        const f = finding(snap, "CPU-MAIN");
        expect(f.summary).toMatch(/all 8 threads at \d+% on average/);
        expect(f.summary).not.toMatch(/main thread/);
        const h = finding(snap, "HEADROOM");
        expect(Number(h.evidence?.cpu_used_pct)).toBeCloseTo(d.cpu_all_threads_pct, 0);
    });
});
describe("Redis-only mechanisms are not judged on Dragonfly", () => {
    it.each(["FORK-HEADROOM", "LAT-FORK", "EXPIRE-BACKLOG"])("%s says it does not apply", (rule) => {
        const f = finding(snapshotOf("dragonfly"), rule);
        expect(f.status).toBe("ok");
        expect(f.summary).toMatch(/does not apply/);
    });
    it("LAT-COMMANDS explains that Dragonfly has no LATENCY HISTOGRAM and shows mean server time instead", () => {
        const f = finding(snapshotOf("dragonfly"), "LAT-COMMANDS");
        expect(f.summary).toMatch(/no LATENCY HISTOGRAM/);
        expect(f.summary).toMatch(/GET [\d.]+ us/);
    });
});
describe("slow log", () => {
    it("subtracts cache-audit's own slow reads (a busy server makes INFO/DBSIZE slow) instead of blaming the workload", () => {
        const snap = snapshotOf("dragonfly", { extras0: { slowlog_len: 17, slowlog_slower_than_usec: 10_000, slowlog_max_len: 20 }, extras1: { slowlog_len: 21 } });
        const cw = snap.nodes[0].derived.command_window;
        cw.info = { calls: 1, usec_per_call: 3_400_000 };
        cw.dbsize = { calls: 1, usec_per_call: 2_700_000 };
        cw.slowlog = { calls: 1, usec_per_call: 630_000 };
        cw.config = { calls: 1, usec_per_call: 650_000 };
        const f = finding(snap, "LAT-SLOWLOG");
        expect(f.status).toBe("ok");
        expect(f.summary).toMatch(/all explained by cache-audit's own reads/);
    });
    it("still fires for slow commands that are not cache-audit's", () => {
        const snap = snapshotOf("redis", { extras0: { slowlog_len: 3, slowlog_slower_than_usec: 10_000, slowlog_max_len: 128 }, extras1: { slowlog_len: 9 } });
        snap.nodes[0].derived.command_window.info = { calls: 1, usec_per_call: 25_000 };
        const f = finding(snap, "LAT-SLOWLOG");
        expect(f.status).toBe("firing");
        expect(f.summary).toMatch(/^5 commands from the workload/);
    });
    it("a full ring buffer is reported as unknown, not as 'no new entries'", () => {
        const snap = snapshotOf("redis", { extras0: { slowlog_len: 128, slowlog_max_len: 128 }, extras1: { slowlog_len: 128 } });
        expect(finding(snap, "LAT-SLOWLOG").status).toBe("insufficient_data");
    });
    it("Dragonfly's slow log is per thread, so 21 entries with max-len 20 is not 'full'", () => {
        const snap = snapshotOf("dragonfly", { extras0: { slowlog_len: 21, slowlog_max_len: 20 }, extras1: { slowlog_len: 21 } });
        expect(finding(snap, "LAT-SLOWLOG").status).toBe("ok");
    });
});
describe("MEM-OOM-WRITES only blames memory for memory", () => {
    it("an audit user denied CONFIG GET (NOPERM, counted as rejected_calls) is not an OOM finding", () => {
        const snap = snapshotOf("redis");
        const n = snap.nodes[0];
        n.t0.commandstats["config|get"] = { calls: 0, usec: 0, rejected_calls: 0, failed_calls: 0 };
        n.t1.commandstats["config|get"] = { calls: 0, usec: 0, rejected_calls: 2, failed_calls: 0 };
        n.t1.errorstats.NOPERM = (n.t0.errorstats.NOPERM ?? 0) + 2;
        const f = finding(snap, "MEM-OOM-WRITES");
        expect(f.status).toBe("ok");
    });
    it("application calls rejected with NOPERM are reported as not memory", () => {
        const snap = snapshotOf("redis");
        const n = snap.nodes[0];
        n.t0.commandstats.set = { ...n.t0.commandstats.set, rejected_calls: 0 };
        n.t1.commandstats.set = { ...n.t1.commandstats.set, rejected_calls: 5 };
        n.t1.errorstats.NOPERM = (n.t0.errorstats.NOPERM ?? 0) + 5;
        const f = finding(snap, "MEM-OOM-WRITES");
        expect(f.status).toBe("ok");
        expect(f.summary).toMatch(/rejected for other reasons \(NOPERM 5\)/);
    });
    it("real OOM errors still fire high", () => {
        const snap = snapshotOf("redis");
        const n = snap.nodes[0];
        n.t1.errorstats.OOM = (n.t0.errorstats.OOM ?? 0) + 7;
        n.derived.oom_errors_delta = 7;
        const f = finding(snap, "MEM-OOM-WRITES");
        expect(f.status).toBe("firing");
        expect(f.severity).toBe("high");
    });
});
describe("issues found by the scale matrix (2026-11-09)", () => {
    it("a replica that disconnects during the sample fires, instead of reading as 'no replicas attached'", () => {
        const snap = snapshotOf("redis");
        const n = snap.nodes[0];
        n.t0.replication = { ...n.t0.replication, connected_slaves: 1, replicas: [{ state: "online", offset: 1, lag: 0 }] };
        n.t1.replication = { ...n.t1.replication, connected_slaves: 0, replicas: [] };
        const f = finding(snap, "REPL-LAG");
        expect(f.status).toBe("firing");
        expect(f.summary).toMatch(/1 of 1 replica\(s\) disconnected/);
    });
    it("refused calls count as offered load in the headroom baseline", () => {
        const snap = snapshotOf("redis");
        snap.nodes[0].derived.rejected_per_sec = 40_000;
        const plan = finding(snap, "HEADROOM").plan.join(" ");
        expect(plan).toMatch(/40000\/s of it refused/);
    });
    it("read-only traffic is described as read-only, not as an invented write ratio", () => {
        const snap = snapshotOf("redis");
        const cw = snap.nodes[0].derived.command_window;
        for (const k of Object.keys(cw))
            if (k !== "get")
                delete cw[k];
        cw.get = { calls: 1000, usec_per_call: 1 };
        const plan = finding(snap, "HEADROOM").plan.join(" ");
        expect(plan).toMatch(/read-only traffic/);
        expect(plan).toMatch(/--ratio=0:1/);
    });
    it("fragmentation is not judged on tiny datasets", () => {
        const snap = snapshotOf("redis");
        const m = snap.nodes[0].t1.memory;
        Object.assign(m, { used_memory: 3 * 1024 * 1024, mem_fragmentation_ratio: 2.5, mem_fragmentation_bytes: 11 * 1024 * 1024 });
        expect(finding(snap, "MEM-FRAG").status).toBe("ok");
    });
    it("own-read subtraction understands Redis 7 subcommand names (config|get, slowlog|len)", () => {
        const snap = snapshotOf("redis", { extras0: { slowlog_len: 0, slowlog_slower_than_usec: 10_000, slowlog_max_len: 128 }, extras1: { slowlog_len: 2 } });
        const cw = snap.nodes[0].derived.command_window;
        cw["config|get"] = { calls: 1, usec_per_call: 50_000 };
        cw["slowlog|len"] = { calls: 1, usec_per_call: 40_000 };
        expect(finding(snap, "LAT-SLOWLOG").status).toBe("ok");
    });
});
describe("review findings (2026-11-09): wrong verdicts and unsafe parsing", () => {
    it("Dragonfly out-of-memory refusals are seen: bare errorstat lines and oom_rejections (a real capture at maxmemory)", () => {
        const t1 = read("dragonfly-oom", "t1");
        expect(t1.errorstats.OOM).toBe(2040);
        expect(t1.stats.oom_rejections).toBe(2184);
        const snap = snapshotOf("dragonfly-oom");
        expect(snap.nodes[0].derived.oom_errors_delta).toBeGreaterThan(0);
        const f = finding(snap, "MEM-OOM-WRITES");
        expect(f.status).toBe("firing");
        expect(f.severity).toBe("high");
    });
    it("error names are a fixed list: a name invented by EVAL can never reach the snapshot", () => {
        const text = "# Errorstats\nerrorstat_user_4242:count=3\nerrorstat_OOM:count=2\nerrorstat_WRONGTYPE:count=1\n";
        expect(mapInfo(parseInfo(text)).errorstats).toEqual({ OTHER: 3, OOM: 2, WRONGTYPE: 1 });
    });
    it("p99 from LATENCY HISTOGRAM handles buckets that appear only in the second read", () => {
        // 11 calls in the window: one lands in the 1024 us bucket, so p99 is 1024 (the old code said 16)
        expect(windowP([[8, 1000]], [[8, 1000], [16, 1010], [1024, 1011]], 0.99)).toBe(1024);
        expect(windowP([[8, 1000]], [[8, 1000], [16, 1010], [1024, 1010]], 0.99)).toBe(16);
        expect(windowP(undefined, [], 0.99)).toBeUndefined();
    });
    it("a full slow log is unknown even when its size could not be read (defaults assumed)", () => {
        const snap = snapshotOf("redis", { extras0: { slowlog_len: 128 }, extras1: { slowlog_len: 128 } });
        expect(finding(snap, "LAT-SLOWLOG").status).toBe("insufficient_data");
    });
    it("OVERSIZED does not treat unmeasured CPU as idle", () => {
        const snap = snapshotOf("redis");
        const n = snap.nodes[0];
        n.t1.uptime_s = 30 * 86_400;
        n.t1.memory.used_memory_peak = 1024 * 1024 * 1024;
        n.t1.memory.maxmemory = 64 * 1024 * 1024 * 1024;
        n.derived.cpu_main_pct = undefined;
        expect(finding(snap, "OVERSIZED").status).toBe("insufficient_data");
    });
});
describe("a command that times out cannot answer the next one", () => {
    it("the client drops the connection instead of reading a late reply as the next command's reply", async () => {
        const server = net.createServer((sock) => {
            let n = 0;
            sock.on("data", () => {
                n += 1;
                setTimeout(() => sock.write(n === 1 ? "+LATE\r\n" : "+NEXT\r\n"), n === 1 ? 300 : 0);
            });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const port = server.address().port;
        const client = await RespClient.connect({ host: "127.0.0.1", port, timeoutMs: 100 });
        await expect(client.send(["PING"])).rejects.toMatchObject({ code: "TIMEOUT" });
        await new Promise((r) => setTimeout(r, 400)); // the late reply arrives now
        await expect(client.send(["PING"])).rejects.toThrow(/closed/); // never "+LATE"
        client.close();
        await new Promise((r) => server.close(r));
    });
});
describe("throughput and mean server time are judged for self-hosted servers too (real captures)", () => {
    it.each(["redis", "dragonfly"])("%s: ops/s, the read/write split and mean time per command come from the same sample", (engine) => {
        const snap = snapshotOf(engine);
        const t = finding(snap, "THROUGHPUT");
        expect(t.status).toBe("ok");
        expect(t.summary).toMatch(/^[\d,]+ ops\/s in the sample/);
        expect(Number(t.evidence?.ops_per_sec)).toBeGreaterThan(50_000);
        const l = finding(snap, "LAT-MEAN");
        expect(l.status).toBe("ok");
        expect(l.summary).toMatch(/^commands took [\d.]+ us on average inside the server/);
        expect(l.caveat).toMatch(/not a p99/);
    });
    it("when the command thread is saturated the summary says that rate is about the most the instance does", () => {
        const t = finding(snapshotOf("redis"), "THROUGHPUT");
        expect(snapshotOf("redis").nodes[0].derived.cpu_main_pct).toBeGreaterThan(90);
        expect(t.summary).toMatch(/the command thread is saturated at this rate/);
    });
    it("Dragonfly says 'threads', because it has no single command thread", () => {
        const snap = snapshotOf("dragonfly");
        snap.nodes[0].derived.cpu_all_threads_pct = 95;
        expect(finding(snap, "THROUGHPUT").summary).toMatch(/the command threads are saturated/);
    });
    it("a slow mean fires, and cache-audit's own reads never count", () => {
        const snap = snapshotOf("redis");
        const cw = snap.nodes[0].derived.command_window;
        for (const k of Object.keys(cw))
            delete cw[k];
        cw.get = { calls: 1000, usec_per_call: 2500 };
        cw.info = { calls: 5, usec_per_call: 90_000 };
        const l = finding(snap, "LAT-MEAN");
        expect(l.status).toBe("firing");
        expect(l.summary).toMatch(/2\.5 ms on average/);
    });
    it("a single offline read cannot judge either (no window), and says so", () => {
        const snap = snapshotOf("redis");
        snap.nodes[0].derived.single_sample = true;
        expect(finding(snap, "THROUGHPUT").status).toBe("insufficient_data");
        expect(finding(snap, "LAT-MEAN").status).toBe("insufficient_data");
    });
});
