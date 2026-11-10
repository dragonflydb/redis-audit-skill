# dfly CLI reference

`dfly` sends only read commands from a fixed allowlist (`dfly doctor commands`) and writes a sanitized snapshot: no key
names, values, hosts, passwords or client names. It never changes anything. Errors print `error:`, `code:` and `help[]`
on stdout; exit code 2 is a usage error, 1 any other failure.

## Connecting, from the least to the most access

- A managed cache, with the user's own cloud login (no Redis password, no network path to the cache):
  `dfly doctor --cloud aws --replication-group <id> --region <r> [--aws-profile <p>]`,
  `dfly doctor --cloud gcp --project <p> --location <region> --instance <id>`,
  `dfly doctor --cloud azure --azure-resource-id <arm id>`. Add `--live` (or any connection flag) to also read the server.
- An offline bundle: `dfly doctor script` prints a read-only script (it uses `redis-cli`/`valkey-cli` and their own auth);
  `dfly doctor --from-file <output>` parses its output with no network access.
- By name: an exported `REDIS_URL`, or `--profile <name>` after the user ran `dfly login <name>` in their own terminal.
- A URL without a password plus `--password-file <path>`, `--password-command "<cmd>"` (a secrets manager), or
  `--env-file <path> [--env-key <NAME>]`. A password on the command line is refused.
- Topology: `--all-nodes` (cluster: every primary, compared), `--sentinel h1:26379,h2:26379 --sentinel-master <name>`.
- Through a port-forward or SSM tunnel: `--tls-servername <real endpoint host>` so the certificate still verifies.
- ElastiCache IAM auth: `--url rediss://<endpoint>:6379 --aws-iam --aws-cache-name <name> --user <iam-user-id> --region <r>`
  (a 15-minute token made locally; add `--serverless` for ElastiCache Serverless).

## Commands

- `dfly doctor [flags]`  collect a snapshot and list findings (two reads, `--sample` seconds apart, default 60)
- `dfly doctor view <file> [--full]`  show a saved snapshot
- `dfly doctor script`  print the read-only collection script whose output `--from-file` parses
- `dfly doctor access [--deployment <id>]`  what access each deployment needs, what is never needed, how far it was tested
- `dfly doctor acl --provider <self|dragonfly|elasticache|elasticache-serverless|redis-cloud> [--engine redis|valkey] [--version x.y]`  minimal read-only user
- `dfly doctor iam-policy --cloud aws|gcp|azure`  the read-only cloud permissions
- `dfly doctor rules`  every check, its threshold and source; `dfly doctor commands`  every command it can send
- `dfly login [<name>]`  the user saves a connection in their own terminal (hidden password prompt); no name lists saved names
- `dfly login --remove <name>`  delete a saved connection (no terminal needed; a name that is not there is a no-op)
- `dfly skills show [--ref <name>]`  these instructions; `dfly skills [install|uninstall]`  install them into an agent; `dfly skills`  where they are installed

<!-- BEGIN GENERATED: flags (scripts/gen-skill.mjs; do not edit by hand) -->
### `doctor` flags

- `--aws-iam`  ElastiCache IAM auth: use a short-lived token as the password (needs TLS, --aws-cache-name and --user)
- `--aws-cache-name <string>`  replication group id or serverless cache name, for --aws-iam (case does not matter)
- `--serverless`  with --aws-iam: the cache is ElastiCache Serverless
- `--cloud <string>`  aws | gcp | azure | prometheus: read configuration and 14 days of metrics from the provider (or from a Prometheus/Mimir that scrapes the server) with your own credentials; no Redis password needed
- `--prometheus-url <string>`  with --cloud prometheus: base URL of the query API (Prometheus, Mimir, Thanos, VictoriaMetrics, Grafana Cloud), without credentials; PROMETHEUS_URL is used when it is not given
- `--prometheus-selector <string>`  label matchers that pick the one cache, e.g. job="redis-orders" (required when several caches report to the same Prometheus)
- `--prometheus-token-file <string>`  file holding a bearer token for the query API (or set DFLY_PROMETHEUS_TOKEN)
- `--prometheus-basic-file <string>`  file holding user:password for HTTP basic auth to the query API
- `--prometheus-tenant <string>`  tenant id sent as X-Scope-OrgID (multi-tenant Mimir and Cortex)
- `--project <string>`  GCP project id (with --cloud gcp)
- `--location <string>`  GCP region, e.g. us-central1 (with --cloud gcp)
- `--instance <string>`  Memorystore instance or cluster id (with --cloud gcp)
- `--gcp-product <string>`  redis | redis-cluster | valkey (default: detect)
- `--azure-resource-id <string>`  ARM id of the cache: /subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Cache/redis|redisEnterprise/<name> (with --cloud azure)
- `--subscription <string>`  Azure subscription id (alternative to --azure-resource-id)
- `--resource-group <string>`  Azure resource group (alternative to --azure-resource-id)
- `--name <string>`  Azure cache name (alternative to --azure-resource-id)
- `--azure-product <string>`  redis (Azure Cache for Redis, default) | redisEnterprise (Azure Managed Redis)
- `--replication-group <string>`  ElastiCache replication group id (with --cloud aws)
- `--cache-cluster <string>`  ElastiCache cache cluster id, for non-replicated clusters (with --cloud aws)
- `--region <string>`  AWS region (or set AWS_REGION)
- `--aws-profile <string>`  AWS profile for credentials (SSO/assume-role profiles work)
- `--days <number>`  days of provider metrics to read (default 14, 1-60)
- `--live`  with --cloud: also read the server itself (uses REDIS_URL or the other connection flags)
- `--from-file <string>`  parse output of `dfly doctor script` (or a bare INFO ALL dump) instead of connecting; no network access
- `--url <string>`  redis:// or rediss:// URL without a password (passwords on the command line are refused; use --profile, --password-file or REDIS_URL)
- `--profile <string>`  named section in ~/.config/dfly/credentials (must be chmod 600)
- `--password-file <string>`  file containing only the password
- `--url-file <string>`  file containing only the URL
- `--password-command <string>`  command that prints the password (e.g. a secrets manager)
- `--env-file <string>`  .env file to read the URL from (never printed)
- `--env-key <string>`  variable name in the env file (default REDIS_URL)
- `--user <string>`  ACL username
- `--tls-ca <string>`  CA certificate file
- `--tls-cert <string>`  client certificate (mTLS)
- `--tls-key <string>`  client key (mTLS)
- `--tls-servername <string>`  SNI/verification name; use when connecting through a port-forward
- `--tls-insecure`  skip certificate verification (recorded in the snapshot)
- `--sentinel <string>`  Sentinel addresses host:port,host:port; dfly asks them for the current master (the Redis URL's password is for the data node)
- `--sentinel-master <string>`  master name as configured in Sentinel (required with --sentinel)
- `--sentinel-password-file <string>`  file containing the Sentinel password (or set DFLY_SENTINEL_PASSWORD)
- `--all-nodes`  cluster mode: read every primary (found via CLUSTER SHARDS) and compare shards; addresses are never saved
- `--sample <number>`  seconds between the two reads (default 60, 1-300)
- `--timeout <number>`  per-command timeout in seconds (default 10)
- `--slo-ms <number>`  your p99 latency objective in ms; without it latency is only checked for O(N) commands
- `--thresholds <string>`  JSON file overriding rule thresholds (see `dfly doctor rules`)
- `--out <string>`  snapshot path (default ./dfly-snapshot-<UTC time>.json)
- `--json`  print the snapshot JSON to stdout instead of the summary
<!-- END GENERATED: flags -->
