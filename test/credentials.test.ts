import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CredentialError, resolveTarget, type Deps } from "../src/redis/credentials.js";
import { parseRedisUrl } from "../src/redis/url.js";

const dir = mkdtempSync(join(tmpdir(), "dfly-cred-"));
const deps = (over: Partial<Deps> = {}): Deps => ({
  env: {},
  readStdin: () => "",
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
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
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
    expect(r.warnings).toEqual([]);
  });

  it("refuses a group/world-readable profile", () => {
    const p = join(dir, "credentials");
    chmodSync(p, 0o644);
    expect(() => resolveTarget({ profile: "prod" }, deps())).toThrow(/readable by other users/);
    chmodSync(p, 0o600);
  });

  it("uses a password file with --host", () => {
    const f = join(dir, "pw");
    writeFileSync(f, "filepw\n");
    const r = resolveTarget({ host: "h", passwordFile: f }, deps());
    expect(r.password).toBe("filepw");
    expect(r.warnings).toEqual([]);
  });

  it("runs --password-command", () => {
    const r = resolveTarget({ host: "h", passwordCommand: "op read x" }, deps({ runCommand: () => "cmdpw\n" }));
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
    expect(r.warnings).toEqual([]);
  });

  it("warns, but still runs, when the secret is in argv", () => {
    const r = resolveTarget({ url: "redis://:argvpw@x.example.com" }, deps());
    expect(r.password).toBe("argvpw");
    expect(r.warnings).toContain("credential_in_argv");
  });

  it("refuses a secret in argv under --strict-secrets", () => {
    expect(() => resolveTarget({ url: "redis://:pw@x", strictSecrets: true }, deps())).toThrow(CredentialError);
    expect(() => resolveTarget({ host: "x", password: "pw" }, deps({ env: { DFLY_STRICT_SECRETS: "1" } }))).toThrow(
      /command line/,
    );
  });

  it("fails with usable hints when nothing is given", () => {
    try {
      resolveTarget({}, deps());
      expect.unreachable();
    } catch (e) {
      expect((e as CredentialError).code).toBe("NO_TARGET");
      expect((e as CredentialError).help.length).toBeGreaterThan(0);
    }
  });

  it("never puts the password in an error message", () => {
    try {
      resolveTarget({ url: "http://:topsecret@x" }, deps());
    } catch (e) {
      expect((e as Error).message).not.toContain("topsecret");
    }
  });
});
