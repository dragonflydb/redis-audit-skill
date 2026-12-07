# Checks

Severity reflects production impact when it happens. Evidence notes are real incidents or the clients' own documentation.
Every check lists its false-positive traps: read them before reporting.

## 1. Cache writes with no TTL, or a very long TTL  (high)
Pairs with: `TTL-COVERAGE`, `POLICY-MISMATCH`, `MEM-NEAR-MAX`.
- Look for SET/HSET/SADD/ZADD/RPUSH/INCR followed by no EXPIRE in the same function or pipeline; `set(k, v)` without
  `ex=`/`'EX'`/`{EX}`/`setex`; Jedis `set` instead of `setex`; go-redis `Set(ctx, k, v, 0)`.
- Framework defaults that mean "forever": Spring `RedisCacheConfiguration` TTL is None by default; Rails
  `Rails.cache.write` with no `expires_in`; Django cache `timeout=None`; Laravel `Cache::forever`/`rememberForever`.
- Very long TTLs: GitLab found over 60% of cache data had TTL over a day and a hard-coded 2-week default; lowering
  to 8 hours stopped recurring eviction latency.
  Pendo had an outage from two code paths writing keys with no expiry.
- Fix: set a TTL at write time (`SET k v EX 3600`), centralise it in a cache helper, add jitter (see check 7).
- False positives: sessions, rate limits, locks, queues (Sidekiq/BullMQ/Celery), feature flags and leaderboards are
  often meant to persist or get their TTL from a later EXPIRE. Only flag keys in a cache role (`cache:`
  namespaces, `@Cacheable`, `Rails.cache`). Check the whole function for a later EXPIRE.

## 2. Client created per request or in a loop  (high)
Pairs with: `CONN-CHURN`, `CONN-NEAR-MAX`. Real cases: PostHog PR 797 (Celery opened too many connections), redis-py-cluster PR 420 (pipeline connections never returned).
- `redis.Redis(...)`/`StrictRedis(...)` inside a view/handler; `new Redis()`/`createClient()` per request;
  `ConnectionMultiplexer.Connect` per call (it is meant to be a singleton); `new Jedis(host)` with no pool;
  borrowed `Jedis` with no try-with-resources/`close()`; no reconnect backoff in custom retry loops.
- Evidence: connection exhaustion from an error path that leaked connections
; new connections are
  expensive, especially with TLS, and storms come from reconnecting without backoff.
- Fix: one shared client or pool per process, created at startup.
- False positives: serverless functions create a client per cold start (expected; reuse it across invocations by
  declaring it outside the handler). Pub/sub and blocking (BLPOP) consumers each need a dedicated connection.

## 3. One round trip per item  (medium)
Pairs with: `THROUGHPUT`, `LAT-MEAN`. Redis latency docs: many round trips cost more than the commands; prefer MGET/MSET, then pipelining.
- A Redis call inside `for`/`map`/`forEach`/list comprehension with no `pipeline()`/`multi`/`MGET`/`HMGET`/
  `Promise.all`. Awaiting each call in turn serialises round trips, even in node-redis.
- Evidence: 100 lookups at 50 ms RTT took 5 s; pipelined about 50 ms.
- Fix: `MGET`/`HMGET` for same-type reads, a pipeline for mixed commands, `Promise.all` over independent calls.
- False positives: loops where each step depends on the previous result; node-redis auto-pipelines calls issued in the
  same tick (only awaiting each call one by one defeats it); Lettuce/StackExchange multiplex async calls that are
  not awaited individually. In cluster mode keep batched keys in one slot or use a client that splits by slot.

## 4. Missing timeouts and pool limits  (high)
Library defaults (verify the version you find; these are the ones that commonly bite):

| Library | Default that bites | Fix |
|---|---|---|
| redis-py < 8.0 | `socket_timeout=None` (blocks forever), unbounded pool; 8.0 changed to 5 s / 100 conns, and BLPOP over 5 s then times out | set `socket_timeout`, `socket_connect_timeout`, `max_connections`; a new `Redis()` makes its own pool |
| ioredis | no `commandTimeout`; `enableOfflineQueue` true (unbounded memory while disconnected); `maxRetriesPerRequest` 20; auto-pipelining off | set `commandTimeout`, bound or disable the offline queue; a TLS cluster behind a load balancer or proxy needs a `dnsLookup` override |
| node-redis | offline queue on, `commandsQueueMaxLength` unset, no command timeout | set `disableOfflineQueue` or a queue limit, add per-call timeouts |
| Jedis | pool `maxTotal` 8, `maxIdle` 8, `maxWait` -1 (waits forever) | size the pool for your concurrency, set `maxWait`, always `close()` |
| Lettuce / Spring Data Redis | command timeout 60 s; no cluster topology refresh unless enabled; JVM DNS caching | set `spring.data.redis.timeout`, enable adaptive topology refresh, set `networkaddress.cache.ttl` to 5-10 s |
| go-redis v9 | `ContextTimeoutEnabled` false (context deadlines ignored); `MaxActiveConns` 0 (unlimited) | enable it, set `MaxActiveConns`, `PoolTimeout`, read/write timeouts |
| StackExchange.Redis | one multiplexer is correct; per-call construction is the mistake; thread-pool starvation shows as timeouts | singleton, tune `ThreadPool.SetMinThreads` if "Busy > Min" appears |
| Rails RedisCacheStore | no default `expires_in`; read/write timeout 1 s | set `expires_in`, keep errors fail-open |
| Django / django-redis | `timeout=None` means forever | set `TIMEOUT`, `SOCKET_TIMEOUT` |
| Laravel | `Cache::flush()` runs FLUSHDB and ignores the prefix | never flush a shared DB; use tagged or prefixed deletes |
(Defaults come from each client's own documentation. Anything not confirmed in a
doc you opened should be reported as "check this version's default".)
- Evidence: Shopify showed a Redis timeout ties up workers and collapses throughput, which led to circuit breakers.
- False positives: long timeouts are correct for blocking commands (BLPOP, XREAD BLOCK) and batch jobs. Cache reads
  should fail open; source-of-truth writes should not.

## 4b. Command timeouts and failure handling  (high)
- A cache read with no fallback when Redis is slow or down (no catch, no circuit breaker, no stale-serve).
- Fix: short timeout, treat errors as a miss, circuit breaker (e.g. Semian pattern).

## 5. O(N) commands on hot paths  (high)
Pairs with: `LAT-COMMANDS`, `LAT-SLOWLOG`, and `cmdstat_keys` in the live data.
- `KEYS`/`.keys(` anywhere in app code; `SCAN` in request paths; `SMEMBERS`/`HGETALL`/`LRANGE k 0 -1`/`ZRANGE k 0 -1`
  on collections whose names imply unbounded growth (per user, per day, global); `SORT`; `FLUSHALL`/`FLUSHDB` in app code;
  `DEL` of a huge collection (use `UNLINK`).
- Spring `RedisCache.clear()` uses KEYS by default - set `BatchStrategies.scan`.
- Evidence: Redis docs call KEYS "a VERY common source of latency";
  GitLab saw SCAN MATCH bursts saturate a cache's CPU.
- Fix: key sets you maintain explicitly, SCAN with COUNT off the hot path, paging (`HSCAN`, `LRANGE` windows), `UNLINK`.
- False positives: HGETALL/SMEMBERS on small, bounded objects; admin scripts and migrations run offline.

## 6. Oversized values and unbounded collections  (high)
- `json.dumps(queryset)`/`pickle.dumps(big_object)` into one key; appends to a list/set/stream with no `LTRIM`/`MAXLEN`/size cap;
  rewriting an entire JSON blob to change one field.
- Evidence: very large composite items make slot migration and failover slow (check your deployment's documented limits).
- Fix: hashes with field updates, cap collections, compress or split values, store blobs elsewhere.
- False positives: large values read rarely are fine; check how often they are read before reporting.

## 7. Cache stampede and synchronised expiry  (high)
Pairs with: `EXPIRE-BACKLOG` (the live sign of many keys expiring together).
- get -> miss -> compute -> set with no lock, single-flight or early recompute on an expensive computation;
  identical `ex=` on many keys written together (add jitter); `EXPIREAT` at round times such as midnight.
- Evidence: Discord's thundering herd after a Redis degradation;
  many keys expiring in the same second can block active expiry (Redis latency docs above).
- Fix: jitter (`ttl + random(0..10%)`), a lock or request coalescing, stale-while-revalidate.
- False positives: constant TTLs on low-traffic keys are harmless. Rails `race_condition_ttl` and Spring
  `@Cacheable(sync = true)` already mitigate this.

## 8. Eviction policy versus role  (high)
Pairs with: `POLICY-MISMATCH`, `CELERY-BROKER`, `MEM-EVICTING`.
- Queue libraries (Sidekiq, BullMQ, Celery, Resque) need `noeviction`; a cache needs an `allkeys-*` policy. Look for
  `maxmemory-policy` in compose/Helm/Terraform and for a single URL used by both.
- Evidence: Slack's job queue could neither enqueue nor dequeue after Redis hit maxmemory
; BullMQ documents noeviction as required
; Sidekiq warns at boot.
- Fix: separate instances for cache and queue, or set the policy for the more critical role.
- False positives: `noeviction` is correct for queues. `volatile-lru` is fine when every cache key has a TTL.

## 9. Cluster and failover mistakes  (medium-high)
- Multi-key commands (MGET, MSET, SUNION, RENAME, `MULTI`, EVAL with several KEYS) on keys with no shared `{hash tag}`,
  in code that targets cluster mode -> CROSSSLOT. One hash tag shared by most keys concentrates load on one shard.
- Hard-coded IPs; connecting to a node endpoint instead of the configuration/primary endpoint; Java without a short
  DNS TTL; Lettuce cluster without topology refresh; ioredis cluster on TLS without a `dnsLookup` override.
- Evidence: the Lettuce guide (link above); Discord's failover incident.
- False positives: non-cluster deployments; clients that split multi-key commands per slot (go-redis ClusterClient,
  Lettuce cluster mget).

## 10. Hot keys  (medium; weak from code)
- Constant or low-cardinality keys read on every request (`config`, `feature_flags`, `global:counter`, `ratelimit:global`);
  `INCR` on one global counter.
- Fix: local in-process cache with a short TTL, shard the counter, replicate the value.
- False positives: a key already served from an in-process cache. Code cannot prove a key is hot; say "candidate".

## 11. Lua  (medium)
- `redis.call('KEYS',...)`/SMEMBERS/HGETALL over large sets inside a script; unbounded loops; EVAL with script text built
  by string interpolation (script cache bloat) instead of KEYS/ARGV parameters.
- False positives: short atomic scripts (rate limiters, locks) are good practice.

## 12. Serialisation  (low-medium)
- Spring `RedisTemplate` with the JDK serializer; Python `pickle`; huge JSON for tiny updates.
- Evidence: DoorDash cut memory from 298 GB to 112 GB and CPU 65% with hashes and compact serialisation
. JSON is often an acceptable
  trade-off for debuggability: report as low.

## 13. Security basics  (medium)
- Credentials in source, `redis://` (no TLS) to a non-local host, no password/ACL in configs. Report file only, never
  print the secret.

## 14. Celery broker and result backend  (high)
Pairs with: `CELERY-BROKER`, `POLICY-MISMATCH`.
- `visibility_timeout` shorter than the longest task or ETA/countdown (the task runs twice: kombu issue 337); Celery's default is one hour.
- Broker and result backend in one Redis database with the cache, so eviction can remove broker keys (Celery docs warn of `InconsistencyError`);
  `ignore_result` not set on tasks nobody reads; no `broker_pool_limit` (connection growth).
- Fix: `noeviction` on a separate instance for the broker, a result expiry (`result_expires`), set the pool limit.
- False positives: a broker-only instance with `noeviction` is correct.

## 15. Sidekiq jobs and locks  (high)
Pairs with: `SIDEKIQ-QUEUES`, `POLICY-MISMATCH`, `CONN-NEAR-MAX`, `LAT-COMMANDS`.
- Concurrency against pool size: a Redis pool the app creates for use inside jobs (`ConnectionPool`, a global client) smaller than Sidekiq's
  `concurrency` makes threads wait and raise `ConnectionPool::TimeoutError`. Total connections are roughly processes times (concurrency plus a few);
  compare with `maxclients`.
- Unique-job and lock keys with no TTL: `SET key NX` without `EX`/`PX`, or a uniqueness setting with no expiry. A crashed job leaves the lock
  forever and the job never runs again. Look for unique-job options and hand-written locks in job code.
- `KEYS` or `SCAN` inside a job: every thread runs it, so one slow call becomes `concurrency` slow calls. Keep a set of the keys instead.
- Fix: size job pools to `concurrency`, give every lock a TTL longer than the job, replace key scans with a tracked set.
- False positives: a pool shared only by the web process; a lock released in an `ensure` block that also has a TTL.

## 16. Pub/sub and large replies  (medium)
Pairs with: `BUF-OMEM`.
- Subscribers that do slow work inside the message handler; huge `MGET`/`LRANGE` replies; very large pipelines. Slow readers make the server hold
  their output buffer in memory and can get the client disconnected.
- Fix: hand messages to a queue, page large reads, cap pipeline size.

## 17. Persistence and fork-sensitive settings in config files  (medium)
Pairs with: `PERSIST-CFG`, `FORK-HEADROOM`, `LAT-FORK`, `MAXMEM-UNSET`.
- In compose/Helm/Terraform/redis.conf: `appendfsync always`, `appendonly yes` on a pure cache, no `maxmemory`, `save` rules on a very large
  dataset, memory limit of the container equal to `maxmemory` (no room for copy-on-write during a save).
- Fix: `everysec` unless losing a second of writes is unacceptable; set `maxmemory` below the container limit with headroom.

## 18. Dragonfly blockers in code  (only when the live check recommends a Dragonfly test)
Pairs with: `DF-FIT`. Do not run this check, or mention its results, unless `DF-FIT` is firing.
- `FCALL`/`FUNCTION` (Redis Functions), `EVAL` that touches keys it was not given in `KEYS`, `OBJECT FREQ`, `MIGRATE`, `SWAPDB`, module calls (`FT.*`,
  `TS.*`, graph, t-digest). See `DRAGONFLY-COMPAT` for each.
