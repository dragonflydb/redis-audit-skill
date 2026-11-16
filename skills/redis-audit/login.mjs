import { AxiError } from "./axi.mjs";
import { createInterface } from "node:readline";
import { flagHelp, parseFlags, wantsHelp } from "./flags.mjs";
import { buildUrl, listProfiles, PROFILE_NAME, removeProfile, upsertProfile } from "./profiles.mjs";
import { defaultDeps, parseRedisUrl, tilde } from "./credentials.mjs";
import { normalizeEndpoint } from "./redis-cloud-prom.mjs";
import { baseUrl, parseSelector } from "./cloud-prometheus.mjs";
import { providerHint } from "./build.mjs";
const FLAGS = {
    remove: { type: "boolean", desc: "delete the saved connection <name> instead of saving one. Needs no terminal; deleting one that is not there is a no-op" },
    url: { type: "string", desc: "redis:// or rediss:// URL WITHOUT the password (you are asked for it, hidden). Prompted if omitted" },
    "prometheus-url": { type: "string", desc: "the query URL of a Prometheus (or Mimir, Thanos, Grafana Cloud) that scrapes this datastore, WITHOUT credentials: saved with the connection so one `doctor` run also reads 14 days of history. Prompted if omitted (Enter skips)" },
    prometheus: { type: "string", desc: "Redis Cloud Pro: address of the subscription's Prometheus endpoint (Metrics tab, Connect to Prometheus), e.g. 10.0.0.12:8070. It has no password: it is the only way to read CPU. Prompted for Redis Cloud hosts" },
};
const LOGIN_HELP = `redis-audit login — save a datastore connection once, in your own terminal, so an agent can use it by name.

usage:
  redis-audit login                 list saved profile names (never their contents)
  redis-audit login <name>          ask for the URL and password (hidden), and for a Prometheus that scrapes it (optional), save them as profile <name>
  redis-audit login --remove <name> delete the saved connection <name> (no terminal needed)

The password is typed into a hidden prompt: it is never a flag, never printed and never seen by a coding agent.
It is stored in ~/.config/redis-audit/credentials (mode 600). Use it with: redis-audit doctor --profile <name>
Saving needs an interactive terminal: use a separate terminal window. An agent's shell escape may not provide one; if it prints NEEDS_TERMINAL, use a separate window.
Removing needs no terminal.
If a Prometheus scrapes this datastore, give its query URL and how to log in to it (basic auth or a token, typed hidden) when asked, or press Enter to skip.
Then \`doctor --profile <name>\` reads the live instance and 14 days of history in one run. Without a login, \`doctor --cloud prometheus\` reads history alone with a token file.

flags:
${flagHelp(FLAGS)}

examples:
  redis-audit login audit
  redis-audit login staging --url rediss://cache.internal:6380
  redis-audit login --remove audit
  redis-audit login`;
function ask(prompt) {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    return new Promise((resolve) => rl.question(prompt, (a) => (rl.close(), resolve(a.trim()))));
}
function askHidden(prompt) {
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        process.stderr.write(prompt);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");
        let buf = "";
        const done = (fn) => {
            stdin.removeListener("data", onData);
            stdin.setRawMode(false);
            stdin.pause();
            process.stderr.write("\n");
            fn();
        };
        const onData = (chunk) => {
            for (const c of chunk) {
                if (c === "\r" || c === "\n")
                    return done(() => resolve(buf));
                if (c === "\u0003")
                    return done(() => reject(new AxiError("cancelled", "CANCELLED")));
                if (c === "\u007f" || c === "\b")
                    buf = buf.slice(0, -1);
                else
                    buf += c;
            }
        };
        stdin.on("data", onData);
    });
}
function remove(name, withUrl, path) {
    if (withUrl)
        throw new AxiError("--remove deletes a saved connection and takes no --url", "VALIDATION_ERROR", ["redis-audit login --remove <name>"]);
    if (!name)
        throw new AxiError("a profile name is required with --remove", "VALIDATION_ERROR", ["redis-audit login --remove <name>", "Run `redis-audit login` to list the saved names"]);
    if (!PROFILE_NAME.test(name))
        throw new AxiError("profile names use letters, digits, dot, dash and underscore (up to 40)", "VALIDATION_ERROR", ["redis-audit login"]);
    let result;
    try {
        result = removeProfile(path, name);
    }
    catch {
        throw new AxiError("could not update the credentials file", "WRITE_FAILED", [`check the permissions on ${tilde(path)}, or delete the file yourself`]);
    }
    return {
        profile: name,
        state: result.removed ? "removed" : "not_found (no-op)",
        file: tilde(path),
        remaining: result.remaining.length ? result.remaining : "none",
        help: result.removed ? ["Run `redis-audit login <name>` to save a connection again"] : ["Run `redis-audit login` to list the saved names"],
    };
}
export async function loginCommand(args) {
    if (wantsHelp(args)) {
        process.stdout.write(LOGIN_HELP);
        return {};
    }
    const { flags, positionals } = parseFlags("login", args, FLAGS, 1);
    const path = defaultDeps.profilePath;
    const name = positionals[0];
    if (flags.remove)
        return remove(name, flags.url !== undefined, path);
    if (!name) {
        const names = listProfiles(path);
        return {
            profiles: names.length ? names : "none saved yet",
            file: tilde(path),
            help: ["Save one in your own terminal: `redis-audit login <name>` (the password is typed into a hidden prompt)", "Then use it: `redis-audit doctor --profile <name>`"],
        };
    }
    if (!PROFILE_NAME.test(name)) {
        throw new AxiError("profile names use letters, digits, dot, dash and underscore (up to 40)", "VALIDATION_ERROR", ["redis-audit login audit"]);
    }
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw new AxiError("`redis-audit login` needs an interactive terminal so the password is never visible to anything else", "NEEDS_TERMINAL", [
            `ask the user to run \`redis-audit login ${name}\` in their own terminal, then continue with \`redis-audit doctor --profile ${name}\``,
            "do not ask them to paste the password into the chat",
        ]);
    }
    const rawUrl = flags.url ?? (await ask("Datastore URL, without the password (redis://host:6379 or rediss://host:6379): "));
    let target;
    try {
        target = parseRedisUrl(rawUrl);
    }
    catch (e) {
        throw new AxiError(e.message, "BAD_URL", ["use redis://host:port or rediss://host:port"]);
    }
    if (!target.username) {
        const u = await ask("Username (Enter for none or the default user): ");
        if (u)
            target.username = u;
    }
    if (!target.password) {
        const p = await askHidden("Password (hidden, Enter for none): ");
        if (p)
            target.password = p;
    }
    let prometheus;
    const given = flags.prometheus;
    if (given !== undefined || providerHint(target.host) === "redis-cloud") {
        const raw = given ??
            (await ask("Redis Cloud Pro only: Prometheus endpoint (Console > database > Metrics > Connect to Prometheus; it has no password, but answers only inside your peered network). Enter to skip: "));
        if (raw) {
            try {
                prometheus = normalizeEndpoint(raw);
            }
            catch (e) {
                throw new AxiError(e.message, "BAD_PROMETHEUS_ENDPOINT", ["e.g. 10.0.0.12:8070, or run `redis-audit login <name>` again and press Enter to skip"]);
            }
        }
    }
    let promQuery;
    const rawProm = flags["prometheus-url"] ?? (await ask("Prometheus that scrapes this datastore: its query URL, like https://prometheus.example.com:9090 (Enter to skip): "));
    if (rawProm) {
        let url;
        try {
            url = baseUrl(rawProm);
        }
        catch (e) {
            throw new AxiError(e.message, "BAD_PROMETHEUS_URL", ["use the base of the query API, without credentials, e.g. https://prometheus.example.com:9090, or press Enter to skip"]);
        }
        let basic;
        let token;
        const user = await ask("Prometheus username for basic auth (Enter if none, or if it uses a token): ");
        if (user) {
            const pw = await askHidden("Prometheus password (hidden): ");
            basic = `${user}:${pw}`;
        }
        else {
            const t = await askHidden("Prometheus bearer token (hidden, Enter for none): ");
            if (t)
                token = t;
        }
        const tenant = await ask("Prometheus tenant id (Enter if none; only for multi-tenant Mimir): ");
        const rawSel = await ask('Label that picks this datastore, like job="redis-orders" (Enter if unsure): ');
        let selector;
        if (rawSel) {
            try {
                selector = parseSelector(rawSel);
            }
            catch (e) {
                throw new AxiError(e.message, "BAD_PROMETHEUS_SELECTOR", ['e.g. job="redis-orders", or press Enter to let redis-audit list what reports there']);
            }
        }
        promQuery = { url, basic, token, tenant: tenant || undefined, selector };
    }
    const { replaced } = upsertProfile(path, name, buildUrl(target), { prometheus, promQuery });
    return {
        saved: { profile: name, file: tilde(path), mode: "600", replaced, ...(promQuery ? { prometheus_history: "saved (doctor --profile also reads 14 days of history)" } : {}), ...(prometheus ? { redis_cloud_prometheus: "saved (used for CPU when redis-audit runs inside the peered network)" } : {}) },
        help: [`Run \`redis-audit doctor --profile ${name}\` (an agent can run this: it only needs the name)`],
    };
}
