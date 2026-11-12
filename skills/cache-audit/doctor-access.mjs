import { AxiError } from "./axi.mjs";
const NEVER_COMMON = [
    "an admin or application password: a dedicated read-only user is enough, and with --cloud no Redis password at all",
    "key names or values: no KEYS, SCAN, GET, MONITOR, SLOWLOG GET or CLIENT LIST is ever sent (`cache-audit doctor commands`)",
    "write access of any kind, or CONFIG SET",
    "an outbound connection to Dragonfly (only optional anonymous usage events: CACHE_AUDIT_TELEMETRY=0 turns them off)",
];
export const ACCESS = {
    "self-hosted": {
        title: "Self-hosted Redis (VM, Kubernetes, Docker)",
        run: [
            "cache-audit login audit   (once, in your own terminal: URL and a hidden password prompt, stored chmod 600)",
            "cache-audit doctor --profile audit",
        ],
        needs: [
            "network: a TCP path from where cache-audit runs to the Redis port (directly, a VPN, `kubectl port-forward`, or SSH -L; add --tls-servername <real host> through a tunnel)",
            "a read-only ACL user: `cache-audit doctor acl --provider self` prints it. It can run INFO, DBSIZE, SLOWLOG LEN, LATENCY and CLUSTER INFO, and cannot read a key or any CONFIG",
            "Redis 6+ for ACL users; older servers only have the default password",
        ],
        never: NEVER_COMMON,
        tested: "live against Redis 6.2 and 7.4 (standalone, TLS, 3-node cluster, Sentinel), including the ACL user above",
    },
    dragonfly: {
        title: "Dragonfly (self-hosted)",
        run: ["cache-audit login df", "cache-audit doctor --profile df"],
        needs: [
            "network: a TCP path to the Dragonfly port",
            "a read-only ACL user: `cache-audit doctor acl --provider dragonfly` (Dragonfly's ACL has no command|subcommand rules, so the slow-log check is skipped rather than granting SLOWLOG GET)",
        ],
        never: NEVER_COMMON,
        tested: "live against Dragonfly df-v2.1 (8 threads) under load and with the ACL user above",
    },
    prometheus: {
        title: "Self-hosted or DevOps-managed, with Prometheus, Mimir or Grafana Cloud already scraping it",
        run: ["cache-audit doctor --cloud prometheus --prometheus-url <query API base> --prometheus-selector 'job=\"<redis job>\"' [--prometheus-token-file <f> | --prometheus-basic-file <f>] [--prometheus-tenant <id>]"],
        needs: [
            "network: the Prometheus-compatible query API (Prometheus, Mimir, Thanos, Cortex, VictoriaMetrics, Grafana Cloud), not the cache. cache-audit sends only GET /api/v1/query and /api/v1/query_range",
            "a read-only credential for that API if it has one: a bearer token file, or user:password in a file for basic auth (Grafana Cloud uses the instance id as the user and a read token as the password), plus the tenant id for multi-tenant Mimir. Never as a flag or in chat",
            "a scrape of redis_exporter (Redis: all factors, CPU of the command thread, throughput, read/write mix, mean time per command, network) or of Dragonfly's own /metrics (throughput, network, memory, evictions; it exposes no CPU and no per-command timing)",
            "or of Redis Cloud Pro's own endpoint (port 8070, /v2, already scraped by your team): per-shard CPU of the command thread, memory against the limit, connections, evictions, hit rate and ops, plus the proxy's p99 latency, read/write split and network per database. The endpoint holds every database of the subscription, so pass --prometheus-selector 'db=\"<id>\"' (cache-audit lists the ids and names when you do not). Redis Cloud Essentials has no such endpoint",
            "history is whatever retention holds, which is often 15 days; fewer days is stated, not hidden. Amazon Managed Prometheus needs SigV4 signing, which cache-audit does not do",
        ],
        never: [...NEVER_COMMON, "write access to the metrics store"],
        tested: "against a real Prometheus scraping real redis_exporter (Redis 7.4) and Dragonfly 2.1, and against a test double of the query API. Redis Cloud's endpoint names: the queries ran on a real Prometheus holding two days of backfilled data shaped like the endpoint (series and labels from Redis's own Grafana dashboards) and returned the planted values; never on a real Pro subscription. Not against Mimir, Thanos, VictoriaMetrics, Grafana Cloud or a long history",
    },
    "redis-cloud": {
        title: "Redis Cloud (Redis Inc.)",
        run: ["cache-audit login rc   (the database's endpoint; on a Pro subscription it also asks for the Prometheus endpoint, which has no password)", "cache-audit doctor --profile rc   (run it from a host inside the peered network if you saved the Prometheus endpoint)"],
        needs: [
            "network: the database endpoint (public, or private through VPC peering or a similar private link)",
            "a read-only role and user created in the Redis Cloud console (ACL SETUSER is not allowed there): see `cache-audit doctor acl --provider redis-cloud`",
            "what a connection returns (seen on a free-tier Redis 8.8 database): INFO ALL answers with the usual memory, evictions, hit-rate, connection, command and network fields. It does not return maxmemory (memory against the limit is unknown, so MEM-NEAR-MAX needs more data; evictions are still counted) and CLUSTER INFO is refused. LATENCY LATEST is refused; LATENCY HISTOGRAM and SLOWLOG LEN are allowed",
            "CPU is not obtainable over the Redis protocol: INFO has the CPU fields but they read 0.00 for ever, and cache-audit treats that as 'not reported', never as an idle server. The console charts have no CPU either, on any tier",
            "Pro only, and the one way to get CPU: a Prometheus scrape endpoint (port 8070, path /v2) with each shard's CPU. It has no password: it answers by network address, only from a network peered with the subscription (VPC peering, Private Service Connect, Transit Gateway, PrivateLink), so run cache-audit from a host there. Save it with `cache-audit login <name>` (it asks for it for Redis Cloud hosts) or pass --redis-cloud-prometheus <address>. It is a point-in-time scrape, so cache-audit reads it twice, like INFO: no history. It covers every database in the subscription: cache-audit picks yours by the `db` label (the only database, or the one whose port you connected to) and says so when it cannot, then showing the busiest shard of the whole subscription",
            "if your team already scrapes that endpoint into its own Prometheus, `cache-audit doctor --cloud prometheus --prometheus-selector 'db=\"<id>\"'` reads 14 days of history from it (see the prometheus deployment)",
            "Essentials has console charts only (not machine-readable) and no Prometheus; there is no metrics REST API on any tier",
        ],
        never: NEVER_COMMON,
        tested: "not tested in cache-audit's own suite. One live probe of a free-tier database (Redis 8.8, plain redis://, default user) found what is listed above. The Prometheus reader is tested against a fake endpoint, never a real Pro subscription. Its series and labels (cluster, db, redis, mode, threadname) come from the queries in Redis's own Grafana dashboards (redis-field-engineering/redis-enterprise-observability), not from a live endpoint (docs/research/provider-metrics.md)",
    },
    upstash: {
        title: "Upstash Redis",
        run: ["cache-audit login up   (the database's endpoint, rediss:// with TLS, user default)", "cache-audit doctor --profile up"],
        needs: [
            "network: the public TLS endpoint (host.upstash.io:6379); no VPC path is needed",
            "the database's password (a read-only token is not a Redis user: there is no ACL to create, so use `cache-audit login`, never the chat)",
            "what INFO returns (seen on a free database, Redis 8.4.0 compatible): 34 fields, with no CPU, uptime, role, network bytes or Replication section. CPU therefore stays unknown and no CPU-bound or Dragonfly finding can be made",
            "memory: INFO's used_memory is a stub (0) and maxmemory a fixed 64 MB, so cache-audit uses Upstash's own total_data_size against max_data_size (the plan's data limit) instead",
            "throughput: max_ops_per_sec in INFO is the plan's limit; the THROUGHPUT check shows how close the traffic is to it and fires at 90%",
            "refused: SLOWLOG, LATENCY and ROLE ('Command is not available'); CONFIG GET answers empty. Latency checks that need them are 'insufficient data'",
        ],
        never: NEVER_COMMON,
        tested: "one live probe of a free database (Redis 8.4.0 compatible, TLS, default user, nearly idle); not under load, and paid plans may report different fields",
    },
    "hosted-other": {
        title: "Other hosted services (for example Dragonfly Cloud)",
        run: ["cache-audit login <name>   (the service's endpoint, TLS)", "cache-audit doctor --profile <name>"],
        needs: [
            "a live connection reads whatever INFO returns; none of these services was tested, and what each returns is mostly unconfirmed",
            "Dragonfly Cloud: a Prometheus scrape endpoint with a read-only 'Read Metrics' API key has every factor including CPU. It is a scrape endpoint, not a query API, so cache-audit does not read it directly; if you forward it to your own Prometheus or Grafana Cloud, `--cloud prometheus` reads it",
        ],
        never: NEVER_COMMON,
        tested: "not tested against any of these services; see DEPLOYMENTS.md (in the skill folder) for the sources and what is unconfirmed",
    },
    "sre-managed": {
        title: "Someone else runs it (SRE or platform team), and you have no credentials",
        run: [
            "Option A (nothing leaves their hands but a sanitized file): they run `cache-audit doctor --profile <theirs>` or the `cache-audit doctor --cloud ...` command, and send you the cache-audit-snapshot-*.json",
            "Option B (they do not want to run cache-audit): you send them the output of `cache-audit doctor script` (a read-only shell script, saved as collect.sh) and they run `sh collect.sh > bundle.txt` on a host that can reach the cache, with their own redis-cli login, and you run `cache-audit doctor --from-file bundle.txt`. The raw bundle is INFO output: it can contain replica IP addresses and server paths, so prefer Option A if that matters",
            "Option C: they grant you read-only access (a read-only ACL user, or a read-only token for their Prometheus) and you run it yourself",
            "Option D: if they already scrape the cache with Prometheus, Mimir or Grafana Cloud, a read-only token for that query API gives 14 days of history without touching the cache: `cache-audit doctor access --deployment prometheus`",
        ],
        needs: [
            "whatever the chosen option needs above; `cache-audit doctor access --deployment <theirs>` prints it",
            "a short message to send them: `cache-audit doctor access --deployment sre-managed` includes one",
        ],
        never: NEVER_COMMON,
        tested: "Option A and B paths were run end to end locally; the hand-off itself is a human step",
    },
};
const REQUEST = `Hi, I'd like a read-only health check of our <Redis> instance <name>.
It uses cache-audit (open source, https://github.com/dragonflydb/cache-audit-skill). It only reads metrics (INFO, Prometheus metrics), never keys or values, and changes nothing.
Easiest for you, either:
  1. Run it yourself (it needs Node 22+): \`git clone https://github.com/dragonflydb/cache-audit-skill\`, then \`node cache-audit-skill/skills/cache-audit/cache-audit.mjs doctor <connection flags>\`, and send me the cache-audit-snapshot-*.json it writes (no hosts, keys or passwords in it), or
  2. Give me read-only access: a read-only Redis user from \`cache-audit doctor acl --provider <self|dragonfly|redis-cloud>\`, or a read-only token for your Prometheus query API.
Thanks!`;
export function accessView(which) {
    if (!which) {
        return {
            deployments: Object.entries(ACCESS).map(([id, a]) => ({ id, title: a.title, first_step: id === "sre-managed" ? "ask the owning team: three options, and a message to send them" : a.run[a.run.length - 1], tested: a.tested })),
            never_needed: NEVER_COMMON,
            help: ["Run `cache-audit doctor access --deployment <id>` for the exact permissions and steps for one of them"],
        };
    }
    const a = ACCESS[which];
    if (!a) {
        throw new AxiError(`unknown deployment: ${which}`, "VALIDATION_ERROR", [`cache-audit doctor access --deployment <${Object.keys(ACCESS).join("|")}>`]);
    }
    return {
        deployment: which,
        title: a.title,
        steps: a.run,
        needs: a.needs,
        never_needs: a.never,
        tested: a.tested,
        ...(which === "sre-managed" ? { message_to_send: REQUEST } : {}),
    };
}

function major(version) {
    const m = /^(\d+)/.exec(version ?? "");
    return m ? Number(m[1]) : 7;
}
/**
 * Minimal read-only permissions for the commands cache-audit sends. One unknown command name makes the whole
 * ACL SETUSER fail, so version- and provider-specific lines are generated rather than hand-copied.
 */
export function aclFor(provider, engine, version) {
    const v7 = major(version) >= 7;
    const subs = [
        "+ping",
        "+info",
        "+dbsize",
        "+role",
        "+slowlog|len",
        "+latency|latest",
        ...(v7 ? ["+latency|histogram"] : []),
        "+cluster|info",
        ...(v7 ? ["+cluster|shards"] : []),
    ];
    switch (provider) {
        case "self":
            return {
                provider,
                engine,
                version,
                applies_with: "redis-cli as an admin user",
                access_string: `ACL SETUSER cache-audit on >REPLACE_WITH_ACL_GENPASS_OUTPUT resetkeys resetchannels -@all ${subs.join(" ")}`,
                notes: [
                    "generate the password with ACL GENPASS and keep it out of the chat; give cache-audit a --profile or --password-file instead",
                    "the user has no key access: -@all with resetkeys means it can run INFO-style commands but never read a key",
                    "SLOWLOG GET and CLIENT LIST are intentionally not granted (they reveal keys and client addresses)",
                    "CONFIG GET is intentionally not granted: an ACL cannot limit it to some parameters, so it would let this user read requirepass and masterauth. cache-audit reads what it needs from INFO and assumes documented defaults for the slow-log settings",
                    ...(v7 ? [] : ["Redis below 7.0 has no LATENCY HISTOGRAM or CLUSTER SHARDS; they are omitted"]),
                ],
            };
        case "dragonfly":
            return {
                provider,
                engine: "dragonfly",
                version,
                applies_with: "redis-cli against Dragonfly as an admin user",
                access_string: "ACL SETUSER cache-audit on >REPLACE_WITH_A_LONG_RANDOM_PASSWORD resetkeys resetchannels -@all +ping +info +dbsize +role",
                notes: [
                    "Dragonfly's ACL does not accept command|subcommand rules (tested on df-v2.1), so SLOWLOG, LATENCY and CLUSTER are left out: granting them whole would allow SLOWLOG GET, which returns key names and values",
                    "without SLOWLOG LEN the slow-log check reports that it could not run; Dragonfly has no LATENCY HISTOGRAM anyway, so mean time per command comes from INFO",
                    "generate the password yourself (for example openssl rand -base64 24) and keep it out of the chat; give cache-audit a --profile or --password-file",
                ],
            };
        case "redis-cloud":
            return {
                provider,
                engine,
                version,
                applies_with: "Redis Cloud console (Data Access Control)",
                notes: [
                    "ACL SETUSER is not supported on Redis Cloud; create a read-only role and user in the console",
                    "LATENCY LATEST and ROLE are not supported there; cache-audit records them as unsupported",
                ],
            };
    }
}
