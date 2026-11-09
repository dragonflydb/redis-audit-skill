# Scale and edge-case testing

Run on one laptop (Docker, 8 CPUs, 8 GB) on 2026-11-02. These are real Redis servers, not mocks, but they are small next to production.
Nothing here was run against a real ElastiCache, Memorystore or Azure instance.

## What was run

| Test | Setup | Result |
|---|---|---|
| Large dataset under load | Redis 7.4, 15 million keys, 2.7 GB (3.4 GB under load), `redis-benchmark` pipelined traffic | Main-thread CPU saturation found (99%), headroom named CPU first. The CLI used 0.18 s CPU and 53 MB RSS over a 30 s sample. |
| Many connections | About 8,000 simultaneous clients (the laptop's socket limit), maxclients 2,061 with 2,001 used | `CONN-NEAR-MAX` fired as high with the right numbers. CLI 53 MB. 12,000+ clients not reached. |
| Huge INFO | Synthetic 526 KB INFO: 120 replicas, 3,000 command stats, 16 databases with billions of keys, 1.1 TB memory | Parsed in 0.76 s and 71 MB. Numbers correct. No paths, run id or replica IPs in the output. Snapshot is 1 MB (agents read `doctor view`, not the JSON). |
| Counter reset mid-sample | `CONFIG RESETSTAT` during the window | **Bug found:** ops/s was -123,824 and network and churn were negative. Fixed: no rates, 12 checks say "insufficient data" with the reason, and a warning is added. |
| Restart mid-sample | Container restarted during the window | Clean `CONNECTION_LOST`. The help text wrongly said "try TLS". Fixed to say the server may have restarted or dropped an idle connection. |
| Server at maxclients | Server answers `-ERR max number of clients reached` | **Bug found:** reported as `AUTH_FAILED` ("check your password"). Fixed: `MAX_CLIENTS`, with "the instance is out of connections" as the message. |
| Timezones | Suite run in UTC, Asia/Kolkata and America/St_Johns | Cloud history windows were floored to the local hour instead of UTC (see cloud collectors). Fixed, with a regression test. |

## Not tested (do not claim these)

- A real instance of tens or hundreds of GB, or a cluster of dozens of shards. The largest real server here held 15 million keys.
- More than about 8,000 simultaneous clients, or hundreds of thousands of ops/s sustained (the benchmark ran at tens of thousands through Docker on macOS).
- Real ElastiCache, Memorystore and Azure behaviour. AWS was tested against an emulator; GCP and Azure against fakes built from the documentation.
- Real replicas under lag at scale, failover in a real cluster, Sentinel over TLS.
- Whether the findings are useful to real teams. The rules are cited and the verdicts reproduce on test workloads, but no outside team has used them on their own system yet.
- The copy-box prompt was only run by Claude agents.

## Round 2 (2026-11-09, after the engine-aware fixes)

Same laptop (Docker, 8 CPUs, 7.75 GB). Load from `redis-benchmark` in a container on the same Docker network as the server, so the load
generator shares the 8 CPUs. Every snapshot written with `--out` to a scratch directory. One run per scenario.

| # | Scenario | Key numbers | Firing findings | Verdict correct? |
|---|---|---|---|---|
| 1 | Redis 7.4, 10M keys / 2.98 GB, pipelined writes, BGSAVE mid-sample | 703k ops/s; fork 22.8 ms on 3.1 GB RSS (7 ms/GB); COW 193 MB | CPU-MAIN high (100%), HEADROOM high (cpu first), TTL-COVERAGE, LAT-SLOWLOG (2 from workload) | Yes. LAT-FORK and FORK-HEADROOM ok with real values. The 2 slow entries were the external BGSAVE (22.9 ms) and a 10.4 ms SET, checked with SLOWLOG GET by the tester. dfly itself: 60.3 s wall, 0.21 s CPU, 61 MB RSS |
| 2 | Dragonfly df-v2.1, 10M keys / 2.4 GB, pipelined writes | 1.41M ops/s; all 8 threads at 63% (5 cores busy); INFO 1.3 ms, DBSIZE 0.3 ms | LAT-SLOWLOG (12 from workload) | Yes. CPU reported over all threads, no fork findings, no false CPU alarm. The 12 entries were real SETs over 10 ms (checked with SLOWLOG GET). dfly: 61 MB RSS |
| 3a | Redis and Valkey, 256 MB allkeys-lru, writes beyond memory | 440k and 499k evictions/s | MEM-NEAR-MAX, MEM-EVICTING, HEADROOM memory-first, CPU-MAIN, TTL-COVERAGE | Yes |
| 3b | Redis and Valkey, 256 MB noeviction, growing APPENDs | 766k and 783k writes refused in 20 s | MEM-NEAR-MAX high, MEM-OOM-WRITES high, HEADROOM | Mostly. See issues 2 and 3 |
| 4 | Redis, 2,901 idle clients of maxclients 3,000; then a new connection per request | 616 new connections/s | CONN-NEAR-MAX high, HEADROOM connections-first; then CONN-CHURN | Yes. MEM-FRAG warn on a near-empty instance is noise (issue 5) |
| 5a | Redis primary + healthy replica under writes | 0 lag | none for replication | Yes |
| 5b | Replica paused 22 s; master drops it (output-buffer limit) | 1 replica at t0, 0 at t1 | REPL-LAG ok "no replicas attached" | **No** (issue 1) |
| 5c | Replica paused 14 s with the buffer limit lifted | 960 MB behind, 64 MB backlog, 96 MB/s writes | REPL-LAG high "full resync is likely" | Yes, numbers consistent |
| 6 | 3-primary Redis cluster, hot hash tag on one node, `--all-nodes` | node-2 1.26M ops/s at 100% CPU; others 27k | CPU-MAIN, HEADROOM, CLUSTER-SKEW (2.9x mean) | Yes for the findings; the top-level summary is misleading (issue 4) |
| 7 | Valkey 8 io-threads 4 vs Redis 7.4, pipelined GETs | 2.53M vs 1.96M ops/s, both main thread 100% | CPU-MAIN high on both | Yes. Caveat says I/O threads are active on Valkey, suggests `io-threads` on Redis |
| 8 | Offline bundle (`doctor script` via redis-cli in a container) vs live, same load, same time, 10M-key Redis | 718,244 vs 718,012 ops/s | Identical four firing findings | Yes. LAT-COMMANDS is "insufficient data" offline (no histograms), as designed |

Issues found (not fixed in this round):
1. **REPL-LAG misses a replica that disconnects during the sample.** Repro: primary + replica under ~96 MB/s writes, `docker pause` the replica for 22 s; the master drops it
   (`client-output-buffer-limit replica`). t0 shows 1 online replica, t1 shows 0; the finding is ok, "no replicas attached". Expected: firing, "a replica disconnected during the sample".
2. **ops_per_sec ignores refused commands.** Under noeviction with ~38k writes/s refused, ops_per_sec is 0.3: Redis does not count rejected commands in `total_commands_processed`.
   The offered load is invisible in the summary and in the HEADROOM load plan.
3. **HEADROOM wording under noeviction:** "memory is already at its limit and evicting" when nothing is evicted and writes are refused.
4. **Cluster summary shows node-0 only** (ops/s, CPU, memory) at the top, although the per-node table and CLUSTER-SKEW are right. A reader skimming the top sees 27k ops/s for a cluster doing 1.3M.
5. **MEM-FRAG fires on tiny datasets** (2.5x / 11 MB extra with 2,900 client buffers; 2.09x / 13 MB extra on 2.6 MB used). The 10 MB floor is too low to be meaningful.
6. **Own-read subtraction in LAT-SLOWLOG misses Redis 7 subcommand names.** Redis 7 reports `config|get`, `slowlog|len`, `latency|histogram`, `cluster|info` in commandstats; the rule matches
   bare names only (`config`, `slowlog`, `latency`, `cluster`), which is what Dragonfly uses. Harmless in these runs (those calls took 1 to 148 us) but wrong under saturation.
7. **The load plan invents a write ratio for read-only traffic:** a GET-only load is described as "1 write per 10 reads" (the default used when there are no writes).
8. Previous item, still true: `scripts/it-sentinel.sh` makes Sentinel announce `host.docker.internal`, which does not resolve on the macOS host, so the Sentinel integration test fails there
   (the code path passes when the CLI runs inside a container on the same Docker network).

Not tested in this round: datasets above 3 GB, more than ~3,000 clients, Dragonfly cluster mode and Dragonfly replication, TLS at load, real ElastiCache/Memorystore/Azure/Redis Cloud
(only the AWS emulator), latency under network distance (everything was local), and any load generator on a separate machine (all numbers include the generator's CPU contention).
