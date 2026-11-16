# redis-audit script reference

`redis-audit` audits Redis, Valkey, and Dragonfly using a fixed read-only allowlist (`redis-audit doctor commands`) and writes a sanitized snapshot: no key
names, values, hosts, passwords or client names. It never changes anything. Errors print `error:`, `code:` and `help[]`
on stdout; exit code 2 is a usage error, 1 any other failure.

## Connecting, from the least to the most access

- A Prometheus that already scrapes the cache (no Redis password, no network path to the cache):
  `redis-audit doctor --cloud prometheus --prometheus-url <url> --prometheus-selector 'job="<job>"'` (Redis Cloud Pro: `'db="<id>"'`).
  Add `--live` (or any connection flag) to also read the server.
- An offline bundle: `redis-audit doctor script` prints a read-only script (it uses `redis-cli` and its own auth);
  `redis-audit doctor --from-file <output>` parses its output with no network access.
- By name: an exported `REDIS_URL`, or `--profile <name>` after the user ran `redis-audit login <name>` in their own terminal.
- A URL without a password plus `--password-file <path>`, `--password-command "<cmd>"` (a secrets manager), or
  `--env-file <path> [--env-key <NAME>]`. A password on the command line is refused.
- Topology: `--all-nodes` (cluster: every primary, compared), `--sentinel h1:26379,h2:26379 --sentinel-master <name>`.
- Through a port-forward or SSM tunnel: `--tls-servername <real endpoint host>` so the certificate still verifies.

## Commands

- `redis-audit doctor [flags]`  collect a snapshot and list findings (two reads, `--sample` seconds apart, default 60)
- `redis-audit doctor view <file> [--full]`  show a saved snapshot
- `redis-audit doctor script`  print the read-only collection script whose output `--from-file` parses
- `redis-audit doctor access [--deployment <id>]`  what access each deployment needs, what is never needed, how far it was tested
- `redis-audit doctor acl --provider <self|dragonfly|redis-cloud> [--version x.y]`  minimal read-only user
- `redis-audit doctor rules`  every check, its threshold and source; `redis-audit doctor commands`  every command it can send
- `redis-audit report <snapshot> [--code <findings.json>] [--out <file>]`  write a health report (markdown) with a scorecard; `redis-audit report --check <file>`  check it after the text is filled in
- `redis-audit login [<name>]`  the user saves a connection in their own terminal (hidden password prompt); no name lists saved names
- `redis-audit login --remove <name>`  delete a saved connection (no terminal needed; a name that is not there is a no-op)
- `redis-audit instructions [--ref <name>|--refs]`  print these instructions (the markdown files next to the script)

### Flags

Run `redis-audit doctor --help` for every `doctor` flag, with what each does and examples, and `redis-audit login --help` for `login`.
