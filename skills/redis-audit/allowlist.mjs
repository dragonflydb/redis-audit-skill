/**
 * The only commands redis-audit will ever put on a socket. Checked in RespClient.send()
 * BEFORE any bytes are written. Everything not listed here is refused.
 *
 * Deliberately absent (each has a test):
 *  - SLOWLOG GET    returns the arguments of slow commands, i.e. real keys and values
 *  - CLIENT LIST    returns client addresses and names
 *  - KEYS / SCAN / OBJECT / MEMORY USAGE   touch or reveal key names
 *  - MONITOR        streams every command
 *  - DEBUG, FLUSH*, CONFIG SET and every write
 */
const INFO_SECTIONS = new Set([
    "server",
    "clients",
    "memory",
    "persistence",
    "stats",
    "replication",
    "cpu",
    "modules",
    "commandstats",
    "latencystats",
    "errorstats",
    "cluster",
    "keyspace",
    "all",
    "default",
    "everything",
]);
const CONFIG_GET_PARAMS = new Set([
    "maxmemory",
    "maxmemory-policy",
    "maxclients",
    "appendonly",
    "appendfsync",
    "save",
    "latency-tracking",
    "latency-monitor-threshold",
    "slowlog-log-slower-than",
    "slowlog-max-len",
    "repl-backlog-size",
    "io-threads",
    "reserved-memory-percent",
    "maxmemory-samples",
    "maxmemory-clients",
    "lazyfree-lazy-eviction",
    "lazyfree-lazy-expire",
    "lazyfree-lazy-user-del",
    "lazyfree-lazy-server-del",
    "activedefrag",
]);
const BROKER_SIZE_KEYS = { llen: "celery", zcard: "unacked_index", hlen: "unacked" };
// Sidekiq's default keys (SIDEKIQ-QUEUES): the queue-name set, the job sorted sets, and one list per queue, all read by size only.
const SIDEKIQ_ZSETS = new Set(["retry", "schedule", "dead"]);
const SIDEKIQ_QUEUE_KEY = /^queue:[A-Za-z0-9_.:-]{1,128}$/;
const BANNED_HINTS = {
    "slowlog get": "SLOWLOG GET returns command arguments (keys and values); use SLOWLOG LEN",
    "client list": "CLIENT LIST reveals client addresses and names",
    keys: "KEYS reveals key names and blocks the server",
    scan: "SCAN reveals key names",
    monitor: "MONITOR streams every command",
    debug: "DEBUG is not a read",
    flushall: "FLUSHALL is destructive",
    flushdb: "FLUSHDB is destructive",
    "config set": "CONFIG SET changes the server",
    object: "OBJECT reveals per-key metadata",
    "memory usage": "MEMORY USAGE needs key names",
};
const ALLOW = { ok: true };
function deny(reason) {
    return { ok: false, reason };
}
export function checkCommand(args) {
    if (!Array.isArray(args) || args.length === 0)
        return deny("empty command");
    if (args.some((a) => typeof a !== "string"))
        return deny("arguments must be strings");
    const name = args[0].toLowerCase();
    const sub = args[1]?.toLowerCase();
    const rest = args.slice(2);
    const banned = BANNED_HINTS[`${name} ${sub ?? ""}`.trim()] ?? BANNED_HINTS[name];
    if (banned)
        return deny(banned);
    switch (name) {
        case "ping":
            return args.length === 1 ? ALLOW : deny("PING takes no arguments here");
        case "dbsize":
        case "role":
            return args.length === 1 ? ALLOW : deny(`${name.toUpperCase()} takes no arguments`);
        case "info":
            if (args.length === 1)
                return ALLOW;
            if (args.length === 2 && INFO_SECTIONS.has(sub))
                return ALLOW;
            return deny("INFO is limited to known section names");
        case "latency":
            if (sub === "latest" && rest.length === 0)
                return ALLOW;
            if (sub === "histogram" && rest.every((c) => /^[a-z0-9_|-]+$/i.test(c)))
                return ALLOW;
            return deny("only LATENCY LATEST and LATENCY HISTOGRAM are allowed");
        case "slowlog":
            return sub === "len" && rest.length === 0 ? ALLOW : deny("only SLOWLOG LEN is allowed");
        case "cluster":
            return (sub === "info" || sub === "shards") && rest.length === 0
                ? ALLOW
                : deny("only CLUSTER INFO and CLUSTER SHARDS are allowed");
        case "sentinel":
            // Read-only discovery of the current master's address (Sentinel client spec). Nothing else on Sentinel is allowed.
            return sub === "get-master-addr-by-name" && rest.length === 1 && /^[A-Za-z0-9._:-]{1,128}$/.test(rest[0])
                ? ALLOW
                : deny("only SENTINEL GET-MASTER-ADDR-BY-NAME <name> is allowed");
        case "smembers":
            // Sidekiq's queue names, used only to build LLEN queue:<name>; the names are never stored.
            return args.length === 2 && args[1] === "queues" ? ALLOW : deny("SMEMBERS is only allowed on Sidekiq's queues set");
        case "llen":
        case "zcard":
        case "hlen":
            // Sizes of Celery's default queue and bookkeeping keys (CELERY-BROKER) and Sidekiq's default keys (SIDEKIQ-QUEUES). Never contents, never any other key.
            if (args.length === 2 && BROKER_SIZE_KEYS[name] === args[1])
                return ALLOW;
            if (args.length === 2 && name === "llen" && SIDEKIQ_QUEUE_KEY.test(args[1]))
                return ALLOW;
            if (args.length === 2 && name === "zcard" && SIDEKIQ_ZSETS.has(args[1]))
                return ALLOW;
            return deny(`${name.toUpperCase()} is only allowed on Celery's and Sidekiq's default queue keys`);
        case "config":
            if (sub === "get" && rest.length === 1 && CONFIG_GET_PARAMS.has(rest[0].toLowerCase())) {
                return ALLOW;
            }
            return deny("only CONFIG GET for a fixed list of parameters is allowed");
        default:
            return deny(`${name.toUpperCase()} is not on the read-only allowlist`);
    }
}
/** Human-readable list for `redis-audit doctor commands`. */
export const COMMAND_PLAN = [
    { command: "AUTH <user> <password>", purpose: "authenticate (built from your credential source, never logged)" },
    { command: "PING", purpose: "reachability and client-side round trip time" },
    { command: "INFO ALL", purpose: "memory, stats, clients, cpu, replication, persistence, keyspace, commandstats" },
    { command: "DBSIZE", purpose: "total key count (a number, no names)" },
    { command: "LATENCY LATEST", purpose: "latency events, if the monitor is on" },
    { command: "LATENCY HISTOGRAM", purpose: "server-side latency distribution per command" },
    { command: "SLOWLOG LEN", purpose: "number of slow commands (not their contents)" },
    { command: "CONFIG GET slowlog-log-slower-than, slowlog-max-len", purpose: "the slow-log threshold and ring size, so new entries are counted correctly (not granted to the minimal ACL user and refused by some hosted services: documented defaults are assumed then)" },
    { command: "CONFIG GET maxclients", purpose: "only when INFO does not report maxclients (older Redis, Dragonfly); the connection-limit check says so if it is refused" },
    { command: "CONFIG GET appendonly, appendfsync, save, io-threads, maxmemory-samples, maxmemory-clients, lazyfree-*, activedefrag", purpose: "persistence, threading and eviction settings (settings only; refused by some hosted services, and the rules that need them say so)" },
    { command: "LLEN celery, ZCARD unacked_index, HLEN unacked", purpose: "sizes (numbers only) of Celery's default queue and bookkeeping keys, to see whether a broker shares this instance; no contents, no other key" },
    { command: "SMEMBERS queues, LLEN queue:<name>, ZCARD retry, schedule, dead", purpose: "Sidekiq's queue names (used to read at most 20 queue lengths, then dropped) and the sizes of its job sets; no job contents, no other key" },
    { command: "CLUSTER INFO", purpose: "cluster state, if cluster mode is on" },
    { command: "CLUSTER SHARDS", purpose: "--all-nodes only: finds the primaries; their addresses are used to connect and never saved" },
    { command: "SENTINEL GET-MASTER-ADDR-BY-NAME <name>", purpose: "--sentinel only: finds the current master" },
    { command: "ROLE", purpose: "--sentinel only: confirms the address really is the master" },
];
