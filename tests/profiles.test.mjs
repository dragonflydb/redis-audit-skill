import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "./test-expect.mjs";
import { buildUrl, listProfiles, removeProfile, upsertProfile } from "../skills/cache-audit/profiles.mjs";
import { parseRedisUrl } from "../skills/cache-audit/credentials.mjs";
const file = () => join(mkdtempSync(join(tmpdir(), "cache-audit-prof-")), "sub", "credentials");
describe("profiles", () => {
    it("creates the file 0600, round-trips an awkward password through the resolver's parser", () => {
        const p = file();
        const url = buildUrl({ host: "cache.example.com", port: 6380, username: "app", password: "p@ss:/w#rd%", tls: true });
        upsertProfile(p, "prod", url);
        expect(statSync(p).mode & 0o777).toBe(0o600);
        expect(parseRedisUrl(readFileSync(p, "utf8").match(/url=(.*)/)[1])).toMatchObject({ password: "p@ss:/w#rd%", username: "app", tls: true, port: 6380 });
    });
    it("replaces one section and keeps the others and any comments", () => {
        const p = file();
        upsertProfile(p, "a", "redis://:one@h1:6379");
        writeFileSync(p, `# mine\n${readFileSync(p, "utf8")}`, { mode: 0o644 });
        upsertProfile(p, "b", "redis://:two@h2:6379");
        expect(upsertProfile(p, "a", "redis://:three@h1:6379").replaced).toBe(true);
        const text = readFileSync(p, "utf8");
        expect(text).toContain("# mine");
        expect(text.match(/\[a\]/g)).toHaveLength(1);
        expect(text).toContain("three");
        expect(text).not.toContain("one");
        expect(text).toContain("two");
        expect(statSync(p).mode & 0o777).toBe(0o600);
    });
    it("lists names only, never values", () => {
        const p = file();
        upsertProfile(p, "prod", "redis://:topsecret@h:6379");
        upsertProfile(p, "stage", "redis://:alsosecret@h:6379");
        expect(listProfiles(p)).toEqual(["prod", "stage"]);
        expect(JSON.stringify(listProfiles(p))).not.toMatch(/secret/);
    });
    it("brackets IPv6 hosts", () => {
        expect(buildUrl({ host: "::1", port: 6379, tls: false })).toBe("redis://[::1]:6379");
    });
});
describe("removeProfile", () => {
    it("removes one connection, keeps the others and the file's own permissions, and lists names only", () => {
        const p = file();
        upsertProfile(p, "a", "redis://:one@h1:6379");
        upsertProfile(p, "b", "redis://:two@h2:6379");
        const r = removeProfile(p, "a");
        expect(r).toEqual({ removed: true, remaining: ["b"] });
        const text = readFileSync(p, "utf8");
        expect(text).not.toContain("one");
        expect(text).toContain("two");
        expect(statSync(p).mode & 0o777).toBe(0o600);
    });
    it("deletes the file when the last connection goes, so nothing is left behind", () => {
        const p = file();
        upsertProfile(p, "only", "redis://:pw@h:6379");
        expect(removeProfile(p, "only")).toEqual({ removed: true, remaining: [] });
        expect(existsSync(p)).toBe(false);
    });
    it("is a no-op for a name that is not there, and for a missing file", () => {
        const p = file();
        expect(removeProfile(p, "x")).toEqual({ removed: false, remaining: [] });
        upsertProfile(p, "a", "redis://:one@h1:6379");
        const before = readFileSync(p, "utf8");
        expect(removeProfile(p, "x")).toEqual({ removed: false, remaining: ["a"] });
        expect(readFileSync(p, "utf8")).toBe(before);
    });
});
