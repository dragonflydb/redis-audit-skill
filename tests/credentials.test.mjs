import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "./test-expect.mjs";
import { resolveTarget } from "../skills/cache-audit/credentials.mjs";
import { parseRedisUrl } from "../skills/cache-audit/credentials.mjs";
const dir = mkdtempSync(join(tmpdir(), "cache-audit-cred-"));
const deps = (over = {}) => ({
    env: {},
    runCommand: () => "",
    profilePath: join(dir, "credentials"),
    ...over,
});
describe("parseRedisUrl", () => {
    it("parses user, encoded password, tls and port", () => {
        expect(parseRedisUrl("rediss://app:p%40ss@cache.example.com:6380")).toEqual({
            host: "cache.example.com",
            port: 6380,
            username: "app",
            password: "p@ss",
            tls: true,
        });
    });
    it("does not echo the URL in errors", () => {
        expect(() => parseRedisUrl("http://:secret@x")).toThrow(/scheme/);
        try {
            parseRedisUrl("http://:secret@x");
        }
        catch (e) {
            expect(e.message).not.toContain("secret");
        }
    });
});
describe("resolveTarget", () => {
    it("reads a profile with 0600 permissions", () => {
        const p = join(dir, "credentials");
        writeFileSync(p, "[prod]\nurl=rediss://:pw1@r.example.com:6380\n");
        chmodSync(p, 0o600);
        const r = resolveTarget({ profile: "prod" }, deps());
        expect(r).toMatchObject({ host: "r.example.com", port: 6380, password: "pw1", tls: true, source: "profile:prod" });
    });
    it("refuses a group/world-readable profile", () => {
        const p = join(dir, "credentials");
        chmodSync(p, 0o644);
        expect(() => resolveTarget({ profile: "prod" }, deps())).toThrow(/readable by other users/);
        chmodSync(p, 0o600);
    });
    it("uses a password file with a password-less URL", () => {
        const f = join(dir, "pw");
        writeFileSync(f, "filepw\n");
        const r = resolveTarget({ url: "rediss://h:6380", passwordFile: f }, deps());
        expect(r).toMatchObject({ host: "h", port: 6380, tls: true, password: "filepw" });
    });
    it("runs --password-command", () => {
        const r = resolveTarget({ url: "redis://h", passwordCommand: "op read x" }, deps({ runCommand: () => "cmdpw\n" }));
        expect(r.password).toBe("cmdpw");
    });
    it("reads the URL from an env file without printing it", () => {
        const f = join(dir, ".env");
        writeFileSync(f, "OTHER=1\nexport REDIS_URL='redis://:envpw@e.example.com:6379'\n");
        const r = resolveTarget({ envFile: f }, deps());
        expect(r).toMatchObject({ host: "e.example.com", password: "envpw", source: "env-file" });
    });
    it("falls back to environment variables", () => {
        const r = resolveTarget({}, deps({ env: { REDIS_URL: "redis://:ambient@a.example.com" } }));
        expect(r).toMatchObject({ host: "a.example.com", password: "ambient", source: "env:REDIS_URL" });
    });
    it("refuses a password on the command line, and points at cache-audit login", () => {
        try {
            resolveTarget({ url: "redis://:argvpw@x.example.com" }, deps());
            expect.unreachable();
        }
        catch (e) {
            expect(e.code).toBe("SECRET_IN_ARGV");
            expect(e.message).not.toContain("argvpw");
            expect(e.help.join(" ")).toMatch(/cache-audit login/);
        }
    });
    it("accepts a URL without a password on the command line", () => {
        expect(resolveTarget({ url: "rediss://x.example.com:6380" }, deps())).toMatchObject({ host: "x.example.com", tls: true, password: undefined });
    });
    it("fails with usable hints when nothing is given", () => {
        try {
            resolveTarget({}, deps());
            expect.unreachable();
        }
        catch (e) {
            expect(e.code).toBe("NO_TARGET");
            expect(e.help.length).toBeGreaterThan(0);
        }
    });
    it("never puts the password in an error message", () => {
        try {
            resolveTarget({ url: "http://:topsecret@x" }, deps());
        }
        catch (e) {
            expect(e.message).not.toContain("topsecret");
        }
    });
});
