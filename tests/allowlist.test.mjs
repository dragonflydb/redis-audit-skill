import { describe, expect, it } from "./test-expect.mjs";
import { checkCommand } from "../skills/cache-audit/allowlist.mjs";
const allowed = [
    ["PING"],
    ["INFO"],
    ["info", "all"],
    ["INFO", "commandstats"],
    ["DBSIZE"],
    ["ROLE"],
    ["LATENCY", "LATEST"],
    ["LATENCY", "HISTOGRAM", "get", "set"],
    ["SLOWLOG", "LEN"],
    ["CLUSTER", "INFO"],
    ["CLUSTER", "SHARDS"],
    ["SENTINEL", "GET-MASTER-ADDR-BY-NAME", "mymaster"],
    ["CONFIG", "GET", "maxmemory"],
    ["config", "get", "MAXMEMORY-POLICY"],
];
const refused = [
    ["SLOWLOG", "GET", "10"],
    ["SLOWLOG", "RESET"],
    ["CLIENT", "LIST"],
    ["CLIENT", "KILL", "ID", "1"],
    ["KEYS", "*"],
    ["SCAN", "0"],
    ["MONITOR"],
    ["OBJECT", "FREQ", "k"],
    ["MEMORY", "USAGE", "k"],
    ["MEMORY", "STATS"],
    ["DEBUG", "SLEEP", "0"],
    ["FLUSHALL"],
    ["FLUSHDB"],
    ["CONFIG", "SET", "maxmemory", "1"],
    ["CONFIG", "GET", "*"],
    ["CONFIG", "GET", "requirepass"],
    ["CONFIG", "REWRITE"],
    ["GET", "k"],
    ["SET", "k", "v"],
    ["DEL", "k"],
    ["EVAL", "return 1", "0"],
    ["SHUTDOWN"],
    ["REPLICAOF", "NO", "ONE"],
    ["ACL", "LIST"],
    ["AUTH", "x"],
    ["INFO", "all", "extra"],
    ["INFO", "bogus"],
    ["PING", "hello"],
    ["SENTINEL", "MASTERS"],
    ["SENTINEL", "FAILOVER", "mymaster"],
    ["SENTINEL", "RESET", "*"],
    ["SENTINEL", "SET", "mymaster", "quorum", "1"],
    ["SENTINEL", "REMOVE", "mymaster"],
    ["SENTINEL", "GET-MASTER-ADDR-BY-NAME"],
    ["SENTINEL", "GET-MASTER-ADDR-BY-NAME", "a b"],
    ["CLUSTER", "NODES"],
    ["CLUSTER", "RESET"],
    ["LATENCY", "RESET"],
    ["SLOWLOG"],
    [],
];
describe("allowlist", () => {
    it.each(allowed)("allows %s", (...args) => {
        expect(checkCommand(args).ok).toBe(true);
    });
    it.each(refused)("refuses %s", (...args) => {
        const v = checkCommand(args);
        expect(v.ok).toBe(false);
        expect(v.reason).toBeTruthy();
    });
    it("is case-insensitive for refusals", () => {
        expect(checkCommand(["fLuShAlL"]).ok).toBe(false);
        expect(checkCommand(["Slowlog", "Get"]).ok).toBe(false);
    });
    it("refuses non-string arguments", () => {
        expect(checkCommand(["INFO", 5]).ok).toBe(false);
    });
});
