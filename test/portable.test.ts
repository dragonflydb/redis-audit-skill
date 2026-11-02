import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { POINTER_BODY } from "../src/skills/pointer.js";

const bin = new URL("../bin/dfly.js", import.meta.url).pathname;
const skills = new URL("../skills/", import.meta.url).pathname;
const run = (args: string[], cwd: string) => execFileSync("node", [bin, ...args], { cwd, encoding: "utf8" });

describe("harness neutrality", () => {
  it("the review skills name no specific agent harness: they must read the same in any tool", () => {
    // (the `dfly` CLI-reference skill may name harness flag values such as --agent gemini-cli; the review skills may not)
    for (const d of readdirSync(skills).filter((n) => n !== "dfly")) {
      const files = [join(skills, d, "SKILL.md"), ...(existsSync(join(skills, d, "references")) ? readdirSync(join(skills, d, "references")).map((f) => join(skills, d, "references", f)) : [])];
      for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/claude|cursor|codex|copilot|windsurf|gemini cli|anthropic/i);
    }
  });

  it("`skills show` prints the exact SKILL.md, and --refs appends the reference files", () => {
    const cwd = mkdtempSync(join(tmpdir(), "dfly-show-"));
    expect(run(["skills", "show", "redis-cost-audit"], cwd).trimEnd()).toBe(readFileSync(join(skills, "redis-cost-audit", "SKILL.md"), "utf8").trimEnd());
    const withRefs = run(["skills", "show", "dragonfly-migration-check", "--refs"], cwd);
    expect(withRefs).toContain("name: dragonfly-migration-check");
    expect(withRefs).toContain("<!-- reference: references/compat.md -->");
    expect(withRefs).toContain("AOF");
  });

  it("`skills show` rejects unknown names with the list of valid ones", () => {
    let out = "";
    try { run(["skills", "show", "nope"], tmpdir()); } catch (e) { out = (e as { stdout: string }).stdout; }
    expect(out).toContain("available:");
  });
});

describe("pointer block (AGENTS.md and friends)", () => {
  it("is small enough for harnesses that cap instruction files", () => {
    expect(POINTER_BODY.length).toBeLessThan(1500); // Windsurf caps rule files at 12,000 chars; Codex at 32 KiB in total
  });

  it("points at pull-based commands only and forbids asking for secrets", () => {
    expect(POINTER_BODY).toContain("npx -y @dragonflydb/dfly skills show cache-code-review --refs");
    expect(POINTER_BODY).toMatch(/never ask the user for a Redis password/i);
    expect(POINTER_BODY).toContain("npm i -g @dragonflydb/dfly");
  });

  it("preserves the user's own content, is idempotent, and uninstalls cleanly", () => {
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

  it("writes a Cursor rule with the .mdc extension and valid frontmatter", () => {
    const cwd = mkdtempSync(join(tmpdir(), "dfly-cur-"));
    run(["skills", "install", "--format", "cursor-rule"], cwd);
    const t = readFileSync(join(cwd, ".cursor", "rules", "dfly.mdc"), "utf8");
    expect(t.startsWith("---\ndescription: ")).toBe(true);
    expect(t).toContain("alwaysApply: false");
  });
});

describe("skills show --ref", () => {
  const run = (args: string[]) => spawnSync(process.execPath, [bin, "skills", "show", ...args], { encoding: "utf8", env: { ...process.env, DFLY_TELEMETRY: "0" } });
  it("prints one reference file only", () => {
    const r = run(["cache-code-review", "--ref", "checks"]);
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(1000);
    expect(r.stdout).not.toContain("name: cache-code-review");
  });
  it("lists the available references for an unknown one", () => {
    const r = run(["cache-code-review", "--ref", "nope"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("checks");
  });
});
