import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Target } from "./url.js";

export const PROFILE_NAME = /^[A-Za-z0-9_.-]{1,40}$/;

/** Names only. Never returns a value, so it is safe to show to an agent. */
export function listProfiles(path: string): string[] {
  if (!existsSync(path)) return [];
  const names: string[] = [];
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*\[(.+)\]\s*$/.exec(raw);
    if (m) names.push(m[1]);
  }
  return names;
}

export function buildUrl(t: Target): string {
  const host = t.host.includes(":") ? `[${t.host}]` : t.host;
  const auth =
    t.username || t.password
      ? `${t.username ? encodeURIComponent(t.username) : ""}${t.password ? `:${encodeURIComponent(t.password)}` : ""}@`
      : "";
  return `${t.tls ? "rediss" : "redis"}://${auth}${host}:${t.port}`;
}

/** Adds or replaces one [name] section and keeps every other line as it was. The file is always mode 0600 in a 0700 directory. */
export function upsertProfile(path: string, name: string, url: string): { replaced: boolean } {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/) : [];
  const out: string[] = [];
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
    if (!skipping) out.push(line);
  }
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  if (out.length) out.push("");
  out.push(`[${name}]`, `url=${url}`, "");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, out.join("\n"), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { replaced };
}
