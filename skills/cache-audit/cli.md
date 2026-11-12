# cache-audit script reference

`cache-audit` sends only read commands from a fixed allowlist (`cache-audit doctor commands`) and writes a sanitized snapshot: no key
names, values, hosts, passwords or client names. It never changes anything. Errors print `error:`, `code:` and `help[]`
on stdout; exit code 2 is a usage error, 1 any other failure.

## Connecting, from the least to the most access

- A Prometheus that already scrapes the cache (no Redis password, no network path to the cache):
  `cache-audit doctor --cloud prometheus --prometheus-url <url> --prometheus-selector 'job="<job>"'` (Redis Cloud Pro: `'db="<id>"'`).
  Add `--live` (or any connection flag) to also read the server.
- An offline bundle: `cache-audit doctor script` prints a read-only script (it uses `redis-cli` and its own auth);
  `cache-audit doctor --from-file <output>` parses its output with no network access.
- By name: an exported `REDIS_URL`, or `--profile <name>` after the user ran `cache-audit login <name>` in their own terminal.
- A URL without a password plus `--password-file <path>`, `--password-command "<cmd>"` (a secrets manager), or
  `--env-file <path> [--env-key <NAME>]`. A password on the command line is refused.
- Topology: `--all-nodes` (cluster: every primary, compared), `--sentinel h1:26379,h2:26379 --sentinel-master <name>`.
- Through a port-forward or SSM tunnel: `--tls-servername <real endpoint host>` so the certificate still verifies.

## Commands

- `cache-audit doctor [flags]`  collect a snapshot and list findings (two reads, `--sample` seconds apart, default 60)
- `cache-audit doctor view <file> [--full]`  show a saved snapshot
- `cache-audit doctor script`  print the read-only collection script whose output `--from-file` parses
- `cache-audit doctor access [--deployment <id>]`  what access each deployment needs, what is never needed, how far it was tested
- `cache-audit doctor acl --provider <self|dragonfly|redis-cloud> [--version x.y]`  minimal read-only user
- `cache-audit doctor rules`  every check, its threshold and source; `cache-audit doctor commands`  every command it can send
- `cache-audit login [<name>]`  the user saves a connection in their own terminal (hidden password prompt); no name lists saved names
- `cache-audit login --remove <name>`  delete a saved connection (no terminal needed; a name that is not there is a no-op)
- `cache-audit instructions [--ref <name>|--refs]`  print these instructions (the markdown files next to the script)

### Flags

Run `cache-audit doctor --help` for every `doctor` flag, with what each does and examples, and `cache-audit login --help` for `login`.

