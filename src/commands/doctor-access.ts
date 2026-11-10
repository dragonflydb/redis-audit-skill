import { AxiError } from "axi-sdk-js";

/**
 * What dfly needs for each way a team runs Redis, Valkey or Dragonfly, and what it never needs.
 * Shown by `dfly doctor access [--deployment <name>]`. Every "tested" line states how far that path was really exercised.
 */
interface Access {
  title: string;
  /** the usual way to run it, in order of preference */
  run: string[];
  needs: string[];
  never: string[];
  tested: string;
}

const NEVER_COMMON = [
  "an admin or application password: a dedicated read-only user is enough, and with --cloud no Redis password at all",
  "key names or values: no KEYS, SCAN, GET, MONITOR, SLOWLOG GET or CLIENT LIST is ever sent (`dfly doctor commands`)",
  "write access of any kind, or CONFIG SET",
  "an outbound connection to Dragonfly (only optional anonymous usage events: DFLY_TELEMETRY=0 turns them off)",
];

export const ACCESS: Record<string, Access> = {
  "self-hosted": {
    title: "Self-hosted Redis or Valkey (VM, Kubernetes, Docker)",
    run: [
      "dfly login prod   (once, in your own terminal: URL and a hidden password prompt, stored chmod 600)",
      "dfly doctor --profile prod",
    ],
    needs: [
      "network: a TCP path from where dfly runs to the Redis port (directly, a VPN, `kubectl port-forward`, or SSH -L; add --tls-servername <real host> through a tunnel)",
      "a read-only ACL user: `dfly doctor acl --provider self` prints it. It can run INFO, DBSIZE, SLOWLOG LEN, LATENCY and CLUSTER INFO, and cannot read a key or any CONFIG",
      "Redis 6+ or any Valkey for ACL users; older servers only have the default password",
    ],
    never: NEVER_COMMON,
    tested: "live against Redis 7.4.12 and Valkey 8.1.11 (standalone, TLS, 3-node cluster, Sentinel), including the ACL user above",
  },
  dragonfly: {
    title: "Dragonfly (self-hosted)",
    run: ["dfly login df", "dfly doctor --profile df"],
    needs: [
      "network: a TCP path to the Dragonfly port",
      "a read-only ACL user: `dfly doctor acl --provider dragonfly` (Dragonfly's ACL has no command|subcommand rules, so the slow-log check is skipped rather than granting SLOWLOG GET)",
    ],
    never: NEVER_COMMON,
    tested: "live against Dragonfly df-v2.1 (8 threads) under load and with the ACL user above",
  },
  elasticache: {
    title: "Amazon ElastiCache for Redis OSS or Valkey (node-based)",
    run: [
      "aws sso login   (or any AWS profile you already use)",
      "dfly doctor --cloud aws --replication-group <id> --region <region> [--aws-profile <p>]",
    ],
    needs: [
      "no Redis password and no network path to the cache: it reads the provider API and CloudWatch",
      "IAM: elasticache:DescribeReplicationGroups, DescribeCacheClusters, DescribeCacheParameters and cloudwatch:GetMetricData (`dfly doctor iam-policy --cloud aws`)",
      "what it reads: CPU, memory, connections, evictions, replication, network allowances, and now throughput (commands per second, read/write split), request latency and network bytes, per node, over 14 days. CloudWatch bills GetMetricData per metric requested, and a run requests a few hundred",
      "the AWS SDK packages, which dfly does not bundle: it prints the exact `npx -p ...` command when they are missing",
      "optional, for server-level detail (latency, command mix): a path into the VPC (bastion or SSM port-forward) plus an ElastiCache RBAC user from `dfly doctor acl --provider elasticache`, or IAM auth with --aws-iam",
    ],
    never: [...NEVER_COMMON, "any IAM write permission"],
    tested: "against an AWS API emulator (moto) with 14 days of synthetic CloudWatch metrics; not yet against a real AWS account",
  },
  "elasticache-serverless": {
    title: "Amazon ElastiCache Serverless",
    run: ["dfly doctor --url rediss://<endpoint>:6379 --aws-iam --serverless --aws-cache-name <name> --user <iam-user-id> --region <region>"],
    needs: [
      "a path into the VPC (Serverless is not reachable from outside it): run dfly on a host there, or use `dfly doctor script`",
      "an ElastiCache user with `dfly doctor acl --provider elasticache-serverless`, used through IAM auth (a 15-minute token made locally) or a password from a profile",
      "--cloud aws does not support Serverless yet: no ECPU or throttling history",
    ],
    never: NEVER_COMMON,
    tested: "not tested against Serverless",
  },
  memorystore: {
    title: "Google Memorystore (Redis, Redis Cluster, Valkey)",
    run: ["gcloud auth login", "dfly doctor --cloud gcp --project <p> --location <region> --instance <id>"],
    needs: [
      "no Redis password and no network path: Cloud Monitoring and the Memorystore API",
      "roles/redis.viewer, roles/memorystore.viewer and roles/monitoring.viewer, or the permissions in `dfly doctor iam-policy --cloud gcp`",
      "what it reads: CPU, memory, connections, evictions, replication, and throughput and network bytes (summed across commands, minute by minute). Google publishes no client-observed latency for Memorystore, so latency is engine time per command",
    ],
    never: [...NEVER_COMMON, "Memorystore AUTH strings"],
    tested: "against test doubles built from Google's API documentation; not yet against a real project",
  },
  azure: {
    title: "Azure Cache for Redis and Azure Managed Redis",
    run: ["az login", "dfly doctor --cloud azure --azure-resource-id <resource id>"],
    needs: [
      "no Redis password: Azure Resource Manager and Azure Monitor",
      "the built-in roles Reader and Monitoring Reader on the cache or its resource group (`dfly doctor iam-policy --cloud azure`)",
      "what it reads: CPU (server load), memory, connections, evictions, and throughput (operations per second, gets and sets), cacheLatency (preview on Azure Cache for Redis) and read/write bandwidth. A clustered Azure Cache for Redis has no latency read",
    ],
    never: [...NEVER_COMMON, "listKeys permission (it would expose the access keys)"],
    tested: "against test doubles built from Microsoft's API documentation; not yet against a real subscription",
  },
  prometheus: {
    title: "Self-hosted or DevOps-managed, with Prometheus, Mimir or Grafana Cloud already scraping it",
    run: ["dfly doctor --cloud prometheus --prometheus-url <query API base> --prometheus-selector 'job=\"<redis job>\"' [--prometheus-token-file <f> | --prometheus-basic-file <f>] [--prometheus-tenant <id>]"],
    needs: [
      "network: the Prometheus-compatible query API (Prometheus, Mimir, Thanos, Cortex, VictoriaMetrics, Grafana Cloud), not the cache. dfly sends only GET /api/v1/query and /api/v1/query_range",
      "a read-only credential for that API if it has one: a bearer token file, or user:password in a file for basic auth (Grafana Cloud uses the instance id as the user and a read token as the password), plus the tenant id for multi-tenant Mimir. Never as a flag or in chat",
      "a scrape of redis_exporter (Redis and Valkey: all factors, CPU of the command thread, throughput, read/write mix, mean time per command, network) or of Dragonfly's own /metrics (throughput, network, memory, evictions; it exposes no CPU and no per-command timing)",
      "history is whatever retention holds, which is often 15 days; fewer days is stated, not hidden. Amazon Managed Prometheus needs SigV4 signing, which dfly does not do",
    ],
    never: [...NEVER_COMMON, "write access to the metrics store"],
    tested: "against a real Prometheus scraping real redis_exporter (Redis 7.4, Valkey 8) and Dragonfly 2.1, and against a test double of the query API; not against Mimir, Thanos, VictoriaMetrics, Grafana Cloud or a long history",
  },
  "redis-cloud": {
    title: "Redis Cloud (Redis Inc.)",
    run: ["dfly login rc   (the database's endpoint, TLS)", "dfly doctor --profile rc"],
    needs: [
      "network: the database endpoint (public, or private through VPC peering or a similar private link)",
      "a read-only role and user created in the Redis Cloud console (ACL SETUSER is not allowed there): see `dfly doctor acl --provider redis-cloud`",
      "what a connection returns: INFO is allowed but returns a different set of fields from open-source Redis (which fields: confirmed only at run time); LATENCY HISTOGRAM and SLOWLOG LEN are allowed; MEMORY STATS, ROLE and most LATENCY subcommands are not",
      "CPU is not obtainable on any tier: Redis Cloud does not expose it over the Redis protocol or in the console charts. Only Pro has it, through a Prometheus endpoint (port 8070) that is reachable only from a private network, and dfly does not read it (it is not reachable from outside the network)",
      "Essentials has console charts only (not machine-readable) and no Prometheus; there is no metrics REST API on any tier",
    ],
    never: NEVER_COMMON,
    tested: "not tested against Redis Cloud; the limits above come from Redis's documentation (docs/research/provider-metrics.md)",
  },
  "hosted-other": {
    title: "Other hosted services (Dragonfly Cloud, Upstash, Aiven, DigitalOcean, Heroku, OCI Cache)",
    run: ["dfly login <name>   (the service's endpoint, TLS)", "dfly doctor --profile <name>"],
    needs: [
      "a live connection reads whatever INFO returns; none of these services was tested, and what each returns is mostly unconfirmed",
      "Dragonfly Cloud: a Prometheus scrape endpoint with a read-only 'Read Metrics' API key has every factor including CPU. It is a scrape endpoint, not a query API, so dfly does not read it directly; if you forward it to your own Prometheus or Grafana Cloud, `--cloud prometheus` reads it",
      "Upstash: a Prometheus endpoint (paid plans) has latency percentiles but no CPU and no evictions; Aiven and DigitalOcean: Prometheus has host CPU, memory and network",
      "Heroku Key-Value has only log lines, and OCI Cache has no throughput or latency metrics",
      "Aiven, DigitalOcean and OCI block CONFIG (fully or partly), so dfly assumes documented defaults for settings it cannot read",
    ],
    never: NEVER_COMMON,
    tested: "not tested against any of these services; see docs/research/provider-metrics.md for the sources and what is unconfirmed",
  },
  "sre-managed": {
    title: "Someone else runs it (SRE or platform team), and you have no credentials",
    run: [
      "Option A (nothing leaves their hands but a sanitized file): they run `dfly doctor --profile <theirs>` or the `dfly doctor --cloud ...` command, and send you the dfly-snapshot-*.json",
      "Option B (they do not want to install dfly): they run `dfly doctor script > collect.sh && sh collect.sh > bundle.txt` on a host that can reach the cache, and you run `dfly doctor --from-file bundle.txt`. The raw bundle is INFO output: it can contain replica IP addresses and server paths, so prefer Option A if that matters",
      "Option C: they grant you read-only access (a cloud viewer role for --cloud, or a read-only ACL user) and you run it yourself",
      "Option D: if they already scrape the cache with Prometheus, Mimir or Grafana Cloud, a read-only token for that query API gives 14 days of history without touching the cache: `dfly doctor access --deployment prometheus`",
    ],
    needs: [
      "whatever the chosen option needs above; `dfly doctor access --deployment <theirs>` prints it",
      "a short message to send them: `dfly doctor access --deployment sre-managed` includes one",
    ],
    never: NEVER_COMMON,
    tested: "Option A and B paths were run end to end locally; the hand-off itself is a human step",
  },
};

const REQUEST = `Hi, I'd like a read-only health check of our <Redis/Valkey/ElastiCache> instance <name>.
It uses dfly (open source, https://github.com/dragonflydb/dfly). It only reads metrics (INFO, provider metrics), never keys or values, and changes nothing.
Easiest for you, either:
  1. Run \`npx -y @dragonflydb/dfly doctor <connection flags>\` yourself and send me the dfly-snapshot-*.json it writes (no hosts, keys or passwords in it), or
  2. Give me read-only access: for <cloud> the role from \`dfly doctor iam-policy --cloud <aws|gcp|azure>\`, or a read-only Redis user from \`dfly doctor acl --provider <self|elasticache|...>\`.
Thanks!`;

export function accessView(which: string | undefined): Record<string, unknown> {
  if (!which) {
    return {
      deployments: Object.entries(ACCESS).map(([id, a]) => ({ id, title: a.title, first_step: id === "sre-managed" ? "ask the owning team: three options, and a message to send them" : a.run[a.run.length - 1], tested: a.tested })),
      never_needed: NEVER_COMMON,
      help: ["Run `dfly doctor access --deployment <id>` for the exact permissions and steps for one of them"],
    };
  }
  const a = ACCESS[which];
  if (!a) {
    throw new AxiError(`unknown deployment: ${which}`, "VALIDATION_ERROR", [`dfly doctor access --deployment <${Object.keys(ACCESS).join("|")}>`]);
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
