import { describe, expect, it } from "./test-expect.mjs";
import { evaluate } from "../skills/cache-audit/engine.mjs";
import { mapInfo } from "../skills/cache-audit/map-allowlist.mjs";
import { parseInfo } from "../skills/cache-audit/parse-info.mjs";
import { scenario } from "./test-helpers.mjs";
/** INFO as an Upstash free database answered it (Redis 8.4.0 compatible): no CPU, uptime, role or Replication section; used_memory is a stub. */
const UPSTASH_INFO = `# Server\r
upstash_version:1.19.8\r
redis_version:8.4.0\r
redis_mode:standalone\r
# Clients\r
connected_clients:1\r
maxclients:30000\r
# Memory\r
used_memory:0\r
maxmemory:67108864\r
maxmemory_policy:noeviction\r
# Persistence\r
total_keys:9\r
total_data_size:1007\r
max_data_size:250000000\r
# Stats\r
total_commands_processed:29616\r
instantaneous_ops_per_sec:3\r
max_ops_per_sec:10000\r
expired_keys:1469\r
evicted_keys:0\r
keyspace_hits:27855\r
keyspace_misses:13070\r
# Keyspace\r
db0:keys=9,expires=0,avg_ttl=0\r
`;
describe("Upstash INFO", () => {
    const s = mapInfo(parseInfo(UPSTASH_INFO));
    it("uses the data size and the plan's data limit, not the stub used_memory and the fixed maxmemory", () => {
        expect(s.engine).toBe("redis");
        expect(s.memory.used_memory).toBe(1007);
        expect(s.memory.maxmemory).toBe(250_000_000);
    });
    it("keeps the plan's throughput limit", () => {
        expect(s.service).toEqual({ name: "upstash", max_ops_per_sec: 10000 });
    });
    it("drops the stub rather than inventing a limit when the plan fields are missing", () => {
        const bare = mapInfo(parseInfo(UPSTASH_INFO.replace(/total_data_size:.*\r\n|max_data_size:.*\r\n/g, "")));
        expect(bare.memory.used_memory).toBeUndefined();
        expect(bare.memory.maxmemory).toBeUndefined();
    });
    it("is not applied to a server that is not Upstash", () => {
        const plain = mapInfo(parseInfo(UPSTASH_INFO.replace("upstash_version:1.19.8\r\n", "")));
        expect(plain.service).toBeUndefined();
        expect(plain.memory.used_memory).toBe(0);
        expect(plain.memory.maxmemory).toBe(67108864);
    });
});
describe("THROUGHPUT against a plan limit", () => {
    const run = (opsPerSec) => {
        const snap = scenario({ opsPerSec });
        for (const n of snap.nodes) {
            n.t0.service = n.t1.service = { name: "upstash", max_ops_per_sec: 10000 };
        }
        return evaluate(snap).findings.find((f) => f.rule === "THROUGHPUT");
    };
    it("is plain information well below the limit, and shows how close it is", () => {
        const f = run(2000);
        expect(f.status).toBe("ok");
        expect(f.evidence?.pct_of_plan_limit).toBeCloseTo(20, 0);
    });
    it("fires near the limit and at it", () => {
        expect(run(9000)).toMatchObject({ status: "firing", severity: "warn" });
        expect(run(10500)).toMatchObject({ status: "firing", severity: "high" });
    });
});
