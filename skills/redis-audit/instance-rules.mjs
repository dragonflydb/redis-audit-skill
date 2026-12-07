import { SRC } from "./sources.mjs";

/**
 * Rules from documented real-world Redis problems that the first rule set did not cover: settings read with CONFIG GET (persistence, threading,
 * eviction sampling), an unbounded instance, client buffers, and a Celery broker sharing an instance with a cache. Each cites a source; where the
 * sources give no number the rule says so and the basis is "heuristic". Fork stalls, expiry storms, replication backlog and shard skew are already
 * covered by FORK-HEADROOM and LAT-FORK, EXPIRE-BACKLOG, REPL-LAG and CLUSTER-SKEW.
 */

/** Settings read with CONFIG GET on the first read (the allowlist lists the same names). Values are settings, never keys or data. */
export const CONFIG_SETTINGS = [
    "appendonly", "appendfsync", "save", "io-threads", "maxmemory-samples", "maxmemory-clients",
    "lazyfree-lazy-eviction", "lazyfree-lazy-expire", "lazyfree-lazy-user-del", "lazyfree-lazy-server-del", "activedefrag",
];
/** Celery's default queue name and its bookkeeping keys: only their sizes are read (LLEN/ZCARD/HLEN), never their contents. */
export const BROKER_KEYS = { celery_queue: ["LLEN", "celery"], unacked_index: ["ZCARD", "unacked_index"], unacked: ["HLEN", "unacked"] };
/**
 * Sidekiq's default (unnamespaced) keys: the `queues` set names the queues, each queue is the list `queue:<name>`, and retry, schedule and dead
 * are sorted sets. Queue names are read to build LLEN and then dropped: only counts and sizes are kept. At most SIDEKIQ_MAX_QUEUES are read.
 */
export const SIDEKIQ_QUEUE_SET = ["SMEMBERS", "queues"];
export const SIDEKIQ_SETS = { retry: ["ZCARD", "retry"], schedule: ["ZCARD", "schedule"], dead: ["ZCARD", "dead"] };
export const SIDEKIQ_MAX_QUEUES = 20;
export const SIDEKIQ_QUEUE_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

const idk = (summary, extra = {}) => ({ status: "insufficient_data", confidence: "snapshot_only", summary, ...extra });
const ok = (summary, confidence = "confirmed_now", evidence) => ({ status: "ok", confidence, summary, evidence });
const notApplicable = (c) => c.node.t1.engine === "dragonfly";
// Settings and queue sizes are read once, on the first read of the sample, so look there too.
const extra = (c, k) => c.node.extras.t1?.[k] ?? c.node.extras.t0?.[k];
const config = (c) => extra(c, "config");
const policy = (c) => (c.node.t1.memory.maxmemory_policy ?? "").toLowerCase();
const hosted = (c) => ["redis-cloud", "upstash"].includes(c.snapshot.meta?.provider_hint) || !!c.node.t1.service;
const NOT_READ = "settings were not read (CONFIG GET is refused by this service or user, or this is an offline file): the answer needs `CONFIG GET` access";

export const INSTANCE_RULES = [
    {
        id: "PERSIST-CFG",
        title: "Persistence and threading settings",
        basis: "sourced",
        sources: [SRC.persistenceDocs, SRC.latencyDocs],
        evaluate(c) {
            if (notApplicable(c)) return ok("does not apply: Dragonfly has its own snapshot settings, not appendfsync or io-threads", "snapshot_only");
            const cfg = config(c);
            if (!cfg) return idk(NOT_READ);
            const evidence = { appendonly: cfg.appendonly, appendfsync: cfg.appendfsync, save: cfg.save, io_threads: cfg["io-threads"], lazyfree_lazy_user_del: cfg["lazyfree-lazy-user-del"] };
            if (cfg.appendonly === "yes" && cfg.appendfsync === "always") {
                return {
                    status: "firing", severity: "warn", confidence: "confirmed_now", summary: "appendfsync is `always`: every write waits for the disk before it is answered", evidence,
                    caveat: "this is the slowest setting and the one with the least data loss; `everysec` loses at most about a second. Keep `always` only if losing a second of writes is not acceptable",
                };
            }
            return ok("persistence settings are not a latency risk", "confirmed_now", evidence);
        },
    },
    {
        id: "MAXMEM-UNSET",
        title: "Instance has no memory limit",
        basis: "sourced",
        sources: [SRC.adminDocs, SRC.evictionDocs],
        evaluate(c) {
            if (notApplicable(c)) return ok("does not apply: Dragonfly sets its own memory limit (maxmemory flag, default 80% of RAM)", "snapshot_only");
            if (hosted(c)) return ok("the service sets the memory limit (not reported by this server)", "snapshot_only");
            const max = c.node.t1.memory.maxmemory;
            if (max === undefined) return idk("maxmemory was not reported");
            if (max > 0) return ok("a memory limit is set", "confirmed_now", { maxmemory_bytes: max });
            const local = c.snapshot.meta?.provider_hint === "local";
            return {
                status: "firing", severity: local ? "info" : "warn", confidence: "confirmed_now",
                summary: "maxmemory is 0 (unlimited): memory grows until the operating system kills the process", evidence: { maxmemory: 0, policy: policy(c) || "unknown" },
                caveat: `Redis's admin guide says to set maxmemory explicitly${local ? "; on a laptop this may be fine" : ""}. Leave room for fork copy-on-write and client buffers when choosing the value`,
            };
        },
    },
    {
        id: "EVICT-SAMPLES",
        title: "Approximate LRU/LFU samples few keys",
        basis: "sourced",
        sources: [SRC.evictionDocs],
        evaluate(c) {
            if (notApplicable(c)) return ok("does not apply: Dragonfly uses its own eviction algorithm", "snapshot_only");
            const evicting = (c.node.derived.evictions_per_sec ?? 0) > 0;
            if (!evicting) return ok("no evictions during the sample", "confirmed_now");
            if (!/lru|lfu/.test(policy(c))) return ok(`evicting under ${policy(c) || "an unknown policy"}, which does not sample`, "confirmed_now");
            const cfg = config(c);
            const samples = cfg?.["maxmemory-samples"] === undefined ? undefined : Number(cfg["maxmemory-samples"]);
            if (samples === undefined || !Number.isFinite(samples)) return idk(NOT_READ);
            const evidence = { policy: policy(c), maxmemory_samples: samples, evictions_per_sec: Math.round((c.node.derived.evictions_per_sec ?? 0) * 100) / 100 };
            if (samples < c.t.evict_samples_target) {
                return {
                    status: "firing", severity: "info", confidence: "confirmed_now", summary: `evicting with maxmemory-samples ${samples}: Redis picks the victim from only ${samples} random keys`, evidence,
                    caveat: "Redis's eviction docs: 10 is close to true LRU but uses more CPU, 3 is fastest but less accurate. Raise it only if the hit rate is poor and CPU has room",
                };
            }
            return ok("eviction sampling is already at or above the documented near-exact value", "confirmed_now", evidence);
        },
    },
    {
        id: "BUF-OMEM",
        title: "Client output and input buffers",
        basis: "heuristic",
        sources: [SRC.infoDocs, SRC.evictionDocs],
        evaluate(c) {
            if (notApplicable(c)) return ok("does not apply: Dragonfly does not report these Redis buffer fields", "snapshot_only");
            const t0 = c.node.t0.stats.evicted_clients;
            const t1 = c.node.t1.stats.evicted_clients;
            const evicted = t0 !== undefined && t1 !== undefined ? Math.max(0, t1 - t0) : undefined;
            const m = c.node.t1.memory;
            const buffers = (m.mem_clients_normal ?? 0) + (m.mem_clients_slaves ?? 0);
            const sharePct = m.used_memory ? (buffers / m.used_memory) * 100 : undefined;
            const evidence = { clients_evicted: evicted, client_buffers_pct_of_used: sharePct === undefined ? undefined : Math.round(sharePct * 10) / 10, blocked_clients: c.node.t1.clients.blocked_clients };
            if ((evicted ?? 0) > 0) {
                return { status: "firing", severity: "warn", confidence: "confirmed_now", summary: `${evicted} client(s) were disconnected for using too much memory (maxmemory-clients)`, evidence, caveat: "typical causes are a slow pub/sub subscriber, a huge MGET reply or a very large pipeline: the code review should look for them" };
            }
            if (sharePct !== undefined && sharePct >= c.t.client_buffer_pct) {
                return { status: "firing", severity: "info", confidence: "snapshot_only", summary: `client buffers hold ${Math.round(sharePct)}% of used memory`, evidence, caveat: "buffers are not counted toward maxmemory for replicas and AOF, and no source gives a threshold: this one is redis-audit's own. Look for slow subscribers or large pipelines" };
            }
            return ok("client buffers are small", "confirmed_now", evidence);
        },
    },
    {
        id: "CELERY-BROKER",
        title: "A Celery-style queue shares an instance that can evict",
        basis: "sourced",
        sources: [SRC.celeryDocs, SRC.evictionDocs],
        evaluate(c) {
            if (notApplicable(c)) return ok("does not apply: not checked on Dragonfly", "snapshot_only");
            // Celery does not run on Redis Cluster, and the collector does not read the queue keys there (they live on one shard, so the others would
            // answer MOVED). Say it does not apply, instead of "data missing", which no change of permissions could fix.
            if (c.node.t1.cluster_enabled) return ok("does not apply: Celery does not run on Redis Cluster, so its queue keys are not read", "snapshot_only");
            const b = extra(c, "broker");
            if (!b) return idk("queue sizes were not read (an offline file, or the user is not allowed to read them)");
            const seen = (b.celery_queue ?? 0) > 0 || (b.unacked_index ?? 0) > 0 || (b.unacked ?? 0) > 0;
            if (!seen) return ok("no Celery default queue or unacked entries seen (only the default queue name is checked)", "confirmed_now", b);
            const p = policy(c);
            if (p && p !== "noeviction") {
                return {
                    status: "firing", severity: "high", confidence: "confirmed_now", summary: `Celery queue keys exist and the policy is ${p}: broker keys can be evicted`, evidence: { ...b, policy: p },
                    caveat: "Celery's docs warn that evicted broker keys (such as _kombu.binding) cause InconsistencyError. Use noeviction for the broker, or a separate instance from the cache. unacked count is tasks delivered but not acknowledged (visibility timeout default 1 hour: kombu issue 337 shows ETA tasks beyond it run twice)",
                };
            }
            return ok("a Celery queue exists and eviction is off", "confirmed_now", { ...b, policy: p || "unknown" });
        },
    },
    {
        id: "SIDEKIQ-QUEUES",
        title: "Sidekiq queue backlog, retries and dead jobs",
        basis: "sourced",
        sources: [SRC.sidekiqDocs, SRC.evictionDocs],
        evaluate(c) {
            // Sidekiq does not support Redis Cluster, and the collector does not read its keys there (same reason as CELERY-BROKER).
            if (c.node.t1.cluster_enabled) return ok("does not apply: Sidekiq does not run on Redis Cluster, so its queue keys are not read", "snapshot_only");
            const s0 = c.node.extras.t0?.sidekiq;
            const s = c.node.extras.t1?.sidekiq ?? s0;
            if (!s) return idk("Sidekiq queue sizes were not read (an offline file, or the user is not allowed to read them)");
            const partial = s.queues_read < s.queues ? ` (sizes of ${s.queues_read} of ${s.queues} queues read)` : "";
            const seen = s.queues > 0 || s.retry > 0 || s.schedule > 0 || s.dead > 0;
            if (!seen) return ok("no Sidekiq queues or job sets seen (only the default, unnamespaced keys are checked)", "confirmed_now", s);
            const died = s0 && s !== s0 ? s.dead - s0.dead : 0;
            const evidence = { ...s, dead_added_in_window: s0 && s !== s0 ? died : undefined, policy: policy(c) || "unknown" };
            const p = policy(c);
            // Dragonfly has its own cache mode instead of maxmemory-policy, so only the sizes are judged there.
            if (!notApplicable(c) && p && p !== "noeviction") {
                return {
                    status: "firing", severity: "high", confidence: "confirmed_now", summary: `Sidekiq queue keys exist and the policy is ${p}: queued jobs can be evicted${partial}`, evidence,
                    caveat: "Sidekiq warns at boot unless maxmemory-policy is noeviction, because an evicted queue or set loses jobs silently. Use noeviction, or a separate instance from the cache",
                };
            }
            const caveat = "only the default keys are read (a redis-namespace prefix is not); sizes are one moment, so compare with a later run before acting. Sidekiq keeps at most 10,000 dead jobs for 6 months by default and drops the oldest after that";
            if (died > 0)
                return { status: "firing", severity: "warn", confidence: "confirmed_now", summary: `${died} jobs died during the ${Math.round(c.window_s ?? 0)}s sample (dead set now ${s.dead})${partial}`, evidence, caveat };
            if (s.dead >= (c.t.sidekiq_dead_near_cap_pct / 100) * 10_000)
                return { status: "firing", severity: "warn", confidence: "confirmed_now", summary: `the dead set holds ${s.dead} jobs, near Sidekiq's default cap of 10000: older dead jobs are being dropped${partial}`, evidence, caveat };
            if (s.enqueued >= c.t.sidekiq_backlog_jobs)
                return { status: "firing", severity: "warn", confidence: "snapshot_only", summary: `${s.enqueued} jobs are waiting across ${s.queues_read} queues (largest ${s.largest_queue})${partial}`, evidence, caveat: `the backlog threshold is redis-audit's own; a backlog is normal right after a burst. ${caveat}` };
            if (s.retry >= c.t.sidekiq_retry_jobs)
                return { status: "firing", severity: "info", confidence: "snapshot_only", summary: `${s.retry} jobs are waiting to retry${partial}`, evidence, caveat: `the retry threshold is redis-audit's own. ${caveat}` };
            return ok(`Sidekiq queues look healthy: ${s.enqueued} waiting, ${s.retry} retrying, ${s.dead} dead${partial}`, "confirmed_now", evidence);
        },
    },
];
