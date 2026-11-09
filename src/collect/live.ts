import { readFileSync } from "node:fs";
import { mapInfo } from "../snapshot/map-allowlist.js";
import { parseInfo } from "../snapshot/parse-info.js";
import type { NodeSample, Probe, ProbeStatus } from "../snapshot/schema.js";
import { classifyError, RedisError, RespClient, safeConnectError, type Reply } from "../redis/resp.js";
import type { Resolved } from "../redis/credentials.js";

/** Redis, Valkey and ElastiCache all refuse a new connection with this text once maxclients is reached. */
const isMaxClients = (message: string) => /max number of clients reached/i.test(message);

function maxClientsError(): CollectError {
  return new CollectError("the server is at its connection limit (maxclients) and refused this connection", "MAX_CLIENTS", [
    "this is itself a finding: every connection slot is in use, so the instance is out of connections",
    "close or free one connection (or raise maxclients briefly), then run `dfly doctor` again",
  ]);
}

export class CollectError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly help: string[] = [],
  ) {
    super(message);
  }
}

export interface Extras {
  slowlog_len?: number;
  /** slow-log settings, read once so the slow-log check knows its threshold and ring size */
  slowlog_slower_than_usec?: number;
  slowlog_max_len?: number;
  dbsize?: number;
  cluster_state?: string;
  cluster_known_nodes?: number;
  cluster_size?: number;
  rtt_ms?: { min: number; avg: number; max: number };
  /** command -> cumulative latency histogram buckets (upper bound usec -> cumulative count) */
  histograms?: Record<string, [number, number][]>;
}

export interface NodeCollection {
  t0: NodeSample;
  t1: NodeSample;
  window_s: number;
  extras0: Extras;
  extras1: Extras;
  probes: Probe[];
  auth_not_required?: boolean;
}

export interface LiveOptions {
  target: Resolved;
  sampleS: number;
  timeoutMs: number;
  tlsCa?: string;
  tlsCert?: string;
  tlsKey?: string;
  tlsServername?: string;
  tlsInsecure?: boolean;
  log?: (line: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function statusOf(reply: Reply): ProbeStatus {
  if (!(reply instanceof RedisError)) return "ok";
  const c = classifyError(reply.message);
  return c === "denied" ? "denied" : c === "unsupported" ? "unsupported" : "error";
}

/** LATENCY HISTOGRAM reply (RESP2): [cmd, [calls, n, histogram_usec, [bucket, count, ...]], ...] */
function parseHistograms(reply: Reply): Record<string, [number, number][]> {
  const out: Record<string, [number, number][]> = {};
  if (!Array.isArray(reply)) return out;
  for (let i = 0; i + 1 < reply.length; i += 2) {
    const name = reply[i];
    const body = reply[i + 1];
    if (typeof name !== "string" || !Array.isArray(body)) continue;
    const idx = body.findIndex((x) => x === "histogram_usec");
    const buckets = idx >= 0 ? body[idx + 1] : undefined;
    if (!Array.isArray(buckets)) continue;
    const pairs: [number, number][] = [];
    for (let j = 0; j + 1 < buckets.length; j += 2) pairs.push([Number(buckets[j]), Number(buckets[j + 1])]);
    out[name] = pairs;
  }
  return out;
}

function kvText(reply: Reply): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof reply !== "string") return out;
  for (const line of reply.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

interface Opened {
  client: RespClient;
  auth_not_required: boolean;
  rtt_ms: number;
}

/** Connect, authenticate and PING. Errors are mapped to CollectError with an actionable hint. */
export async function openClient(opts: LiveOptions): Promise<Opened> {
  const { target } = opts;
  let client: RespClient;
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
  } catch (e) {
    const { code, message } = safeConnectError(e);
    const help =
      code === "TLS_MISMATCH"
        ? ["the server may require TLS: try a rediss:// URL"]
        : code === "TLS_VERIFY"
          ? ["through a tunnel, pass --tls-servername <real-endpoint-host>; custom CA: --tls-ca <file>"]
          : code === "UNREACHABLE"
            ? [
                "check that the server is running and the host and port are right",
                "inside a VPC (ElastiCache, Memorystore): dfly doctor --cloud <aws|gcp|azure> ..., or dfly doctor script on a host that can reach it",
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
        } else if (isMaxClients(r.message)) {
          throw maxClientsError();
        } else if (c === "auth_failed" || c === "denied") {
          throw new CollectError("authentication failed", "AUTH_FAILED", [
            "check the username and password; for ElastiCache IAM the token expires after 15 minutes",
          ]);
        } else {
          throw new CollectError("authentication was rejected", "AUTH_FAILED");
        }
      }
    }
    const ping0 = Date.now();
    const ping = await client.send(["PING"]);
    if (ping instanceof RedisError) {
      if (isMaxClients(ping.message)) throw maxClientsError();
      if (classifyError(ping.message) === "auth_required") {
        throw new CollectError("the server requires authentication", "AUTH_REQUIRED", [
          "REDIS_URL=redis://:<password>@host:6379 dfly doctor",
          "dfly doctor --profile <name>",
        ]);
      }
      throw new CollectError("server did not answer PING", "NOT_REDIS");
    }
    return { client, auth_not_required, rtt_ms: Date.now() - ping0 };
  } catch (e) {
    client.close();
    if (e instanceof CollectError) throw e;
    const reason = (e as { code?: string }).code === "TIMEOUT" ? "TIMEOUT" : "CONNECTION_LOST";
    throw new CollectError(
      reason === "TIMEOUT" ? "the server stopped answering" : "the connection was closed by the server",
      reason,
      target.tls ? [] : ["the server may require TLS: try a rediss:// URL"],
    );
  }
}

export async function collectLive(opts: LiveOptions): Promise<NodeCollection> {
  const { target } = opts;
  const log = opts.log ?? (() => undefined);
  const opened = await openClient(opts);
  let client = opened.client;
  const { auth_not_required, rtt_ms } = opened;

  const probes: Probe[] = [];
  // CONFIG GET is labelled with its parameter, so the three reads stay distinguishable in the snapshot.
  const label = (cmd: string[]) => (cmd[0].toUpperCase() === "CONFIG" ? cmd.slice(0, 3).join(" ").replace(/^config get/i, "CONFIG GET") : cmd.slice(0, 2).join(" ").toUpperCase());
  const probe = async (cmd: string[], record = true): Promise<Reply> => {
    let r: Reply;
    try {
      r = await client.send(cmd);
    } catch (e) {
      if ((e as { code?: string }).code === "TIMEOUT") {
        if (record) probes.push({ command: label(cmd), status: "timeout" });
        // The client dropped the connection (a late reply would otherwise answer the next command): open a fresh one.
        client = (await openClient(opts)).client;
        return new RedisError("timeout");
      }
      throw e;
    }
    if (record) probes.push({ command: label(cmd), status: statusOf(r) });
    return r;
  };

  let firstReadDone = false;
  try {
    const rtt = rtt_ms;

    const readOnce = async (first: boolean): Promise<{ sample: NodeSample; extras: Extras; at: number }> => {
      const sent = Date.now();
      const infoReply = await client.send(["INFO", "ALL"]);
      // Rates are deltas between the two INFO replies, so time them, not the probes around them: on a busy or distant
      // server DBSIZE, MEMORY STATS and SLOWLOG can take seconds and would otherwise skew every rate.
      const at = (sent + Date.now()) / 2;
      if (infoReply instanceof RedisError || typeof infoReply !== "string") {
        throw new CollectError("INFO is not available for this user", "INFO_DENIED", [
          "run `dfly doctor acl --provider <self|elasticache>` to print a minimal read-only ACL",
        ]);
      }
      const sample = mapInfo(parseInfo(infoReply));
      const extras: Extras = {};
      if (sample.clients.maxclients === undefined) {
        // Older Redis and Dragonfly leave maxclients out of INFO; CONFIG GET maxclients is on the read-only allowlist.
        const mc = await probe(["CONFIG", "GET", "maxclients"], first);
        if (Array.isArray(mc) && mc.length >= 2 && Number(mc[1]) > 0) sample.clients.maxclients = Number(mc[1]);
      }

      const slow = await probe(["SLOWLOG", "LEN"], first);
      if (typeof slow === "number") extras.slowlog_len = slow;

      const hist = await probe(["LATENCY", "HISTOGRAM"], first);
      if (!(hist instanceof RedisError)) extras.histograms = parseHistograms(hist);

      if (first) {
        const cfg = async (name: string): Promise<number | undefined> => {
          const r = await probe(["CONFIG", "GET", name]);
          return Array.isArray(r) && r.length >= 2 && r[1] !== null && Number.isFinite(Number(r[1])) ? Number(r[1]) : undefined;
        };
        extras.slowlog_slower_than_usec = await cfg("slowlog-log-slower-than");
        extras.slowlog_max_len = await cfg("slowlog-max-len");
        const db = await probe(["DBSIZE"]);
        if (typeof db === "number") extras.dbsize = db;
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
      return { sample, extras, at };
    };

    log(`sampling for ${opts.sampleS}s (read-only; ${probes.length} probes so far)`);
    const a = await readOnce(true);
    firstReadDone = true;
    await sleep(Math.max(0, opts.sampleS * 1000 - (Date.now() - a.at)));
    const b = await readOnce(false);
    const window_s = Math.max(1, (b.at - a.at) / 1000);
    return { t0: a.sample, t1: b.sample, window_s, extras0: a.extras, extras1: b.extras, probes, auth_not_required };
  } catch (e) {
    if (e instanceof CollectError) throw e;
    const reason = (e as { code?: string }).code === "TIMEOUT" ? "TIMEOUT" : "CONNECTION_LOST";
    if (firstReadDone) {
      // The first read worked, so this is not a TLS or auth problem: the server went away or dropped an idle connection mid-sample.
      throw new CollectError(
        reason === "TIMEOUT" ? "the server stopped answering during the sample" : "the server closed the connection during the sample",
        reason,
        ["the server may have restarted, failed over, or closed an idle connection: run `dfly doctor` again", "if it repeats with a long window, try a shorter one (--sample 30)"],
      );
    }
    // The socket died right after connecting (for example a plain-text client talking to a TLS port).
    throw new CollectError(
      reason === "TIMEOUT" ? "the server stopped answering" : "the connection was closed by the server",
      reason,
      target.tls ? [] : ["the server may require TLS: try a rediss:// URL"],
    );
  } finally {
    client.close();
  }
}
