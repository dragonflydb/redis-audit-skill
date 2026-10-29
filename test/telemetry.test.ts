import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { telemetryEnabled, trackDoctor, type TelemetryEnv } from "../src/telemetry.js";

interface Hit { url: string; body: Record<string, unknown> & { properties: Record<string, unknown> } }
let server: Server | undefined;
afterEach(() => server?.close());

async function collector(): Promise<{ host: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      hits.push({ url: req.url!, body: JSON.parse(raw) });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { host: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, hits };
}

const mk = (over: Partial<TelemetryEnv>): { t: TelemetryEnv; err: string[] } => {
  const err: string[] = [];
  return { err, t: { env: {}, dir: mkdtempSync(join(tmpdir(), "dfly-tel-")), key: "phc_test", host: "http://127.0.0.1:9", fetchImpl: fetch, stderr: (s) => err.push(s), ...over } };
};

describe("telemetry", () => {
  it("is completely inactive without a project token: no network, no notice, no id file", async () => {
    const { hits, host } = await collector();
    const { t, err } = mk({ key: "", host });
    await trackDoctor({ ok: true, mode: "live" }, t);
    expect(hits).toHaveLength(0);
    expect(err).toHaveLength(0);
    expect(existsSync(join(t.dir, "telemetry.json"))).toBe(false);
  });

  it("first run: one notice on stderr and two events; later runs: one event, no notice", async () => {
    const { hits, host } = await collector();
    const { t, err } = mk({ host });
    await trackDoctor({ ok: true, mode: "live" }, t);
    expect(err.join("")).toMatch(/anonymous usage pings/);
    expect(err.join("")).toMatch(/DFLY_TELEMETRY=0/);
    expect(hits.map((h) => h.body.event)).toEqual(["cli_first_run", "doctor_finished"]);
    await trackDoctor({ ok: false, mode: "cloud", errorCode: "AWS_ACCESS_DENIED" }, t);
    expect(hits.map((h) => h.body.event)).toEqual(["cli_first_run", "doctor_finished", "doctor_finished"]);
    expect(err).toHaveLength(1);
    expect(hits[0].body.distinct_id).toBe(hits[2].body.distinct_id); // stable anonymous id
  });

  it("sends exactly the documented fields and nothing else", async () => {
    const { hits, host } = await collector();
    const { t } = mk({ host });
    await trackDoctor({ ok: false, mode: "offline", errorCode: "NOT_REDIS" }, t);
    const done = hits.find((h) => h.body.event === "doctor_finished")!;
    expect(hits[0].url).toBe("/i/v0/e/");
    expect(Object.keys(done.body).sort()).toEqual(["api_key", "distinct_id", "event", "properties", "timestamp"]);
    expect(Object.keys(done.body.properties).sort()).toEqual(["$process_person_profile", "error_code", "mode", "node_major", "ok", "os", "version"]);
    expect(done.body.properties.$process_person_profile).toBe(false);
    expect(done.body.distinct_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([["DFLY_TELEMETRY", "0"], ["DFLY_TELEMETRY", "false"], ["DFLY_TELEMETRY", "off"], ["DO_NOT_TRACK", "1"], ["DO_NOT_TRACK", "true"]])("%s=%s disables it", async (k, v) => {
    const { hits, host } = await collector();
    const { t, err } = mk({ host, env: { [k]: v } });
    expect(telemetryEnabled(t)).toBe(false);
    await trackDoctor({ ok: true, mode: "live" }, t);
    expect(hits).toHaveLength(0);
    expect(err).toHaveLength(0);
  });

  it("never throws or hangs when the server is down or slow", async () => {
    const slow = createServer(() => undefined); // never answers
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    const host = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    const { t } = mk({ host });
    const t0 = Date.now();
    await expect(trackDoctor({ ok: true, mode: "live" }, t)).resolves.toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(5000);
    slow.closeAllConnections();
    slow.close();
    const down = mk({ host: "http://127.0.0.1:1" });
    await expect(trackDoctor({ ok: true, mode: "live" }, down.t)).resolves.toBeUndefined();
  });
});

describe("telemetry in the real CLI", () => {
  it("a failed run reports only the error code: the unreachable host, port and URL never leave the machine", async () => {
    const { hits, host } = await collector();
    const home = mkdtempSync(join(tmpdir(), "dfly-home-"));
    const bin = new URL("../bin/dfly.js", import.meta.url).pathname;
    // execFileSync would block the event loop that serves the collector, so run the CLI asynchronously.
    const { execFile } = await import("node:child_process");
    const out = await new Promise<string>((resolve) => {
      execFile("node", [bin, "doctor", "--sample", "1"], { env: { PATH: process.env.PATH!, HOME: home, REDIS_URL: "redis://:supersecretpw@db-primary.internal.example:6399", DFLY_POSTHOG_KEY: "phc_test", DFLY_POSTHOG_HOST: host } }, (_e, stdout) => resolve(stdout));
    });
    expect(out).toContain("UNREACHABLE");
    const done = hits.find((h) => h.body.event === "doctor_finished")!;
    expect(done.body.properties).toMatchObject({ ok: false, error_code: "UNREACHABLE", mode: "live" });
    const everything = JSON.stringify(hits);
    for (const needle of ["supersecretpw", "db-primary", "internal.example", "6399", "redis://"]) expect(everything, needle).not.toContain(needle);
    void execFileSync;
  }, 20000);
});
