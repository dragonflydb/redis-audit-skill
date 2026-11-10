import { AxiError } from "axi-sdk-js";
import { createInterface } from "node:readline";
import { flagHelp, parseFlags, wantsHelp, type FlagSpecs } from "../output/flags.js";
import { tilde } from "../output/tilde.js";
import { defaultDeps } from "../redis/credentials.js";
import { buildUrl, listProfiles, PROFILE_NAME, removeProfile, upsertProfile } from "../redis/profiles.js";
import { parseRedisUrl } from "../redis/url.js";

const FLAGS: FlagSpecs = {
  remove: { type: "boolean", desc: "delete the saved connection <name> instead of saving one. Needs no terminal; deleting one that is not there is a no-op" },
  url: { type: "string", desc: "redis:// or rediss:// URL WITHOUT the password (you are asked for it, hidden). Prompted if omitted" },
};

const LOGIN_HELP = `dfly login — save a Redis/Valkey connection once, in your own terminal, so an agent can use it by name.

usage:
  dfly login                 list saved profile names (never their contents)
  dfly login <name>          ask for the URL and password (hidden), save them as profile <name>
  dfly login --remove <name> delete the saved connection <name> (no terminal needed)

The password is typed into a hidden prompt: it is never a flag, never printed and never seen by a coding agent.
It is stored in ~/.config/dfly/credentials (mode 600). Use it with: dfly doctor --profile <name>
Saving needs an interactive terminal: use a separate terminal window. An agent's shell escape may not provide one; if it prints NEEDS_TERMINAL, use a separate window.
Removing needs no terminal.
Managed caches (ElastiCache, Memorystore, Azure) usually need no login at all: dfly doctor --cloud aws|gcp|azure uses your cloud login.

flags:
${flagHelp(FLAGS)}

examples:
  dfly login prod
  dfly login staging --url rediss://cache.internal:6380
  dfly login --remove prod
  dfly login`;


function ask(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  return new Promise((resolve) => rl.question(prompt, (a) => (rl.close(), resolve(a.trim()))));
}

function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const done = (fn: () => void) => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") return done(() => resolve(buf));
        if (c === "\u0003") return done(() => reject(new AxiError("cancelled", "CANCELLED")));
        if (c === "\u007f" || c === "\b") buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.on("data", onData);
  });
}

function remove(name: string | undefined, withUrl: boolean, path: string): Record<string, unknown> {
  if (withUrl) throw new AxiError("--remove deletes a saved connection and takes no --url", "VALIDATION_ERROR", ["dfly login --remove <name>"]);
  if (!name) throw new AxiError("a profile name is required with --remove", "VALIDATION_ERROR", ["dfly login --remove <name>", "Run `dfly login` to list the saved names"]);
  if (!PROFILE_NAME.test(name)) throw new AxiError("profile names use letters, digits, dot, dash and underscore (up to 40)", "VALIDATION_ERROR", ["dfly login"]);
  let result: { removed: boolean; remaining: string[] };
  try {
    result = removeProfile(path, name);
  } catch {
    throw new AxiError("could not update the credentials file", "WRITE_FAILED", [`check the permissions on ${tilde(path)}, or delete the file yourself`]);
  }
  return {
    profile: name,
    state: result.removed ? "removed" : "not_found (no-op)",
    file: tilde(path),
    remaining: result.remaining.length ? result.remaining : "none",
    help: result.removed ? ["Run `dfly login <name>` to save a connection again"] : ["Run `dfly login` to list the saved names"],
  };
}

export async function loginCommand(args: string[]): Promise<Record<string, unknown>> {
  if (wantsHelp(args)) {
    process.stdout.write(LOGIN_HELP);
    return {};
  }
  const { flags, positionals } = parseFlags("login", args, FLAGS, 1);
  const path = defaultDeps.profilePath;
  const name = positionals[0];

  if (flags.remove) return remove(name, flags.url !== undefined, path);
  if (!name) {
    const names = listProfiles(path);
    return {
      profiles: names.length ? names : "none saved yet",
      file: tilde(path),
      help: ["Save one in your own terminal: `dfly login <name>` (the password is typed into a hidden prompt)", "Then use it: `dfly doctor --profile <name>`"],
    };
  }
  if (!PROFILE_NAME.test(name)) {
    throw new AxiError("profile names use letters, digits, dot, dash and underscore (up to 40)", "VALIDATION_ERROR", ["dfly login prod"]);
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new AxiError("`dfly login` needs an interactive terminal so the password is never visible to anything else", "NEEDS_TERMINAL", [
      `ask the user to run \`dfly login ${name}\` in their own terminal, then continue with \`dfly doctor --profile ${name}\``,
      "do not ask them to paste the password into the chat",
    ]);
  }

  const rawUrl = (flags.url as string | undefined) ?? (await ask("Redis URL, without the password (redis://host:6379 or rediss://host:6379): "));
  let target;
  try {
    target = parseRedisUrl(rawUrl);
  } catch (e) {
    throw new AxiError((e as Error).message, "BAD_URL", ["use redis://host:port or rediss://host:port"]);
  }
  if (!target.username) {
    const u = await ask("Username (Enter for none or the default user): ");
    if (u) target.username = u;
  }
  if (!target.password) {
    const p = await askHidden("Password (hidden, Enter for none): ");
    if (p) target.password = p;
  }
  const { replaced } = upsertProfile(path, name, buildUrl(target));
  return {
    saved: { profile: name, file: tilde(path), mode: "600", replaced },
    help: [`Run \`dfly doctor --profile ${name}\` (an agent can run this: it only needs the name)`],
  };
}
