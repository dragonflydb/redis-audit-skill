# Redis health report

<!-- kv-audit:begin header -->
**Instance:** Redis 7.4.12, 6 primaries (shards), provider: self hosted or unknown  
**Sample:** 30 seconds  
**Workload:** cache  
**Captured:** 2026-11-12 19:00 UTC
<!-- kv-audit:end header -->

<!-- kv-audit:begin numbers -->
| Measure | Value |
|---|---|
| Traffic | 2,001,836 commands per second |
| Memory | 5,400 MB used across the cluster; the fullest node is node-2, at 100% of its limit |
| Keys deleted to make room | 2,001,933 per second |
| Busiest Redis thread | 86% of one core (on node-3) |
| Connected clients | 56 across 6 nodes |
<!-- kv-audit:end numbers -->

## Summary

Every shard is full, and Redis is deleting about 335,000 keys a second on each one to make room. The keys never expire, so the cache can never stop growing, and the code that writes them (C2) is the cause. The busiest Redis thread is also at about 86%, but memory is what runs out first.

## Scorecard

<!-- kv-audit:begin scorecard -->
| Area | Score (out of 100) | Severity | What we found |
|---|---|---|---|
| **Memory and evictions** | **35** | **Medium** | memory is close to its limit; keys are being deleted to make room; keys never expire; deletes keys with little care |
| **CPU and throughput** | **80** | **Medium** | the main thread is busy |
| **Latency** | **80** | **Medium** | some commands ran very slowly |
| Connections | 100 | None | nothing wrong found |
| Replication and shards | 100 | None | nothing wrong found |
| Settings | 100 | None | nothing wrong found |
| **Headroom as traffic grows** | **60** | **High** | little room to grow |
| **Code review** | **40** | **High** | 3 problems in the code |

**Overall: 74 out of 100** (scored on 8 of 8 areas; worst severity: High)

**Checks:** 29 ran: 7 found a problem, 19 were fine, 3 could not be measured here. Every one is listed below.

How the score works: every area starts at 100. It loses 40 points for each High problem, 20 for each Medium and 5 for each Low. The code review loses 30, 15 and 5. If the same problem shows up on several nodes it counts once. An area we could not measure shows n/a and is left out of the overall score. The weights are our own choice, not an industry standard. Bold rows are Medium or High.
<!-- kv-audit:end scorecard -->

## What we checked

<!-- kv-audit:begin area-memory -->
### **Memory and evictions**: 35 out of 100 (Medium)

12 checks ran: 4 found a problem, 6 were fine, 2 could not be measured here.

| What we checked | Result | Rule |
|---|---|---|
| **Is memory close to its limit?** | **Medium: memory is at 100% of its memory limit** | MEM-NEAR-MAX |
| **Is Redis deleting keys to make room?** | **Medium: 336,023 keys a second deleted during the sample** | MEM-EVICTING |
| Are writes being refused because memory is full? | Fine: no out-of-memory errors or rejected calls during the sample (all 6 nodes) | MEM-OOM-WRITES |
| Does the memory-full setting fit how Redis is used? | Fine: allkeys-lru fits a cache workload (all 6 nodes) | POLICY-MISMATCH |
| **Do keys expire?** | **Medium: 100% of 9,604,004 keys have no expiry time** | TTL-COVERAGE |
| Are reads finding what they ask for? | Could not be measured here: no reads that found or missed a key during the sample window | CACHE-HIT-RATE |
| Is memory wasted on fragmentation? | Fine: fragmentation is within normal range (all 6 nodes) | MEM-FRAG |
| Is the server swapping memory to disk? | Fine: the memory the system gave Redis is not below used memory (all 6 nodes) | MEM-SWAP |
| Is there a memory limit? | Fine: a memory limit is set (all 6 nodes) | MAXMEM-UNSET |
| How carefully does Redis choose which keys to delete? | Low: Redis looks at only 5 random keys when it chooses which one to delete | EVICT-SAMPLES |
| Are connection buffers using a lot of memory? | Fine: client buffers are small (all 6 nodes) | BUF-OMEM |
| Is the instance bigger than it needs to be? | Could not be measured here: uptime is 0 days; peaks since restart do not cover a full business cycle (need 14+, or use cloud mode for 14 days of metrics) | OVERSIZED |

What we found:

- **Is memory close to its limit?** (Medium) Redis is using almost all the memory it is allowed. When it runs out, it starts deleting keys or refusing writes. What we saw: memory is at 100% of its memory limit (on 6 nodes). How sure we are: measured during this sample.
- **Is Redis deleting keys to make room?** (Medium) Redis is throwing keys away to free memory. That is normal for a cache, but it means the data no longer fits. What we saw: 336,023 keys a second deleted during the sample (on 6 nodes). How sure we are: measured during this sample.
- **Do keys expire?** (Medium) Most keys never expire, so a cache keeps growing until it reaches its limit. What we saw: 100% of 9,604,004 keys have no expiry time (on 6 nodes). How sure we are: true of this moment, but may not be typical. Redis restarted recently, so run this again later before acting on it.
- How carefully does Redis choose which keys to delete? (Low) When it deletes keys, Redis looks at only a few at random, so it may delete useful ones. Looking at more is more accurate but uses a little more CPU. What we saw: Redis looks at only 5 random keys when it chooses which one to delete (on 6 nodes). How sure we are: measured during this sample.
<!-- kv-audit:end area-memory -->

Every shard is full and each new write pushes another key out. Because nothing ever expires, the only way keys leave is by being deleted to make room.

<!-- kv-audit:begin area-cpu -->
### **CPU and throughput**: 80 out of 100 (Medium)

2 checks ran: 1 found a problem, 1 was fine.

| What we checked | Result | Rule |
|---|---|---|
| **Is the main Redis thread busy?** | **Medium: main thread at 86% of a core** | CPU-MAIN |
| How much traffic is Redis handling? | Fine: 336,004 commands a second in the sample (0 reads and 336,003 writes per second) (all 6 nodes) | THROUGHPUT |

What we found:

- **Is the main Redis thread busy?** (Medium) Redis runs commands on one thread, and it is close to full. When it is full, every request waits. What we saw: main thread at 86% of a core (on 6 nodes). How sure we are: measured during this sample.
<!-- kv-audit:end area-cpu -->

The main Redis thread is busy, but it is not the first thing to run out. More CPU would not fix the full memory.

<!-- kv-audit:begin area-latency -->
### **Latency**: 80 out of 100 (Medium)

6 checks ran: 1 found a problem, 5 were fine.

| What we checked | Result | Rule |
|---|---|---|
| Are slow commands being used? | Fine: no commands that slow down as data grows; no latency objective given (--slo-ms) so the slowest 1% of commands was not judged (all 6 nodes) | LAT-COMMANDS |
| How long does each command take? | Fine: commands took 0.5 us on average inside the server (most time: SET 100%) (all 6 nodes) | LAT-MEAN |
| **Did any command run unusually slowly?** | **Medium: 1 command from the workload crossed the 10 ms slow-command limit during the sample** | LAT-SLOWLOG |
| Does saving to disk pause Redis? | Fine: fork time is within the healthy range (all 6 nodes) | LAT-FORK |
| Can Redis keep up with expiring keys? | Fine: active expiry is keeping up (all 6 nodes) | EXPIRE-BACKLOG |
| Are scripts causing problems? | Fine: script cache and blocking look fine (all 6 nodes) | LUA-RISK |

What we found:

- **Did any command run unusually slowly?** (Medium) At least one command took longer than the slow-command threshold during the sample. What we saw: 1 command from the workload crossed the 10 ms slow-command limit during the sample (on 2 nodes). How sure we are: measured during this sample.
<!-- kv-audit:end area-latency -->

A few commands ran slower than 10 milliseconds during the sample. The KEYS call in the admin page (C3) is the one to remove.

<!-- kv-audit:begin area-connections -->
### Connections: 100 out of 100 (None)

2 checks ran: 0 found a problem, 2 were fine.

| What we checked | Result | Rule |
|---|---|---|
| Are connections close to the limit? | Fine: 7 of 10,000 connections used (all 6 nodes) | CONN-NEAR-MAX |
| Do clients keep opening new connections? | Fine: connection turnover looks normal (all 6 nodes) | CONN-CHURN |
<!-- kv-audit:end area-connections -->

<!-- kv-audit:begin area-replication -->
### Replication and shards: 100 out of 100 (None)

3 checks ran: 0 found a problem, 3 were fine.

| What we checked | Result | Rule |
|---|---|---|
| Are replicas keeping up? | Fine: no replicas attached (all 6 nodes) | REPL-LAG |
| Is the load spread evenly across shards? | Fine: load is spread evenly across shards | CLUSTER-SKEW |
| Are commands failing because keys sit on different shards? | Fine: no routing errors during the sample (all 6 nodes) | CROSSSLOT |
<!-- kv-audit:end area-replication -->

<!-- kv-audit:begin area-settings -->
### Settings: 100 out of 100 (None)

3 checks ran: 0 found a problem, 2 were fine, 1 could not be measured here.

| What we checked | Result | Rule |
|---|---|---|
| Are the save-to-disk settings safe for speed? | Fine: persistence settings are not a latency risk (all 6 nodes) | PERSIST-CFG |
| Is there room for a background save? | Fine: there is enough memory for a background save (all 6 nodes) | FORK-HEADROOM |
| Is a job queue sharing an instance that can delete keys? | Could not be measured here: queue sizes were not read (offline file, or the user cannot run LLEN, ZCARD and HLEN) | CELERY-BROKER |
<!-- kv-audit:end area-settings -->

<!-- kv-audit:begin area-headroom -->
### **Headroom as traffic grows**: 60 out of 100 (High)

1 check ran: 1 found a problem, 0 were fine.

| What we checked | Result | Rule |
|---|---|---|
| **What runs out first if traffic grows?** | **High: memory breaks first: memory is already at its limit and deleting keys** | HEADROOM |

What we found:

- **What runs out first if traffic grows?** (High) One resource is already close to its limit, so growth will hit it first. What we saw: memory breaks first: memory is already at its limit and deleting keys. How sure we are: true of this moment, but may not be typical.
<!-- kv-audit:end area-headroom -->

Memory runs out first, so more traffic is not the first problem. The data is already too big for the space.

## The code

<!-- kv-audit:begin code -->
| # | Severity | Problem | Where | How to fix it | Related check |
|---|---|---|---|---|---|
| **C1** | **High** | A new Redis client is created on every request and never closed | `app/src/redis.js:3-7` | Create one shared client at startup and reuse it | Are connections close to the limit? (CONN-NEAR-MAX) |
| **C2** | **Medium** | Cache writes have no TTL | `app/src/server.js:32` | Set EX with jitter on every cache write | Do keys expire? (TTL-COVERAGE) |
| **C3** | **Medium** | KEYS used in the admin route | `app/src/server.js:61` | Use SCAN off the request path, or keep a counter | Are slow commands being used? (LAT-COMMANDS) |
<!-- kv-audit:end code -->

## What to do next

1. Give every cache key an expiry time, with a little randomness added (the "Do keys expire?" check, and C2).
2. Create one shared Redis client when the app starts, and reuse it (C1).
3. Replace the KEYS call in the admin page with SCAN, outside the request path (C3).
4. Run the audit again and compare the memory rows.

<!-- kv-audit:manifest {"header":"b1fa340512bc3e8f","numbers":"6c026582008b6e88","scorecard":"0415b015aaa1d427","area-memory":"fed3eebf18f83f0b","area-cpu":"8b1e73e772aeaff1","area-latency":"a73e6383c505f1fb","area-connections":"ccb4ba62317aade7","area-replication":"c0e8d4c0dbce292a","area-settings":"ee2c59c5501118be","area-headroom":"9b5885619eb3eadf","code":"d6e4d082ca5ad6e9"} -->
