---
name: redis-cost-audit
description: Read a dfly snapshot (dfly-snapshot-*.json) of a running Redis/Valkey/ElastiCache and report whether it is oversized, evicting or nearly full, showing high latency or replication lag, and what breaks first if traffic grows (headroom, with a test-environment load plan). Use when asked whether a cache is the right size, almost full, or can take more traffic. Needs the snapshot; never connects to Redis and never invents a savings number.
---

# Redis cost and sizing audit (with headroom)

Explain a `dfly` snapshot. The CLI (`dfly doctor`) already computed every verdict deterministically; you present
them with their evidence and caveats. You do not add verdicts, and you do not invent numbers.

## Rules

- **No snapshot, no report.** If you were not given a `dfly-snapshot-*.json` (or one is not in the working directory),
  say so and stop. Reply with only this, adjusted to what the user told you:
  - how to collect one safely: `npx -y @dragonflydb/dfly doctor --help` (read-only; no keys, values or passwords are saved). If they
    mentioned a managed service, name the no-password route first, because it reads the node type and 14 days of metrics with
    their own cloud login, which is also what a firm "oversized" verdict needs:
    **ElastiCache/AWS** `npx -y @dragonflydb/dfly doctor --cloud aws --replication-group <id> --region <r>`;
    **Memorystore/GCP** `npx -y @dragonflydb/dfly doctor --cloud gcp --project <p> --location <region> --instance <id>`;
    **Azure Cache for Redis / Managed Redis** `npx -y @dragonflydb/dfly doctor --cloud azure --azure-resource-id <arm id>`. The id is in the ElastiCache console, or `aws elasticache describe-replication-groups
    --query 'ReplicationGroups[].ReplicationGroupId'`; do not guess it from the endpoint host name.
  - if the user pasted a **password or connection string with a password**, say you will not use it and recommend rotating it,
    since it is now in this conversation. Do not connect, and do not repeat the secret back.
  Do not ask for a Redis URL or password. Do not connect to Redis yourself.
- Read the file; if it is not `"schema": "dfly.snapshot/v1"`, say so and stop.
- **Never give a dollar, percentage-saved or "you could save" figure.** Do not estimate cost. The snapshot has no
  prices and your estimate would be invented.
- Use each finding's own `summary`, `evidence`, `confidence` and `caveat`. Name the field that supports it
  (for example `evictions_per_sec`, `used_pct_of_max`, `maxmemory_policy`).
- Respect `status`: `firing` means report it; `ok` means it was checked and is fine; `insufficient_data` means it could
  not be judged - say what is missing (the finding's summary says), never treat it as fine.
- Respect `confidence`: `confirmed_now` was measured in this sample window; `snapshot_only` is true of that moment
  but not necessarily typical; `history_window` was measured over the provider's time series (`cloud.history_days` days of
  hourly maxima, from `--cloud aws|gcp|azure`); `needs_history` cannot be concluded without that. Say which one you are using.
- Suggest a benchmark in **Next step** only when a finding is firing (any severity: an info-level `OVERSIZED` counts, and the benchmark is of the
  candidate size it names); never when everything is ok. The **Headroom load plan** is
  different: it is part of the Headroom section and is shown whenever the user asked about traffic or capacity (or HEADROOM is
  present), because it is a plan for them to run, not a recommendation to change anything.
- **Severity and confidence are two different things; report both as given and do not try to reconcile them.** Severity is how
  bad it would be if true; confidence is how sure the data makes us. "high severity, snapshot_only" is a valid combination.
- Do not change anything and do not recommend changing production. Everything you suggest runs in a test environment.

## How to read the snapshot

`findings[]` (one per check) is the source of truth. A finding with a `node` field is about that node only (cluster snapshots
read with `--all-nodes` name `node-0..N`); one without applies to the whole instance. Also useful: `meta.workload` (cache / queue / mixed / unknown,
with the evidence used), `nodes[0].derived` (rates over the sample window), `nodes[0].t1` (the allowlisted server
values), `unavailable[]` (commands the server or provider blocked).
`dfly doctor view <file>` prints the same summary as `dfly doctor` (including `load_plan` when `HEADROOM` fires, both hit rates, and uptime); `--full` prints everything.
If the summary has `young_instance:` the server was started recently (under an hour): key mix and hit rate may reflect a fresh start. Say so, call those findings unconfirmed, and recommend a re-run later. Do not state them as steady-state facts.

Map the four questions to rule ids:

| Question | Findings to read |
|---|---|
| Is it oversized? | `OVERSIZED` (and `HEADROOM` for current margins) |
| Is it evicting or nearly full? | `MEM-EVICTING`, `MEM-NEAR-MAX`, `MEM-OOM-WRITES`, `POLICY-MISMATCH`, `TTL-COVERAGE`; with history: `CLOUD-MEM`, `CLOUD-EVICTIONS`, `CLOUD-SWAP` |
| Is latency high? | `LAT-COMMANDS`, `LAT-SLOWLOG`, `LAT-FORK`, `CPU-MAIN`, `CONN-CHURN`; with history: `CLOUD-CPU`, `NET-THROTTLE`, `BURST-CREDITS` |
| Replication trouble? | `REPL-LAG`; with history: `CLOUD-REPL-LAG` |
| Uneven load across shards? | `CLUSTER-SKEW` (needs `--all-nodes`); with provider history: `CLOUD-SKEW` |
| Connection or network ceiling? | `CONN-NEAR-MAX`, `CLOUD-CONN`, `NET-THROTTLE`, and the `network` margin in `HEADROOM` |

## Report

```
Instance: <engine version (if the snapshot has one), role, provider hint, sample window or history window, workload class and why>
  (cloud-only snapshots have no sample window or workload class: use `cloud.history_days`; say the class is unknown because no INFO was read)

Verdict: <one of: oversized (possible) | evicting / near full | high latency (or CPU saturation) | connection limit | network limit | replication lag | uneven shards | none of these>
  ("evicting / near full" also covers "too small": the data does not fit the limit. Do not invent an "undersized" verdict or a
  target size; say what the evidence shows and what a test would settle.)
  (list every one that is firing; if none, say "no problem found in this sample" and what was and was not checked. Cloud mode measures
  no latency: if only CPU is firing, call it "CPU saturation risk", not "high latency")

For each firing finding:
- <RULE-ID> [severity, confidence] — <summary>
  Evidence: <field = value, ...>
  Caveat: <the finding's caveat, in plain words>

Other measured values worth knowing: <only if relevant, from `derived`: e.g. window hit rate AND lifetime hit rate — lead with the window rate, say which is which>
Checked and fine: <short list of ok rules>
Could not judge: <insufficient_data rules, grouped by the shared reason, one line each; do not list every rule separately when the reason is the same>

Headroom
- What breaks first: <resource from HEADROOM evidence.breaks_first> — <how far from the limit; use the fits_x values as
  rough multiples and say they come from a single window>
- Not measured: network bandwidth and packet limits (needs the node type and provider metrics).
- Load plan (run in a TEST environment; this skill does not run it): <the HEADROOM finding's plan[], verbatim steps; the same list is `load_plan` in `dfly doctor view`>

Next step: <only if something is firing: a benchmark against a test instance, or a specific code check with the
cache-code-review skill. Otherwise: say nothing needs doing.>
```

### Honest wording for the common conclusions

- **Oversized.** With `history_window` confidence (cloud mode) `OVERSIZED` means memory, engine CPU and network peaks all
  stayed low for 14 days and no evictions or throttling occurred; its evidence names a smaller node type and the peak it
  would reach there. Repeat the caveat: dfly could not verify that type's vCPU count, and a sibling-family pairing
  (r to m) is a naming convention, not something AWS documents. With only `snapshot_only` confidence it is memory evidence
  from one snapshot: say what it does not see (peak CPU, network, connections, the provider's memory reserve - ElastiCache
  keeps 25% by default) and that provider metrics would confirm it. If it is `insufficient_data`, say the instance (or the
  metric history) is too young for the peak to mean anything. Never turn "smaller node" into a dollar figure.
- **Evicting.** Eviction is normal for a cache and a bug for a queue or primary store. Always state the workload class
  and policy next to the eviction rate, and the hit rate over the window. Under an `allkeys-*` policy a cache sitting at its
  limit is the steady state; the question is whether hit rate and latency are acceptable. `CACHE-HIT-RATE` answers the hit-rate half:
  if it fires together with `MEM-EVICTING`, say the cache is full and still missing most reads, so more memory is not the first fix. Quote its caveat (reads never cached, TTL too short, fresh start)
  and send the user to the code review. Do not invent a verdict beyond the finding.
- **Headroom.** Memory grows with data, not traffic; CPU and connections scale with traffic. If memory breaks first,
  say that adding traffic is not the first problem, data growth or eviction is. If CPU breaks first, note that
  command execution uses one core regardless of vCPU count.
- **Provider differences** (`cloud.provider`): AWS reports per node and has network-allowance, burst-credit and swap checks (`NET-THROTTLE`,
  `BURST-CREDITS`, `CLOUD-SWAP`). GCP reports one aggregated series (the busiest shard for Cluster/Valkey), and `CLOUD-SYSMEM` is Google's 80%
  system-memory rule (it appears only for Memorystore for Redis instances, not Cluster or Valkey). Azure clustered caches report one node per shard so the hottest shard shows. Where the provider
  gives only host CPU (`peak_host_cpu_pct` instead of `peak_engine_cpu_pct`), say so: a saturated Redis thread can hide behind a low host number.
  Smaller-size suggestions come from the provider's documented tables; Azure Managed Redis has none (Microsoft does not publish its size
  mapping), so say "no smaller option known", never invent one.
- **Cloud hit rate** is a 14-day average and minimum (`CacheHitRate`), not a window rate or a lifetime rate: say so, and do not call it either.
  Percentages above 100 (for example Azure server load on Managed Redis) are as the provider reports them: say that, do not "correct" them.
- **Cloud-only snapshots** (no `nodes`) have no server detail: every INFO-based check is `insufficient_data` by design. Say
  so, and tell the user a connection flag or `--from-file` would add command mix, clients and keyspace detail.
- If the snapshot came from a single read with no rates (offline `INFO` file), say rate-based findings are
  `insufficient_data`.

## Joined report (snapshot + code)

When both a snapshot and a code review exist, write ONE report, not two: the Report above first (with the verdict), then a section
`Where the code causes it` with one entry per firing finding that code explains:

```
<RULE-ID> -> <path>:<line>  <what the code does>  -> <fix>
```

Pairs: `TTL-COVERAGE` -> writes with no TTL; `CONN-CHURN` -> client or pool built per request; `CACHE-HIT-RATE` -> keys read but never
written, or too short a TTL; `LAT-COMMANDS` -> the KEYS/HGETALL/SMEMBERS call; `MEM-EVICTING` -> unbounded key growth. Code findings with no matching
snapshot rule go under `Other code findings`. End with the headroom load plan and the next step. Do not repeat the same evidence twice.

If a code review is also available, connect it: `TTL-COVERAGE` firing -> the cache-code-review instructions (`npx -y @dragonflydb/dfly skills show cache-code-review --refs`) find the writes
with no TTL; `LAT-COMMANDS` naming KEYS or HGETALL -> find those calls.
