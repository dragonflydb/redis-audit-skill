function major(version) {
    const m = /^(\d+)/.exec(version ?? "");
    return m ? Number(m[1]) : 7;
}
/**
 * Minimal read-only permissions for the commands cache-audit sends. One unknown command name makes the whole
 * ACL SETUSER fail, so version- and provider-specific lines are generated rather than hand-copied.
 */
export function aclFor(provider, engine, version) {
    const v7 = major(version) >= 7;
    const subs = [
        "+ping",
        "+info",
        "+dbsize",
        "+role",
        "+slowlog|len",
        "+latency|latest",
        ...(v7 ? ["+latency|histogram"] : []),
        "+cluster|info",
        ...(v7 ? ["+cluster|shards"] : []),
    ];
    switch (provider) {
        case "self":
            return {
                provider,
                engine,
                version,
                applies_with: "redis-cli as an admin user",
                access_string: `ACL SETUSER cache-audit on >REPLACE_WITH_ACL_GENPASS_OUTPUT resetkeys resetchannels -@all ${subs.join(" ")}`,
                notes: [
                    "generate the password with ACL GENPASS and keep it out of the chat; give cache-audit a --profile or --password-file instead",
                    "the user has no key access: -@all with resetkeys means it can run INFO-style commands but never read a key",
                    "SLOWLOG GET and CLIENT LIST are intentionally not granted (they reveal keys and client addresses)",
                    "CONFIG GET is intentionally not granted: an ACL cannot limit it to some parameters, so it would let this user read requirepass and masterauth. cache-audit reads what it needs from INFO and assumes documented defaults for the slow-log settings",
                    ...(v7 ? [] : ["Redis below 7.0 has no LATENCY HISTOGRAM or CLUSTER SHARDS; they are omitted"]),
                ],
            };
        case "dragonfly":
            return {
                provider,
                engine: "dragonfly",
                version,
                applies_with: "redis-cli against Dragonfly as an admin user",
                access_string: "ACL SETUSER cache-audit on >REPLACE_WITH_A_LONG_RANDOM_PASSWORD resetkeys resetchannels -@all +ping +info +dbsize +role",
                notes: [
                    "Dragonfly's ACL does not accept command|subcommand rules (tested on df-v2.1), so SLOWLOG, LATENCY and CLUSTER are left out: granting them whole would allow SLOWLOG GET, which returns key names and values",
                    "without SLOWLOG LEN the slow-log check reports that it could not run; Dragonfly has no LATENCY HISTOGRAM anyway, so mean time per command comes from INFO",
                    "generate the password yourself (for example openssl rand -base64 24) and keep it out of the chat; give cache-audit a --profile or --password-file",
                ],
            };
        case "redis-cloud":
            return {
                provider,
                engine,
                version,
                applies_with: "Redis Cloud console (Data Access Control)",
                notes: [
                    "ACL SETUSER is not supported on Redis Cloud; create a read-only role and user in the console",
                    "LATENCY LATEST and ROLE are not supported there; cache-audit records them as unsupported",
                ],
            };
    }
}
