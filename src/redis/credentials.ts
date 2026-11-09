import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tilde } from "../output/tilde.js";
import { parseRedisUrl, type Target } from "./url.js";

export class CredentialError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly help: string[] = [],
  ) {
    super(message);
  }
}

interface CredentialInput {
  /** a URL WITHOUT a password: passwords on the command line are refused */
  url?: string;
  user?: string;
  profile?: string;
  passwordFile?: string;
  urlFile?: string;
  passwordCommand?: string;
  envFile?: string;
  envKey?: string;
}

export interface Deps {
  env: Record<string, string | undefined>;
  runCommand: (cmd: string) => string;
  profilePath: string;
}

export const defaultDeps: Deps = {
  env: process.env,
  runCommand: (cmd) => execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
  profilePath: join(homedir(), ".config", "dfly", "credentials"),
};

export interface Resolved extends Target {
  /** Where the secret came from, by name. Never the secret. */
  source: string;
  tlsCa?: string;
}

function readSecretFile(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    throw new CredentialError(`could not read ${what}`, "CREDENTIAL_FILE", [
      `check that the ${what} exists and is readable: dfly doctor --help`,
    ]);
  }
}

function parseIni(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let cur = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      cur = sec[1];
      out[cur] = {};
      continue;
    }
    const i = line.indexOf("=");
    if (i > 0 && cur) out[cur][line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function fromEnvFile(path: string, key: string): string {
  const text = readSecretFile(path, "env file");
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(raw);
    if (m && m[1] === key) return m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  throw new CredentialError(`${key} not found in the env file`, "CREDENTIAL_MISSING", [
    "pass --env-key <NAME> with the variable that holds the URL",
  ]);
}

/**
 * Resolve where to connect and how to authenticate. Explicit sources win over ambient environment.
 * The agent should only ever need to pass a profile name, a file path, or a command name.
 */
export function resolveTarget(input: CredentialInput, deps: Deps = defaultDeps): Resolved {
  let base: Target | undefined;
  let source = "";
  let tlsCa: string | undefined;
  let password: string | undefined;
  let username: string | undefined = input.user;

  const fromUrl = (url: string, src: string) => {
    try {
      base = parseRedisUrl(url);
    } catch (e) {
      throw new CredentialError((e as Error).message, "BAD_URL", ["use redis://host:port or rediss://host:port"]);
    }
    source = src;
  };

  if (input.profile) {
    let st;
    try {
      st = statSync(deps.profilePath);
    } catch {
      throw new CredentialError("no credentials file found", "PROFILE_MISSING", [
        `create ${tilde(deps.profilePath)} with a [${input.profile}] section (url=... or host/port/password)`,
      ]);
    }
    if (st.mode & 0o077) {
      throw new CredentialError("credentials file is readable by other users", "PROFILE_PERMISSIONS", [
        `chmod 600 ${tilde(deps.profilePath)}`,
      ]);
    }
    const sec = parseIni(readFileSync(deps.profilePath, "utf8"))[input.profile];
    if (!sec) throw new CredentialError(`profile "${input.profile}" not found`, "PROFILE_MISSING");
    if (sec.url) fromUrl(sec.url, `profile:${input.profile}`);
    else {
      base = {
        host: sec.host ?? "127.0.0.1",
        port: sec.port ? Number(sec.port) : 6379,
        username: sec.username,
        password: sec.password,
        tls: sec.tls === "true",
      };
      source = `profile:${input.profile}`;
    }
    tlsCa = sec.ca;
  } else if (input.urlFile) {
    fromUrl(readSecretFile(input.urlFile, "url file"), "url-file");
  } else if (input.envFile) {
    fromUrl(fromEnvFile(input.envFile, input.envKey ?? "REDIS_URL"), "env-file");
  }

  if (input.passwordFile) {
    password = readSecretFile(input.passwordFile, "password file");
    source ||= "password-file";
  } else if (input.passwordCommand) {
    try {
      password = deps.runCommand(input.passwordCommand).trim();
    } catch {
      throw new CredentialError("password command failed", "PASSWORD_COMMAND", [
        "run the command yourself to check it prints the password to stdout",
      ]);
    }
    source ||= "password-command";
  }

  if (!base) {
    const envUrl = deps.env.DFLY_REDIS_URL ?? deps.env.REDIS_URL;
    if (input.url) {
      fromUrl(input.url, "url");
      if (base!.password) {
        throw new CredentialError("a password was passed on the command line", "SECRET_IN_ARGV", [
          "save it once in your own terminal with `dfly login <name>`, then use --profile <name>",
          "or pass the URL without the password plus --password-file <path> or --password-command <cmd>, or export REDIS_URL",
        ]);
      }
    } else if (envUrl) {
      fromUrl(envUrl, deps.env.DFLY_REDIS_URL ? "env:DFLY_REDIS_URL" : "env:REDIS_URL");
    } else {
      throw new CredentialError("no Redis target given", "NO_TARGET", [
        "REDIS_URL=rediss://host:6379 dfly doctor",
        "dfly doctor --profile <name>",
      ]);
    }
  }

  const t = base as Target;
  password ??= t.password ?? deps.env.DFLY_REDIS_PASSWORD ?? deps.env.REDISCLI_AUTH ?? deps.env.VALKEYCLI_AUTH;
  username ??= t.username;

  return {
    host: t.host,
    port: t.port,
    username,
    password,
    tls: t.tls,
    source,
    tlsCa,
  };
}
