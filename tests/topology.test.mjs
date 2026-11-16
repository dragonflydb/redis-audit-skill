import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "./test-expect.mjs";
const bin = new URL("../skills/redis-audit/redis-audit.mjs", import.meta.url).pathname;
function run(args, env) {
    try {
        return { out: execFileSync("node", [bin, "doctor", "--sample", "1", ...args], { env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), status: 0 };
    }
    catch (e) {
        return { out: e.stdout, status: e.status };
    }
}
// eval "$(node test-servers.mjs cluster)" && node --test topology.test.mjs
const clusterUrl = process.env.REDIS_AUDIT_TEST_CLUSTER_URL;
describe.skipIf(!clusterUrl)("--all-nodes against a real 3-primary cluster", () => {
    const out = join(mkdtempSync(join(tmpdir(), "redis-audit-cl-")), "c.json");
    it("reads every primary and drops all addresses, ports and the password", () => {
        const r = run(["--all-nodes", "--out", out], { REDIS_URL: clusterUrl });
        expect(r.status).toBe(0);
        const text = readFileSync(out, "utf8");
        const snap = JSON.parse(text);
        expect(snap.nodes.map((n) => n.id)).toEqual(["node-0", "node-1", "node-2"]);
        expect(snap.nodes.reduce((s, n) => s + n.slots, 0)).toBe(16384);
        for (const needle of ["localhost", "127.0.0.1", "172.", "17001", "17002", "17003", "cpw"])
            expect(text, needle).not.toContain(needle);
    });
    it("explains itself on a standalone server", () => {
        const standalone = process.env.REDIS_AUDIT_TEST_URL;
        if (!standalone)
            return;
        const r = run(["--all-nodes"], { REDIS_URL: standalone });
        expect(r.out).toContain("NOT_CLUSTER");
    });
});
// eval "$(node test-servers.mjs sentinel)"  (the master must be reachable at the address Sentinel announces)
const sentinel = process.env.REDIS_AUDIT_TEST_SENTINEL;
const sentinelPw = process.env.REDIS_AUDIT_TEST_SENTINEL_PW;
const dataUrl = process.env.REDIS_AUDIT_TEST_SENTINEL_DATA_URL;
describe.skipIf(!sentinel || !dataUrl)("--sentinel", () => {
    it("finds the master through Sentinel, and keeps every address and secret out of the snapshot", () => {
        const out = join(mkdtempSync(join(tmpdir(), "redis-audit-sn-")), "s.json");
        const r = run(["--sentinel", sentinel, "--sentinel-master", "mymaster", "--out", out], { REDIS_URL: dataUrl, REDIS_AUDIT_SENTINEL_PASSWORD: sentinelPw });
        expect(r.status).toBe(0);
        const text = readFileSync(out, "utf8");
        for (const needle of ["datapw", sentinelPw, "127.0.0.1", "placeholder"])
            expect(text, needle).not.toContain(needle);
    });
    it("reports a wrong Sentinel password distinctly", () => {
        const r = run(["--sentinel", sentinel, "--sentinel-master", "mymaster"], { REDIS_URL: dataUrl, REDIS_AUDIT_SENTINEL_PASSWORD: "wrong" });
        expect(r.out).toContain("SENTINEL_AUTH_FAILED");
    });
    it("reports an unknown master name", () => {
        const r = run(["--sentinel", sentinel, "--sentinel-master", "nope"], { REDIS_URL: dataUrl, REDIS_AUDIT_SENTINEL_PASSWORD: sentinelPw });
        expect(r.out).toContain("SENTINEL_NO_MASTER");
    });
});
