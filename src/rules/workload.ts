import type { SnapshotNode } from "../snapshot/build.js";
import type { Workload } from "./types.js";

const QUEUE_CMDS = ["blpop", "brpop", "blmove", "brpoplpush", "bzpopmin", "bzpopmax", "xreadgroup", "xack", "lmove"];
const CACHE_CMDS = ["get", "set", "setex", "mget", "mset", "getex", "setnx", "psetex"];

/**
 * Classify what the instance is used for. Policy and hit-rate rules only make sense for a cache:
 * noeviction is CORRECT for a Sidekiq/BullMQ queue and wrong for a cache.
 * Skills may override this from code evidence.
 */
export function classifyWorkload(node: SnapshotNode): Workload {
  const evidence: string[] = [];
  const window = node.derived.command_window;
  const hasWindow = Object.keys(window).length > 0;
  const calls = (names: string[]) =>
    names.reduce(
      (s, n) => s + (hasWindow ? (window[n]?.calls ?? 0) : (node.t1.commandstats[n]?.calls ?? 0)),
      0,
    );
  const total = hasWindow
    ? Object.values(window).reduce((s, c) => s + c.calls, 0)
    : Object.values(node.t1.commandstats).reduce((s, c) => s + c.calls, 0);

  const queueShare = total > 0 ? calls(QUEUE_CMDS) / total : 0;
  const cacheShare = total > 0 ? calls(CACHE_CMDS) / total : 0;
  const policy = node.t1.memory.maxmemory_policy ?? "";
  const ttlPct = node.derived.keys_with_ttl_pct;

  let queue = false;
  let cache = false;
  if (queueShare >= 0.05) {
    queue = true;
    evidence.push(`blocking/stream-consumer commands are ${(queueShare * 100).toFixed(0)}% of traffic`);
  }
  if (policy.startsWith("allkeys-")) {
    cache = true;
    evidence.push(`maxmemory-policy ${policy} only makes sense for a cache`);
  }
  if (ttlPct !== undefined && ttlPct >= 50 && (node.derived.keys_total ?? 0) >= 100) {
    cache = true;
    evidence.push(`${ttlPct.toFixed(0)}% of keys carry a TTL`);
  }
  // GET/SET dominating traffic is deliberately NOT evidence of a cache: primary datastores look identical,
  // and noeviction is correct for them. Only the policy and TTL coverage identify a cache.
  if (!queue && !cache && cacheShare >= 0.5) {
    evidence.push(`GET/SET-style commands are ${(cacheShare * 100).toFixed(0)}% of traffic, which fits a cache or a primary store equally`);
  }
  if (policy === "noeviction" && !queue && !cache) evidence.push("noeviction is neutral: it fits queues and primary stores");

  const klass = queue && cache ? "mixed" : queue ? "queue" : cache ? "cache" : "unknown";
  return { class: klass, evidence };
}
