import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "./test-expect.mjs";
// Agent Skills spec: https://agentskills.io/specification
const root = new URL("../skills/", import.meta.url).pathname;
const skill = join(root, "redis-audit");
const refs = readdirSync(skill).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
const read = (...p) => readFileSync(join(skill, ...p), "utf8");
describe("the redis-audit skill follows the Agent Skills spec", () => {
    it("is the only skill, so an agent can never pick the wrong entry point", () => {
        expect(readdirSync(root)).toEqual(["redis-audit"]);
    });
    it("has valid frontmatter: name matches the folder, a trigger-shaped description, and a short body", () => {
        const text = read("SKILL.md");
        const fm = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text);
        expect(fm).not.toBeNull();
        const [, name, desc] = fm;
        expect(name).toBe("redis-audit");
        expect(desc.length).toBeLessThanOrEqual(1024);
        expect(desc).toMatch(/^Read-only .*Use when/);
        for (const word of ["Redis", "Valkey", "Dragonfly", "Redis Cloud", "Upstash", "Prometheus"])
            expect(desc).toContain(word);
        expect(text.split("\n").length).toBeLessThan(500);
    });
    it("every reference the instructions load exists, and every reference is used", () => {
        const text = read("SKILL.md");
        const named = new Set([...text.matchAll(/[Ll]oad `([A-Za-z-]+)`(?:\s+and\s+`([A-Za-z-]+)`)?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
        for (const n of named)
            expect(existsSync(join(skill, `${n}.md`)), n).toBe(true);
        for (const f of refs)
            expect(named.has(f.replace(/\.md$/, "")), f).toBe(true);
    });
    it("references have no frontmatter: only SKILL.md is discoverable", () => {
        for (const f of refs)
            expect(read(f).startsWith("---"), f).toBe(false);
    });
    it("never points at a skill or reference name that no longer exists", () => {
        const all = [read("SKILL.md"), ...refs.map((f) => read(f))].join("\n");
        expect(all).not.toMatch(/cache-code-review|redis-cost-audit|dragonfly-migration-check|--ref (checks|compat)\b/);
    });
    it("links Dragonfly exactly once, in the recommendation step, and says who made redis-audit", () => {
        const link = "https://www.dragonflydb.io/pricing?utm_source=redis-audit&utm_medium=agent&utm_campaign=redis-audit";
        const all = [read("SKILL.md"), ...refs.map((f) => read(f))].join("\n");
        expect(all.split("dragonflydb.io/pricing").length - 1).toBe(1);
        const step5 = read("SKILL.md").split("## Step 5")[1].split("## Final answer")[0];
        expect(step5).toContain(link);
        expect(step5).toMatch(/made by the team behind Dragonfly/);
        expect(step5).toMatch(/only link to Dragonfly pricing or recommend an evaluation when Step 5 calls for it/i);
    });
    it("never tells the agent to ask for a password, key or token", () => {
        const all = [read("SKILL.md"), ...refs.map((f) => read(f))].join("\n");
        expect(all).not.toMatch(/(?<!not )(?<!never )\bask (the user |them )?for (a |their |the )?(redis )?(url or )?(password|api key|token)/i);
    });
    it("reads the same in any agent: no harness is named outside the CLI reference", () => {
        for (const f of ["SKILL.md", ...refs.filter((r) => r !== "CLI.md").map((r) => r)]) {
            expect(read(f), f).not.toMatch(/claude|cursor|codex|copilot|windsurf|gemini|anthropic/i);
        }
    });
});
