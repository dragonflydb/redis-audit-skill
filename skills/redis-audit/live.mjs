import { readFileSync } from "node:fs";
import { mapInfo } from "./map-allowlist.mjs";
import { BROKER_KEYS, CONFIG_SETTINGS, SIDEKIQ_MAX_QUEUES, SIDEKIQ_QUEUE_NAME, SIDEKIQ_QUEUE_SET, SIDEKIQ_SETS } from "./instance-rules.mjs";
import { parseInfo } from "./parse-info.mjs";
import { classifyError, RedisError, RespClient, safeConnectError } from "./resp.mjs";
import { busiestShardPct, parseExposition, scrapeText, shardCpu, shardMemory } from "./redis-cloud-prom.mjs";
/** Redis refuses a new connection with this text once maxclients is reached. */
const isMaxClients = (message) => /max number of clients reached/i.test(message);
function maxClientsError() {
    return new CollectError("the server is at its connection limit (maxclients) and refused this connection", "MAX_CLIENTS", [
        "this is itself a finding: every connection slot is in use, so the instance is out of connections",
        "close or free one connection (or raise maxclients briefly), then run `redis-audit doctor` again",
    ]);
}
export class CollectError extends Error {
    code;
    help;
    constructor(message, code, help = []) {
        super(message);
        this.code = code;
        this.help = help;
    }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function statusOf(reply) {
    if (!(reply instanceof RedisError))
        return "ok";
    const c = classifyError(reply.message);
    return c === "denied" ? "denied" : c === "unsupported" ? "unsupported" : "error";
}
/** LATENCY HISTOGRAM reply (RESP2): [cmd, [calls, n, histogram_usec, [bucket, count, ...]], ...] */
function parseHistograms(reply) {
    const out = {};
    if (!Array.isArray(reply))
        return out;
    for (let i = 0; i + 1 < reply.length; i += 2) {
        const name = reply[i];
        const body = reply[i + 1];
        if (typeof name !== "string" || !Array.isArray(body))
            continue;
        const idx = body.findIndex((x) => x === "histogram_usec");
        const buckets = idx >= 0 ? body[idx + 1] : undefined;
        if (!Array.isArray(buckets))
            continue;
        const pairs = [];
        for (let j = 0; j + 1 < buckets.length; j += 2)
            pairs.push([Number(buckets[j]), Number(buckets[j + 1])]);
        out[name] = pairs;
    }
    return out;
}
function kvText(reply) {
    const out = {};
    if (typeof reply !== "string")
        return out;
    for (const line of reply.split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i > 0)
            out[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
}
/** Connect, authenticate and PING. Errors are mapped to CollectError with an actionable hint. */
export async function openClient(opts) {
    const { target } = opts;
    let client;
    try {
        client = await RespClient.connect({
            host: target.host,
            port: target.port,
            tls: target.tls,
            ca: opts.tlsCa ? readFileSync(opts.tlsCa, "utf8") : target.tlsCa ? readFileSync(target.tlsCa, "utf8") : undefined,
            cert: opts.tlsCert ? readFileSync(opts.tlsCert, "utf8") : undefined,
            key: opts.tlsKey ? readFileSync(opts.tlsKey, "utf8") : undefined,
            servername: opts.tlsServername,
            insecure: opts.tlsInsecure,
            timeoutMs: opts.timeoutMs,
        });
    }
    catch (e) {
        const { code, message } = safeConnectError(e);
        const help = code === "TLS_MISMATCH"
            ? ["the server may require TLS: try a rediss:// URL"]
            : code === "TLS_VERIFY"
                ? ["through a tunnel, pass --tls-servername <real-endpoint-host>; custom CA: --tls-ca <file>"]
                : code === "UNREACHABLE"
                    ? [
                        "check that the server is running and the host and port are right",
                        "inside a private network: run redis-audit on a host that can reach it, or use `redis-audit doctor script` there and parse the output with --from-file",
                    ]
                    : [];
        throw new CollectError(message, code, help);
    }
    try {
        let auth_not_required = false;
        if (target.password) {
            const r = await client.authenticate(target.username, target.password);
            if (r instanceof RedisError) {
                const c = classifyError(r.message);
                if (/without any password configured|no password is set/i.test(r.message)) {
                    auth_not_required = true;
                }
                else if (isMaxClients(r.message)) {
                    throw maxClientsError();
                }
                else if (c === "auth_failed" || c === "denied") {
                    throw new CollectError("authentication failed", "AUTH_FAILED", [
                        "check the username and password",
                    ]);
                }
                else {
                    throw new CollectError("authentication was rejected", "AUTH_FAILED");
                }
            }
        }
        const ping0 = Date.now();
        const ping = await client.send(["PING"]);
        if (ping instanceof RedisError) {
            if (isMaxClients(ping.message))
                throw maxClientsError();
            if (classifyError(ping.message) === "auth_required") {
                throw new CollectError("the server requires authentication", "AUTH_REQUIRED", [
                    "REDIS_URL=redis://:<password>@host:6379 redis-audit doctor",
                    "redis-audit doctor --profile <name>",
                ]);
            }
            throw new CollectError("server did not answer PING", "NOT_REDIS");
        }
        return { client, auth_not_required, rtt_ms: Date.now() - ping0 };
    }
    catch (e) {
        client.close();
        if (e instanceof CollectError)
            throw e;
        const reason = e.code === "TIMEOUT" ? "TIMEOUT" : "CONNECTION_LOST";
        throw new CollectError(reason === "TIMEOUT" ? "the server stopped answering" : "the connection was closed by the server", reason, target.tls ? [] : ["the server may require TLS: try a rediss:// URL"]);
    }
}
export async function collectLive(opts) {
    const { target } = opts;
    const log = opts.log ?? (() => undefined);
    const opened = await openClient(opts);
    let client = opened.client;
    const { auth_not_required, rtt_ms } = opened;
    const probes = [];
    // CONFIG GET is labelled with its parameter, so the three reads stay distinguishable in the snapshot.
    const label = (cmd) => (cmd[0].toUpperCase() === "CONFIG" ? cmd.slice(0, 3).join(" ").replace(/^config get/i, "CONFIG GET") : cmd.slice(0, 2).join(" ").toUpperCase());
    const probe = async (cmd, record = true) => {
        let r;
        try {
            r = await client.send(cmd);
        }
        catch (e) {
            if (e.code === "TIMEOUT") {
                if (record)
                    probes.push({ command: label(cmd), status: "timeout" });
                // The client dropped the connection (a late reply would otherwise answer the next command): open a fresh one.
                client = (await openClient(opts)).client;
                return new RedisError("timeout");
            }
            throw e;
        }
        if (record)
            probes.push({ command: label(cmd), status: statusOf(r) });
        return r;
    };
    let firstReadDone = false;
    /** Counts and sizes only. Queue names build the LLEN keys and are dropped; the per-queue probes are recorded under one label without the name. */
    const readSidekiq = async (record) => {
        const members = await probe([...SIDEKIQ_QUEUE_SET], record);
        if (!Array.isArray(members))
            return undefined;
        const names = members.filter((m) => typeof m === "string" && SIDEKIQ_QUEUE_NAME.test(m)).sort().slice(0, SIDEKIQ_MAX_QUEUES);
        const out = { queues: members.length, queues_read: names.length, enqueued: 0, largest_queue: 0 };
        let status = "ok";
        for (const n of names) {
            const len = await probe(["LLEN", `queue:${n}`], false);
            if (typeof len !== "number") {
                status = statusOf(len);
                break;
            }
            out.enqueued += len;
            out.largest_queue = Math.max(out.largest_queue, len);
        }
        if (record && names.length)
            probes.push({ command: "LLEN queue:<name>", status });
        if (status !== "ok")
            return undefined;
        for (const [k, cmd] of Object.entries(SIDEKIQ_SETS)) {
            const n = await probe([...cmd], record);
            if (typeof n !== "number")
                return undefined;
            out[k] = n;
        }
        return out;
    };
    try {
        const rtt = rtt_ms;
        const notes = [];
        let memoryFrom;
        const readOnce = async (first) => {
            const sent = Date.now();
            const infoReply = await client.send(["INFO", "ALL"]);
            // Rates are deltas between the two INFO replies, so time them, not the probes around them: on a busy or distant
            // server DBSIZE, MEMORY STATS and SLOWLOG can take seconds and would otherwise skew every rate.
            const at = (sent + Date.now()) / 2;
            if (infoReply instanceof RedisError || typeof infoReply !== "string") {
                throw new CollectError("INFO is not available for this user", "INFO_DENIED", [
                    "run `redis-audit doctor acl --provider <self|dragonfly|redis-cloud>` to print a minimal read-only ACL",
                ]);
            }
            const sample = mapInfo(parseInfo(infoReply));
            const extras = {};
            let shard;
            if (opts.shardCpuUrl && !notes.length) {
                try {
                    const samples = parseExposition(await scrapeText(opts.shardCpuUrl, { insecure: opts.tlsInsecure, timeoutMs: opts.timeoutMs }));
                    shard = shardCpu(samples, target.port);
                    // Redis Cloud's INFO has no maxmemory. Where it is missing, take limit and use from the same shards, so the ratio is consistent.
                    const found = sample.memory.maxmemory ? undefined : shardMemory(samples, target.port);
                    // Several databases and none identified as ours: their memory would be added together, so say nothing rather than a wrong percent.
                    const mem = found?.scope === "database" ? found : undefined;
                    if (mem) {
                        sample.memory.maxmemory = mem.maxmemory;
                        sample.memory.used_memory = mem.used;
                        memoryFrom = mem;
                    }
                    if (!shard)
                        notes.push("redis_cloud_prometheus_no_cpu_series: the endpoint answered but has no shard CPU series, so CPU stays unknown");
                }
                catch (e) {
                    notes.push(`redis_cloud_prometheus_unreadable: ${e.message}, so CPU stays unknown`);
                }
            }
            if (sample.clients.maxclients === undefined) {
                // Older Redis and Dragonfly leave maxclients out of INFO; CONFIG GET maxclients is on the read-only allowlist.
                const mc = await probe(["CONFIG", "GET", "maxclients"], first);
                if (Array.isArray(mc) && mc.length >= 2 && Number(mc[1]) > 0)
                    sample.clients.maxclients = Number(mc[1]);
            }
            const slow = await probe(["SLOWLOG", "LEN"], first);
            if (typeof slow === "number")
                extras.slowlog_len = slow;
            const hist = await probe(["LATENCY", "HISTOGRAM"], first);
            if (!(hist instanceof RedisError))
                extras.histograms = parseHistograms(hist);
            // Sidekiq sizes are read on both reads, so jobs that die during the window show up. Not on a cluster: Sidekiq does not run there.
            const sidekiq = sample.cluster_enabled ? undefined : await readSidekiq(first);
            if (sidekiq)
                extras.sidekiq = sidekiq;
            if (first) {
                const cfg = async (name) => {
                    const r = await probe(["CONFIG", "GET", name]);
                    return Array.isArray(r) && r.length >= 2 && r[1] !== null && Number.isFinite(Number(r[1])) ? Number(r[1]) : undefined;
                };
                // Settings only (no values of keys). Any that the server refuses are simply left out and the rules say so.
                const cfgText = async (name) => {
                    const r = await probe(["CONFIG", "GET", name]);
                    return Array.isArray(r) && r.length >= 2 && typeof r[1] === "string" && r[1].length < 64 ? r[1] : undefined;
                };
                const config = {};
                for (const name of CONFIG_SETTINGS) {
                    const v = await cfgText(name);
                    if (v !== undefined)
                        config[name] = v;
                }
                if (Object.keys(config).length)
                    extras.config = config;
                const broker = {};
                // Celery does not run on Redis Cluster, and in a cluster these fixed keys live on one shard: every other shard would answer MOVED,
                // and the audit would then report its own errors back as findings.
                for (const [name, cmd] of Object.entries(sample.cluster_enabled ? {} : BROKER_KEYS)) {
                    const n = await probe([...cmd]);
                    if (typeof n === "number")
                        broker[name] = n;
                }
                if (!sample.cluster_enabled && Object.keys(broker).length === Object.keys(BROKER_KEYS).length)
                    extras.broker = broker;
                extras.slowlog_slower_than_usec = await cfg("slowlog-log-slower-than");
                extras.slowlog_max_len = await cfg("slowlog-max-len");
                const db = await probe(["DBSIZE"]);
                if (typeof db === "number")
                    extras.dbsize = db;
                extras.rtt_ms = { min: rtt, avg: rtt, max: rtt };
                await probe(["LATENCY", "LATEST"]);
                if (sample.cluster_enabled) {
                    const c = await probe(["CLUSTER", "INFO"]);
                    const kv = kvText(c);
                    extras.cluster_state = kv.cluster_state;
                    extras.cluster_known_nodes = kv.cluster_known_nodes ? Number(kv.cluster_known_nodes) : undefined;
                    extras.cluster_size = kv.cluster_size ? Number(kv.cluster_size) : undefined;
                }
            }
            return { sample, extras, at, shard };
        };
        log(`sampling for ${opts.sampleS}s (read-only; ${probes.length} probes so far)`);
        const a = await readOnce(true);
        firstReadDone = true;
        await sleep(Math.max(0, opts.sampleS * 1000 - (Date.now() - a.at)));
        const b = await readOnce(false);
        const window_s = Math.max(1, (b.at - a.at) / 1000);
        const busiest = a.shard && b.shard ? busiestShardPct(a.shard, b.shard, window_s) : undefined;
        if (opts.shardCpuUrl && !busiest && !notes.length)
            notes.push("redis_cloud_prometheus_no_cpu_series: no shard appeared in both scrapes, so CPU stays unknown");
        return {
            t0: a.sample,
            t1: b.sample,
            window_s,
            extras0: a.extras,
            extras1: b.extras,
            probes,
            auth_not_required,
            ...(busiest && b.shard ? { cpu_override: { pct: busiest.pct, source: "redis_cloud_prometheus", metric: b.shard.metric, shards: busiest.shards, scope: busiest.scope } } : {}),
            ...(memoryFrom ? { memory_from: { shards: memoryFrom.shards, scope: memoryFrom.scope } } : {}),
            ...(notes.length ? { notes } : {}),
        };
    }
    catch (e) {
        if (e instanceof CollectError)
            throw e;
        const reason = e.code === "TIMEOUT" ? "TIMEOUT" : "CONNECTION_LOST";
        if (firstReadDone) {
            // The first read worked, so this is not a TLS or auth problem: the server went away or dropped an idle connection mid-sample.
            throw new CollectError(reason === "TIMEOUT" ? "the server stopped answering during the sample" : "the server closed the connection during the sample", reason, ["the server may have restarted, failed over, or closed an idle connection: run `redis-audit doctor` again", "if it repeats with a long window, try a shorter one (--sample 30)"]);
        }
        // The socket died right after connecting (for example a plain-text client talking to a TLS port).
        throw new CollectError(reason === "TIMEOUT" ? "the server stopped answering" : "the connection was closed by the server", reason, target.tls ? [] : ["the server may require TLS: try a rediss:// URL"]);
    }
    finally {
        client.close();
    }
}
