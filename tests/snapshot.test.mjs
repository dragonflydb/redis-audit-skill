import { readFileSync } from "node:fs";
import { describe, expect, it } from "./test-expect.mjs";
import { derive } from "../skills/redis-audit/derive.mjs";
import { mapInfo } from "../skills/redis-audit/map-allowlist.mjs";
import { parseInfo } from "../skills/redis-audit/parse-info.mjs";
import { distinctive, portHit, redactCheck } from "../skills/redis-audit/redact-check.mjs";
import { aclFor } from "../skills/redis-audit/doctor-access.mjs";
import { SCHEMA } from "../skills/redis-audit/schema.mjs";
import { fixture } from "./test-fixtures.mjs";
const raw = fixture("redis-7.raw");
describe("parseInfo / mapInfo on real Redis 7.4 output", () => {
    const info = parseInfo(raw);
    const sample = mapInfo(info);
    const json = JSON.stringify(sample);
    it("reads the fields the rules need", () => {
        expect(sample.engine).toBe("redis");
        expect(sample.version).toMatch(/^7\./);
        expect(sample.role).toBe("master");
        expect(sample.memory.maxmemory).toBe(64 * 1024 * 1024);
        expect(sample.memory.maxmemory_policy).toBe("allkeys-lru");
        expect(sample.memory.used_memory).toBeGreaterThan(0);
        expect(sample.stats.total_commands_processed).toBeGreaterThan(0);
        expect(sample.clients.maxclients).toBeGreaterThan(0);
        expect(sample.cpu.used_cpu_sys_main_thread).toBeDefined();
        expect(sample.keyspace[0]).toMatchObject({ db: "db0", keys: 2, expires: 1 });
        expect(sample.commandstats.set?.calls).toBeGreaterThanOrEqual(2);
    });
    it("never carries identifiers from the raw INFO", () => {
        const runId = info.server.run_id;
        expect(runId).toMatch(/^[0-9a-f]{40}$/);
        expect(json).not.toContain(runId);
        expect(json).not.toContain("/data/redis-server");
        expect(json).not.toContain("executable");
        expect(json).not.toContain("tcp_port");
        expect(json).not.toContain("config_file");
        expect(portHit(json, 6379)).toBe(false);
    });
    it("copes with LF-only and header-less input", () => {
        const lf = raw.replace(/\r\n/g, "\n");
        expect(mapInfo(parseInfo(lf)).memory.maxmemory).toBe(64 * 1024 * 1024);
    });
});
describe("mapInfo replication", () => {
    it("keeps replica state/offset/lag but drops ip and port", () => {
        const text = [
            "# Replication",
            "role:master",
            "connected_slaves:1",
            "master_repl_offset:1000",
            "slave0:ip=10.1.2.3,port=6380,state=online,offset=900,lag=1",
        ].join("\r\n");
        const s = mapInfo(parseInfo(text));
        expect(s.replication.replicas).toEqual([{ state: "online", offset: 900, lag: 1 }]);
        expect(JSON.stringify(s)).not.toMatch(/10\.1\.2\.3|6380/);
    });
});
describe("derive", () => {
    const base = (over, cpu = 0) => mapInfo(parseInfo([
        "# Stats",
        ...Object.entries(over).map(([k, v]) => `${k}:${v}`),
        "# Cpu",
        `used_cpu_sys_main_thread:${cpu}`,
        `used_cpu_user_main_thread:${cpu}`,
        "# Memory",
        "used_memory:900",
        "maxmemory:1000",
        "mem_not_counted_for_evict:100",
        "# Keyspace",
        "db0:keys=10,expires=2,avg_ttl=0",
        "# Commandstats",
        "cmdstat_get:calls=10,usec=100,usec_per_call=10.00,rejected_calls=0,failed_calls=0",
    ].join("\r\n")));
    it("computes window rates from two reads, not lifetime", () => {
        const t0 = base({ total_commands_processed: 1000, evicted_keys: 5, keyspace_hits: 90, keyspace_misses: 10 }, 1);
        const t1 = base({ total_commands_processed: 1600, evicted_keys: 65, keyspace_hits: 150, keyspace_misses: 50 }, 4);
        const d = derive(t0, t1, 60);
        expect(d.ops_per_sec).toBe(10);
        expect(d.evictions_per_sec).toBe(1);
        expect(d.hit_rate_window).toBeCloseTo(0.6);
        expect(d.hit_rate_lifetime).toBeCloseTo(0.75);
        expect(d.cpu_main_pct).toBeCloseTo(10);
        expect(d.cpu_source).toBe("main_thread");
        expect(d.used_pct_of_max).toBeCloseTo(90);
        expect(d.evictable_pct_of_max).toBeCloseTo(80);
        expect(d.keys_with_ttl_pct).toBeCloseTo(20);
    });
    it("leaves rates undefined when a counter is missing", () => {
        const empty = mapInfo(parseInfo("# Stats\r\n"));
        const d = derive(empty, empty, 60);
        expect(d.ops_per_sec).toBeUndefined();
        expect(d.used_pct_of_max).toBeUndefined();
    });
});
describe("redactCheck", () => {
    it("flags secrets by label without echoing them", () => {
        const r = redactCheck('{"x":"s3cretPassw0rd","h":"db.internal"}', [
            { label: "password", value: "s3cretPassw0rd" },
            { label: "host", value: "db.internal" },
            { label: "user", value: "nobody-here" },
        ]);
        expect(r.ok).toBe(false);
        expect(r.hits).toEqual(["password", "host"]);
        expect(JSON.stringify(r)).not.toContain("s3cretPassw0rd");
    });
    it("passes a clean file", () => {
        expect(redactCheck('{"a":1}', [{ label: "password", value: "pw-xyz" }]).ok).toBe(true);
    });
    it.each(["self", "dragonfly"])("does not mistake the generated %s ACL username for a leak in the schema", (provider) => {
        const username = aclFor(provider, "redis", "7.4").access_string.split(/\s+/)[2];
        const text = JSON.stringify({ schema: SCHEMA });
        expect(redactCheck(text, [{ label: "username", value: distinctive(username) ? username : undefined }]).ok).toBe(true);
    });
    it("still checks passwords that match tool vocabulary", () => {
        const text = JSON.stringify({ schema: SCHEMA });
        expect(redactCheck(text, [{ label: "password", value: "redis-audit" }])).toEqual({ ok: false, hits: ["password"] });
    });
    it("still detects distinctive usernames and hosts containing the tool name", () => {
        const username = "redis-audit-orders";
        const host = "redis-audit.internal";
        expect(distinctive(username)).toBe(true);
        expect(distinctive(host)).toBe(true);
        expect(redactCheck(JSON.stringify({ username, host }), [
            { label: "username", value: username },
            { label: "host", value: host },
        ])).toEqual({ ok: false, hits: ["username", "host"] });
    });
});
