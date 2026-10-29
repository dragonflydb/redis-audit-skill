import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { POSTHOG_HOST, POSTHOG_KEY } from "./telemetry-config.js";
import { VERSION } from "./version.js";

/**
 * Anonymous usage pings: "someone ran dfly, and did it work". Allowed properties are fixed in ALLOWED below.
 * Never sent: hosts, URLs, key names, numbers from your server, file paths, cloud ids, error text.
 * Opt out with DFLY_TELEMETRY=0 (also honours DO_NOT_TRACK=1). Nothing is ever written to stdout.
 */
export type Mode = "live" | "offline" | "cloud" | "cluster" | "sentinel" | "other";

const ALLOWED = new Set(["version", "ok", "error_code", "mode", "os", "node_major"]);

export interface TelemetryEnv {
  env: Record<string, string | undefined>;
  dir: string;
  key: string;
  host: string;
  fetchImpl: typeof fetch;
  stderr: (s: string) => void;
}

export const defaultTelemetryEnv = (): TelemetryEnv => ({
  env: process.env,
  dir: join(homedir(), ".config", "dfly"),
  key: process.env.DFLY_POSTHOG_KEY ?? POSTHOG_KEY,
  host: process.env.DFLY_POSTHOG_HOST ?? POSTHOG_HOST,
  fetchImpl: fetch,
  stderr: (s) => process.stderr.write(s),
});

export function telemetryEnabled(t: TelemetryEnv): boolean {
  if (!t.key) return false;
  if (/^(0|false|off|no)$/i.test(t.env.DFLY_TELEMETRY ?? "")) return false;
  if (/^(1|true|yes|on)$/i.test(t.env.DO_NOT_TRACK ?? "")) return false;
  return true;
}

function identity(t: TelemetryEnv): { id: string; first: boolean } {
  const file = join(t.dir, "telemetry.json");
  try {
    if (existsSync(file)) {
      const j = JSON.parse(readFileSync(file, "utf8")) as { id?: string };
      if (j.id && /^[0-9a-f-]{36}$/.test(j.id)) return { id: j.id, first: false };
    }
  } catch {
    /* fall through and create a new one */
  }
  const id = randomUUID();
  try {
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ id }), { mode: 0o600 });
  } catch {
    /* cannot persist: treat as first run each time, still anonymous */
  }
  return { id, first: true };
}

async function send(t: TelemetryEnv, id: string, event: string, props: Record<string, string | number | boolean | undefined>): Promise<void> {
  const properties: Record<string, unknown> = { $process_person_profile: false };
  for (const [k, v] of Object.entries(props)) if (ALLOWED.has(k) && v !== undefined) properties[k] = v;
  try {
    await t.fetchImpl(`${t.host.replace(/\/$/, "")}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: t.key, event, distinct_id: id, properties, timestamp: new Date().toISOString() }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    /* telemetry must never affect the command */
  }
}

/** Record the outcome of a doctor run. Prints a one-line notice on stderr the first time. */
export async function trackDoctor(result: { ok: boolean; errorCode?: string; mode: Mode }, t: TelemetryEnv = defaultTelemetryEnv()): Promise<void> {
  if (!telemetryEnabled(t)) return;
  const { id, first } = identity(t);
  const base = { version: VERSION, os: platform(), node_major: Number(process.versions.node.split(".")[0]) };
  if (first) {
    t.stderr("dfly sends anonymous usage pings (version, os, success or failure). It never sends hosts, passwords, key names or any data from your server. Opt out: DFLY_TELEMETRY=0\n");
    await send(t, id, "cli_first_run", base);
  }
  await send(t, id, "doctor_finished", { ...base, ok: result.ok, error_code: result.errorCode, mode: result.mode });
}
