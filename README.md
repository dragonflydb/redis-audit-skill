# dfly

Read-only evaluation of an existing Redis, Valkey or ElastiCache deployment, built for AI coding agents.

`dfly` runs on your machine, reads a Redis you already run with a fixed allowlist of read commands, and writes a
sanitized JSON snapshot. Key names, values, hosts, passwords and client names are never saved. A deterministic rule
engine turns the snapshot into cited findings (oversized, evicting, latency, replication, headroom). Skills in `skills/`
explain the findings and review your code. Nothing here changes your data, and it does not need a Dragonfly account.

```sh
npx -y dfly                                  # home view
npx -y dfly skills show redis-cost-audit      # any agent can read its instructions from the CLI, no install
REDIS_URL=rediss://host:6379 npx -y dfly doctor        # snapshot a reachable Redis (two reads, 60 s apart)
npx -y dfly doctor script > collect.sh       # or: make the snapshot where Redis is reachable, then
npx -y dfly doctor --from-file bundle.txt    #     parse it here with no network access
npx -y dfly doctor acl --provider elasticache --engine valkey    # minimal read-only user
```

## What it never does
Sends only commands from `src/redis/allowlist.ts` (`dfly doctor commands`), checked before anything reaches the socket.
`SLOWLOG GET`, `CLIENT LIST`, `KEYS`, `SCAN`, `MONITOR`, `OBJECT`, `MEMORY USAGE`, `DEBUG`, `FLUSH*`, `CONFIG SET` and every write are refused.
Before a snapshot is kept it is searched for the password, username, host, port, IP addresses and server paths; any hit deletes it.

## Credentials
Give the agent a name or a path, not a secret: `--profile <name>` (`~/.config/dfly/credentials`, must be `chmod 600`),
`--password-file`, `--url-file`, `--password-command`, `--env-file`, or an exported `REDIS_URL`. A password in argv still works
but is recorded as a warning (`--strict-secrets` refuses it).

## Agent interface (AXI)
TOON on stdout, progress on stderr, errors as `error:`/`code:`/`help[]` on stdout, no prompts, strict flags (unknown flag -> exit 2),
empty states stated explicitly, `help[]` next steps. See https://github.com/kunchenguid/axi.

## Layout
`src/redis` client, allowlist, credentials · `src/collect` live and offline · `src/snapshot` mapping, derivation, privacy check ·
`src/rules` the checks · `skills/` agent skills · `docs/research` sources · `fixtures/` captured INFO, snapshots and sample repos.

## Develop
```sh
npm install && npm run build && npm test
eval "$(scripts/it-redis.sh)" && npm test    # adds the live-Redis integration tests (needs Docker)
UPDATE_FIXTURES=1 npx vitest run test/fixtures.test.ts
```

## More ways in
```sh
# Memorystore (Redis, Redis Cluster, Valkey) and Azure: REST only, no extra packages; uses your gcloud / az login
npx -y dfly doctor --cloud gcp --project <p> --location us-central1 --instance <id>
npx -y dfly doctor --cloud azure --azure-resource-id /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis/<name>
npx -y dfly doctor iam-policy --cloud gcp        # or azure / aws: the read-only permissions each mode needs
# ElastiCache with no Redis password: node type, config and 14 days of CloudWatch via your own AWS credentials
npx -y -p @aws-sdk/client-elasticache -p @aws-sdk/client-cloudwatch -p @aws-sdk/credential-providers -p dfly \
  dfly doctor --cloud aws --replication-group <id> --region <r> [--aws-profile <p>]
npx -y dfly doctor iam-policy --cloud aws                      # the read-only policy that needs
dfly doctor --all-nodes                                       # cluster: read every primary, compare shards
dfly doctor --sentinel h1:26379,h2:26379 --sentinel-master <name>
dfly doctor --url rediss://<endpoint>:6379 --aws-iam --aws-cache-name <name> --user <iam-user-id> --region <r>
```
The AWS SDK is not bundled (about 20 MB); dfly tells you the exact `npx -p` command when it is missing. GCP and Azure use plain REST and need nothing extra.
Tokens: dfly asks `gcloud` / `az` for a short-lived token (or reads ADC, a service-principal environment, or the metadata services). It never stores or prints one,
and you can export `DFLY_GCP_ACCESS_TOKEN` / `DFLY_AZURE_ACCESS_TOKEN` yourself so an agent never handles credentials.

## Using it from any agent harness
`dfly` is a plain CLI (TOON/markdown on stdout, no prompts, exit codes), and the review "skills" are plain markdown, so they work in any harness that
can run a shell command. The pull-based route needs nothing installed: the agent runs `npx -y dfly skills show <name> [--refs]`.

| Harness | Persistent setup (optional) | Notes |
|---|---|---|
| Any (Codex, Cursor, Copilot agent, Windsurf, Cline, Roo, Gemini CLI, Aider, Zed, OpenCode, ...) | `dfly skills install --format agents-md` writes a ~1 KB pointer block into `AGENTS.md` | `AGENTS.md` is the one file read across these tools. Gemini needs `context.fileName` to include it, Aider needs `read: AGENTS.md`; or use `--file GEMINI.md` / `--file CONVENTIONS.md` / `--file .github/copilot-instructions.md` |
| Cursor | `dfly skills install --format cursor-rule` -> `.cursor/rules/dfly.mdc` | Cursor requires the `.mdc` extension |
| Claude Code | `dfly skills install` (SKILL.md in `~/.claude/skills`) | vendor-documented path |
| Gemini CLI | `dfly skills install --agent gemini-cli` | vendor-documented path |
| Others with `.agents/skills` | `dfly skills install --agent agents` | path comes from Vercel's third-party table, not vendor docs; or `npx skills add dragonflydb/dfly` (Node 22.20+) |

If the agent's sandbox has no network (Codex defaults to network off), install once with `npm i -g dfly` and run `dfly ...` instead of `npx -y dfly ...`.
Support for `SKILL.md` beyond Claude Code and Gemini CLI is not confirmed from vendor docs, which is why the `show` and `AGENTS.md` routes exist.

## Telemetry
Off until a PostHog project token is set in `src/telemetry-config.ts`. When on: anonymous pings (version, os, node major, success or failure, error code, mode);
never hosts, URLs, key names, server numbers, cloud ids or error text. One notice on stderr the first time. Opt out with `DFLY_TELEMETRY=0` or `DO_NOT_TRACK=1`.

## Release
Tag `vX.Y.Z` runs `.github/workflows/release.yml` (npm Trusted Publishing, no token). One-time setup: on npmjs.com add a Trusted Publisher for `dfly`
(organization `dragonflydb`, repository `dfly`, workflow `release.yml`) and reserve the package name.

## Status
Built and tested: live, offline, cloud (AWS, GCP, Azure), cluster (`--all-nodes`) and Sentinel collection; 30 checks; IAM auth token; skills + installer; telemetry (inactive until configured);
CI and release workflows. See `docs/research/evaluation-sources.md` for exactly what was verified against real servers, what only against an emulator, and what is still unverified
(real ElastiCache/Memorystore/Azure: GCP and Azure were tested against fakes built from the documented API contracts, not the real services; and ElastiCache accepting the IAM token).
