# What each deployment can tell an audit: throughput, latency, CPU, memory and the rest

Research done from each vendor's official documentation (links below), plus live probes where noted. "UNVERIFIED" means it could not be confirmed on an official page or by a probe; do not rely on it.

The factors an audit should judge the same way everywhere:
**throughput** (operations per second, read/write mix), **latency**, **CPU**, **memory** (used, limit, evictions), **connections**, **network**, **hit rate**, **replication**.

## Summary matrix

| Deployment | Throughput | Latency | CPU | Memory | Connections | Network | How a read-only tool gets it |
|---|---|---|---|---|---|---|---|
| Self-hosted Redis, Dragonfly | INFO (rate over a window) | mean time per command (INFO); p99 per command with `LATENCY HISTOGRAM` (Redis, live only) | INFO (main thread on Redis; process on Dragonfly) | INFO | INFO | INFO bytes | live connection |
| Run by a DevOps team (no credentials) | same, from the `doctor script` bundle | mean time per command only (the bundle has no histogram) | same | same | same | same | bundle run by them, parsed with `--from-file` |
| Run by a DevOps team, scraped by Prometheus | `redis_exporter` counters | mean time per command | main-thread CPU (Redis 7.2+) | yes | yes | yes | `--cloud prometheus` |
| Redis Cloud Essentials / free | console charts only (not machine-readable) | console charts only | **not available anywhere** | `used_memory` in INFO; **no `maxmemory`** | INFO | console | live `INFO` over the Redis protocol |
| Redis Cloud Pro | Prometheus `/v2` on port 8070, private network only | latency histograms (Prometheus) | Prometheus (`namedprocess_namegroup_thread_cpu_seconds_total`) | Prometheus | Prometheus | Prometheus | `--cloud prometheus` (their Prometheus) or `--redis-cloud-prometheus` (the endpoint, from inside the network) |
| Upstash | live `INFO`: `max_ops_per_sec` plan limit | not in INFO; Prometheus has percentiles (paid plans) | **not available** (INFO or Prometheus) | `total_data_size` against `max_data_size` | INFO | not in INFO | live `INFO`; Prometheus only on paid plans, not read by redis-audit |
| Dragonfly Cloud | Prometheus | Prometheus (`dragonfly_commands_duration_seconds`) | `dragonfly_cloud_cpu_usage` | Prometheus | Prometheus | Prometheus | `https://api.dragonflydb.cloud/v1/metrics`, bearer API key with "Read Metrics" |

## Per provider

### Redis Cloud (Redis Inc.)
Sources: monitor performance, Prometheus with Redis Cloud, Prometheus metrics v2, Redis's own observability repo (Grafana dashboards and alert rules: the queries, and so the real labels), command compatibility, RBAC.

- **CPU is not exposed over the Redis protocol or in the console charts, on any tier.** INFO has the CPU fields but they read `0.00` for ever (seen on a free-tier Redis 8.8 database); redis-audit treats that as "not reported". It exists only on the Pro-only Prometheus endpoint, or the Pro-only native Datadog push.
- **INFO has no `maxmemory`**, and `CONFIG GET maxmemory` answers empty (free tier, observed). `CLUSTER INFO` and `LATENCY LATEST` are refused.
- **Essentials and free:** console charts only (ops/sec, latency, memory, connections, evictions, hit ratio, network). No Prometheus. No metrics API.
- **Pro:** Prometheus on port 8070, path `/v2`, reachable only from a network peered with the subscription (VPC peering, Private Service Connect, Transit Gateway or PrivateLink), from an RFC-1918 address in the same cloud and region. The documented scrape configuration has **no credentials**: access is by network address, and the Software example skips TLS verification. It is a scrape endpoint (text), not a query API.
- **Series and labels** (from the queries in Redis's own dashboards and alert rules): `cluster`, `db` (database id), `redis` (shard), `role` (`master`/`slave`), `mode` (`system`/`user`), `threadname` (`redis-server*` is the command thread). CPU: `namedprocess_namegroup_thread_cpu_seconds_total`. Memory: `redis_server_used_memory / redis_server_maxmemory` per shard (their "DB full" alert). Throughput and latency per database: `endpoint_read_requests`, `endpoint_write_requests`, `endpoint_ingress/egress`, `endpoint_*_requests_latency_histogram_bucket`. Also `redis_server_connected_clients`, `redis_server_evicted_keys`, `redis_server_keyspace_read_hits/misses`, `redis_server_total_commands_processed`, and `db_config{db_name, db_port, db_version}`.
- **One endpoint holds every database of the subscription**, so a reader must pick one by `db`.
- **REST API:** no metrics endpoint. The API returns the Prometheus endpoint address.
- **Redis protocol:** `LATENCY HISTOGRAM` and `SLOWLOG LEN` are allowed; `MEMORY STATS`, `ROLE`, `DEBUG`, `ACL SETUSER` are not (read-only access needs an RBAC role created in the console).

### Upstash
Sources: Upstash Prometheus integration, and a live probe of a free database.

- **Live `INFO` (observed, free database, Redis 8.4.0 compatible):** 34 fields. No CPU, uptime, role, network bytes or Replication section. `used_memory` is a stub (`0`) and `maxmemory` a fixed 64 MB; the real numbers are `total_data_size` and `max_data_size` (the plan's data limit, in Persistence), and `max_ops_per_sec` (Stats) is the plan's throughput limit.
- **Commands:** `SLOWLOG`, `LATENCY` and `ROLE` answer "Command is not available"; `CONFIG GET` answers empty; `CLUSTER INFO` says cluster support is disabled.
- **Prometheus endpoint:** exists, for Pro, Production Pack and Enterprise databases. Scrape URL `https://api.upstash.com/monitoring/prometheus` (federation: `.../federate`), authenticated with a per-database monitoring token as a bearer header. All series are `upstash_db_metrics{metric_name=...}` with labels `database_id`, `database_name`, `account_id`, `replica_id`. It has command and bandwidth counters, `current_client_count`, `total_hits`/`total_misses`, `throttled_commands`, and latency percentiles in nanoseconds (`*_service_latency_p50/p99/...`). **No CPU and no RAM usage metric.** redis-audit does not read it.

### Dragonfly Cloud
Sources: Dragonfly Cloud monitoring, Grafana dashboard 25167, Heroku metrics, OCI Cache metrics.

- **Dragonfly Cloud:** scrape endpoint `https://api.dragonflydb.cloud/v1/metrics` (Prometheus text, not a query API: no history), bearer API key with the read-only "Read Metrics" permission. Names (from the dashboard JSON, not the docs page): `dragonfly_commands_processed_total`, `dragonfly_commands_duration_seconds`, `dragonfly_cloud_cpu_usage`, `dragonfly_memory_used_bytes`, `dragonfly_net_input_bytes_total`, `dragonfly_connected_clients`, `dragonfly_evicted_keys_total`, `dragonfly_oom_errors_total`. Protocol-level details (`INFO` fields, restricted commands): UNVERIFIED.

### Prometheus (a DevOps team's own stack): implemented as `--cloud prometheus`
Sources: redis_exporter, Dragonfly monitoring, Prometheus HTTP API.

Verified by running real servers, real exporters and a real Prometheus (not from documentation):
- `redis_exporter` (oliver006, scraping Redis 7.4): `redis_commands_processed_total`, `redis_commands_total{cmd}` (subcommands as `client|setname`), `redis_commands_duration_seconds_total{cmd}`, `redis_cpu_{user,sys}_main_thread_seconds_total`, `redis_memory_used_bytes`, `redis_memory_max_bytes` (0 when `maxmemory` is unset), `redis_net_{input,output}_bytes_total`, `redis_connected_clients`, `redis_evicted_keys_total`, `redis_rejected_connections_total`, `redis_keyspace_{hits,misses}_total`, `redis_up`, and `redis_instance_info` with labels `role`, `redis_version`, `redis_mode`, `maxmemory_policy`. The main-thread CPU counters are emitted by Redis only where `RUSAGE_THREAD` exists (Linux), so macOS builds fall back to process CPU.
- Dragonfly 2.1 `/metrics`: `dragonfly_commands_processed_total{listener}`, `dragonfly_net_{input,output}_bytes_total`, `dragonfly_memory_used_bytes`, `dragonfly_memory_max_bytes`, `dragonfly_connected_clients{listener}` (one series per listener, so redis-audit sums them), `dragonfly_evicted_keys_total`, `dragonfly_keyspace_{hits,misses}_total`, `dragonfly_uptime_in_seconds`, `dragonfly_master`, `dragonfly_version{version}`, `dragonfly_io_threads`. **It has no CPU metric, no per-command counts and no per-command timing.**
- Redis Cloud Pro's endpoint names (`redis_server_*`, `namedprocess_*`, `endpoint_*`): the queries ran on a real Prometheus holding two days of backfilled data shaped like the endpoint, and returned the planted values. Never on a real Pro subscription.
- Queries use `GET /api/v1/query` and `/api/v1/query_range` at an hourly step, with subqueries (`max_over_time(rate(x[5m])[1h:5m])`) for the busiest 5 minutes of each hour. Subqueries need a server that supports them (Prometheus 2.7+, Mimir, Thanos, VictoriaMetrics do); a server that limits samples per query answers 400/422 and redis-audit says so.
- Authentication is a bearer token, HTTP basic, and an `X-Scope-OrgID` tenant header. Amazon Managed Prometheus (SigV4) is not supported. Not tested against Mimir, Thanos, VictoriaMetrics or Grafana Cloud.

## What redis-audit does with this today

| Deployment | Covered now | Not covered yet |
|---|---|---|
| Self-hosted, DevOps bundle | throughput, mean time per command, CPU, memory, connections, network bytes, hit rate, evictions, replication (INFO); p99 per command in live mode | p99 in bundle mode |
| Run by a DevOps team, scraped by Prometheus | 14 days of CPU, memory, connections, evictions, hit rate, throughput, mean time per command | Mimir, Thanos, Grafana Cloud untested |
| Redis Cloud | live `INFO` (no real CPU, no `maxmemory`); Pro: 14 days from a team's Prometheus (`--cloud prometheus`, `db` selector), or one minute from the endpoint itself (`--redis-cloud-prometheus`, or saved by `redis-audit login`), both per shard and per database | CPU on Essentials (not obtainable); the Pro paths are tested only against a fake endpoint and a real Prometheus with synthetic data |
| Upstash | live `INFO`, read through its own fields: `total_data_size` / `max_data_size` for memory, `max_ops_per_sec` as the plan throughput limit. CPU, uptime, role: not reported. Observed on one free database | their Prometheus endpoint |
| Dragonfly Cloud | live `INFO` where the service allows it | their Prometheus endpoint |

## What each rule needs, per deployment

Generated from `coverage.mjs` (a test keeps this table in sync). "needs Prometheus" means the rule works once a Prometheus that scrapes the Redis is saved with `redis-audit login`. A gap is always printed in the audit as "not measurable here" with the way to fill it.

<!-- coverage:start -->
| Rule | self-hosted | Redis Cloud free | Redis Cloud Pro | Upstash | Prometheus only | team Prometheus |
|---|---|---|---|---|---|---|
| MEM-NEAR-MAX | measured | measured | measured | measured | not available | measured |
| MEM-EVICTING | measured | measured | measured | measured | not available | measured |
| CACHE-HIT-RATE | measured | measured | measured | measured | not available | measured |
| MEM-OOM-WRITES | measured | measured | measured | measured | not available | measured |
| POLICY-MISMATCH | measured | measured | measured | measured | not available | measured |
| TTL-COVERAGE | measured | measured | measured | measured | not available | measured |
| MEM-FRAG | measured | not available | not available | not available | not available | measured |
| MEM-SWAP | measured | not available | not available | not available | not available | measured |
| FORK-HEADROOM | measured | not available | not available | not available | not available | measured |
| CPU-MAIN | measured | not available | needs Prometheus | not available | not available | needs Prometheus |
| CONN-NEAR-MAX | measured | measured | measured | measured | not available | measured |
| CONN-CHURN | measured | measured | measured | measured | not available | measured |
| LAT-COMMANDS | measured | measured | measured | measured | not available | measured |
| THROUGHPUT | measured | measured | measured | measured | not available | measured |
| LAT-MEAN | measured | measured | measured | measured | not available | measured |
| LAT-SLOWLOG | measured | not available | not available | not available | not available | measured |
| LAT-FORK | measured | not available | not available | not available | not available | measured |
| REPL-LAG | measured | measured | measured | measured | not available | measured |
| EXPIRE-BACKLOG | measured | measured | measured | measured | not available | measured |
| LUA-RISK | measured | measured | measured | measured | not available | measured |
| CROSSSLOT | measured | measured | measured | measured | not available | measured |
| CLUSTER-SKEW | measured | not available | not available | not available | not available | measured |
| OVERSIZED | measured | measured | measured | measured | not available | measured |
| PERSIST-CFG | measured | not available | not available | not available | not available | measured |
| MAXMEM-UNSET | measured | not available | not available | not available | not available | measured |
| EVICT-SAMPLES | measured | not available | not available | not available | not available | measured |
| BUF-OMEM | measured | measured | measured | measured | not available | measured |
| CELERY-BROKER | measured | measured | measured | measured | not available | measured |
| SIDEKIQ-QUEUES | measured | measured | measured | measured | not available | measured |
| HEADROOM | measured | measured | measured | measured | not available | measured |
| CLOUD-MEM | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-EVICTIONS | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-CPU | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-REPL-LAG | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-CONN | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-THROUGHPUT | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-LATENCY | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
| CLOUD-SKEW | needs Prometheus | not available | needs Prometheus | not available | measured | needs Prometheus |
<!-- coverage:end -->
