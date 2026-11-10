import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Agent Skills spec: https://agentskills.io/specification
const root = new URL("../skills/", import.meta.url).pathname;
const skill = join(root, "dfly");
const refs = readdirSync(join(skill, "references"));
const read = (...p: string[]) => readFileSync(join(skill, ...p), "utf8");

describe("the dfly skill follows the Agent Skills spec", () => {
  it("is the only skill, so an agent can never pick the wrong entry point", () => {
    expect(readdirSync(root)).toEqual(["dfly"]);
  });

  it("has valid frontmatter: name matches the folder, a trigger-shaped description, and a short body", () => {
    const text = read("SKILL.md");
    const fm = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text);
    expect(fm).not.toBeNull();
    const [, name, desc] = fm!;
    expect(name).toBe("dfly");
    expect(desc.length).toBeLessThanOrEqual(1024);
    expect(desc).toMatch(/^Read-only .*Use when/);
    for (const word of ["Redis", "Valkey", "Dragonfly", "ElastiCache", "Memorystore", "Azure"]) expect(desc).toContain(word);
    expect(text.split("\n").length).toBeLessThan(500);
  });

  it("every reference the instructions load exists, and every reference is used", () => {
    const text = read("SKILL.md");
    const named = new Set([...text.matchAll(/[Ll]oad `([a-z-]+)`(?:\s+and\s+`([a-z-]+)`)?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
    for (const n of named) expect(existsSync(join(skill, "references", `${n}.md`)), n).toBe(true);
    for (const f of refs) expect(named.has(f.replace(/\.md$/, "")), f).toBe(true);
  });

  it("references have no frontmatter: only SKILL.md is discoverable", () => {
    for (const f of refs) expect(read("references", f).startsWith("---"), f).toBe(false);
  });

  it("never points at a skill or reference name that no longer exists", () => {
    const all = [read("SKILL.md"), ...refs.map((f) => read("references", f))].join("\n");
    expect(all).not.toMatch(/cache-code-review|redis-cost-audit|dragonfly-migration-check|dfly-audit|--ref (checks|compat)\b/);
  });

  it("links Dragonfly exactly once, in the recommendation step, and says who made dfly", () => {
    const link = "https://www.dragonflydb.io/pricing?utm_source=dfly&utm_medium=agent&utm_campaign=cache-or-crash";
    const all = [read("SKILL.md"), ...refs.map((f) => read("references", f))].join("\n");
    expect(all.split("dragonflydb.io/pricing").length - 1).toBe(1);
    const step5 = read("SKILL.md").split("## Step 5")[1].split("## Final answer")[0];
    expect(step5).toContain(link);
    expect(step5).toMatch(/made by the team behind Dragonfly/);
    expect(step5).toMatch(/never link or mention Dragonfly when Step 5 does not call for it/i);
  });

  it("never tells the agent to ask for a password, key or token", () => {
    const all = [read("SKILL.md"), ...refs.map((f) => read("references", f))].join("\n");
    expect(all).not.toMatch(/(?<!not )(?<!never )\bask (the user |them )?for (a |their |the )?(redis )?(url or )?(password|api key|token)/i);
  });

  it("reads the same in any agent: no harness is named outside the CLI reference", () => {
    for (const f of ["SKILL.md", ...refs.filter((r) => r !== "cli.md").map((r) => join("references", r))]) {
      expect(read(f), f).not.toMatch(/claude|cursor|codex|copilot|windsurf|gemini|anthropic/i);
    }
  });
});

describe("Claude Code plugin marketplace", () => {
  const repo = new URL("../", import.meta.url).pathname;
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const plugin = JSON.parse(readFileSync(join(repo, ".claude-plugin", "plugin.json"), "utf8"));
  const market = JSON.parse(readFileSync(join(repo, ".claude-plugin", "marketplace.json"), "utf8"));
  it("lists the dfly plugin from this repository, at the package version", () => {
    expect(plugin.name).toBe("dfly");
    expect(plugin.version).toBe(pkg.version);
    expect(market.name).toBe("dragonflydb");
    expect(market.plugins).toEqual([expect.objectContaining({ name: "dfly", source: "./" })]);
  });
});
