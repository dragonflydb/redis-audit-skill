# Where each check comes from

Every rule (`catalog.mjs`, `cloud.mjs`, `headroom.mjs`) cites sources by name (`sources.mjs`). This file records the reasoning, the
pitfalls the rules guard against, and what is still unverified. Rules marked
`heuristic` are kv-audit's own choice and are configurable (`--thresholds`); `sourced` rules use a vendor number or a widely used alert rule.

## Method

- **Rates come from two reads** of `INFO ALL` (default 60 s apart). Counters in INFO are cumulative since start or `CONFIG RESETSTAT`, so a single read only gives a lifetime average.
- **`instantaneous_*` fields are a ~1.6 s moving average** (16 samples at 100 ms in `serverCron`), never a window rate: display only.
- **Main-thread CPU** (`used_cpu_*_main_thread`) is used where present because command execution is single-threaded and
  io-threads hide saturation in process-wide CPU. Redis emits these only where `RUSAGE_THREAD` exists (Linux; read from `server.c`). Verified present on Redis 7.4; absent on Redis 6.2, where kv-audit
  falls back to process CPU and says so.
- **`DF-FIT` requires scoped main-thread CPU**, memory headroom and eviction measurements for every audited primary, and application-command evidence for the CPU node from the same sample or history. Live Redis Cluster evidence requires `--all-nodes` to discover and read every primary. A verdict that the target is not CPU-bound requires usable main-thread CPU on every primary in the selected live or historical evidence. Process CPU, subscription totals, database CPU averages or memory totals, incomplete clusters, missing data and audit-only commands cannot qualify. Cached-script counts alone do not establish Lua blocking. Its compatibility check covers observed command names; options and deployment requirements still need review and a staging test.
- **A service that reports every CPU counter as `0.00` has not reported CPU.** Redis Cloud does this (observed on a free-tier database); kv-audit treats all-zero lifetime counters on a server that has been up for a minute as "not reported", never as idle.
- **`CONFIG GET` is never required**: some hosted services block or empty it. `maxmemory`, `maxmemory_policy` and `maxclients` come from INFO.
- **A command that is blocked or missing is `unsupported`, never zero.** An empty `LATENCY LATEST` is not evidence of low latency (the monitor is off by default).

## Rules

| Rule | Threshold | Basis | Source |
|---|---|---|---|
| MEM-NEAR-MAX | used/maxmemory > 90%, or `current_eviction_exceeded_time` > 0, or evictions in the window | sourced | awesome-prometheus-alerts `RedisOutOfConfiguredMaxmemory`; Redis eviction docs |
| MEM-EVICTING | Δevicted_keys/s > 0; severity by workload | sourced | Datadog (consistent evictions raise latency) |
| MEM-OOM-WRITES | Δ`errorstat_OOM` or Δrejected_calls > 0 | sourced | Redis INFO docs (errorstats, Redis 6.2+) |
| POLICY-MISMATCH | noeviction on a cache; allkeys-* on a queue; volatile-* with ~0 TTL keys | sourced | Redis eviction docs; BullMQ production guide; Slack job-queue postmortem |
| TTL-COVERAGE | cache workload, ≥100 keys, <50% with TTL | heuristic | GitLab scalability#1854 (long/missing TTL caused eviction latency); redis.io anti-patterns |
| MEM-FRAG | allocator_frag_ratio > 1.1 and > 10 MB; mem_fragmentation_ratio > 1.5 and > 10 MB; ignored below 5 MB | sourced | Redis MEMORY DOCTOR (`object.c`); Datadog |
| MEM-SWAP | rss < used_memory (ratio < 1), > 5 MB | sourced | Redis INFO docs; Datadog |
| FORK-HEADROOM | (rss + rdb_last_cow_size) / RAM > 90% | sourced | Redis admin docs (up to 2x during save) |
| CPU-MAIN | 65% warn, 90% high of one core | sourced | vendor monitoring guidance; awesome-prometheus-alerts; Datadog |
| CONN-NEAR-MAX | connected/maxclients > 90% or rejected > 0 | sourced | awesome-prometheus-alerts |
| CONN-CHURN | ≥50 new conns/s and ≥ live connections | heuristic | Transloadit connection-exhaustion postmortem; redis.io anti-patterns |
| LAT-COMMANDS | KEYS in window; O(N) commands > 1 ms/call; p99 over `--slo-ms` | sourced/heuristic | Redis latency docs (KEYS "a VERY common source of latency"); the SLO is application-specific so none is assumed |
| LAT-SLOWLOG | SLOWLOG LEN grew in the window | sourced | Redis latency docs. Only the count is read: `SLOWLOG GET` returns command arguments (keys and values) |
| LAT-FORK | latest_fork_usec > 100 ms per GB RSS | sourced | Redis latency docs (~10 ms/GB healthy; 240-420 ms/GB old Xen) |
| REPL-LAG | replica byte lag > repl_backlog_size; replica not online; link down; full syncs in window | sourced | Redis INFO docs; Datadog; awesome-prometheus-alerts. `lag=` in INFO is ACK age, not staleness |
| EXPIRE-BACKLOG | Δexpired_time_cap_reached_count > 0 | sourced | Redis INFO and latency docs |
| LUA-RISK | >1000 cached scripts; Δerrorstat_BUSY > 0 | sourced | Redis MEMORY DOCTOR (scripts) |
| CROSSSLOT | Δerrorstat CROSSSLOT/MOVED/ASK > 0 | sourced | redis.io anti-patterns |
| CLUSTER-SKEW | max/mean of traffic or data across primaries > 1.5, when mean load is at least 100 ops/s (`--all-nodes`) | heuristic | no vendor publishes a number; names whether it looks like a hot key (traffic skew) or uneven slots/big keys |
| CLOUD-MEM / CLOUD-EVICTIONS / CLOUD-CPU / CLOUD-REPL-LAG | Prometheus history (`--cloud prometheus`): memory > 90%, any evictions, engine CPU 65/90% | sourced/heuristic | awesome-prometheus-alerts; Datadog |
| OVERSIZED | with history: 14 days, peak memory < 30%, engine CPU < 30%, no evictions; without history: uptime ≥ 14 d and peak < 30% of maxmemory and CPU < 65%; always `info` and always "check the next size down yourself", because kv-audit does not know a deployment's plan sizes | heuristic | product choice: no vendor publishes a downsizing threshold |
| HEADROOM | resource with the smallest "fits_x" (100 / used%) breaks first; network is marked not measured | sourced | per-resource guidance from the sources above; Redis admin docs |

## Pitfalls the rules guard against

- **used_memory includes client buffers** that are freed when clients disconnect, so an end-of-window reading can understate pressure.
  MEM-NEAR-MAX therefore also fires on evictions seen in the window (Redis only evicts when over its limit). Found with a real
  Redis under load; covered by a regression test.
- **Evicting is normal for an LRU cache** and a bug for a queue. Workload class is inferred (blocking/stream commands, policy, TTL
  coverage, GET/SET share) and shown with its evidence; `noeviction` on a queue is *correct* and not flagged.
- **Hit rate** is meaningless for non-cache workloads and is not used as a verdict.
- **A single-read file cannot show rates.** Rate rules return `insufficient_data` instead of "nothing happened".
- **Replicas look idle by design**; they are not judged oversized on their own.
- **Cluster mode**: each shard has its own limits and the hottest shard sets headroom. Use `--all-nodes` to read every primary.
- **A hosted service's INFO can mislead.** Redis Cloud reports CPU as `0.00` and no `maxmemory`; Upstash reports `used_memory:0` and a fixed `maxmemory`. kv-audit reads each service's own fields instead (see `provider-metrics.md`).

## Verified on real servers (Docker)

Redis 6.2.24 and 7.4.12: connect/auth, allowlisted reads, mapping, rules, privacy self-check, offline
script round trip. Redis 7.4 TLS-only server with a certificate valid only for a DNS name: the tunnel case (`--tls-servername`) passes and
every mismatch fails with `TLS_VERIFY`. A 3-primary cluster (`--all-nodes`): a single hot key on one shard is detected as traffic skew with
even data. Sentinel with its own password: master discovery, wrong password, unknown master name. Behaviour found and fixed by running these:
`checkServerIdentity: undefined` made every verified TLS connection fail; GET/SET share was wrongly treated as proof of a cache; end-of-window
memory understated pressure during eviction.

Live probes of hosted services (one nearly idle free database each, not under load): Redis Cloud (Redis 8.8) and Upstash (Redis 8.4 compatible). They found the stubbed CPU, the missing `maxmemory`, and the stubbed `used_memory` described above.

A real Prometheus (not documentation): scraping real `redis_exporter` (Redis 7.4) and Dragonfly 2.1; and holding two days of backfilled, synthetic Redis Cloud Pro series, where every query returned the planted value.

Agent behaviour: the skill was run by independent agents on fixture repos and snapshots (see "Skill evaluations" below).

## Resolved since the first research pass

- **Node TLS `servername`**: confirmed by test. With a CA and `servername`, Node verifies against that name even when connecting to 127.0.0.1;
  without it, verification against an IP fails. `servername` must not be an IP (Node docs), so kv-audit omits it for IP hosts.
- **`*_main_thread` CPU fields**: present on Redis 7.4, absent on Redis 6.2 (kv-audit falls back to process CPU and says so).

## Still unverified (do not rely on)

- **Redis Cloud Pro's endpoint on a real subscription**: the series and labels come from the queries in Redis's own Grafana dashboards, not from a live endpoint. Whether the CPU series carries the `redis` shard label is not confirmed (kv-audit shares a database-level series out over the primaries and says so).
- **Mimir, Thanos, VictoriaMetrics, Grafana Cloud**: auth forms, base URLs and query limits are tested only against a fake of the query API.
- **Upstash plan fields**: `max_data_size` is read as the plan's data limit because it pairs with `total_data_size`; Upstash's docs were not found to say so.
- **Sentinel over TLS**: not stated in the Redis docs read; kv-audit reuses the TLS flags and this is untested.

## Dragonfly compatibility

`DRAGONFLY-COMPAT.md` (next to this file) records what the Dragonfly docs state, with URLs and the date they were read.
Items the docs do not state (Sentinel, Redis RDB import, cross-slot behaviour,...) are classified "needs a test", never "works".

## Health report scoring

The scorecard in `kv-audit report` is computed, not judged. Each area starts at 100 and loses points for each distinct firing rule in it: 40 for high, 20 for warn, 5 for info (`score_deduct_*` in `thresholds.mjs`).
The code review row loses 30, 15 and 5 for high, medium and low code findings (`code_deduct_*`). The same rule seen on several nodes counts once. An area with no measured rule is `n/a` and is left out of the
overall score, which is the mean of the scored areas; the report states how many areas it covers. These weights are heuristic: they are cache-audit's own choice, not a published standard, and the report says so.
The report shows severities as High, Medium and Low (a "warn" finding is Medium, an "info" finding is Low), and rows at Medium or above are in bold. Each check also has a plain-English name and meaning in `report-text.mjs`. The Dragonfly rule is not part of any area.
