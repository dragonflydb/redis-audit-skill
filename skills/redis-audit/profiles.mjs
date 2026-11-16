import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
export const PROFILE_NAME = /^[A-Za-z0-9_.-]{1,40}$/;
/** Names only. Never returns a value, so it is safe to show to an agent. */
export function listProfiles(path) {
    if (!existsSync(path))
        return [];
    const names = [];
    for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
        const m = /^\s*\[(.+)\]\s*$/.exec(raw);
        if (m)
            names.push(m[1]);
    }
    return names;
}
export function buildUrl(t) {
    const host = t.host.includes(":") ? `[${t.host}]` : t.host;
    const auth = t.username || t.password
        ? `${t.username ? encodeURIComponent(t.username) : ""}${t.password ? `:${encodeURIComponent(t.password)}` : ""}@`
        : "";
    return `${t.tls ? "rediss" : "redis"}://${auth}${host}:${t.port}`;
}
/** Adds or replaces one [name] section and keeps every other line as it was. The file is always mode 0600 in a 0700 directory. */
const oneLine = (v) => {
    if (/[\r\n]/.test(v)) throw new Error("a saved value cannot contain a line break");
    return v;
};
/** The Prometheus that scrapes this Redis (query URL and how to log in to it), saved next to the connection. */
function promLines(q) {
    if (!q || !q.url) return [];
    const out = [`prometheus_url=${oneLine(q.url)}`];
    if (q.basic) out.push(`prometheus_basic=${oneLine(q.basic)}`);
    if (q.token) out.push(`prometheus_token=${oneLine(q.token)}`);
    if (q.tenant) out.push(`prometheus_tenant=${oneLine(q.tenant)}`);
    if (q.selector) out.push(`prometheus_selector=${oneLine(q.selector)}`);
    return out;
}
export function upsertProfile(path, name, url, extra = {}) {
    const lines = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : [];
    const out = [];
    let skipping = false;
    let replaced = false;
    for (const line of lines) {
        const sec = /^\s*\[(.+)\]\s*$/.exec(line);
        if (sec) {
            skipping = sec[1] === name;
            if (skipping) {
                replaced = true;
                continue;
            }
        }
        if (!skipping)
            out.push(line);
    }
    while (out.length && out[out.length - 1].trim() === "")
        out.pop();
    if (out.length)
        out.push("");
    out.push(`[${name}]`, `url=${url}`, ...(extra.prometheus ? [`prometheus=${extra.prometheus}`] : []), ...promLines(extra.promQuery), "");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, out.join("\n"), { mode: 0o600 });
    chmodSync(path, 0o600);
    return { replaced };
}
/**
 * Deletes one [name] section and keeps every other. When no saved connection is left the file itself is deleted, so nothing
 * is left behind. Removing a name that is not there changes nothing. Returns names only, never a value.
 */
export function removeProfile(path, name) {
    if (!existsSync(path))
        return { removed: false, remaining: [] };
    const out = [];
    let skipping = false;
    let removed = false;
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        const sec = /^\s*\[(.+)\]\s*$/.exec(line);
        if (sec) {
            skipping = sec[1] === name;
            if (skipping) {
                removed = true;
                continue;
            }
        }
        if (!skipping)
            out.push(line);
    }
    const remaining = out.flatMap((l) => /^\s*\[(.+)\]\s*$/.exec(l)?.[1] ?? []);
    if (!removed)
        return { removed: false, remaining };
    if (remaining.length === 0) {
        rmSync(path);
        return { removed: true, remaining };
    }
    while (out.length && out[out.length - 1].trim() === "")
        out.pop();
    writeFileSync(path, `${out.join("\n")}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return { removed: true, remaining };
}
