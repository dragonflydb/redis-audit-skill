# All-hands demo: `dfly` on TicketDrop

Runbook for the recorded demo. The app is `examples/ticketdrop/` (a flash-sale API on Redis). **This file lives in `docs/` on purpose**: the skills read every file in the folder they are pointed at, so nothing here may be inside `examples/ticketdrop/`.

Everything below was run end to end on 2026-11-09 (Docker, 8 CPUs, 7.75 GB, Redis 7.4.12). Numbers are from that run.

## The story in one line

Redis runs commands on one thread. In a traffic spike that one core hits 100% while memory is at 12% and seven cores sit idle. No bigger instance fixes that, because Redis cannot use the extra cores for commands. `dfly` tells you that from measurements, and tells you what would break if you moved to Dragonfly.

## Before you hit record (pre-flight, ~5 min)

```sh
git clone https://github.com/dragonflydb/dfly && cd dfly && npm install && npm run build   # once
dfly skills install                                              # once: installs the skill into ~/.claude/skills (restart Claude Code after)
cd examples/ticketdrop
docker compose pull && docker compose --profile dragonfly pull   # so nothing downloads on camera
docker compose up -d redis && load/seed.sh                       # "seeded ~1075000 keys"
```

`dfly` here means `node <path to your clone>/bin/dfly.js` until the package is published; alias it: `alias dfly='node ~/dfly/bin/dfly.js'`.

Use three panes: **A** Claude Code (open in `examples/ticketdrop`), **B** the load, **C** the CLI.

Do one dry run of every step. The agent steps take about a minute each and the wording varies between runs. Keep your best take.

## You never name a skill

There is one skill, `dfly`. With it installed (`dfly skills install`, or `/plugin install dfly@dragonflydb` in Claude Code), the agent
picks it up from a plain question. For the video, either paste the website prompt once and let the agent do everything, or ask in
plain words in each scene. The scenes below say what to ask.

## Scene 1: "Are we making cache mistakes?" (~2 min)

**Do:** in pane A, ask Claude Code: `Review how this repo uses Redis.`

**Say:** "Before I look at the server, I look at the code. It's read-only: it doesn't connect to Redis and doesn't change a file."

**What you'll see** (clean run, no hints in the repo): it found all five planted problems, with file and line:
- a new Redis client built on every request, never closed (`redis.js`, used in every route);
- cache writes with no TTL (`server.js`, event page);
- one `GET` per cart item in a loop (`server.js`, cart);
- `KEYS session:*` on an HTTP route (`server.js`, admin);
- no timeouts plus unlimited retries on the client.

It also raised real extras: cache, queue and stock counters sharing one instance under an eviction policy, the Lua script re-registered per request, and an unbounded `orders` stream. The output is long; scroll to the top-severity items and don't read it all out.

**Say:** "None of this needs Dragonfly. These are mistakes to fix on any Redis. That's the point: the tool tells you when you don't need us."

## Scene 2: "Is Redis struggling?" (~3 min)

**Do:** pane B, start the spike. Wait about 8 seconds, then pane C:

```sh
# B
load/spike.sh 75
# C (about 8 s after B starts)
REDIS_URL=redis://localhost:6379 dfly doctor --sample 30
```

**Say while the 30 s sample runs:** "It samples the server twice, 30 seconds apart, using a fixed list of read-only commands. It never sees a key or a value."

**What you'll see** (two runs: 379k and 400k ops/s):
```
memory:  used_mb 772, maxmemory_mb 6144, used_pct_of_max 12.6
ops_per_sec: 399502   evictions_per_sec: 0   clients: 601 of 20000
cpu_main_pct: 100
  CPU-MAIN,high,confirmed_now,main thread at 100% of a core
  HEADROOM,high,snapshot_only,"cpu breaks first: cpu fits about 1x today's load"
  TTL-COVERAGE,warn,snapshot_only,97% of 4012818 keys have no TTL
```

**Say:** "Look at what did *not* fire. No memory findings, no evictions, no connection limits. It's at 12% of memory. The one thing that's red is the main thread: 100% of one core. And HEADROOM says that's what breaks first, with 1x of today's load of headroom. So we're not out of RAM, and adding RAM won't help."

If the sample shows a second `LAT-SLOWLOG` warn (it showed up in one of two runs), ignore it. `TTL-COVERAGE` carries a "young instance, unconfirmed" caveat because the stack was just started; say so, since it's honest.

## Scene 3: "Is Dragonfly the answer?" (~1 min, you speak, no command)

**Say:** "`dfly` doesn't recommend Dragonfly. It reports what breaks first, and cites why. I'm the one drawing the conclusion: the bottleneck is the single command thread, not memory. If it had said `MEM-NEAR-MAX` or evictions, a Dragonfly pitch would be wrong, and the tool would be telling you so. A multi-threaded engine is the one kind of change that can use the other seven cores."

(The README/skills say the tool never recommends a migration. That's deliberate, so the "recommendation" has to come from you. Don't say "the tool recommended Dragonfly".)

## Scene 4: "Can we actually move?" (~2 min)

**Do:** in pane A: `We run Redis on ElastiCache today. Could we move to Dragonfly, and what would break?`

**Say:** "It reads the code, the compose file and the Terraform. It doesn't change anything and doesn't recommend; it sorts everything into three buckets."

**What you'll see** (clean run; it fetched Dragonfly's live compatibility page, last updated Nov 5 2026):
- **Different on Dragonfly (4):** the Lua script reads a key it doesn't declare (`server.js`, would fail unless you declare it or opt in); AOF (`appendonly yes` in compose and Terraform; Dragonfly uses snapshots, so the data-loss window changes); `OBJECT FREQ` and `LATENCY DOCTOR` (unsupported, so `/admin` breaks); `KEYS` output is truncated at 8,192 by default.
- **Needs a test (9):** the whole Lua script, streams consumer group, eviction behaviour, keyspace notifications, logical DB 1, failover and topology, connection handling, ioredis script caching, version pinning.
- **Works as-is (small, 4 command types):** `GET`, `SET`, `SMEMBERS`, `ZREVRANGE`. It says plainly that this bucket is small.
- Then a **test plan**.

**Say:** "Notice it didn't say 'it's fine'. It found one script that would break and one durability change, and a list of things only a test can answer. That's what a migration check should say."

## Scene 5 (optional, 2 min): same load on Dragonfly

```sh
docker compose --profile dragonfly up -d dragonfly
load/bench.sh ticketdrop-redis redis        # Redis
load/bench.sh ticketdrop-redis dragonfly    # Dragonfly
```

| Same box, same load (req/s) | Redis 7.4.12 | Dragonfly |
|---|---|---|
| SET | 327,600 | 1,842,186 |
| GET | 854,822 | 1,842,751 |
| INCR | 725,513 | 1,842,751 |

**Say:** "This is one laptop, and the load generator shares the same eight cores, so treat it as direction, not a benchmark."
Dragonfly's three numbers being identical shows the generator was the limit, not Dragonfly. Say so if asked; never quote it as a benchmark.

## Things NOT to do on camera

- **`dfly doctor` against Dragonfly now works and is correct** (fixed 2026-11-09). It reports "all 8 threads at 65% on average (5.2 of 8 cores busy)", skips the fork and expiry-cycle checks as not applicable, and says Dragonfly has no `LATENCY HISTOGRAM`. It will not show a CPU alarm at the same load that pins Redis at 100%. Run it on both to show the contrast; remember the load generator shares the laptop's cores, so Dragonfly looks busier here than it would on its own.
- **Don't point the app at Dragonfly.** The purchase script fails there by design (undeclared key), which is exactly what Scene 4 told you.
- **Don't claim real-world numbers.** The Docker VM, the shared CPUs and the synthetic mix are all caveats. The unmeasured items: a real instance of tens of GB, real ElastiCache, a cluster, and anyone else's production traffic.
- **Valkey, ElastiCache, Memorystore, Azure:** the CLI supports all of them (`--cloud aws|gcp|azure`, Valkey over plain RESP), but this demo only ran against local Redis. If you mention them, say "it works the same way", not "I tested this on ElastiCache". For ElastiCache you'd show: `dfly doctor --cloud aws --replication-group <id> --region <r>`.

## If something goes wrong live

- **Agent output differs or is slow:** keep your best dry-run take; they vary.
- **Skills not found:** you didn't restart Claude Code after `dfly skills install`.
- **Doctor says `CONNECTION_LOST` or no load:** the spike ended (it's time-limited, 75 s). Start it again with a longer time: `load/spike.sh 120`.
- **Fallback for the CLI scene:** run it once beforehand and show `dfly doctor view dfly-snapshot-<time>.json`; it re-reads a saved snapshot.

## Clean up

```sh
docker compose --profile dragonfly --profile app down -v
```

## What was and wasn't verified

**Run for real:** Redis stack, seed, spike, `dfly doctor` (twice), both skills on the clean folder (via `skills show`, run by separate agents with no prior context), `skills install` (into a scratch folder), the app's routes, the benchmark on both engines, `dfly doctor` against Dragonfly.

**Not run:** `skills install` into your real `~/.claude` (the scratch-folder install worked); the skills inside your own Claude Code session (agents used the same instructions via `skills show`, but your session's wording will differ); anything on ElastiCache, Valkey, Memorystore or Azure.
