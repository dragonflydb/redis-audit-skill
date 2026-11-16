import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "./test-expect.mjs";
import { fixture } from "./test-fixtures.mjs";

// Collector-level regression test for the Celery queue-size reads. In a cluster the three fixed keys live on one shard, so every other shard answers
// MOVED and the audit would report its own errors back as a finding. The collector must not send them there, and must still send them to a standalone server.
const cli = new URL("../skills/redis-audit/redis-audit.mjs", import.meta.url).pathname;
const closers = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

/** A fake Redis that answers the reads the collector makes and records every command name it receives. */
function fakeRedis({ cluster }) {
  const info = fixture("redis-7.raw").replace(/cluster_enabled:\d/, `cluster_enabled:${cluster ? 1 : 0}`);
  const received = [];
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = createServer((s) => {
      sockets.add(s);
      s.on("error", () => {});
      s.on("data", (buf) => {
        const [c, sub] = [...buf.toString().matchAll(/\$\d+\r\n(.*?)\r\n/g)].map((m) => m[1].toUpperCase());
        if (c) received.push(c);
        let out = "-ERR unknown command\r\n";
        if (c === "AUTH") out = "+OK\r\n";
        else if (c === "PING") out = "+PONG\r\n";
        else if (c === "INFO") out = `$${Buffer.byteLength(info)}\r\n${info}\r\n`;
        else if (c === "DBSIZE" || (c === "SLOWLOG" && sub === "LEN") || ["LLEN", "ZCARD", "HLEN"].includes(c)) out = ":0\r\n";
        else if (c === "CONFIG" || (c === "LATENCY" && sub === "HISTOGRAM")) out = "*0\r\n";
        s.write(out);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      closers.push(
        () =>
          new Promise((r) => {
            for (const x of sockets) x.destroy();
            server.close(() => r());
          }),
      );
      resolve({ port: server.address().port, received });
    });
  });
}

// Async on purpose: the fake server lives in this process, so a blocking spawn would stop it from answering the CLI.
const audit = (port) =>
  new Promise((resolve) => {
    const h = mkdtempSync(join(tmpdir(), "redis-audit-broker-"));
    mkdirSync(join(h, ".config", "redis-audit"), { recursive: true });
    const out = join(h, "snap.json");
    execFile(
      process.execPath,
      [cli, "doctor", "--url", `redis://127.0.0.1:${port}`, "--sample", "3", "--out", out],
      { encoding: "utf8", env: { PATH: process.env.PATH, HOME: h }, timeout: 60_000 },
      (err) => resolve({ status: err ? (err.code ?? 1) : 0, snap: err ? undefined : JSON.parse(readFileSync(out, "utf8")) }),
    );
  });

describe("the Celery queue-size reads", () => {
  it("are not sent to a cluster-enabled server, and no broker data is recorded", async () => {
    const { port, received } = await fakeRedis({ cluster: true });
    const r = await audit(port);
    expect(r.status).toBe(0);
    expect(received).toContain("INFO");
    for (const c of ["LLEN", "ZCARD", "HLEN"]) expect(received, c).not.toContain(c);
    expect(r.snap.nodes[0].extras.t0.broker).toBeUndefined();
    const f = r.snap.findings.find((x) => x.rule === "CELERY-BROKER");
    expect(f.status).toBe("ok");
    expect(f.summary).toMatch(/does not apply/);
  });
  it("are sent to a standalone server, and the sizes are recorded", async () => {
    const { port, received } = await fakeRedis({ cluster: false });
    const r = await audit(port);
    expect(r.status).toBe(0);
    for (const c of ["LLEN", "ZCARD", "HLEN"]) expect(received, c).toContain(c);
    expect(r.snap.nodes[0].extras.t0.broker).toEqual({ celery_queue: 0, unacked_index: 0, unacked: 0 });
  });
});
