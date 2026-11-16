import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "./test-expect.mjs";
// Needs a live password-protected Redis: eval "$(node test-servers.mjs redis)" && node --test integration.test.mjs
const url = process.env.REDIS_AUDIT_TEST_URL;
const aclUrl = process.env.REDIS_AUDIT_TEST_ACL_URL;
const bin = new URL("../skills/redis-audit/redis-audit.mjs", import.meta.url).pathname;
describe.skipIf(!url)("doctor against a live Redis", () => {
    const out = join(mkdtempSync(join(tmpdir(), "redis-audit-it-")), "snap.json");
    const run = (args) => execFileSync("node", [bin, ...args], { env: { ...process.env, REDIS_URL: url }, encoding: "utf8" });
    it("writes a snapshot with the fields the audit needs", () => {
        const stdout = run(["doctor", "--sample", "2", "--out", out]);
        expect(stdout).toContain("privacy:");
        const snap = JSON.parse(readFileSync(out, "utf8"));
        const n = snap.nodes[0];
        expect(snap.schema).toBe("redis-audit.snapshot/v1");
        expect(n.t1.memory.used_memory).toBeGreaterThan(0);
        // test-servers.mjs starts Redis with 64 MB; Dragonfly needs 256 MB per thread, so its run passes REDIS_AUDIT_TEST_MAXMEMORY_MB
        expect(n.t1.memory.maxmemory).toBe(Number(process.env.REDIS_AUDIT_TEST_MAXMEMORY_MB ?? 64) * 1024 * 1024);
        expect(n.t1.role).toBe("master");
        expect(n.derived.ops_per_sec).toBeDefined();
        expect(n.derived.evictions_per_sec).toBeDefined();
        expect(n.t1.stats.keyspace_hits).toBeDefined();
    });
    it("contains no password, host, port or key names", () => {
        const text = readFileSync(out, "utf8");
        const u = new URL(url);
        for (const needle of [decodeURIComponent(u.password), u.hostname, `:${u.port}`, "TOPSECRETVALUE", "alice", "ACME-9912", "invoice", "run_id"]) {
            expect(text, needle).not.toContain(needle);
        }
    });
    it("fails with auth_required and a hint when no password is given", () => {
        const noPw = url.replace(/:\/\/:[^@]*@/, "://");
        let stdout = "";
        try {
            execFileSync("node", [bin, "doctor", "--sample", "1"], { env: { ...process.env, REDIS_URL: noPw }, encoding: "utf8" });
        }
        catch (e) {
            stdout = e.stdout;
        }
        expect(stdout).toContain("AUTH_REQUIRED");
        expect(stdout).not.toContain("s3cretPassw0rd");
    });
    it("fails with AUTH_FAILED on a wrong password without echoing it", () => {
        const bad = url.replace("s3cretPassw0rd", "wrongPass123");
        let stdout = "";
        let status = 0;
        try {
            execFileSync("node", [bin, "doctor", "--sample", "1"], { env: { ...process.env, REDIS_URL: bad }, encoding: "utf8" });
        }
        catch (e) {
            stdout = e.stdout;
            status = e.status;
        }
        expect(stdout).toContain("AUTH_FAILED");
        expect(stdout).not.toContain("wrongPass123");
        expect(status).toBe(1);
    });
    it.skipIf(!aclUrl)("completes an audit with the generated minimal ACL user and a password file", () => {
        const target = new URL(aclUrl);
        const password = decodeURIComponent(target.password);
        target.password = "";
        const dir = mkdtempSync(join(tmpdir(), "redis-audit-acl-"));
        const passwordFile = join(dir, "password");
        const snapshotFile = join(dir, "snapshot.json");
        writeFileSync(passwordFile, password, { mode: 0o600 });
        const stdout = run(["doctor", "--url", target.toString(), "--password-file", passwordFile, "--sample", "2", "--out", snapshotFile]);
        expect(stdout).toContain("privacy:");
        expect(stdout).not.toContain(password);
        const text = readFileSync(snapshotFile, "utf8");
        const snap = JSON.parse(text);
        expect(snap.schema).toBe("redis-audit.snapshot/v1");
        expect(snap.nodes[0].t1.memory.used_memory).toBeGreaterThan(0);
        expect(snap.unavailable.some((p) => p.section.startsWith("CONFIG GET") && p.reason === "denied")).toBe(true);
        for (const needle of [password, target.hostname, "TOPSECRETVALUE", "alice", "ACME-9912", "invoice", "run_id"])
            expect(text, needle).not.toContain(needle);
    });
});
