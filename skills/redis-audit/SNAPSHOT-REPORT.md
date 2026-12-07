# Reading a Redis Audit snapshot

Explain a `redis-audit` snapshot. The CLI (`redis-audit doctor`) already computed every verdict deterministically; you present
them with their evidence and caveats. You do not add verdicts, and you do not invent numbers.

## Rules

- **No snapshot, no report.** Without a `redis-audit-snapshot-*.json`, collect one first (Step 3 of the main instructions).
- Read it with `redis-audit doctor view <file> --full`; if it does not show `schema: redis-audit.snapshot/v1`, say so and stop.
- **Never give a dollar, percentage-saved or "you could save" figure.** Do not estimate cost. The snapshot has no
  prices and your estimate would be invented.
- Use each finding's own `summary`, `evidence`, `confidence` and `caveat`. Name the field that supports it
  (for example `evictions_per_sec`, `used_pct`, `policy`).
- Respect `status`: `firing` means report it; `ok` means it was checked and is fine; `insufficient_data` means it could
  not be judged - say what is missing (the finding's summary says), never treat it as fine.
- Respect `confidence`: `confirmed_now` was measured in this sample window; `snapshot_only` is true of that moment
  but not necessarily typical; `history_window` was measured over a Prometheus time series (`cloud.history_days` days of
  hourly maxima, from `--cloud prometheus`); `needs_history` cannot be concluded without that. Say which one you are using.
- Suggest a benchmark in the next steps only when a finding is firing (any severity: an info-level `OVERSIZED` counts, and the benchmark is of the
  candidate size it names); never when everything is ok. A benchmark here is of their current setup or of the fix; whether Dragonfly is worth
  testing is decided only by Step 5 of the main instructions. Do not write out a load-test recipe (tool commands, step multiples): the audit
  reports what breaks first, and designing the test is theirs.
- **Severity and confidence are two different things; report both as given and do not try to reconcile them.** Severity is how
  bad it would be if true; confidence is how sure the data makes us. "high severity, snapshot_only" is a valid combination.
- Do not change anything and do not recommend changing production. Everything you suggest runs in a test environment.

## How to read the snapshot

`findings[]` (one per check) is the source of truth. A finding with a `node` field is about that node only (cluster snapshots
read with `--all-nodes` name `node-0..N`); one without applies to the whole instance. Also useful: `meta.workload` (cache / queue / mixed / unknown,
with the evidence used), `nodes[0].derived` (rates over the sample window), `nodes[0].t1` (the allowlisted server
values), `unavailable[]` (commands the server or provider blocked).
`redis-audit doctor view <file>` prints the same summary as `redis-audit doctor`; `--full` prints everything.
If the summary has `young_instance:` the server was started recently (under an hour): key mix and hit rate may reflect a fresh start. Say so, call those findings unconfirmed, and recommend a re-run later. Do not state them as steady-state facts.

Map the common questions to rule ids (anything else that fires is reported as given):

| Question | Findings to read |
|---|---|
| Is it oversized? | `OVERSIZED` (and `HEADROOM` for current margins) |
| Is it evicting or nearly full? | `MEM-EVICTING`, `MEM-NEAR-MAX`, `MEM-OOM-WRITES`, `POLICY-MISMATCH`, `TTL-COVERAGE`, `MAXMEM-UNSET` (no limit at all), `EVICT-SAMPLES` (few sampled keys), `BUF-OMEM` (client buffers), `CELERY-BROKER` (a Celery queue that can be evicted), `SIDEKIQ-QUEUES` (Sidekiq backlog, retries, dead jobs, or queue keys that can be evicted); with history: `CLOUD-MEM`, `CLOUD-EVICTIONS` |
| How much traffic, and is it near the ceiling? | `THROUGHPUT` (ops/s, read/write split, network; says when the command thread is saturated), `CPU-MAIN`; with history: `CLOUD-THROUGHPUT` (peak and average ops/s, an implied ceiling when engine CPU is known), `CLOUD-CPU` |
| Is latency high? | `LAT-COMMANDS` (O(N) commands, p99 against `--slo-ms` when the server offers a histogram), `LAT-MEAN` (mean server time per command), `LAT-SLOWLOG`, `LAT-FORK`, `CPU-MAIN`, `CONN-CHURN`; with history: `CLOUD-LATENCY` (provider-reported request latency, or engine time per command), `CLOUD-CPU` |
| Slow writes or stalls from persistence? | `PERSIST-CFG` (appendfsync always), `LAT-FORK`, `FORK-HEADROOM` |
| Replication trouble? | `REPL-LAG`; with history: `CLOUD-REPL-LAG` |
| Uneven load across shards? | `CLUSTER-SKEW` (needs `--all-nodes`); with provider history: `CLOUD-SKEW` |
| Connection or network ceiling? | `CONN-NEAR-MAX`, `CLOUD-CONN` (also reports rejected connections), and the `network` margin in `HEADROOM` |

## Report

A performance report: how the instance is doing now, and whether it can take more load as the person grows. Skip a section that has nothing to say.

```
Instance: <engine version (if the snapshot has one), role, provider hint, sample window or history window, workload class and why>
  (cloud-only snapshots have no sample window or workload class: use `cloud.history_days` and say the class is unknown because no INFO was read)

Verdict: <one of: oversized (possible) | evicting / near full | high latency (or CPU saturation) | connection limit | network limit | replication lag | uneven shards | none of these>
  ("evicting / near full" also covers "too small". Do not invent an "undersized" verdict or a target size. List every one that is firing; if none, say
  "no problem found in this sample". If only CPU is firing, call it "CPU saturation risk", not "high latency".)

Traffic and ceiling: <ops/s, read/write mix, how close to its limit (THROUGHPUT, CLOUD-THROUGHPUT), and where the figure came from>
Headroom as you scale: <what breaks first (HEADROOM evidence.breaks_first) and how far from the limit, with the fits_x values as rough multiples from a single window>
Latency: <LAT-COMMANDS, LAT-MEAN, LAT-SLOWLOG, LAT-FORK, CLOUD-LATENCY: say which source each number is>
CPU: <CPU-MAIN, CLOUD-CPU>
Memory and evictions: <MEM-NEAR-MAX, MEM-EVICTING, TTL-COVERAGE, POLICY-MISMATCH, CACHE-HIT-RATE, OVERSIZED>
Connections: <CONN-NEAR-MAX, CONN-CHURN, CLOUD-CONN>
Replication and shards: <REPL-LAG, CLUSTER-SKEW, CLOUD-SKEW>
Settings: <PERSIST-CFG, MAXMEM-UNSET, EVICT-SAMPLES, BUF-OMEM, CELERY-BROKER, SIDEKIQ-QUEUES>

For each firing finding, in its section: <RULE-ID> [severity, confidence] - <summary>. Evidence: <field = value, ...>. Caveat: <the finding's caveat, in plain words>.
Fine: <one short line of what was checked and is fine>
```

A gap (an `insufficient_data` rule) is mentioned only in the section it affects, in one clause, when it changes a conclusion. Do not write a list of what was not checked.
The next steps come last (Step 5 of the main instructions): fixes, or the Dragonfly recommendation when `DF-FIT` fires.

### Honest wording for the common conclusions

- **Throughput and latency.** Say which source each number came from. `THROUGHPUT` and `LAT-MEAN` are one sample window of the server's own statistics; `CLOUD-THROUGHPUT` and `CLOUD-LATENCY` are the busiest minute over the Prometheus history, and a hosted service's latency is time inside the cache as the provider measures it, not what a client sees. On Redis Cloud, `CLOUD-LATENCY` is the p99 of the proxy's histogram, for the whole database; for redis_exporter it is mean engine time per command, which is not a p99: say which one you are quoting. Mean engine time can look fine on a saturated server because the wait is queueing, which these numbers leave out. The "implied ceiling" in `CLOUD-THROUGHPUT` is a rough pointer for a load test, never a measurement.

- **Oversized.** With `history_window` confidence (Prometheus history) `OVERSIZED` means memory and engine CPU peaks
  stayed low for 14 days and no evictions occurred. redis-audit does not know this deployment's plan sizes, so it names no smaller
  option: say that, and that failover headroom and growth plans are the person's to check. With only `snapshot_only` confidence
  it is memory evidence from one snapshot: say what it does not see (peak CPU, network, connections, any memory the service
  reserves for itself) and that 14 days of metrics would confirm it. If it is `insufficient_data`, say the instance (or the
  metric history) is too young for the peak to mean anything. Never turn "smaller node" into a dollar figure.
- **Evicting.** Eviction is normal for a cache and a bug for a queue or primary store. Always state the workload class
  and policy next to the eviction rate, and the hit rate over the window. Under an `allkeys-*` policy a cache sitting at its
  limit is the steady state; the question is whether hit rate and latency are acceptable. `CACHE-HIT-RATE` answers the hit-rate half:
  if it fires together with `MEM-EVICTING`, say the cache is full and still missing most reads, so more memory is not the first fix. Quote its caveat (reads never cached, TTL too short, fresh start)
  and send the user to the code review. Do not invent a verdict beyond the finding.
- **Headroom.** Memory grows with data, not traffic; CPU and connections scale with traffic. If memory breaks first,
  say that adding traffic is not the first problem, data growth or eviction is. If CPU breaks first: on Redis,
  command execution uses one core regardless of vCPU count (`cpu_main_pct`); on Dragonfly, CPU is the average over all threads
  (`cpu_all_threads_pct`), so capacity grows with cores.
- **Where the history came from** (`cloud.product`): redis_exporter reports one node per instance; Dragonfly's `/metrics` has no CPU or per-command timing; Redis Cloud Pro's
  endpoint reports one node per shard of the database, with latency, read/write split and network per database. Where only host CPU exists
  (`peak_host_cpu_pct` instead of `peak_engine_cpu_pct`), say so: a saturated Redis thread can hide behind a low host number.
- **Cloud hit rate** is a 14-day average and minimum (`CacheHitRate`), not a window rate or a lifetime rate: say so, and do not call it either.
  A percentage above 100 is as the source reports it: say that, do not "correct" it.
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
snapshot rule go under `Other code findings`. End with the next steps from Step 5 of the main instructions. Do not repeat the same evidence twice.

## Health report (optional file)

After the live check the agent can offer a health report: `redis-audit report <snapshot> --code <findings.json>` writes a markdown file with a fixed structure (header, key numbers, scorecard, findings per area, code review table).
Every area lists every check that ran (passed, firing, or not measurable on this deployment), so a reader can see exactly what was checked. The script computes every number, score and severity and locks those blocks; the agent fills only the summary, one note per area with findings, and the next steps, then runs `redis-audit report --check`. See Step 4b of the main instructions.
