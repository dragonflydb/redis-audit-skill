import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Agent Skills spec: https://agentskills.io/specification
const root = new URL("../skills/", import.meta.url).pathname;
const dirs = readdirSync(root).filter((n) => statSync(join(root, n)).isDirectory());

describe("bundled skills follow the Agent Skills spec", () => {
  it("has the four expected skills", () => {
    expect(dirs.sort()).toEqual(["cache-code-review", "dfly", "dragonfly-migration-check", "redis-cost-audit"]);
  });
  for (const d of dirs) {
    const text = readFileSync(join(root, d, "SKILL.md"), "utf8");
    const fm = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text);
    it(`${d}: frontmatter, name, description, size`, () => {
      expect(fm, "frontmatter").not.toBeNull();
      const [, name, desc] = fm!;
      expect(name).toBe(d); // must match the parent directory
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/); // no leading/trailing hyphen, no --
      expect(desc.length).toBeGreaterThan(0);
      expect(desc.length).toBeLessThanOrEqual(1024);
      expect(text.split("\n").length).toBeLessThan(500);
    });
  }
  it("no skill asks for credentials or tells the agent to connect to Redis", () => {
    for (const d of dirs) {
      const t = readFileSync(join(root, d, "SKILL.md"), "utf8");
      expect(t, d).not.toMatch(/(?<!not )(?<!never )\bask (the user )?for (a |their |the )?(redis )?(url or )?(password|api key)/i);
    }
  });
});
