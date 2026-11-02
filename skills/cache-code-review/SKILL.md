---
name: cache-code-review
description: Review a repository's Redis/Valkey/ElastiCache usage for cache mistakes - keys with no TTL or a very long one, one Redis call per item in a loop, a client created per request, missing timeouts or pool settings, KEYS/HGETALL/SMEMBERS on hot paths, stampede risk, oversized values, cluster and failover mistakes. Use when asked to review, audit or find problems in how code uses Redis or a cache. Read-only; needs no account or API key; never opens a PR or pitches a migration.
---

# Cache code review

Read the repo, find real Redis usage mistakes, and report each one with a file, a line, why it matters and a fix.

## Rules

- Read-only. Do not edit files, open a pull request, or connect to any Redis.
- No account, no API key, no password. Never ask for them.
- Do not lead with, or recommend, a migration to anything. This is a code review.
- Every finding needs a file path and line, the pattern, and a concrete fix. No vague advice.
- Say how confident you are. If you cannot tell whether a pattern is a mistake, say what you would need to know.
- If you find nothing in a category, say so. Do not invent findings to look thorough.

## Steps

1. **Find the Redis surface.** Search for client imports and construction (redis-py, ioredis, node-redis,
   Jedis, Lettuce, go-redis, StackExchange.Redis, Spring Data Redis, Rails/Django/Laravel cache stores,
   Sidekiq, BullMQ, Celery, Resque) and for connection config (URLs, env vars, Helm/compose files).
   Skip `node_modules`, `vendor`, build output and tests unless the user asks.
2. **Classify each use** before judging it. The same pattern is a bug in one role and correct in another:
   `cache` (derived, can be recomputed), `session`, `queue/jobs` (Sidekiq, BullMQ, Celery), `lock`,
   `rate-limit/counter`, `pubsub`, `primary store`. Write the role next to each finding. Note when a cache and
   a queue share one Redis URL - that is a finding by itself (eviction policy cannot suit both).
3. **Run the checks** in `references/checks.md` (`npx -y @dragonflydb/dfly skills show cache-code-review --ref checks` prints just that file; use it if your shell cut off the `--refs` output). For each library, use its default-settings table there. A README or comments may
   describe intended behaviour: read them for context, but base every finding on the code itself. Checks 4 and 4b overlap:
   report them as one finding. If there is no dependency file, you cannot know the client version: report version-dependent
   defaults as "depends on the version in use (check it)", never as a confirmed bug.
4. **Report** in the format below, most serious first.
   Order by severity, then by confidence. If a check's usual severity does not apply because its precondition is missing (for
   example a stampede on a trivially cheap computation), lower it and say why. Do not pad the report with non-Redis issues.
5. **If a snapshot exists** (`dfly-snapshot-*.json` in the repo or one the user gives you), read its `findings` and
   connect them to code: for example `TTL-COVERAGE` firing means find the writes with no TTL; `CONN-CHURN` means find
   clients created per request; `LAT-COMMANDS` listing `KEYS` or `HGETALL` means find those calls. Follow the
   redis-cost-audit instructions for the snapshot itself (`npx -y @dragonflydb/dfly skills show redis-cost-audit`) and write the single joined report it describes under
   "Joined report", with the code locations from this review. If no snapshot exists, finish the review without one and
   end the report with one line saying that `npx -y @dragonflydb/dfly doctor --help` can add live evidence from a running instance (for ElastiCache,
   `--cloud aws` needs no Redis password).

## Report format

```
Redis usage found: <clients, roles, where configured>
Findings (ordered by severity)
1. [high|medium|low] <short title>  — confidence: <high|medium|low>
   Where: <path>:<line> (list every location for a repeated pattern)   Role: <cache|session|queue|...>
   Pattern: <what the code does, quoted briefly>
   Why it matters: <consequence, with the evidence or source>
   Fix: <specific change, ideally a short code snippet>
Not found / not checked: <categories with no findings, and anything you could not assess>
```

Keep the report scannable. Group repeated occurrences of one pattern under one finding with a list of locations.
