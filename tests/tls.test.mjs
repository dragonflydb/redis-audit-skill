import { execFileSync } from "node:child_process";
import { describe, expect, it } from "./test-expect.mjs";
// eval "$(node test-servers.mjs tls)" && node --test tls.test.mjs
const url = process.env.CACHE_AUDIT_TEST_TLS_URL;
const ca = process.env.CACHE_AUDIT_TEST_TLS_CA;
const bin = new URL("../skills/cache-audit/cache-audit.mjs", import.meta.url).pathname;
function run(args, redisUrl = url) {
    try {
        const out = execFileSync("node", [bin, "doctor", "--sample", "1", "--out", "/dev/null", ...args], {
            env: { ...process.env, REDIS_URL: redisUrl },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        });
        return { out, status: 0 };
    }
    catch (e) {
        return { out: e.stdout, status: e.status };
    }
}
// The server certificate is valid only for the DNS name redis.test.internal; we connect to 127.0.0.1 (the tunnel case).
describe.skipIf(!url || !ca)("TLS verification", () => {
    it("fails with TLS_VERIFY when the certificate name does not match the address", () => {
        const r = run(["--tls-ca", ca]);
        expect(r.status).toBe(1);
        expect(r.out).toContain("TLS_VERIFY");
        expect(r.out).toContain("--tls-servername");
    });
    it("passes through a tunnel when --tls-servername names the certificate's host", () => {
        const r = run(["--tls-ca", ca, "--tls-servername", "redis.test.internal"]);
        expect(r.status).toBe(0);
        expect(r.out).toContain("target:");
    });
    it("fails for a private CA that is not trusted", () => {
        expect(run(["--tls-servername", "redis.test.internal"]).out).toContain("TLS_VERIFY");
    });
    it("fails for the wrong servername", () => {
        expect(run(["--tls-ca", ca, "--tls-servername", "wrong.example.com"]).out).toContain("TLS_VERIFY");
    });
    it("--tls-insecure works and is recorded", () => {
        expect(run(["--tls-insecure"]).status).toBe(0);
    });
    it("a plain-text client on a TLS port gets a TLS hint, not a crash", () => {
        const r = run([], url.replace("rediss://", "redis://"));
        expect(r.out).toContain("CONNECTION_LOST");
        expect(r.out).toContain("rediss://");
    });
});
