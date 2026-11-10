# What each deployment can tell an audit: throughput, latency, CPU, memory and the rest

Research done 2026-11-10 from each vendor's official documentation (links below). **Nothing here was tested against a real account**: AWS is tested only
against an emulator, Google Cloud and Azure only against test doubles built from these pages, and the other services not at all. "UNVERIFIED" means the
researcher could not confirm it on an official page; do not rely on it.

The factors an audit should judge the same way everywhere:
**throughput** (operations per second, read/write mix), **latency**, **CPU**, **memory** (used, limit, evictions), **connections**, **network**, **hit rate**, **replication**.

## Summary matrix

| Deployment | Throughput | Latency | CPU | Memory | Connections | Network | How a read-only tool gets it |
|---|---|---|---|---|---|---|---|
| Self-hosted Redis, Valkey, Dragonfly | INFO (rate over a window) | mean time per command (INFO); p99 per command with `LATENCY HISTOGRAM` (Redis and Valkey, live only) | INFO (main thread on Redis/Valkey; process on Dragonfly) | INFO | INFO | INFO bytes | live connection |
| Run by a DevOps team (no credentials) | same, from the `doctor script` bundle | mean time per command only (the bundle has no histogram) | same | same | same | same | bundle run by them, parsed with `--from-file` |
| ElastiCache node-based | `ProcessedCommands`, `GetTypeCmds`, `SetTypeCmds` | `SuccessfulRead/WriteRequestLatency` | `EngineCPUUtilization`, `CPUUtilization` | yes | yes | `NetworkBytesIn/Out` + allowance metrics | CloudWatch (`--cloud aws`) |
| ElastiCache Serverless | `TotalCmdsCount` | `SuccessfulRead/WriteRequestLatency` | none (ECPUs consumed instead) | `BytesUsedForCache` | yes | `NetworkBytesIn/Out` | CloudWatch, dimension `clusterId` (not supported by `--cloud aws` yet) |
| Memorystore for Redis | `commands/calls` | `commands/total_time` / `usec_per_call` (engine time, not client latency) | `stats/cpu_utilization`, `..._main_thread` | yes | yes | `stats/network_traffic` (direction label) | Cloud Monitoring (`--cloud gcp`) |
| Memorystore for Redis Cluster, for Valkey | `commandstats/total_calls_count` | `total_usec_count` / calls (engine time) | `node/cpu/utilization` | yes | yes | `stats/total_net_*_bytes_count` | Cloud Monitoring |
| Azure Cache for Redis | `operationsPerSecond`, `totalcommandsprocessed`, `getcommands`, `setcommands` | `cacheLatency` (preview), `LatencyP99` (preview; Standard and Premium) | `percentProcessorTime`, `serverLoad` | yes | yes | `cacheRead` / `cacheWrite` | Azure Monitor (`--cloud azure`) |
| Azure Managed Redis | same names (rates) | `cacheLatency` | `percentProcessorTime`, `serverLoad` | yes | yes | `cacheRead` / `cacheWrite` | Azure Monitor |
| Redis Cloud Essentials | console charts only (not machine-readable) | console charts only | **not available anywhere** | console | console | console | live `INFO` over the Redis protocol |
| Redis Cloud Pro | Prometheus `/v2` on port 8070, private network only | latency histograms (Prometheus) | Prometheus (`namedprocess_namegroup_cpu_seconds_total`) | Prometheus | Prometheus | Prometheus | live `INFO`; Prometheus only from inside the customer's network |
| Dragonfly Cloud | Prometheus | Prometheus (`dragonfly_commands_duration_seconds`) | `dragonfly_cloud_cpu_usage` | Prometheus | Prometheus | Prometheus | `https://api.dragonflydb.cloud/v1/metrics`, bearer API key with "Read Metrics" |
| Upstash | counters only | percentiles (p50, p99) | not available | data size only | yes | daily bandwidth | Prometheus endpoint, monitoring token, paid plans only |
| Aiven for Valkey | UNVERIFIED | UNVERIFIED | host CPU (Prometheus) | host memory | TCP states | bytes/packets | Prometheus with an integration user |
| DigitalOcean Managed Valkey | console (UNVERIFIED over API) | not available | console | console | console | UNVERIFIED | Prometheus on port 9273; needs an admin token to fetch credentials |
| Heroku Key-Value | not available | not available | load average (log line) | log line | log line | not available | log lines only |
| OCI Cache | not available | not available | API | API | API | API | OCI Monitoring |

## Per provider

### Amazon ElastiCache (CloudWatch, namespace `AWS/ElastiCache`)
Sources: [Valkey and Redis OSS metrics](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheMetrics.Redis.html), [host-level](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/CacheMetrics.HostLevel.html), [serverless](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/serverless-metrics-events-redis.html), [May 2026 additions](https://aws.amazon.com/about-aws/whats-new/2026/05/amazon-elasticache-cloudwatch-metrics-network-engine-diagnostics/).

- One sample per node every 60 s. Retention: 1-minute points 15 days, 5-minute 63 days, 1-hour 455 days. `GetMetricData`: up to 500 queries and 100,800 points per page; billed per metric requested.
- Dimensions: `CacheClusterId` and `CacheNodeId` (node-based); `clusterId` (serverless).
- **Throughput (node-based):** `ProcessedCommands` (new May 2026), `GetTypeCmds`, `SetTypeCmds`, per-group `*BasedCmds`, `ErrorCount`. Whether they are per-minute deltas is **not stated** (we treat them as per-minute counts: UNVERIFIED).
- **Latency (node-based):** `SuccessfulReadRequestLatency`, `SuccessfulWriteRequestLatency` (microseconds; Average, Sum, Min, Max and percentiles p0..p100). Documented for Valkey; Redis OSS availability UNVERIFIED. Also per-group `*CmdsLatency` (engine time per command, averages).
- **Network:** `NetworkBytesIn/Out`, `NetworkPacketsIn/Out`, peak variants `NetworkMax*`, `NetworkBandwidth{In,Out}AllowanceExceeded`, `NetworkPacketsPerSecondAllowanceExceeded`, `NetworkConntrackAllowanceExceeded`, `NetworkBaselineUsage{In,Out}Percentage`.
- **Other:** `EngineCPUUtilization`, `CPUUtilization`, `DatabaseMemoryUsagePercentage`, `Evictions`, `CurrConnections`, `NewConnections`, `RejectedConnections` (new), `CacheHits`, `CacheMisses`, `ReplicationLag`, `SwapUsage`, `FreeableMemory`.
- **Serverless:** `TotalCmdsCount`, `SuccessfulRead/WriteRequestLatency`, `NetworkBytesIn/Out`, `ThrottledCmds`, `ElastiCacheProcessingUnits`, `BytesUsedForCache`, `CacheHitRate` (0..1, not 0..100). **No CPU, no replication, no `*CmdsLatency`.**
- Commands blocked on a direct connection: `CONFIG` (all), `DEBUG`, `SAVE`/`BGSAVE`, `REPLICAOF`, `ACL SETUSER`, cluster admin. Node-based allows `INFO`, `SLOWLOG`, `CLIENT LIST`, `MEMORY USAGE`, `LATENCY` (histogram availability UNVERIFIED); serverless blocks `CLIENT`, `SLOWLOG`, `LATENCY`, `MEMORY`.
- IAM for the tool: `cloudwatch:GetMetricData`, `cloudwatch:ListMetrics`, and the `elasticache:Describe*` calls (the `Describe*` names were not confirmed on a fetched page).

### Google Memorystore (Cloud Monitoring)
Sources: [`redis.googleapis.com`](https://docs.cloud.google.com/monitoring/api/metrics_gcp_p_z), [`memorystore.googleapis.com`](https://docs.cloud.google.com/monitoring/api/metrics_gcp_i_o), [Valkey metrics](https://docs.cloud.google.com/memorystore/docs/valkey/supported-monitoring-metrics).

- 60 s sampling; visible after up to 4-5 minutes. Retention assumed 6 weeks (Memorystore not named in the 24-month list). `timeSeries.list` needs `monitoring.timeSeries.list` (`roles/monitoring.viewer`); responses are capped at 200 MB; `pageSize` up to 100,000.
- **Redis (standalone, `redis_instance`):** `commands/calls` (DELTA, label `cmd`), `commands/total_time` (us), `commands/usec_per_call`, `stats/network_traffic` (DELTA bytes, label `direction`), `stats/cpu_utilization`, `stats/cpu_utilization_main_thread` (DELTA seconds of CPU per sample), `stats/memory/usage_ratio`, `clients/connected`, `stats/reject_connections_count`, `stats/evicted_keys`, `stats/cache_hit_ratio`.
- **Redis Cluster (`redis.googleapis.com/cluster/...`) and Valkey (`memorystore.googleapis.com/instance/...`)** share names: `commandstats/total_calls_count` (label `command`), `commandstats/total_usec_count`, `node/commandstats/calls_count`, `stats/total_net_input_bytes_count`, `stats/total_net_output_bytes_count`, `cpu/average_utilization`, `cpu/maximum_utilization`, `node/cpu/utilization`, `memory/maximum_utilization`, `clients/total_connected_clients`, `stats/total_rejected_connections_count`, `stats/total_evicted_keys_count`, `stats/total_keyspace_hits_count`, `replication/maximum_ack_lag`.
- **There is no client-observed latency metric for any of them**, and no per-command p99. The closest is engine time per call = `total_usec` / `total_calls`. No packet counts.
- Only standalone Redis separates main-thread CPU from total CPU.
- Commands: Memorystore for Redis blocks `CONFIG`, `COMMAND`, `OBJECT`, `DEBUG`, `ACL`; allows `INFO`, `SLOWLOG`, `CLIENT LIST`, `LATENCY`. **Valkey blocks `CONFIG GET` and `SLOWLOG GET/LEN`**; allows `INFO`, `LATENCY` (including `HISTOGRAM`), `CLIENT LIST`. Redis Cluster's command restrictions: UNVERIFIED.

### Azure (Azure Monitor)
Sources: [Cache for Redis metrics](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-cache-redis-metrics), [Managed Redis metrics](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-cache-redisenterprise-metrics), [metrics REST API](https://learn.microsoft.com/en-us/rest/api/monitor/metrics/list), [reference notes](https://learn.microsoft.com/en-us/azure/azure-cache-for-redis/monitor-cache-reference).

- Time grain 1 minute; retention 93 days; up to 20 metric names per call; role **Monitoring Reader**.
- **Cache for Redis (`Microsoft.Cache/redis`):** `operationsPerSecond` (max), `totalcommandsprocessed`, `getcommands`, `setcommands`, `cachehits`, `cachemisses`, `cacheLatency` (preview, microseconds), `LatencyP99` (preview, Standard and Premium only, from PING), `cacheRead`/`cacheWrite` (BytesPerSecond, from the NIC), `percentProcessorTime`, `serverLoad`, `usedmemory`, `usedmemorypercentage`, `usedmemoryRss`, `connectedclients`, `errors`, `evictedkeys`. No per-command breakdown, no replication lag, no fragmentation ratio.
- **Managed Redis (`Microsoft.Cache/redisEnterprise`):** same rate metrics (rates, default aggregation Average), `cacheLatency` with dimension `InstanceId`, `percentProcessorTime`, `serverLoad` (can exceed 100), `usedmemory` (includes replica when HA, so it can look doubled), `totalkeys` (largest shard only on a cluster). **Not available:** `LatencyP99`, `usedmemoryRss`, `errors`, `cachemissrate`, connection create/close rates.
- Commands: Cache for Redis blocks `CONFIG`, `ACL`, `DEBUG`, `SAVE`, `BGSAVE`, `REPLICAOF`, `SHUTDOWN` and more (`ERR unknown command`). Managed Redis blocks `SELECT` (one database) and others; `CONFIG` status UNVERIFIED. `INFO`, `SLOWLOG`, `LATENCY`, `CLIENT` are not on the blocked lists but no page confirms them. Ports: 6380 (TLS) for Cache for Redis, 10000 for Managed Redis.

### Redis Cloud (Redis Inc.)
Sources: [monitor performance](https://redis.io/docs/latest/operate/rc/databases/monitor-performance/), [Prometheus with Redis Cloud](https://redis.io/docs/latest/integrate/prometheus-with-redis-cloud/), [Prometheus metrics v2](https://redis.io/docs/latest/integrate/prometheus-with-redis-enterprise/prometheus-metrics-v2/), [command compatibility](https://redis.io/docs/latest/operate/rs/references/compatibility/commands/server/), [RBAC](https://redis.io/docs/latest/operate/rc/security/access-control/data-access-control/role-based-access-control/).

- **CPU is not exposed over the Redis protocol or in the console charts, on any tier.** It exists only in the Pro-only Prometheus endpoint (`namedprocess_namegroup_cpu_seconds_total`, thread variant for the main thread) or the Pro-only native Datadog push (customer-configured; a third-party tool cannot pull it).
- **Essentials:** console charts only (ops/sec, latency, memory, connections, evictions, hit ratio, network). No Prometheus. No metrics API.
- **Pro:** Prometheus on port 8070, reachable only from a private network (VPC peering, Private Service Connect, Transit Gateway or PrivateLink), from an RFC-1918 address in the same cloud and region. Names (v2): `endpoint_read/write/other_requests`, `endpoint_*_latency_histogram_bucket`, `endpoint_ingress/egress`, `redis_server_used_memory`, `db_memory_limit_bytes`, `redis_server_connected_clients`, `redis_server_evicted_keys`, `redis_server_keyspace_*_hits/misses`. Authentication on the endpoint: UNVERIFIED. The exact subset exposed on Cloud (versus Redis Software): UNVERIFIED.
- **REST API:** no metrics endpoint. Auth is `x-api-key` plus `x-api-secret-key`; a key inherits its user's role (Viewer is the closest to read-only). The API returns the Prometheus endpoint address.
- **Redis protocol:** `INFO` is supported but "returns a different set of fields" (which ones: UNVERIFIED; probe at run time). `LATENCY HISTOGRAM`, `SLOWLOG GET/LEN`, `CLIENT LIST`, `MEMORY USAGE` supported. **Not supported:** `LATENCY LATEST` and the other LATENCY subcommands, `MEMORY STATS`, `ROLE`, `DEBUG`, `ACL SETUSER` (read-only access needs an RBAC role created in the console). `CONFIG GET` is a subset.

### Dragonfly Cloud and other hosted services
Sources: [Dragonfly Cloud monitoring](https://www.dragonflydb.io/docs/cloud/monitoring), [Grafana dashboard 25167](https://grafana.com/grafana/dashboards/25167-dragonfly-cloud/), [Aiven Valkey metrics](https://aiven.io/docs/products/valkey/reference/valkey-metrics-in-prometheus), [DigitalOcean monitoring](https://docs.digitalocean.com/products/databases/valkey/how-to/monitor-databases/), [Upstash Prometheus](https://upstash.com/docs/redis/integrations/prometheus.md), [Heroku metrics](https://devcenter.heroku.com/articles/heroku-redis-metrics-logs), [OCI Cache metrics](https://docs.oracle.com/iaas/Content/ocicache/metrics.htm).

- **Dragonfly Cloud:** scrape endpoint `https://api.dragonflydb.cloud/v1/metrics` (Prometheus text, not a query API: no history), bearer API key with the read-only "Read Metrics" permission. Names (from the dashboard JSON, not the docs page): `dragonfly_commands_processed_total`, `dragonfly_commands_duration_seconds`, `dragonfly_cloud_cpu_usage`, `dragonfly_memory_used_bytes`, `dragonfly_net_input_bytes_total`, `dragonfly_connected_clients`, `dragonfly_evicted_keys_total`, `dragonfly_oom_errors_total`. Protocol-level details (`INFO` fields, restricted commands): UNVERIFIED.
- **Upstash:** monitoring token (bearer), Pro, Production Pack and Enterprise only. One series `upstash_db_metrics{metric_name=...}`. Latency percentiles yes, CPU no, evictions no, throughput only cumulative or daily counters. Protocol support for `INFO` and friends: UNVERIFIED.
- **Aiven:** Prometheus with an integration user (basic auth); host-level CPU, memory, network; Valkey-specific names not listed (UNVERIFIED). Blocks `CONFIG`, `COMMAND`, `ACL`, `CLUSTER`, `MONITOR`.
- **DigitalOcean:** Prometheus on port 9273; fetching its credentials needs an admin or write token. Blocks `CONFIG`, `ACL`, `MONITOR`.
- **Heroku Key-Value:** log lines only (`sample#...`); no ops/sec, latency or network.
- **OCI Cache:** OCI Monitoring namespace `oci_redis`; no ops/sec or latency; blocks `CONFIG SET/REWRITE`, `ACL`, `DEBUG` only.

### Prometheus (a DevOps team's own stack): implemented as `--cloud prometheus`
Sources: [redis_exporter](https://github.com/oliver006/redis_exporter), [Dragonfly monitoring](https://www.dragonflydb.io/docs/managing-dragonfly/monitoring), [Prometheus HTTP API](https://prometheus.io/docs/prometheus/latest/querying/api/).

Verified by running real servers, real exporters and a real Prometheus (not from documentation):
- `redis_exporter` (oliver006, scraping Redis 7.4 and Valkey 8.1): `redis_commands_processed_total`, `redis_commands_total{cmd}` (subcommands as `client|setname`), `redis_commands_duration_seconds_total{cmd}`, `redis_cpu_{user,sys}_main_thread_seconds_total` (present on both Redis 7.4 and Valkey 8), `redis_memory_used_bytes`, `redis_memory_max_bytes` (0 when `maxmemory` is unset), `redis_net_{input,output}_bytes_total`, `redis_connected_clients`, `redis_evicted_keys_total`, `redis_rejected_connections_total`, `redis_keyspace_{hits,misses}_total`, `redis_up`, and `redis_instance_info` with labels `role`, `redis_version`, `redis_mode`, `maxmemory_policy`; Valkey adds `valkey_version`. `redis_latency_percentiles_usec{cmd,quantile}` (p50, p99, p99.9 per command) also exists but is cumulative since the last stats reset, so dfly does not use it for a windowed latency.
- Dragonfly 2.1 `/metrics`: `dragonfly_commands_processed_total{listener}`, `dragonfly_net_{input,output}_bytes_total`, `dragonfly_memory_used_bytes`, `dragonfly_memory_max_bytes`, `dragonfly_connected_clients{listener}` (one series per listener, so dfly sums them), `dragonfly_evicted_keys_total`, `dragonfly_keyspace_{hits,misses}_total`, `dragonfly_uptime_in_seconds`, `dragonfly_master`, `dragonfly_version{version}`, `dragonfly_io_threads`. **It has no CPU metric, no per-command counts and no per-command timing.**
- Queries use `GET /api/v1/query` and `/api/v1/query_range` at an hourly step, with subqueries (`max_over_time(rate(x[5m])[1h:5m])`) for the busiest 5 minutes of each hour. Subqueries need a server that supports them (Prometheus 2.7+, Mimir, Thanos, VictoriaMetrics do); a server that limits samples per query answers 400/422 and dfly says so.
- Authentication is a bearer token, HTTP basic, and an `X-Scope-OrgID` tenant header. Amazon Managed Prometheus (SigV4) is not supported. Not tested against Mimir, Thanos, VictoriaMetrics or Grafana Cloud, nor over a 14-day history (the test Prometheus held minutes): the 14-day path is exercised against a test double only.
- Redis Cloud Pro's Prometheus names (`redis_server_*`, `endpoint_*`) are different from redis_exporter's and are not mapped.

## What dfly does with this today

| Deployment | Covered now | Not covered yet |
|---|---|---|
| Self-hosted, DevOps bundle | throughput, mean time per command, CPU, memory, connections, network bytes, hit rate, evictions, replication (INFO); p99 per command in live mode | p99 in bundle mode |
| ElastiCache node-based, Memorystore (3 products), Azure (2 products) | all of the above from provider history, including throughput and latency | per-command p99 (none of these publish it) |
| ElastiCache Serverless | live connection with IAM auth | CloudWatch history (`--cloud aws` does not support Serverless) |
| Redis Cloud | live `INFO` (what the service returns) | CPU (not obtainable); Prometheus (Pro, private network only) |
| Dragonfly Cloud, Upstash, Aiven, DigitalOcean | live `INFO` where the service allows it | their Prometheus endpoints |
| A DevOps team's Prometheus | the bundle, or `--cloud prometheus` | Dragonfly's /metrics has no CPU; Redis Cloud Pro names not mapped |
