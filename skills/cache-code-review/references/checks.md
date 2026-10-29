# Checks

Severity reflects production impact when it happens. Evidence links are real incidents or vendor guidance.
Every check lists its false-positive traps: read them before reporting.

## 1. Cache writes with no TTL, or a very long TTL  (high)
- Look for SET/HSET/SADD/ZADD/RPUSH/INCR followed by no EXPIRE in the same function or pipeline; `set(k, v)` without
  `ex=`/`'EX'`/`{EX}`/`setex`; Jedis `set` instead of `setex`; go-redis `Set(ctx, k, v, 0)`.
- Framework defaults that mean "forever": Spring `RedisCacheConfiguration` TTL is None by default; Rails
  `Rails.cache.write` with no `expires_in`; Django cache `timeout=None`; Laravel `Cache::forever`/`rememberForever`.
- Very long TTLs: GitLab found over 60% of cache data had TTL over a day and a hard-coded 2-week default; lowering
  to 8 hours stopped recurring eviction latency (https://gitlab.com/gitlab-com/gl-infra/scalability/-/issues/1854).
  Pendo had an outage from two code paths writing keys with no expiry (https://status.pendo.io/incidents/g8nfbs1vdn69).
- Fix: set a TTL at write time (`SET k v EX 3600`), centralise it in a cache helper, add jitter (see check 7).
- False positives: sessions, rate limits, locks, queues (Sidekiq/BullMQ/Celery), feature flags and leaderboards are
  often meant to persist or get their TTL from a later EXPIRE. Only flag keys in a cache role (`cache:`
  namespaces, `@Cacheable`, `Rails.cache`). Check the whole function for a later EXPIRE.

## 2. Client created per request or in a loop  (high)
- `redis.Redis(...)`/`StrictRedis(...)` inside a view/handler; `new Redis()`/`createClient()` per request;
  `ConnectionMultiplexer.Connect` per call (it is meant to be a singleton); `new Jedis(host)` with no pool;
  borrowed `Jedis` with no try-with-resources/`close()`; no reconnect backoff in custom retry loops.
- Evidence: connection exhaustion from an error path that leaked connections
  (https://transloadit.com/blog/2025/09/us-east-redis-connection-exhaustion-post-mortem/); AWS: new connections are
  expensive, especially with TLS, and storms come from reconnecting without backoff
  (https://aws.amazon.com/blogs/database/best-practices-redis-clients-and-amazon-elasticache-for-redis/).
- Fix: one shared client or pool per process, created at startup.
- False positives: serverless functions create a client per cold start (expected; reuse it across invocations by
  declaring it outside the handler). Pub/sub and blocking (BLPOP) consumers each need a dedicated connection.

## 3. One round trip per item  (medium)
- A Redis call inside `for`/`map`/`forEach`/list comprehension with no `pipeline()`/`multi`/`MGET`/`HMGET`/
  `Promise.all`. Awaiting each call in turn serialises round trips, even in node-redis.
- Evidence: 100 lookups at 50 ms RTT took 5 s; pipelined about 50 ms (https://abnormal.ai/blog/abnormal-adventures-scaling-out-redis).
- Fix: `MGET`/`HMGET` for same-type reads, a pipeline for mixed commands, `Promise.all` over independent calls.
- False positives: loops where each step depends on the previous result; node-redis auto-pipelines calls issued in the
  same tick (only awaiting each call one by one defeats it); Lettuce/StackExchange multiplex async calls that are
  not awaited individually. In cluster mode keep batched keys in one slot or use a client that splits by slot.

## 4. Missing timeouts and pool limits  (high)
Library defaults (verify the version you find; these are the ones that commonly bite):

| Library | Default that bites | Fix |
|---|---|---|
| redis-py < 8.0 | `socket_timeout=None` (blocks forever), unbounded pool; 8.0 changed to 5 s / 100 conns, and BLPOP over 5 s then times out | set `socket_timeout`, `socket_connect_timeout`, `max_connections`; a new `Redis()` makes its own pool |
| ioredis | no `commandTimeout`; `enableOfflineQueue` true (unbounded memory while disconnected); `maxRetriesPerRequest` 20; auto-pipelining off | set `commandTimeout`, bound or disable the offline queue; TLS ElastiCache cluster needs a `dnsLookup` override |
| node-redis | offline queue on, `commandsQueueMaxLength` unset, no command timeout | set `disableOfflineQueue` or a queue limit, add per-call timeouts |
| Jedis | pool `maxTotal` 8, `maxIdle` 8, `maxWait` -1 (waits forever) | size the pool for your concurrency, set `maxWait`, always `close()` |
| Lettuce / Spring Data Redis | command timeout 60 s; no cluster topology refresh unless enabled; JVM DNS caching | set `spring.data.redis.timeout`, enable adaptive topology refresh, set `networkaddress.cache.ttl` to 5-10 s |
| go-redis v9 | `ContextTimeoutEnabled` false (context deadlines ignored); `MaxActiveConns` 0 (unlimited) | enable it, set `MaxActiveConns`, `PoolTimeout`, read/write timeouts |
| StackExchange.Redis | one multiplexer is correct; per-call construction is the mistake; thread-pool starvation shows as timeouts | singleton, tune `ThreadPool.SetMinThreads` if "Busy > Min" appears |
| Rails RedisCacheStore | no default `expires_in`; read/write timeout 1 s | set `expires_in`, keep errors fail-open |
| Django / django-redis | `timeout=None` means forever | set `TIMEOUT`, `SOCKET_TIMEOUT` |
| Laravel | `Cache::flush()` runs FLUSHDB and ignores the prefix | never flush a shared DB; use tagged or prefixed deletes |
(Docs: https://redis.readthedocs.io/en/stable/connections.html, https://github.com/redis/ioredis,
https://docs.spring.io/spring-data/redis/reference/redis/redis-cache.html, https://github.com/redis/go-redis,
https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/BestPractices.Clients-lettuce.html. Anything not confirmed in a
doc you opened should be reported as "check this version's default".)
- Evidence: Shopify showed a Redis timeout ties up workers and collapses throughput, which led to circuit breakers
  (https://shopify.engineering/circuit-breaker-misconfigured).
- False positives: long timeouts are correct for blocking commands (BLPOP, XREAD BLOCK) and batch jobs. Cache reads
  should fail open; source-of-truth writes should not.

## 4b. Command timeouts and failure handling  (high)
- A cache read with no fallback when Redis is slow or down (no catch, no circuit breaker, no stale-serve).
- Fix: short timeout, treat errors as a miss, circuit breaker (e.g. Semian pattern).

## 5. O(N) commands on hot paths  (high)
- `KEYS`/`.keys(` anywhere in app code; `SCAN` in request paths; `SMEMBERS`/`HGETALL`/`LRANGE k 0 -1`/`ZRANGE k 0 -1`
  on collections whose names imply unbounded growth (per user, per day, global); `SORT`; `FLUSHALL`/`FLUSHDB` in app code;
  `DEL` of a huge collection (use `UNLINK`).
- Spring `RedisCache.clear()` uses KEYS by default - set `BatchStrategies.scan` (https://docs.spring.io/spring-data/redis/reference/redis/redis-cache.html).
- Evidence: Redis docs call KEYS "a VERY common source of latency" (https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/);
  GitLab saw SCAN MATCH bursts saturate a cache's CPU (https://gitlab.com/gitlab-com/gl-infra/production/issues/1617).
- Fix: key sets you maintain explicitly, SCAN with COUNT off the hot path, paging (`HSCAN`, `LRANGE` windows), `UNLINK`.
- False positives: HGETALL/SMEMBERS on small, bounded objects; admin scripts and migrations run offline.

## 6. Oversized values and unbounded collections  (high)
- `json.dumps(queryset)`/`pickle.dumps(big_object)` into one key; appends to a list/set/stream with no `LTRIM`/`MAXLEN`/size cap;
  rewriting an entire JSON blob to change one field.
- Evidence: AWS recommends against large composite items and slot migration skips slots with items over 256 MB
  (https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/BestPractices.Clients.Redis.LargeItems.html).
- Fix: hashes with field updates, cap collections, compress or split values, store blobs elsewhere.
- False positives: large values read rarely are fine; check how often they are read before reporting.

## 7. Cache stampede and synchronised expiry  (high)
- get -> miss -> compute -> set with no lock, single-flight or early recompute on an expensive computation;
  identical `ex=` on many keys written together (add jitter); `EXPIREAT` at round times such as midnight.
- Evidence: Discord's thundering herd after a Redis degradation (https://discordstatus.com/incidents/j13tlh8g4hkq);
  many keys expiring in the same second can block active expiry (Redis latency docs above).
- Fix: jitter (`ttl + random(0..10%)`), a lock or request coalescing, stale-while-revalidate.
- False positives: constant TTLs on low-traffic keys are harmless. Rails `race_condition_ttl` and Spring
  `@Cacheable(sync = true)` already mitigate this.

## 8. Eviction policy versus role  (high)
- Queue libraries (Sidekiq, BullMQ, Celery, Resque) need `noeviction`; a cache needs an `allkeys-*` policy. Look for
  `maxmemory-policy` in compose/Helm/Terraform and for a single URL used by both.
- Evidence: Slack's job queue could neither enqueue nor dequeue after Redis hit maxmemory
  (https://slack.engineering/scaling-slacks-job-queue/); BullMQ documents noeviction as required
  (https://docs.bullmq.io/guide/going-to-production); Sidekiq warns at boot.
- Fix: separate instances for cache and queue, or set the policy for the more critical role.
- False positives: `noeviction` is correct for queues. `volatile-lru` is fine when every cache key has a TTL.

## 9. Cluster and failover mistakes  (medium-high)
- Multi-key commands (MGET, MSET, SUNION, RENAME, `MULTI`, EVAL with several KEYS) on keys with no shared `{hash tag}`,
  in code that targets cluster mode -> CROSSSLOT. One hash tag shared by most keys concentrates load on one shard.
- Hard-coded IPs; connecting to a node endpoint instead of the configuration/primary endpoint; Java without a short
  DNS TTL; Lettuce cluster without topology refresh; ioredis cluster on TLS without a `dnsLookup` override.
- Evidence: AWS best practices and Lettuce guide (links above); Discord's failover incident
  (https://discordstatus.com/incidents/qk9cdgnqnhcn).
- False positives: non-cluster deployments; clients that split multi-key commands per slot (go-redis ClusterClient,
  Lettuce cluster mget).

## 10. Hot keys  (medium; weak from code)
- Constant or low-cardinality keys read on every request (`config`, `feature_flags`, `global:counter`, `ratelimit:global`);
  `INCR` on one global counter.
- Fix: local in-process cache with a short TTL, shard the counter, replicate the value.
- False positives: a key already served from an in-process cache. Code cannot prove a key is hot; say "candidate".

## 11. Lua  (medium)
- `redis.call('KEYS', ...)`/SMEMBERS/HGETALL over large sets inside a script; unbounded loops; EVAL with script text built
  by string interpolation (script cache bloat) instead of KEYS/ARGV parameters.
- False positives: short atomic scripts (rate limiters, locks) are good practice.

## 12. Serialisation  (low-medium)
- Spring `RedisTemplate` with the JDK serializer; Python `pickle`; huge JSON for tiny updates.
- Evidence: DoorDash cut memory from 298 GB to 112 GB and CPU 65% with hashes and compact serialisation
  (https://careersatdoordash.com/blog/building-a-gigascale-ml-feature-store-with-redis/). JSON is often an acceptable
  trade-off for debuggability: report as low.

## 13. Security basics  (medium)
- Credentials in source, `redis://` (no TLS) to a non-local host, no password/ACL in configs. Report file only, never
  print the secret.
