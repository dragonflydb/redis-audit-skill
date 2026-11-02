# dfly: read-only audit for Redis, Valkey and cloud caches, built for AI coding agents

`dfly` is an open-source command-line tool and a set of agent instructions that audit how your code and your running cache use Redis, Valkey, Amazon ElastiCache, Google Memorystore or Azure Cache. It runs on your machine, only ever reads, and never sees a password if you don't want it to. It is built for coding agents such as Claude Code, Cursor, Codex, Copilot, Gemini CLI, Windsurf, Cline and Aider, and works just as well from a plain terminal.

- **It reviews your code** for cache mistakes (writes with no TTL, one call per item in a loop, a client built per request, missing timeouts) and points at the file and line.
- **It reads the instance without changing it.** Every command is checked against a fixed read-only allowlist before it is sent. The result is a sanitized snapshot with no key names, values, hosts or passwords.
- **It turns the snapshot into cited findings:** 32 checks such as memory against `maxmemory`, evictions, hit rate, TTL coverage, connections, CPU, replication lag, hot shards and "what breaks first if traffic grows". Each finding names the field it read, how sure it is, and where its threshold comes from.
- **It never gives a dollar figure and never recommends a migration.** It is not a monitoring system and not a migration tool.

> **Status: pre-release (0.1.0).** The npm package `@dragonflydb/dfly` is not published yet, so until the first release run it [from source](#install). See [what is tested and what is not](#what-is-tested-and-what-is-not) before relying on a cloud mode.

## Quick start

### Let your agent do it

Paste the prompt in [docs/audit-prompt.md](docs/audit-prompt.md) into your coding agent. It checks whether `dfly` is installed, reviews your code, and, only if you say yes, helps you collect a snapshot of the running instance with your own credentials. Your agent never handles a password.

### Or run it yourself

```sh
npm i -g @dragonflydb/dfly            # needs Node.js 22 or newer

REDIS_URL=rediss://host:6379 dfly doctor      # two read-only samples 60 s apart, writes a snapshot, prints the findings
dfly doctor view dfly-snapshot-*.json         # re-read a saved snapshot
```

## What the output looks like

A 64 MB Redis under load that behaves like a typical cache layer:

```text
$ dfly doctor
target: "redis 7.4.12, role master, provider local"
memory:
  used_mb: 64
  maxmemory_mb: 64
  used_pct_of_max: 100
  policy: allkeys-lru
hit_rate_window: 0
evictions_per_sec: 3355.62
workload: cache (maxmemory-policy allkeys-lru only makes sense for a cache)
count: "6 firing, 14 ok, 2 insufficient data, of 22 checks"
firing[6]{rule,severity,confidence,summary}:
  HEADROOM,high,snapshot_only,"memory breaks first: memory is already at its limit and evicting"
  MEM-EVICTING,warn,confirmed_now,3355.62 keys/s evicted during the sample
  CACHE-HIT-RATE,warn,confirmed_now,"window hit rate 0% while evicting 3356 keys/s: the cache is full and still not serving most reads"
  TTL-COVERAGE,warn,snapshot_only,100% of 15627 keys have no TTL
  CONN-CHURN,warn,confirmed_now,419 new connections per second against 17 live
young_instance: "CACHE-HIT-RATE, TTL-COVERAGE: this instance was started recently, so treat these as unconfirmed until a later run"
```

Findings carry a confidence (`confirmed_now`, `snapshot_only`, `needs_history`, `history_window`) so a guess is never presented as a fact.

## Works with

| Target | How `dfly` reads it | Needs a Redis password? |
|---|---|---|
| Self-hosted Redis 6.2+ and Valkey 8, standalone | Live: `INFO` and a few read commands over RESP, TLS supported | Only if your server has one |
| Redis Cluster | `--all-nodes` reads every primary and compares shards | Same as above |
| Redis with Sentinel | `--sentinel host:port,... --sentinel-master <name>` | Same as above |
| Amazon ElastiCache | `--cloud aws`: node type, configuration and 14 days of CloudWatch with your AWS login. Optional live read, including IAM auth | No (for `--cloud`) |
| Google Memorystore (Redis, Redis Cluster, Valkey) | `--cloud gcp`: 14 days of Cloud Monitoring with your `gcloud` login | No |
| Azure Cache for Redis and Azure Managed Redis | `--cloud azure` with your `az` login | No |
| Anything only reachable from a bastion | `dfly doctor script` prints a read-only script; run it there and parse the output with `--from-file` | Used on the bastion only |

Provider modes read metrics through the provider's API. They never connect to the cache, so they work for private networks.

## Install

```sh
npm i -g @dragonflydb/dfly       # then: dfly --help
npx -y @dragonflydb/dfly         # or run without installing
```

| Requirement | Minimum | Check |
|---|---|---|
| Node.js | 22 | `node --version` |
| AWS SDK (only for `--cloud aws`) | not bundled (about 20 MB) | `dfly` prints the exact `npx -p` command when it is missing |

From source, until the first release:

```sh
git clone https://github.com/dragonflydb/dfly && cd dfly
npm install && npm run build
node bin/dfly.js doctor --help
```

## Collect a snapshot

```sh
# A Redis or Valkey you can reach (the password stays in the environment, never in argv)
REDIS_URL=rediss://host:6379 dfly doctor

# ElastiCache with no Redis password
npx -y -p @aws-sdk/client-elasticache -p @aws-sdk/client-cloudwatch -p @aws-sdk/credential-providers -p @dragonflydb/dfly \
  dfly doctor --cloud aws --replication-group <id> --region <region> [--aws-profile <profile>]
dfly doctor iam-policy --cloud aws             # the read-only permissions this needs (also gcp, azure)

# Memorystore and Azure: plain REST, nothing extra to install
dfly doctor --cloud gcp --project <project> --location us-central1 --instance <id>
dfly doctor --cloud azure --azure-resource-id /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis/<name>

# Cluster, Sentinel and ElastiCache IAM auth
dfly doctor --all-nodes
dfly doctor --sentinel h1:26379,h2:26379 --sentinel-master <name>
dfly doctor --url rediss://<endpoint>:6379 --aws-iam --aws-cache-name <name> --user <iam-user-id> --region <region>

# A host that can reach Redis but cannot run dfly: make the snapshot there, parse it anywhere
dfly doctor script > collect.sh        # read-only shell script
dfly doctor --from-file bundle.txt     # parse its output with no network access

dfly doctor acl --provider elasticache --engine valkey    # the minimal read-only user to create
```

### Credentials

Give an agent a name or a path, never a secret: `--profile <name>` (reads `~/.config/dfly/credentials`, which must be `chmod 600`), `--password-file`, `--url-file`, `--password-command`, `--env-file`, or an exported `REDIS_URL`. A password passed in argv still works but is recorded as a warning, and `--strict-secrets` refuses it. GCP and Azure tokens come from `gcloud` or `az` (or application default credentials, a service principal or the metadata service); `dfly` never stores or prints one.

## What `dfly` never does

- Sends only commands from the allowlist (`dfly doctor commands` lists them), checked before anything reaches the socket. `SLOWLOG GET`, `CLIENT LIST`, `KEYS`, `SCAN`, `MONITOR`, `OBJECT`, `MEMORY USAGE`, `DEBUG`, `FLUSH*`, `CONFIG SET` and every write are refused.
- Writes key names, values, hostnames, IP addresses, passwords, usernames, client names, run ids or file paths into the snapshot. Before a snapshot is kept it is searched for your password, host and port, and a hit deletes it.
- Requires a Dragonfly account, an API key or an outbound connection to Dragonfly.

## How to tell if your Redis is oversized, full or evicting

`dfly` answers these from measured data rather than a single reading:

- **Is it oversized?** Only with history: peak memory, CPU and network over 14 days of provider metrics, all low, with no evictions. From a single snapshot the answer is "possible, low confidence". Provider reserves count (ElastiCache keeps 25% of memory reserved by default).
- **Is it out of memory?** It compares `used_memory` with `maxmemory` and watches `evicted_keys` over the sample window. Under `noeviction` it reports rejected writes instead.
- **Are evictions bad?** Not for a cache under an `allkeys-*` policy. They are a problem when the hit rate is also low, or for a queue or primary store, so the finding's severity depends on the detected workload class.
- **What would break first if traffic grew?** The `HEADROOM` check compares memory, CPU, connections and network margins and prints a load plan for a test environment. `dfly` never runs it.

Every check, its threshold and its source: `dfly doctor rules` and [docs/research/evaluation-sources.md](docs/research/evaluation-sources.md). Thresholds can be overridden with `--thresholds`.

## When not to use it

- You want continuous monitoring or alerting. `dfly` takes a snapshot; use your metrics stack for trends.
- You need key-level analysis (hot keys, big keys). That needs `SCAN` or `MEMORY USAGE`, which `dfly` refuses by design.
- You want a cost estimate or a migration recommendation. It gives neither.

## Use it from any agent harness

The CLI prints TOON or markdown on stdout, asks no questions and uses exit codes, and the skills are plain markdown, so any harness that can run a shell command works. The pull route needs nothing installed: the agent runs `dfly skills show <name> [--refs]`.

| Harness | Persistent setup (optional) | Notes |
|---|---|---|
| Codex, Cursor, Copilot, Windsurf, Cline, Roo, Gemini CLI, Aider, Zed, OpenCode and others | `dfly skills install --format agents-md` writes a short pointer block into `AGENTS.md` | Gemini needs `context.fileName` to include it, Aider needs `read: AGENTS.md`; or use `--file GEMINI.md`, `--file CONVENTIONS.md` or `--file .github/copilot-instructions.md` |
| Cursor | `dfly skills install --format cursor-rule` writes `.cursor/rules/dfly.mdc` | Cursor requires the `.mdc` extension |
| Claude Code | `dfly skills install` puts `SKILL.md` files in `~/.claude/skills` | vendor-documented path |
| Gemini CLI | `dfly skills install --agent gemini-cli` | vendor-documented path |
| Others with `.agents/skills` | `dfly skills install --agent agents` | path from a third-party table, not vendor docs |

If your agent's sandbox has no network (Codex defaults to network off), install once with `npm i -g @dragonflydb/dfly` and run `dfly ...` instead of `npx -y`. Whether harnesses other than Claude Code and Gemini CLI read `SKILL.md` is not confirmed from vendor docs, which is why the `show` and `AGENTS.md` routes exist.

The skills: `cache-code-review` (code), `redis-cost-audit` (explain a snapshot), `dragonfly-migration-check` (only if you are weighing a move), and `dfly` (how to drive the CLI).

## What is tested and what is not

| Area | State |
|---|---|
| Redis 6.2 and 7.4, Valkey 8.1: live, TLS, cluster, Sentinel, offline file | Tested against real servers in Docker |
| Largest real server tested | 15 million keys, 2.7 GB, about 8,000 clients. Not tested on tens or hundreds of GB, or large clusters |
| Counter resets, restarts and connection limit during a sample | Handled and tested |
| ElastiCache (`--cloud aws`) | Tested against an AWS emulator, not a real account. ElastiCache accepting `dfly`'s IAM token is unverified |
| Memorystore and Azure | Tested against test doubles built from the documentation, not the real services |
| Usefulness on real production systems | No outside team has run it on their own system yet |
| The copy-paste prompt | Run by Claude agents only |

Details and what each test found: [docs/research/scale-testing.md](docs/research/scale-testing.md), [docs/research/prompt-evaluation.md](docs/research/prompt-evaluation.md).

## Telemetry

Off until a PostHog project token is set in `src/telemetry-config.ts`. When on, it sends anonymous usage events only: version, operating system, Node major version, success or failure, error code and mode. Never hosts, URLs, key names, server numbers, cloud ids or error text. One notice on stderr the first time. Opt out with `DFLY_TELEMETRY=0` or `DO_NOT_TRACK=1`.

## Uninstall

```sh
# first, remove whatever you installed into your agent (each command only touches what dfly wrote)
dfly skills uninstall                       # skills under ~/.claude/skills
dfly skills uninstall --format agents-md    # the pointer block in ./AGENTS.md; your own content stays
dfly skills uninstall --format cursor-rule  # .cursor/rules/dfly.mdc

npm uninstall -g @dragonflydb/dfly          # then remove the CLI
```

Snapshots are ordinary files named `dfly-snapshot-*.json` in the directory where you ran `dfly doctor`; delete them like any file.

## Agent interface (AXI)

Output follows the [AXI principles](https://github.com/kunchenguid/axi): TOON on stdout, progress on stderr, errors as `error:`, `code:` and `help[]` on stdout, no prompts, strict flags (an unknown flag exits 2 and lists the valid ones), explicit empty states.

## Learn more

- [docs/audit-prompt.md](docs/audit-prompt.md): the copy-paste prompt for any coding agent
- [docs/research/evaluation-sources.md](docs/research/evaluation-sources.md): where every check and threshold comes from, and what is unverified
- [docs/research/scale-testing.md](docs/research/scale-testing.md): scale and edge-case results
- [docs/research/prompt-evaluation.md](docs/research/prompt-evaluation.md): how the prompt behaved across four conditions
- `skills/`: the agent instructions, as plain markdown

## Contributing

```sh
npm install && npm run build && npm test
eval "$(scripts/it-redis.sh)" && npm test      # adds the live-Redis integration tests (needs Docker)
UPDATE_FIXTURES=1 npx vitest run test/fixtures.test.ts
```

Source layout: `src/redis` (client, allowlist, credentials), `src/collect` (live, offline, cloud), `src/snapshot` (mapping, derivation, privacy check), `src/rules` (the checks), `skills/`, `fixtures/`. Releases: pushing a `vX.Y.Z` tag runs `.github/workflows/release.yml` (npm Trusted Publishing, no token). One-time setup: add a Trusted Publisher on npmjs.com for `@dragonflydb/dfly` (organization `dragonflydb`, repository `dfly`, workflow `release.yml`).

## License

Apache-2.0, pending confirmation. A `LICENSE` file has not been added yet.
