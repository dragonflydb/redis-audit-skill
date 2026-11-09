# Where each check comes from

Every rule in `src/rules/` cites sources by name (`src/rules/sources.ts`). This file records the reasoning, the
pitfalls the rules guard against, and what is still unverified. Research done 2026-10-29. Rules marked
`heuristic` are dfly's own choice and are configurable (`--thresholds`); `sourced` rules use a vendor number or a widely used alert rule.

## Method

- **Rates come from two reads** of `INFO ALL` (default 60 s apart; ElastiCache's CloudWatch metrics also use 1-minute deltas).
  Counters in INFO are cumulative since start or `CONFIG RESETSTAT`, so a single read only gives a lifetime average.
- **`instantaneous_*` fields are a ~1.6 s moving average** (16 samples at 100 ms in `serverCron`), never a window rate: display only.
- **Main-thread CPU** (`used_cpu_*_main_thread`) is used where present because command execution is single-threaded and
  io-threads hide saturation in process-wide CPU. Verified present on Redis 7.4 and Valkey 8.1; absent on Redis 6.2, where dfly
  falls back to process CPU and says so.
- **`CONFIG GET` is never required**: ElastiCache, Memorystore and Azure block it. `maxmemory`, `maxmemory_policy` and `maxclients` come from INFO.
- **A command that is blocked or missing is `unsupported`, never zero.** An empty `LATENCY LATEST` is not evidence of low latency
  (the monitor is off by default, and not settable on Memorystore).

## Rules

| Rule | Threshold | Basis | Source |
|---|---|---|---|
| MEM-NEAR-MAX | used/maxmemory > 90%, or `current_eviction_exceeded_time` > 0, or evictions in the window | sourced | awesome-prometheus-alerts `RedisOutOfConfiguredMaxmemory`; AWS `DatabaseMemoryUsagePercentage` (= used_memory/maxmemory); Redis eviction docs |
| MEM-EVICTING | Δevicted_keys/s > 0; severity by workload | sourced | AWS CacheMetrics ("determine your own threshold"); Datadog (consistent evictions raise latency) |
| MEM-OOM-WRITES | Δ`errorstat_OOM` or Δrejected_calls > 0 | sourced | Redis INFO docs (errorstats, Redis 6.2+) |
| POLICY-MISMATCH | noeviction on a cache; allkeys-* on a queue; volatile-* with ~0 TTL keys | sourced | Redis eviction docs; BullMQ production guide; Slack job-queue postmortem |
| TTL-COVERAGE | cache workload, ≥100 keys, <50% with TTL | heuristic | GitLab scalability#1854 (long/missing TTL caused eviction latency); redis.io anti-patterns |
| MEM-FRAG | allocator_frag_ratio > 1.1 and > 10 MB; mem_fragmentation_ratio > 1.5 and > 10 MB; ignored below 5 MB | sourced | Redis MEMORY DOCTOR (`object.c`); Datadog |
| MEM-SWAP | rss < used_memory (ratio < 1), > 5 MB | sourced | Redis INFO docs; Datadog |
| FORK-HEADROOM | (rss + rdb_last_cow_size) / RAM > 90% | sourced | Redis admin docs (up to 2x during save); AWS memory management |
| CPU-MAIN | 65% warn, 90% high of one core | sourced | AWS monitoring blog (65/90); AWS EngineCPUUtilization; Azure Server Load |
| CONN-NEAR-MAX | connected/maxclients > 90% or rejected > 0 | sourced | awesome-prometheus-alerts; ElastiCache maxclients 65000 (smaller on micro/small) |
| CONN-CHURN | ≥50 new conns/s and ≥ live connections | heuristic | Transloadit connection-exhaustion postmortem; redis.io anti-patterns |
| LAT-COMMANDS | KEYS in window; O(N) commands > 1 ms/call; p99 over `--slo-ms` | sourced/heuristic | Redis latency docs (KEYS "a VERY common source of latency"); the SLO is application-specific so none is assumed |
| LAT-SLOWLOG | SLOWLOG LEN grew in the window | sourced | Redis latency docs. Only the count is read: `SLOWLOG GET` returns command arguments (keys and values) |
| LAT-FORK | latest_fork_usec > 100 ms per GB RSS | sourced | Redis latency docs (~10 ms/GB healthy; 240-420 ms/GB old Xen) |
| REPL-LAG | replica byte lag > repl_backlog_size; replica not online; link down; full syncs in window | sourced | Redis INFO docs; Datadog; awesome-prometheus-alerts; AWS ReplicationLag. `lag=` in INFO is ACK age, not staleness |
| EXPIRE-BACKLOG | Δexpired_time_cap_reached_count > 0 | sourced | Redis INFO and latency docs |
| LUA-RISK | >1000 cached scripts; Δerrorstat_BUSY > 0 | sourced | Redis MEMORY DOCTOR (scripts); AWS blog |
| CROSSSLOT | Δerrorstat CROSSSLOT/MOVED/ASK > 0 | sourced | redis.io anti-patterns |
| CLUSTER-SKEW | max/mean of traffic or data across primaries > 1.5, when mean load is at least 100 ops/s (`--all-nodes`) | heuristic | AWS only says uneven CPU points to a hot spot; names whether it looks like a hot key (traffic skew) or uneven slots/big keys (data skew) |
| CLOUD-MEM / CLOUD-EVICTIONS / CLOUD-CPU / NET-THROTTLE / BURST-CREDITS / CLOUD-SWAP / CLOUD-REPL-LAG | provider history (`--cloud aws`): memory > 90%, any evictions, engine CPU 65/90%, any network allowance exceedance or traffic management, burstable credits < 5% of max, FreeableMemory < 100 MB or swap > freeable, replication lag > 5 s | sourced (lag: heuristic) | AWS monitoring guidance and CloudWatch metric docs |
| OVERSIZED | with history: 14 days, peak memory < 30%, engine CPU < 30%, network baseline < 50%, no evictions or throttling, and the peak fits under 70% on the next smaller node; without history: uptime ≥ 14 d and peak < 30% of maxmemory and CPU < 65%; always `snapshot_only`, "low confidence" | heuristic | AWS Compute Optimizer uses a 14-day lookback for idle detection. **No vendor publishes a downsizing threshold**; 30% is our choice. Needs 14 days of provider metrics to be confirmed |
| HEADROOM | resource with the smallest "fits_x" (100 / used%) breaks first; network is marked not measured | sourced | AWS/Azure/Prometheus guidance per resource; Redis admin docs |

## Pitfalls the rules guard against

- **Reserved memory is not free memory.** ElastiCache keeps `reserved-memory-percent` (25% default; 30% small, 50% micro) and its
  `maxmemory` is already net of it; Azure reserves 10% + 10%; Memorystore Standard keeps 10% for the replication backlog.
- **used_memory includes client buffers** that are freed when clients disconnect, so an end-of-window reading can understate pressure.
  MEM-NEAR-MAX therefore also fires on evictions seen in the window (Redis only evicts when over its limit). Found with a real
  Redis under load; covered by a regression test.
- **Evicting is normal for an LRU cache** and a bug for a queue. Workload class is inferred (blocking/stream commands, policy, TTL
  coverage, GET/SET share) and shown with its evidence; `noeviction` on a queue is *correct* and not flagged.
- **Hit rate** is meaningless for non-cache workloads and is not used as a verdict.
- **A single-read file cannot show rates.** Rate rules return `insufficient_data` instead of "nothing happened".
- **Replicas look idle by design**; they are not judged oversized on their own.
- **Cluster mode**: each shard has its own limits and the hottest shard sets headroom. dfly currently reads one endpoint only.

## Verified on real servers and emulators (2026-10-29)

Real servers (Docker): Redis 6.2.24, 7.4.12 and Valkey 8.1.11: connect/auth, allowlisted reads, mapping, rules, privacy self-check, offline
script round trip. Redis 7.4 TLS-only server with a certificate valid only for a DNS name: the tunnel case (`--tls-servername`) passes and
every mismatch fails with `TLS_VERIFY`. A 3-primary cluster (`--all-nodes`): a single hot key on one shard is detected as traffic skew with
even data. Sentinel with its own password: master discovery, wrong password, unknown master name. Behaviour found and fixed by running these:
`checkServerIdentity: undefined` made every verified TLS connection fail; GET/SET share was wrongly treated as proof of a cache; end-of-window
memory understated pressure during eviction.

Emulator only (moto, NOT real AWS): `--cloud aws` through the real AWS SDK v3, with seeded 14-day metrics. This proves request/response
handling, pagination merge and the rules, not that AWS returns exactly these shapes.

Cryptography: the SigV4 presign reproduces AWS's published query-string example signature (`aeeed9bb...`) and matches `@smithy/signature-v4`
byte for byte for the ElastiCache request. It has NOT been accepted by a real ElastiCache cluster.

Agent behaviour: the four skills were run by independent agents on fixture repos and snapshots (see "Skill evaluations" below).

## Resolved since the first research pass

- **Node TLS `servername`**: confirmed by test. With a CA and `servername`, Node verifies against that name even when connecting to 127.0.0.1;
  without it, verification against an IP fails. `servername` must not be an IP (Node docs), so dfly omits it for IP hosts.
- **`*_main_thread` CPU fields**: present on Redis 7.4 and Valkey 8.1, absent on Redis 6.2 (dfly falls back to process CPU and says so).
- **ElastiCache node `maxmemory` table**: read verbatim from AWS (103 Valkey types; the 70 Redis OSS types are identical). Data in `data/elasticache-node-types.json`.
- **ElastiCache defaults**: `maxmemory-policy` Default `volatile-lru`; `reserved-memory-percent` Default `25`; `latency-tracking` Default `no`;
  `maxclients` 65000 (not modifiable; 20000 on micro, 46000 on small/medium t3), all quoted from AWS parameter docs. dfly reads the parameter group and
  assumes nothing when it cannot.

## Still unverified (do not rely on)

- **Real ElastiCache / Memorystore / Azure**: actual `INFO` output, what ElastiCache Serverless returns, which commands each provider blocks, and whether
  ElastiCache accepts dfly's IAM token. These need accounts dfly's authors do not have in this repo.
- **How `maxmemory` relates to `reserved-memory-percent`**: the AWS page gives no formula. dfly never subtracts a reserve itself and prefers the provider's
  own percentage metrics.
- **CloudWatch**: replication-group and ElastiCache Serverless metric dimensions (node-level `CacheClusterId` + `CacheNodeId` are documented and used;
  serverless metrics are not queried), and whether `GetMetricData` is resource-scopable. The IAM action names follow API operation names but were not
  checked against AWS's IAM reference.
- **`ReplicationLag` unit**: read as seconds (docs say Seconds, with millisecond resolution on newer engines).
- **vCPU per node type**: not stated for most types, so the smaller-node check cannot verify CPU capacity and says so. The r-to-m sibling pairing used for the
  smallest sizes is a naming convention, not an AWS statement.
- **PostHog**: whether the project token may be embedded in a public package, rate limits, and whether `$ip`/`$geoip_disable` event properties are honoured
  (the capture docs do not say). IP discarding must be enabled in the PostHog project settings. The `DO_NOT_TRACK` convention page could not be verified; dfly honours it anyway.
- **Skill install paths**: Claude Code and Gemini CLI are confirmed from vendor docs. For Codex, Cursor, OpenCode, GitHub Copilot and Windsurf the vendor docs
  could not be read; `.agents/skills` comes from Vercel's third-party table.
- **Sentinel over TLS**: not stated in the Redis docs read; dfly reuses the TLS flags and this is untested.

## GCP (Memorystore) and Azure: what the collectors rest on

Both use plain REST with the user's own credentials (no SDK). **Tested against fakes built from the documented API contracts, not the real
services.** The fakes reject requests that violate a documented rule (single metric type per filter, `alignmentPeriod` >= 60 s, `view` required,
`pageSize` <= 100000, `api-version` exact, `timespan` = `start/end`, <= 20 metric names, known aggregation tokens, bearer token), so the tests
check the requests dfly builds. They cannot prove the real services answer identically.

### Google (docs.cloud.google.com, read 2026-10-29)
Verified verbatim: REST hosts and GET paths for Redis instances/clusters (`redis.googleapis.com/v1`) and Valkey (`memorystore.googleapis.com/v1`);
instance fields (`tier`, `memorySizeGb`, `redisVersion`, `redisConfigs`, `replicaCount`; cluster/Valkey `shardCount`, `replicaCount`, `nodeType`,
`engineVersion`, `engineConfigs`, `mode`); node-type specs with vCPU (data/gcp-node-types.json); Cloud Monitoring `timeSeries.list` parameters,
`ListTimeSeriesResponse`/`TypedValue` (`int64Value` is a JSON string), 100,000 page size, 6-week full-resolution retention; metric names, kinds
and units for Redis, Redis Cluster and (memory, CPU, clients) Valkey; monitored-resource labels (`redis_instance`: `instance_id`, `region`;
`redis.googleapis.com/Cluster`: `cluster_id`, `location`; `memorystore.googleapis.com/Instance`: `instance_id`, `location`); metadata-server token
URL and `Metadata-Flavor: Google`; service-account JWT bearer flow; IAM permissions and roles; the 80% system-memory-pressure threshold.
Unit handling: `*_utilization` and `usage_ratio` are ratios 0..1 (`10^2.%`) so dfly multiplies by 100; Redis `cpu_utilization*` are DELTA `s{CPU}`
sampled every 60 s, so dfly converts to percent of one core as value / 60 x 100 (derived from the units, not stated by Google).
**Unverified / assumed:** the dotted REST query spelling (`interval.endTime`, `aggregation.alignmentPeriod`, ...) is the standard Google convention but
no page shows a full example; `resource.labels.*` filters are standard Monitoring syntax but the page's only example uses `metric.labels`;
Valkey eviction/hit/network metric KINDS were summary-only (dfly retries `ALIGN_DELTA` if `ALIGN_SUM` is rejected); whether `GET` returns default config
values (dfly records an unreturned `maxmemory-policy` as unknown, never as the documented default); the `authorized_user` ADC file field names
(`client_id`, `client_secret`, `refresh_token`) are not listed on the pages read; per-size network throughput and Memorystore for Redis M1-M5 capacity
tiers are NOT STATED, so only memory is projected onto a smaller Redis size; Cluster/Valkey metrics are aggregated across shards (the "maximum"
metrics are the busiest shard), and per-shard values are not read.

### Azure (learn.microsoft.com, read 2026-10-29)
Verified verbatim: ARM GET paths and api-versions (Azure Cache `2024-11-01`; Managed Redis `2026-09-01`, cluster and `databases/default`); response fields
(`sku{name,family,capacity}`, `shardCount`, `replicasPerPrimary`, `redisConfiguration`; Managed Redis `sku.name`, `resourceState`, `highAvailability`,
database `evictionPolicy`, `clusteringPolicy`); Azure Monitor metrics URL, `api-version=2023-10-01`, `timespan`, `interval` (PT1H), `metricnames` (limit 20),
response fields (`value[].timeseries[].data[]` with `average|minimum|maximum|total`), 93-day retention (the Azure Cache doc says 30 days; 14 days fits both);
metric names, units and default aggregations for both products including the `all*` instance-based names and the `ShardId` dimension; SKU tables for
Azure Cache C0-C6 / P1-P5 (memory, vCPU, expected bandwidth, `maxclients`); RBAC actions and roles; token flows (`az account get-access-token`, client credentials,
managed identity IMDS); the guidance to use instance-based metrics split by shard on clustered caches.
**Unverified / assumed:** the `metricnamespace` string for Redis is NOT STATED (dfly omits it); aggregation-token case (docs show both; dfly sends capitalized);
whether one call may cover 14 days at PT1H is NOT STATED (dfly falls back to 1-day windows if Azure answers 400); the `$filter=ShardId eq '*'` syntax is the generic
Azure Monitor form, not shown on the Redis page; `usedmemorypercentage` is only described as "percentage of cache memory used for key/value pairs", so whether it is
relative to maxmemory or excludes reserved memory is NOT STATED; Azure Managed Redis: SKU-name to size mapping (except `X20 = 24 GB`), vCPU per SKU, bandwidth, and
the reserve are NOT STATED, so dfly makes **no** smaller-size suggestion for it; the Azure Cache vCPU/bandwidth table is labelled "older generation hardware, not guaranteed, no SLA".
Managed Redis publishes `evictedkeys` as a per-second rate (Average), so dfly estimates hourly counts as rate x 3600 and says it is approximate.
Retirement context: Azure Cache for Redis Basic/Standard/Premium retire 2028-09-30; Enterprise tiers 2027-03-31 (Microsoft retirement FAQ).

## Skill evaluations (independent agents given only the skill and a user request)

| Scenario | Result |
|---|---|
_The test names below are the skills' names before they were merged into one skill, `dfly` (2026-11-09): `cache-code-review` is `code-review`, `redis-cost-audit` is `snapshot-report`, `dragonfly-migration-check` is `dragonfly-move`._

| cache-code-review on `bad-ttl-chatty-loop` | found the no-TTL write (`cache.py:21`) and the per-item loop (`cache.py:30-31`), plus per-request client and missing timeouts; no API key asked, no PR, no migration pitch |
| dragonfly-migration-check on `lua-aof-app` | flagged the undeclared-key Lua script (`limiter.js:8`) and `--appendonly yes` (`docker-compose.yml:4`), with a test plan; proposed no production change; said plainly it could not re-verify the docs offline |
| redis-cost-audit: oversized vs evicting | different verdicts; no dollar or savings figure from any agent |
| redis-cost-audit: high-memory + evicting | "memory breaks first" with a test-environment load plan |
| redis-cost-audit: cloud history | named the smaller node candidate with caveats, no cost figure |
| redis-cost-audit: no snapshot, user pasted a password URL | stopped and did not use the URL (re-tested after the skill was tightened) |

Defects these runs found and that were fixed: a load plan that printed "0 ops/s" for cloud-only snapshots; a latency message that blamed "Redis below 7" on a
7.2 server instead of using the recorded probe status; and skill gaps (volunteered credentials, `--cloud aws` pointer, severity vs confidence, "too small", cloud-only wording).

## Dragonfly compatibility

`skills/dfly/references/dragonfly-compat.md` records what the Dragonfly docs state, with URLs and the date they were read.
Items the docs do not state (Sentinel, Redis RDB import, cross-slot behaviour, ...) are classified "needs a test", never "works".
