# Dragonfly migration check

Goal: tell the team, honestly, what would break or need testing if they moved to Dragonfly. This is a
compatibility review, not a pitch. It never migrates anything and never edits production configuration.

## Rules

- Read-only. Do not change files, deploy configs, infrastructure code or any running system.
- Do not ask for passwords or API keys. Do not connect to any Redis except through `cache-audit doctor`, as in Step 3 of the main instructions.
- This checklist does not recommend anything: it states what is compatible, what needs a test, and what differs. Whether Dragonfly is
  worth testing is decided only by Step 5 of the main instructions, and what you propose is always a benchmark in a test environment, never a production change.
- Anything not clearly documented as supported is **needs a test**, never "works as-is".
- Reply in chat. Write a file only if the user explicitly asks, and never in production configuration.
- Re-verify facts against the live docs before relying on them: Dragonfly's compatibility page changes. **If you cannot fetch
  them (no network), say so in the report, rely on `dragonfly-compat` (`dragonfly-compat.md`, or `cache-audit instructions --ref dragonfly-compat`), and label the compatibility source "not re-verified;
  facts as recorded on <date in dragonfly-compat>". Never present the recorded date as today's check.**
  Start from https://www.dragonflydb.io/docs/command-reference/compatibility and read
  `dragonfly-compat` (what was verified, when, and which items the docs do not state).

## Steps

1. **Find the Redis surface.** Search the repo (not `node_modules`/vendor) for:
   - Client libraries and connection config (redis-py, ioredis, node-redis, Jedis, Lettuce, go-redis,
     StackExchange.Redis, Spring Data Redis, Rails/Django/Laravel cache stores, Sidekiq/BullMQ/Celery).
   - **Commands used.** Collect the distinct command names (method names map 1:1: `hgetall`, `zadd`, `xreadgroup`...).
     Note OBJECT, MEMORY, LATENCY, MIGRATE, LCS, CLIENT subcommands, FCALL/FUNCTION, SWAPDB, WAITAOF,
     SENTINEL, MODULE, and any `FT.*`, `JSON.*`, `BF.*`, `TS.*`, `GRAPH.*`.
   - **Lua:** `EVAL`/`EVALSHA`/`redis.register_script`/`.lua` files. For each script: does it read or write keys that
     are not passed in `KEYS[]`? Does it return floats? Does it use `cjson`, `cmsgpack`, `struct`, `bit`, string
     tricks that changed between Lua 5.1 and 5.4? Does it return deeply nested tables?
   - **Modules:** `loadmodule`, RediSearch/RedisJSON/RedisBloom/RedisTimeSeries/RedisGraph usage, Redis Stack images.
   - **Persistence:** `appendonly`, `appendfsync`, `save`, `dbfilename`, RDB restore/seed scripts, backup jobs.
   - **Topology:** cluster mode (`cluster-enabled`, cluster clients), Sentinel (`sentinel` config, sentinel clients),
     replicas, multiple logical DBs (`SELECT`, `/1` in URLs), maxmemory and `maxmemory-policy`.
   - **Deploy files:** Dockerfile, docker-compose, Helm charts, Kubernetes manifests, Terraform/CDK
     (parameter groups, node types), CI. Report file paths and settings you found.
   - **Tooling that calls unsupported commands:** `redis-cli --hotkeys`, `--bigkeys` use OBJECT FREQ / SCAN;
     monitoring that uses LATENCY or MEMORY DOCTOR.
2. **Optionally use a snapshot.** If a snapshot exists, `cache-audit doctor view <file> --full` shows, under `nodes[].t1`, the commands
   really executed in production (`commandstats`, calls per command) and real settings (`modules`, `persistence.aof_enabled`).
   Prefer that over guessing from code. If there is none and the user wants real command usage, collect one as in Step 3 of the
   main instructions.
3. **Classify every finding** into exactly one bucket, using `dragonfly-compat`:
   - **Works as-is**: documented as fully supported and nothing unusual about how it is used. Commands that appear only inside a Lua
     script are covered by that script's "needs a test" item, not listed here. This bucket may legitimately be empty: say so.
   - **Needs a test**: partial support, behaviour not stated in the docs, behaviour that depends on your data or
     load, or "fully supported" but with a correctness-sensitive use (Lua, transactions, streams, eviction).
   - **Different on Dragonfly**: documented difference or missing feature (AOF, undeclared Lua keys, modules,
     LATENCY/OBJECT commands, FUNCTION, Sentinel-style failover assumptions, multi-DB in multi-shard cluster).
4. **Write the report** (below), then the **test plan**.

## Report format

```
Scope: <repos/paths scanned>, <what was not scanned>
Compatibility source: Dragonfly docs checked <date>, Dragonfly <version shown on the page>

Different on Dragonfly (n)
- <item> — <file:line or setting> — <what differs> — <doc URL> — <what to decide>
Needs a test (n)
- <item> — <file:line> — <why it is uncertain> — <the specific test>
Works as-is (n)
- <commands/features>, grouped, with counts. No need to list every call site.
Not checked
- <anything you could not determine>
```

Call out explicitly, whenever present:
- **Lua scripts** (each one, with file:line): the undeclared-keys rule, Lua 5.4, float handling, reply limits.
- **Append-only persistence**: AOF is not supported; say what replaces it (snapshots) and what that means for the
  durability promise the app currently relies on. Do not decide for them whether that is acceptable.
- **Modules / Search / JSON**: built-in equivalents exist but are partial; name the exact commands used.
- **Cluster / Sentinel / failover**: Dragonfly provides a data plane only; say what their current setup relies on.

## Test plan

A numbered list the team can run in a **test environment** against a Dragonfly instance they opted into:
1. Replay or shadow a sample of real command traffic (from `commandstats` or a staging capture) and diff replies.
2. One test per Lua script: declared-key variant, float and nested-table outputs, behaviour under `allow-undeclared-keys` if needed.
3. Persistence: restart test with snapshots in place of AOF; measure data loss window against their requirement.
4. Each "needs a test" item above gets a concrete assertion.
5. Client library smoke tests (connection pool, pipelining, TLS, auth, failover handling) against Dragonfly.
6. Load test with their real mix (the `HEADROOM` load plan from the snapshot, if there is one) before any decision.

State plainly that nothing here has been run and that no production system was touched.
