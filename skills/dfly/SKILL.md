---
name: dfly
description: How to use the dfly CLI (npx -y @dragonflydb/dfly) to collect a read-only, sanitized snapshot of a running Redis/Valkey/ElastiCache and list findings. Use when asked to check a running Redis, take a snapshot, or find out which dfly command to run.
---

# dfly CLI

`dfly` reads a Redis you already run and writes a sanitized snapshot. It sends only read commands from a fixed
allowlist (`dfly doctor commands`). Key names, values, hosts, passwords and client names are never saved.
It never creates, changes or deletes anything. Run it with `npx -y @dragonflydb/dfly ...`.

## Credentials: never ask the user to paste a password into the chat

Ask for a **name or path**, not a secret. In order of preference:
- `--profile <name>`: a section in `~/.config/dfly/credentials` (the user creates it; the file must be `chmod 600`)
- `--password-file <path>`, `--url-file <path>`, `--password-command "<cmd>"`, `--env-file <path> --env-key <NAME>`
- an environment variable the user already exported: `REDIS_URL`
A secret in `--url`/`--password` still works but is recorded as a warning and ends up in shell history and transcripts.

## Commands

- `npx -y @dragonflydb/dfly doctor [flags]`  collect a snapshot and list findings (two reads of the server, `--sample` seconds apart, default 60)
- `npx -y @dragonflydb/dfly doctor --cloud aws --replication-group <id> --region <r> [--aws-profile <p>]`  **start here for ElastiCache**:
  reads node type, configuration and 14 days of CloudWatch with the user's own AWS credentials. No Redis password and no
  network path to the cache are needed. Add a connection flag (`--url`, `--profile`...) to also read the server itself.
  Needs the AWS SDK: if dfly says so, run the exact `npx -y -p ... ` command it prints.
- `npx -y @dragonflydb/dfly doctor --cloud gcp --project <p> --location <region> --instance <id>`  Memorystore for Redis, Redis Cluster or Valkey (detected automatically)
- `npx -y @dragonflydb/dfly doctor --cloud azure --azure-resource-id /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis/<name>`  Azure Cache for Redis
  (or `.../redisEnterprise/<name>` for Azure Managed Redis; `--subscription --resource-group --name` also work)
- `npx -y @dragonflydb/dfly doctor script > collect.sh` then `npx -y @dragonflydb/dfly doctor --from-file bundle.txt`  when Redis is only reachable from
  another host: the user runs the read-only script there and hands back the output
- `npx -y @dragonflydb/dfly doctor --all-nodes`  cluster mode: read every primary and compare shards (addresses are never saved)
- `npx -y @dragonflydb/dfly doctor --sentinel h1:26379,h2:26379 --sentinel-master <name>`  find the master through Sentinel
- `npx -y @dragonflydb/dfly doctor view <file> [--full]`  show a saved snapshot
- `npx -y @dragonflydb/dfly doctor rules`  every check, its basis (sourced or heuristic) and thresholds
- `npx -y @dragonflydb/dfly doctor commands`  every command doctor can send
- `npx -y @dragonflydb/dfly doctor acl --provider <self|elasticache|elasticache-serverless|redis-cloud> [--engine redis|valkey] [--version x.y]`
  print the minimal read-only ACL for a dedicated audit user (give this to the person who administers Redis)
- `npx -y @dragonflydb/dfly doctor iam-policy --cloud aws|gcp|azure`  print the read-only permissions each `--cloud` mode needs
- `npx -y @dragonflydb/dfly skills install [<name>...] [--agent claude-code|gemini-cli|agents]`  install review skills into the agent

<!-- BEGIN GENERATED: flags (scripts/gen-skill.mjs; do not edit by hand) -->
### `doctor` flags

- `--aws-iam`  ElastiCache IAM auth: use a short-lived token as the password (needs TLS, --aws-cache-name and --user)
- `--aws-cache-name <string>`  replication group id or serverless cache name, for --aws-iam (case does not matter)
- `--serverless`  with --aws-iam: the cache is ElastiCache Serverless
- `--cloud <string>`  aws | gcp | azure: read configuration and 14 days of metrics from the provider with your own credentials (no Redis password needed)
- `--project <string>`  GCP project id (with --cloud gcp)
- `--location <string>`  GCP region, e.g. us-central1 (with --cloud gcp)
- `--instance <string>`  Memorystore instance or cluster id (with --cloud gcp)
- `--gcp-product <string>`  redis | redis-cluster | valkey (default: detect)
- `--azure-resource-id <string>`  ARM id of the cache: /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis|redisEnterprise/<name> (with --cloud azure)
- `--subscription <string>`  Azure subscription id (alternative to --azure-resource-id)
- `--resource-group <string>`  Azure resource group (alternative to --azure-resource-id)
- `--name <string>`  Azure cache name (alternative to --azure-resource-id)
- `--azure-product <string>`  redis (Azure Cache for Redis, default) | redisEnterprise (Azure Managed Redis)
- `--azure-api-version <string>`  override the ARM api-version for the cache resource
- `--replication-group <string>`  ElastiCache replication group id (with --cloud aws)
- `--cache-cluster <string>`  ElastiCache cache cluster id, for non-replicated clusters (with --cloud aws)
- `--region <string>`  AWS region (or set AWS_REGION)
- `--aws-profile <string>`  AWS profile for credentials (SSO/assume-role profiles work)
- `--days <number>`  days of provider metrics to read (default 14, 1-60)
- `--aws-endpoint <string>`  override the AWS API endpoint (for tests against an emulator)
- `--live`  with --cloud: also read the server itself (uses REDIS_URL or the other connection flags)
- `--from-file <string>`  parse output of `dfly doctor script` (or a bare INFO ALL dump) instead of connecting; no network access
- `--url <string>`  redis:// or rediss:// URL (a password in argv is recorded as a warning; prefer REDIS_URL or --profile)
- `--profile <string>`  named section in ~/.config/dfly/credentials (must be chmod 600)
- `--password-file <string>`  file containing only the password
- `--url-file <string>`  file containing only the URL
- `--password-command <string>`  command that prints the password (e.g. a secrets manager)
- `--password-stdin`  read the password from stdin
- `--url-stdin`  read the URL from stdin
- `--env-file <string>`  .env file to read the URL from (never printed)
- `--env-key <string>`  variable name in the env file (default REDIS_URL)
- `--host <string>`  host (with --port)
- `--port <number>`  port (default 6379)
- `--user <string>`  ACL username
- `--password <string>`  password (avoid: ends up in shell history and agent transcripts)
- `--tls`  use TLS (implied by rediss://)
- `--tls-ca <string>`  CA certificate file
- `--tls-cert <string>`  client certificate (mTLS)
- `--tls-key <string>`  client key (mTLS)
- `--tls-servername <string>`  SNI/verification name; use when connecting through a port-forward
- `--tls-insecure`  skip certificate verification (recorded in the snapshot)
- `--sentinel <string>`  Sentinel addresses host:port,host:port; dfly asks them for the current master (the Redis URL's password is for the data node)
- `--sentinel-master <string>`  master name as configured in Sentinel (required with --sentinel)
- `--sentinel-password-file <string>`  file containing the Sentinel password (or set DFLY_SENTINEL_PASSWORD)
- `--all-nodes`  cluster mode: read every primary (found via CLUSTER SHARDS) and compare shards; addresses are never saved
- `--strict-secrets`  refuse to run if a secret was passed in argv
- `--sample <number>`  seconds between the two reads (default 60, 1-300)
- `--timeout <number>`  per-command timeout in seconds (default 10)
- `--slo-ms <number>`  your p99 latency objective in ms; without it latency is only checked for O(N) commands
- `--thresholds <string>`  JSON file overriding rule thresholds (see `dfly doctor rules`)
- `--out <string>`  snapshot path (default ./dfly-snapshot-<UTC time>.json)
- `--json`  print the snapshot JSON to stdout instead of the summary
<!-- END GENERATED: flags -->

## Any agent harness

These instructions are plain markdown and work in any harness that can run a shell command. `npx -y @dragonflydb/dfly skills show <name>`
prints a skill's instructions (add `--refs` for its reference files), so nothing needs to be installed. If your harness sandbox blocks
network access (some default to it), install once with `npm i -g @dragonflydb/dfly` and run `dfly ...` instead of `npx -y @dragonflydb/dfly ...`.
Persistent setup for the user, if they want it: `dfly skills install --format agents-md` adds a short pointer block to `AGENTS.md`
(read by most harnesses), or `--format cursor-rule`, or `--agent claude-code|gemini-cli|agents` for SKILL.md directories.

## Reaching the instance

ElastiCache and Memorystore are only reachable from inside their network, so pick by what the user has:
1. **Cloud credentials on their machine** -> `--cloud aws|gcp|azure` (no Redis password, no network path, and 14 days of history, which "is it oversized?"
   needs). The CLI uses the user's own login (`aws sso login`, `gcloud auth login`, `az login`) or a token they export themselves
   (`DFLY_GCP_ACCESS_TOKEN`, `DFLY_AZURE_ACCESS_TOKEN`), so the agent never has to handle a secret. GCP and Azure need no extra packages.
2. **A host inside the network** -> run `dfly` there, or have them run `dfly doctor script` there and send back the output.
3. **A port-forward** (SSM `AWS-StartPortForwardingSessionToRemoteHost`, SSH `-L`, kubectl relay pod) -> pass `--tls-servername <real endpoint host>` so certificate checks pass.
ElastiCache IAM users: `--aws-iam --aws-cache-name <name> --user <iam-user-id>` with a `rediss://` URL (15-minute token, generated locally).

## After a snapshot

Follow `npx -y @dragonflydb/dfly skills show redis-cost-audit` to explain it, `npx -y @dragonflydb/dfly skills show cache-code-review --refs` for the code, and
`npx -y @dragonflydb/dfly skills show dragonfly-migration-check --refs` only if they are weighing a move. Errors print `error:`, `code:` and `help[]` on stdout; exit code 2 is a usage error.
