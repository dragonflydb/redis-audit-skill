import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { POINTER_BODY } from "../src/skills/pointer.js";

const bin = new URL("../bin/dfly.js", import.meta.url).pathname;
const skill = new URL("../skills/dfly/", import.meta.url).pathname;
const run = (args: string[], cwd = tmpdir(), env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", env: { ...process.env, DFLY_TELEMETRY: "0", ...env } });

describe("skills show (no install needed: any agent can run it)", () => {
  it("prints SKILL.md exactly", () => {
    const r = run(["skills", "show"]);
    expect(r.status).toBe(0);
    expect(r.stdout.trimEnd()).toBe(readFileSync(join(skill, "SKILL.md"), "utf8").trimEnd());
  });

  it("--ref prints one reference only; --refs appends every reference", () => {
    const one = run(["skills", "show", "--ref", "code-review-checks"]);
    expect(one.status).toBe(0);
    expect(one.stdout).not.toContain("name: dfly");
    expect(one.stdout.length).toBeGreaterThan(1000);
    const all = run(["skills", "show", "--refs"]).stdout;
    expect(all).toContain("name: dfly");
    expect(all).toContain("<!-- reference: dragonfly-compat -->");
  });

  it("an unknown reference fails with exit 2 and lists the valid ones", () => {
    const r = run(["skills", "show", "--ref", "nope"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("code-review");
  });

  it("a stray argument is refused, not ignored", () => {
    const r = run(["skills", "show", "cache-code-review"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/unexpected argument/);
  });
});

describe("skills install", () => {
  it("installs once, is a no-op the second time, and never touches a folder it did not create", () => {
    const home = mkdtempSync(join(tmpdir(), "dfly-home-"));
    const env = { HOME: home };
    const first = run(["skills", "install"], home, env);
    expect(first.stdout).toMatch(/state: installed/);
    expect(existsSync(join(home, ".claude", "skills", "dfly", "SKILL.md"))).toBe(true);
    expect(run(["skills", "install"], home, env).stdout).toMatch(/state: unchanged/);
    expect(run(["skills"], home, env).stdout).toMatch(/claude-code,user,installed/);

    const other = join(home, ".agents", "skills", "dfly");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "mine");
    expect(run(["skills", "install", "--agent", "agents"], home, env).stdout).toMatch(/state: foreign/);
    expect(readFileSync(join(other, "SKILL.md"), "utf8")).toBe("mine");
    expect(run(["skills", "uninstall", "--agent", "agents"], home, env).stdout).toMatch(/state: foreign/);
    expect(existsSync(other)).toBe(true);

    expect(run(["skills", "uninstall", "--agent", "claude-code"], home, env).stdout).toMatch(/state: removed/);
  });

  it("uninstall with no flags removes dfly everywhere it can be, keeps the user's own files, and is a no-op the second time", () => {
    const home = mkdtempSync(join(tmpdir(), "dfly-un-"));
    const env = { HOME: home };
    writeFileSync(join(home, "AGENTS.md"), "# Team rules\n");
    run(["skills", "install"], home, env);
    run(["skills", "install", "--agent", "gemini-cli"], home, env);
    run(["skills", "install", "--format", "agents-md"], home, env);
    const first = run(["skills", "uninstall"], home, env).stdout;
    expect(first).toMatch(/"skill \(claude-code, user\)",removed/);
    expect(first).toMatch(/"skill \(gemini-cli, user\)",removed/);
    expect(first).toMatch(/pointer block,removed,AGENTS.md/);
    expect(existsSync(join(home, ".claude", "skills", "dfly"))).toBe(false);
    expect(readFileSync(join(home, "AGENTS.md"), "utf8").trim()).toBe("# Team rules");
    expect(run(["skills", "uninstall"], home, env).stdout).toMatch(/0 of \d+ locations had dfly/);
  });

  it("an unknown agent fails with exit 2 and names the valid ones", () => {
    const r = run(["skills", "install", "--agent", "nope"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/claude-code, gemini-cli, agents/);
  });
});

describe("pointer block for agents without skill support", () => {
  it("is short, pulls the instructions, and forbids asking for secrets", () => {
    expect(POINTER_BODY.length).toBeLessThan(1000); // some harnesses cap instruction files
    expect(POINTER_BODY).toContain("npx -y @dragonflydb/dfly@latest skills show");
    expect(POINTER_BODY).toMatch(/never ask for a password/i);
  });

  it("keeps the user's own content, is idempotent, and uninstalls cleanly", () => {
    const cwd = mkdtempSync(join(tmpdir(), "dfly-ptr-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Team rules\n\nUse tabs.\n");
    run(["skills", "install", "--format", "agents-md"], cwd);
    const once = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    expect(once).toContain("Use tabs.");
    expect(once).toContain("<!-- dfly:begin -->");
    run(["skills", "install", "--format", "agents-md"], cwd);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe(once);
    run(["skills", "uninstall", "--format", "agents-md"], cwd);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8").trim()).toBe("# Team rules\n\nUse tabs.");
  });

  it("creates the file when absent and removes it again if dfly was its only content", () => {
    const cwd = mkdtempSync(join(tmpdir(), "dfly-ptr2-"));
    run(["skills", "install", "--format", "agents-md", "--file", "GEMINI.md"], cwd);
    expect(existsSync(join(cwd, "GEMINI.md"))).toBe(true);
    run(["skills", "uninstall", "--format", "agents-md", "--file", "GEMINI.md"], cwd);
    expect(existsSync(join(cwd, "GEMINI.md"))).toBe(false);
  });
});
