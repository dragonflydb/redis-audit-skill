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
