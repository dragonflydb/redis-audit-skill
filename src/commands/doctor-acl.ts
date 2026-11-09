export type AclProvider = "self" | "dragonfly" | "elasticache" | "elasticache-serverless" | "redis-cloud";

interface AclResult {
  provider: AclProvider;
  engine: string;
  version?: string;
  applies_with: string;
  access_string?: string;
  notes: string[];
}

function major(version?: string): number {
  const m = /^(\d+)/.exec(version ?? "");
  return m ? Number(m[1]) : 7;
}

/**
 * Minimal read-only permissions for the commands dfly sends. One unknown command name makes the whole
 * ACL SETUSER fail, so version- and provider-specific lines are generated rather than hand-copied.
 */
export function aclFor(provider: AclProvider, engine: string, version?: string): AclResult {
  const v7 = engine === "valkey" || major(version) >= 7;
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
        applies_with: "redis-cli / valkey-cli as an admin user",
        access_string: `ACL SETUSER dfly-audit on >REPLACE_WITH_ACL_GENPASS_OUTPUT resetkeys resetchannels -@all ${subs.join(" ")}`,
        notes: [
          "generate the password with ACL GENPASS and keep it out of the chat; give dfly a --profile or --password-file instead",
          "the user has no key access: -@all with resetkeys means it can run INFO-style commands but never read a key",
          "SLOWLOG GET and CLIENT LIST are intentionally not granted (they reveal keys and client addresses)",
          "CONFIG GET is intentionally not granted: an ACL cannot limit it to some parameters, so it would let this user read requirepass and masterauth. dfly reads what it needs from INFO and assumes documented defaults for the slow-log settings",
          ...(v7 ? [] : ["Redis below 7.0 has no LATENCY HISTOGRAM or CLUSTER SHARDS; they are omitted"]),
        ],
      };
    case "dragonfly":
      return {
        provider,
        engine: "dragonfly",
        version,
        applies_with: "redis-cli against Dragonfly as an admin user",
        access_string: "ACL SETUSER dfly-audit on >REPLACE_WITH_A_LONG_RANDOM_PASSWORD resetkeys resetchannels -@all +ping +info +dbsize +role",
        notes: [
          "Dragonfly's ACL does not accept command|subcommand rules (tested on df-v2.1), so SLOWLOG, LATENCY and CLUSTER are left out: granting them whole would allow SLOWLOG GET, which returns key names and values",
          "without SLOWLOG LEN the slow-log check reports that it could not run; Dragonfly has no LATENCY HISTOGRAM anyway, so mean time per command comes from INFO",
          "generate the password yourself (for example openssl rand -base64 24) and keep it out of the chat; give dfly a --profile or --password-file",
        ],
      };
    case "elasticache":
      return {
        provider,
        engine,
        version,
        applies_with: "aws elasticache create-user --access-string ... (password is set separately, 16-128 chars)",
        access_string: `on -@all ${subs.join(" ")}`,
        notes: [
          "ElastiCache rejects access strings containing forbidden commands such as CONFIG, and does not accept passwords or reset in the string",
          "dfly reads maxmemory and maxmemory-policy from INFO, so it does not need CONFIG GET",
          "attach the user to a user group on the replication group; or use --cloud aws and no Redis password at all",
        ],
      };
    case "elasticache-serverless":
      return {
        provider,
        engine,
        version,
        applies_with: "aws elasticache create-user --access-string ...",
        access_string: "on -@all +ping +info +dbsize +cluster|info",
        notes: [
          "ElastiCache Serverless does not support LATENCY, MEMORY or SLOWLOG, so they are not requested",
          "--cloud aws does not support Serverless yet, so there is no ECPU or throttling history; connect with --aws-iam --serverless from inside the VPC",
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
          "LATENCY LATEST and ROLE are not supported there; dfly records them as unsupported",
        ],
      };
  }
}
