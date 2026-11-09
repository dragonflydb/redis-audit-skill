# Dragonfly compatibility facts used by this skill

Source: Dragonfly docs, read 2026-10-29. The compatibility page was last updated 2026-10-27 and states
"Verification: Dragonfly v2.0.0; Redis 8.6.4". These facts go stale: before writing a checklist, re-open
https://www.dragonflydb.io/docs/command-reference/compatibility and confirm any item you rely on.
"Fully supported does not imply byte-for-byte identical behavior" (same page).

## Different on Dragonfly (documented)

| Area | What the docs say | URL |
|---|---|---|
| AOF | "Currently, Dragonfly does not support AOF." BGREWRITEAOF and WAITAOF are unsupported. Snapshots (SAVE, BGSAVE, `--snapshot_cron`, `--dbfilename`, `--dir`) replace it. | https://www.dragonflydb.io/docs/managing-dragonfly/aof , /backups |
| Undeclared Lua keys | "Dragonfly forbids accessing undeclared keys from scripts" (`script tried accessing undeclared key`). Opt in with `--!df flags=allow-undeclared-keys--` in the script, `--default_lua_flags=allow-undeclared-keys`, or `SCRIPT FLAGS <sha> allow-undeclared-keys`. Undeclared-key scripts stop other operations while they run. | /managing-dragonfly/scripting |
| Lua version | Lua 5.4 (5.4.4), not 5.1. `load()` is text-only; `rawset`, `setmetatable`, `getmetatable` are restricted. | /managing-dragonfly/scripting , github docs/differences.md |
| Lua reply limits | Nested tables capped at 128 levels (`reached lua stack limit`); oversized replies error (`reached lua reply size limit`). | github docs/differences.md |
| Lua float replies | `legacy-float` script flag exists "to return floats as integers". | /managing-dragonfly/flags |
| Functions | FCALL and FUNCTION * are unsupported. SCRIPT DEBUG and SCRIPT KILL are unsupported. | compatibility page |
| Redis modules | MODULE LOAD, LOADEX, UNLOAD unsupported: external modules cannot be loaded. Built-in JSON.*, BF.*, CMS.*, TOPK.* and partial FT.* exist. RedisGraph: not supported. | compatibility page |
| Search | FT.CREATE, FT.SEARCH, FT.AGGREGATE, FT.HYBRID are only partially supported. | compatibility page |
| Observability commands | All LATENCY * unsupported; MEMORY DOCTOR unsupported; OBJECT ENCODING/FREQ/IDLETIME/REFCOUNT unsupported. Tools that call these (for example `redis-cli --hotkeys`, LATENCY monitoring) will not work. | compatibility page |
| Multi-DB | SELECT works (`--dbnum`, default 16). Multi-shard cluster mode supports only database 0. SWAPDB unsupported. | /managing-dragonfly/cluster-mode |
| Cluster | Two modes: emulated single-shard, or multi-shard with `--cluster_mode=yes`. Dragonfly provides only a data plane: no control plane, health checking, failover or slot migration orchestration. Most CLUSTER write subcommands are unsupported (ADDSLOTS, FAILOVER, MEET, SETSLOT...). | /managing-dragonfly/cluster-mode |
| Failover | FAILOVER command unsupported. | compatibility page |
| Eviction | `--cache_mode` plus its own adaptive algorithm; docs do not map it to Redis `maxmemory-policy` names. | github README, /flags |
| Limits | Strings 256 MB; expirations limited to 8 years; ms expirations above 2^28 rounded to seconds; `keys_output_limit` default 8192 truncates KEYS output. | github docs/differences.md , /flags |
| Partial commands | SET (IFEQ/IFNE/IFDEQ/IFDNE options), XADD/XREADGROUP/XTRIM/XSETID newer options, CLIENT KILL (MAXAGE, SKIPME, USER), CLIENT TRACKING (BCAST, PREFIX, REDIRECT), COPY (DB), FLUSHALL/FLUSHDB (ASYNC), MEMORY USAGE (SAMPLES ignored), BITOP (ANDOR, DIFF, ONE). | compatibility page |
| Unsupported commands | MIGRATE, LCS, CLIENT GETREDIR/NO-EVICT/NO-TOUCH/REPLY/TRACKINGINFO/UNBLOCK, COMMAND DOCS/GETKEYS/LIST, LOLWUT, PFDEBUG, PFSELFTEST, MEMORY PURGE. | compatibility page |

## Works as documented ("Fully supported", still worth a test)

Strings, hashes, lists, sets, sorted sets, pub/sub (incl. sharded), MULTI/EXEC/WATCH, blocking list/zset
commands, most Streams commands, ACL, CONFIG GET/SET, SLOWLOG, INFO, REPLICAOF/ROLE/WAIT, SAVE/BGSAVE, TLS flags.

## NOT STATED in the docs read: always mark "needs a test", never "works"

- Redis Sentinel support (no SENTINEL commands in the compatibility table; the HA page was not read).
- Loading a Redis RDB file (docs only mention Valkey `VALKEY080` RDB headers on load).
- A `#!lua flags=...` shebang (Dragonfly documents `--!df flags=` instead).
- Which commands are disallowed inside scripts.
- Cross-slot (CROSSSLOT) behaviour in multi-shard mode.
- Keyspace notifications.
- Field-level INFO differences, and which `maxmemory-policy` values are accepted.
- Known-limitations page (linked, not read): https://www.dragonflydb.io/docs/managing-dragonfly/known-limitations

## Doc inconsistencies to resolve against the running build

`dbfilename` default (`dump` vs `dump-{timestamp}`), `cluster_mode` default (emulated when unset?), TDIGEST/TS listed
as both modules and "TBD / Unsupported", and the README's stale "Redis 5.0 API" claim.
