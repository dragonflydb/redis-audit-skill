import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "./test-expect.mjs";
import { classifyError } from "../skills/redis-audit/resp.mjs";
import { busiestShardPct, normalizeEndpoint, parseExposition, scrapeText, shardCpu, shardMemory } from "../skills/redis-audit/redis-cloud-prom.mjs";
import { resolveTarget } from "../skills/redis-audit/credentials.mjs";
import { upsertProfile } from "../skills/redis-audit/profiles.mjs";
import { fixture } from "./test-fixtures.mjs";
const THREAD = "namedprocess_namegroup_thread_cpu_seconds_total";
/** One shard as Redis Cloud's v2 endpoint exposes it: system and user CPU for the command thread, plus a thread that is not the command thread. */
const shard = (db, redis, sys, user) => [
    `${THREAD}{cluster="c1",db="${db}",redis="${redis}",mode="system",threadname="redis-server"} ${sys}`,
    `${THREAD}{cluster="c1",db="${db}",redis="${redis}",mode="user",threadname="redis-server"} ${user}`,
    `${THREAD}{cluster="c1",db="${db}",redis="${redis}",mode="user",threadname="bio_close_file"} 999`,
].join("\n");
const expo = (rows) => rows.map(([db, r, sys, user]) => shard(db, r, sys, user)).join("\n");
describe("parseExposition", () => {
    it("reads labelled and bare samples and skips comments and junk", () => {
        const s = parseExposition(`# HELP x y\n# TYPE x counter\n${THREAD}{groupname="redis-1",threadname="a b"} 12.5 1700000000\nup 1\nbroken line\nnan_metric NaN\n`);
        expect(s).toEqual([
            { name: THREAD, labels: { groupname: "redis-1", threadname: "a b" }, value: 12.5 },
            { name: "up", labels: {}, value: 1 },
        ]);
    });
});
describe("normalizeEndpoint", () => {
    it("defaults to https, port 8070 and /v2", () => {
        expect(normalizeEndpoint("10.0.0.12")).toBe("https://10.0.0.12:8070/v2");
        expect(normalizeEndpoint("10.0.0.12:8070")).toBe("https://10.0.0.12:8070/v2");
        expect(normalizeEndpoint("https://prom.internal:8070/")).toBe("https://prom.internal:8070/v2");
        expect(normalizeEndpoint("http://127.0.0.1:9999/")).toBe("http://127.0.0.1:9999/v2");
    });
    it("keeps an explicit path, refuses credentials and other schemes", () => {
        expect(normalizeEndpoint("https://h:8070/metrics")).toBe("https://h:8070/metrics");
        expect(() => normalizeEndpoint("https://u:p@h:8070")).toThrow(/no credentials/);
        expect(() => normalizeEndpoint("ftp://h")).toThrow(/http/);
    });
});
describe("busiestShardPct", () => {
    const cpu = (rows, port, extra = "") => shardCpu(parseExposition(`${expo(rows)}\n${extra}`), port);
    it("adds system and user CPU of a shard, ignores other threads, and picks the busiest shard", () => {
        const a = cpu([["1", "s1", 60, 40], ["1", "s2", 20, 30]]);
        const b = cpu([["1", "s1", 70, 60], ["1", "s2", 21, 31]]);
        const r = busiestShardPct(a, b, 60);
        // s1 used 10 + 20 = 30 CPU-seconds in 60 s = 50%; counting system and user as two shards would say 33%
        expect(r.pct).toBeCloseTo(50, 5);
        expect(r.shards).toBe(2);
        expect(r.scope).toBe("database");
    });
    it("ignores a shard in only one scrape or whose counter went backwards, and caps at one core", () => {
        const a = cpu([["1", "s1", 0, 0], ["1", "gone", 5, 5], ["1", "reset", 900, 0]]);
        const b = cpu([["1", "s1", 500, 0], ["1", "new", 1, 1], ["1", "reset", 3, 0]]);
        const r = busiestShardPct(a, b, 10);
        expect(r.pct).toBe(100);
        expect(r.shards).toBe(1);
        expect(busiestShardPct(cpu([["1", "a", 0, 0]]), cpu([["1", "b", 5, 5]]), 10)).toBeUndefined();
    });
    it("narrows to our database: the only one, or the one whose db_config port is ours", () => {
        const two = [["1", "s1", 10, 0], ["2", "s2", 99, 0]];
        expect(cpu([two[0]]).series.size).toBe(1);
        const cfg = `db_config{cluster="c1",db="2",db_name="orders",db_port="13063"} 1\ndb_config{cluster="c1",db="1",db_name="x",db_port="10001"} 1`;
        const byPort = cpu(two, 13063, cfg);
        expect(byPort.scope).toBe("database");
        expect([...byPort.series.values()]).toEqual([99]);
        const unknown = cpu(two, 4242, cfg);
        expect(unknown.scope).toBe("subscription");
        expect(unknown.series.size).toBe(2);
        expect(cpu(two, undefined).scope).toBe("subscription");
    });
    it("prefers the main-thread series and falls back to the process series", () => {
        const proc = `namedprocess_namegroup_cpu_seconds_total{cluster="c1",db="1",redis="s",mode="user"} 9\nnamedprocess_namegroup_cpu_seconds_total{cluster="c1",db="1",redis="s",mode="system"} 1`;
        const p = shardCpu(parseExposition(proc));
        expect(p.metric).toBe("namedprocess_namegroup_cpu_seconds_total");
        expect([...p.series.values()]).toEqual([10]);
        expect(shardCpu(parseExposition(`${proc}\n${expo([["1", "s", 1, 1]])}`))?.metric).toBe(THREAD);
        expect(shardCpu(parseExposition("up 1"))).toBeUndefined();
    });
});
describe("shardMemory (Redis's own 'DB full' rule: redis_server_used_memory / redis_server_maxmemory, per shard)", () => {
    const mem = (db, redis, role, used, max) => `redis_server_used_memory{cluster="c1",db="${db}",redis="${redis}",role="${role}"} ${used}\nredis_server_maxmemory{cluster="c1",db="${db}",redis="${redis}",role="${role}"} ${max}`;
    it("sums used and limit over the primary shards of the one database, leaving replicas out", () => {
        const text = [mem("7", "s1", "master", 100, 1000), mem("7", "s2", "master", 300, 1000), mem("7", "s1r", "slave", 100, 1000), mem("8", "o1", "master", 9, 10)].join("\n");
        const cfg = `db_config{cluster="c1",db="7",db_port="13063"} 1\ndb_config{cluster="c1",db="8",db_port="1"} 1`;
        const r = shardMemory(parseExposition(`${text}\n${cfg}`), 13063);
        expect(r).toEqual({ used: 400, maxmemory: 2000, shards: 2, scope: "database" });
    });
    it("says 'subscription' when the database cannot be told, and gives nothing without both series", () => {
        const text = [mem("7", "s1", "master", 1, 10), mem("8", "o1", "master", 1, 10)].join("\n");
        expect(shardMemory(parseExposition(text), 4242)?.scope).toBe("subscription");
        expect(shardMemory(parseExposition(`redis_server_used_memory{db="7",redis="s1"} 5`))).toBeUndefined();
    });
});
describe("refusals that mean 'this service does not have it'", () => {
    it.each(["ERR Command is not available: 'SLOWLOG'. See https://upstash.com/docs", "ERR command is not allowed", "ERR unknown command 'LATENCY'", "ERR This instance has cluster support disabled"])("%s is unsupported", (m) => {
        expect(classifyError(m)).toBe("unsupported");
    });
    it("still treats a real failure as an error", () => {
        expect(classifyError("ERR syntax error")).toBe("error");
    });
});
let http;
let redis;
afterEach(async () => {
    await new Promise((r) => (http ? http.close(() => r()) : r()));
    await new Promise((r) => (redis ? redis.close(() => r()) : r()));
    http = redis = undefined;
});
describe("scrapeText", () => {
    it("explains an address that cannot be reached as a network problem", async () => {
        await expect(scrapeText("http://127.0.0.1:1/v2", { timeoutMs: 2000 })).rejects.toMatchObject({ code: "PROM_UNREACHABLE", help: [expect.stringMatching(/peered/)] });
    });
});
describe("a profile with a Prometheus endpoint", () => {
    it("saves it next to the URL and hands it back, and the file stays 600", () => {
        const dir = mkdtempSync(join(tmpdir(), "redis-audit-prof-"));
        const profilePath = join(dir, "credentials");
        upsertProfile(profilePath, "rc", "redis://default:pw@host.db.redis.io:13063", { prometheus: "https://10.0.0.12:8070/v2" });
        upsertProfile(profilePath, "other", "redis://x:1");
        expect(statSync(profilePath).mode & 0o777).toBe(0o600);
        const deps = { env: {}, runCommand: () => "", profilePath };
        expect(resolveTarget({ profile: "rc" }, deps).prometheus).toBe("https://10.0.0.12:8070/v2");
        expect(resolveTarget({ profile: "other" }, deps).prometheus).toBeUndefined();
        upsertProfile(profilePath, "rc", "redis://default:pw@host.db.redis.io:13063");
        expect(resolveTarget({ profile: "rc" }, deps).prometheus).toBeUndefined();
        expect(readFileSync(profilePath, "utf8")).toContain("[other]");
    });
});
// A fake Redis Cloud database (INFO reports 0.00 CPU, no maxmemory, CLUSTER INFO refused) and a fake Prometheus endpoint.
const rawInfo = fixture("redis-7.raw");
function cloudInfo() {
    let t = rawInfo.replace(/^maxmemory:.*\r?\n/m, "").replace(/^uptime_in_seconds:.*$/m, "uptime_in_seconds:230000");
    for (const k of ["used_cpu_sys", "used_cpu_user", "used_cpu_sys_main_thread", "used_cpu_user_main_thread"])
        t = t.replace(new RegExp(`^${k}:.*$`, "m"), `${k}:0.00`);
    return t;
}
async function fakeRedisCloud() {
    const info = cloudInfo();
    redis = createServer((s) => {
        s.on("error", () => { });
        s.on("data", (buf) => {
            const args = [...buf.toString().matchAll(/\$\d+\r\n(.*?)\r\n/g)].map((m) => m[1].toUpperCase());
            const [c, sub] = args;
            let out = "-ERR command is not allowed\r\n";
            if (c === "AUTH")
                out = "+OK\r\n";
            else if (c === "PING")
                out = "+PONG\r\n";
            else if (c === "INFO")
                out = `$${Buffer.byteLength(info)}\r\n${info}\r\n`;
            else if (c === "DBSIZE" || (c === "SLOWLOG" && sub === "LEN"))
                out = ":0\r\n";
            else if (c === "CONFIG" || (c === "LATENCY" && sub === "HISTOGRAM"))
                out = "*0\r\n";
            s.write(out);
        });
    });
    await new Promise((r) => redis.listen(0, "127.0.0.1", r));
    return redis.address().port;
}
let REDIS_PORT = 0;
async function fakePrometheus() {
    let n = 0;
    http = createHttp((_req, res) => {
        n++;
        // shard 1 burns 1.5 CPU-seconds between the two scrapes (1.0 system + 0.5 user), shard 2 a little, and another database 3.0
        const k = n - 1;
        res.end(`# TYPE ${THREAD} counter\n${expo([["7", "redis-1", 100 + k * 1.0, 50 + k * 0.5], ["7", "redis-2", 10 + k * 0.05, 5 + k * 0.05], ["8", "redis-9", 0 + k * 3.0, 0]])}\nredis_server_used_memory{cluster="c1",db="7",redis="redis-1",role="master"} 3000000\nredis_server_maxmemory{cluster="c1",db="7",redis="redis-1",role="master"} 10000000\nredis_server_used_memory{cluster="c1",db="7",redis="redis-1r",role="slave"} 3000000\nredis_server_maxmemory{cluster="c1",db="7",redis="redis-1r",role="slave"} 10000000\ndb_config{cluster="c1",db="7",db_name="mine",db_port="PORT"} 1\ndb_config{cluster="c1",db="8",db_name="other",db_port="1"} 1\n`.replace("PORT", String(REDIS_PORT)));
    });
    await new Promise((r) => http.listen(0, "127.0.0.1", r));
    return http.address().port;
}
const run = (args, env) => new Promise((resolve) => {
    execFile(process.execPath, [new URL("../skills/redis-audit/redis-audit.mjs", import.meta.url).pathname, "doctor", "--sample", "3", "--out", "/dev/null", ...args], { env: { ...process.env, REDIS_AUDIT_TELEMETRY: "0", ...env }, encoding: "utf8" }, (err, stdout) => resolve({ code: err?.code ?? 0, out: stdout }));
});
describe("doctor against a Redis Cloud database with a Prometheus endpoint", () => {
    it("reports the shard CPU and says where it came from", async () => {
        const rp = await fakeRedisCloud();
        REDIS_PORT = rp;
        const pp = await fakePrometheus();
        const r = await run(["--redis-cloud-prometheus", `http://127.0.0.1:${pp}/v2`], { REDIS_URL: `redis://127.0.0.1:${rp}` });
        expect(r.code).toBe(0);
        const pct = Number(/cpu_main_pct: ([\d.]+)/.exec(r.out)?.[1]);
        // our database's busiest shard used 1.5 s of CPU in ~3 s (about 50%); the other database's 3.0 s (100%) must not count
        expect(pct).toBeGreaterThan(35);
        expect(pct).toBeLessThan(65);
        expect(r.out).toContain("this database's");
        // INFO has no maxmemory here; the limit (10 MB) comes from the primary shard's redis_server_maxmemory
        expect(r.out).toContain("maxmemory_mb: 9.5");
        expect(r.out).not.toContain("not reported by this server");
        expect(r.out).toMatch(/cpu_from_redis_cloud_prometheus|CPU-MAIN/);
        expect(r.out).not.toMatch(/needs_more_data\[[^\n]*CPU-MAIN/);
    }, 30_000);
    it("stays 'CPU unknown' when the endpoint cannot be reached, and does not fail the audit", async () => {
        const rp = await fakeRedisCloud();
        const r = await run(["--redis-cloud-prometheus", "http://127.0.0.1:1/v2"], { REDIS_URL: `redis://127.0.0.1:${rp}` });
        expect(r.code).toBe(0);
        expect(r.out).not.toMatch(/cpu_main_pct: [1-9]/);
        expect(r.out).toMatch(/needs_more_data\[[^\n]*CPU-MAIN/);
    }, 30_000);
});
