import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "./test-expect.mjs";
import { collectPrometheus } from "../skills/redis-audit/cloud-prometheus.mjs";
import { resolveTarget } from "../skills/redis-audit/credentials.mjs";
import { upsertProfile } from "../skills/redis-audit/profiles.mjs";
import { startPromFake } from "./test-fake-prometheus.mjs";
import { fixture } from "./test-fixtures.mjs";

// A login can also hold the Prometheus that scrapes the Redis (query URL and how to log in to it), so one `doctor --profile` run reads
// the live instance and 14 days of history together.
const cli = new URL("../skills/redis-audit/redis-audit.mjs", import.meta.url).pathname;
const REDIS_PW = "redisSecret-4821";
const PROM_PW = "promSecret-7305";

const closers = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

function fakeRedis() {
  const info = fixture("redis-7.raw");
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = createServer((s) => {
      sockets.add(s);
      s.on("error", () => {});
      s.on("data", (buf) => {
        const [c, sub] = [...buf.toString().matchAll(/\$\d+\r\n(.*?)\r\n/g)].map((m) => m[1].toUpperCase());
        let out = "-ERR unknown command\r\n";
        if (c === "AUTH") out = "+OK\r\n";
        else if (c === "PING") out = "+PONG\r\n";
        else if (c === "INFO") out = `$${Buffer.byteLength(info)}\r\n${info}\r\n`;
        else if (c === "DBSIZE" || (c === "SLOWLOG" && sub === "LEN")) out = ":0\r\n";
        else if (c === "CONFIG" || (c === "LATENCY" && sub === "HISTOGRAM")) out = "*0\r\n";
        s.write(out);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      closers.push(() => new Promise((r) => { for (const x of sockets) x.destroy(); server.close(() => r()); }));
      resolve(server.address().port);
    });
  });
}

const home = () => {
  const h = mkdtempSync(join(tmpdir(), "redis-audit-home-"));
  mkdirSync(join(h, ".config", "redis-audit"), { recursive: true });
  return { h, profilePath: join(h, ".config", "redis-audit", "credentials") };
};
// Async on purpose: the fake servers live in this process, so a blocking spawn would stop them from answering the CLI.
const run = (h, args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [cli, "doctor", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: h }, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr }),
    );
  });

describe("a login that also holds a Prometheus", () => {
  it("saves the query URL, its login, tenant and selector next to the connection (file stays 600), and hands them back", () => {
    const { h, profilePath } = home();
    upsertProfile(profilePath, "audit", `redis://:${REDIS_PW}@127.0.0.1:6379`, {
      promQuery: { url: "https://prom.example.com:9090", basic: `grafana:${PROM_PW}`, tenant: "42", selector: 'job="redis-orders"' },
    });
    upsertProfile(profilePath, "plain", "redis://127.0.0.1:6379");
    expect(statSync(profilePath).mode & 0o777).toBe(0o600);
    const deps = { env: {}, runCommand: () => "", profilePath };
    expect(resolveTarget({ profile: "audit" }, deps).promQuery).toEqual({
      url: "https://prom.example.com:9090",
      basic: `grafana:${PROM_PW}`,
      token: undefined,
      tenant: "42",
      selector: 'job="redis-orders"',
    });
    expect(resolveTarget({ profile: "plain" }, deps).promQuery).toBeUndefined();
    expect(readFileSync(profilePath, "utf8")).toContain("[plain]");
    expect(h.length).toBeGreaterThan(0);
  });

  it("refuses a saved value with a line break instead of writing a second setting into the file", () => {
    const { profilePath } = home();
    expect(() => upsertProfile(profilePath, "x", "redis://h:6379", { promQuery: { url: "http://p:9090", basic: "u:p\nurl=redis://evil:6379" } })).toThrow(/line break/);
  });

  it("the collector logs in with saved basic auth or a saved token, and says so when it is refused", async () => {
    const withBasic = await startPromFake({ flavor: "redis", auth: { basic: `grafana:${PROM_PW}` } });
    closers.push(() => withBasic.close());
    const ok = await collectPrometheus({ url: withBasic.url, basic: `grafana:${PROM_PW}`, days: 14, env: {} });
    expect(ok.data.history_days).toBeGreaterThan(13);
    await expect(collectPrometheus({ url: withBasic.url, basic: "grafana:wrong", days: 14, env: {} })).rejects.toMatchObject({ code: "PROM_AUTH_FAILED" });
    const withToken = await startPromFake({ flavor: "redis", auth: { bearer: "tok-9" } });
    closers.push(() => withToken.close());
    expect((await collectPrometheus({ url: withToken.url, token: "tok-9", days: 14, env: {} })).data.history_days).toBeGreaterThan(13);
    await expect(collectPrometheus({ url: withToken.url, token: "tok-9", basic: "a:b", days: 14, env: {} })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("`doctor --profile` reads the live instance AND the history in one run, and neither secret reaches the output or the snapshot", async () => {
    const redisPort = await fakeRedis();
    const prom = await startPromFake({ flavor: "redis", auth: { basic: `grafana:${PROM_PW}` } });
    closers.push(() => prom.close());
    const { h, profilePath } = home();
    upsertProfile(profilePath, "audit", `redis://:${REDIS_PW}@127.0.0.1:${redisPort}`, { promQuery: { url: prom.url, basic: `grafana:${PROM_PW}` } });
    const out = join(h, "snap.json");
    const r = await run(h, ["--profile", "audit", "--sample", "3", "--out", out]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/history_days: 1[34]/); // the Prometheus history is in the same report as the live read
    expect(r.stdout).toMatch(/target:/);
    const snap = readFileSync(out, "utf8");
    expect(snap).toContain('"cloud"');
    expect(snap).toContain('"nodes"');
    for (const text of [r.stdout, r.stderr, snap]) {
      expect(text).not.toContain(PROM_PW);
      expect(text).not.toContain(REDIS_PW);
    }
  });

  it("a history that cannot be read does not stop the live audit: it says so for the person and the snapshot only records that it failed", async () => {
    const redisPort = await fakeRedis();
    const prom = await startPromFake({ flavor: "redis", auth: { basic: `grafana:${PROM_PW}` } });
    closers.push(() => prom.close());
    const { h, profilePath } = home();
    upsertProfile(profilePath, "audit", `redis://:${REDIS_PW}@127.0.0.1:${redisPort}`, { promQuery: { url: prom.url, basic: "grafana:not-the-password" } });
    const out = join(h, "snap.json");
    const r = await run(h, ["--profile", "audit", "--sample", "3", "--out", out]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/target:/);
    expect(r.stderr).toMatch(/prometheus history not read/);
    const snap = readFileSync(out, "utf8");
    expect(snap).toContain("prometheus_history_unavailable");
    expect(snap).not.toContain('"cloud"');
    expect(snap).not.toContain("not-the-password");
  });
});
