import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../version.js";

export const MARKER = ".dfly-skill.json";

export type Agent = "claude-code" | "gemini-cli" | "agents";

/**
 * Where each agent looks for skills.
 *  claude-code: confirmed in Claude Code docs (https://code.claude.com/docs/en/skills)
 *  gemini-cli:  confirmed in Gemini CLI docs (https://geminicli.com/docs/cli/skills/)
 *  agents:      the shared .agents/skills convention. Gemini documents it as an alias; Vercel's skills CLI lists it for
 *               Codex, Cursor, OpenCode and GitHub Copilot, but those vendors' own docs were not readable, so
 *               treat it as third-party-sourced for them.
 */
export const AGENT_TARGETS: Record<Agent, { user: string[]; project: string[]; source: "vendor-docs" | "third-party" }> = {
  "claude-code": { user: [".claude", "skills"], project: [".claude", "skills"], source: "vendor-docs" },
  "gemini-cli": { user: [".gemini", "skills"], project: [".gemini", "skills"], source: "vendor-docs" },
  agents: { user: [".agents", "skills"], project: [".agents", "skills"], source: "third-party" },
};

export function targetDir(agent: Agent, scope: "user" | "project", cwd: string): string {
  const t = AGENT_TARGETS[agent];
  return scope === "user" ? join(homedir(), ...t.user) : join(cwd, ...t.project);
}

export function bundledSkillsDir(): string {
  // dist/skills/install.js -> <package>/skills ; src/skills/install.ts (tests) -> <package>/skills
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
}

export function listBundled(dir = bundledSkillsDir()): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => existsSync(join(dir, n, "SKILL.md")))
    .sort();
}

function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir).sort()) {
    if (n === MARKER) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(p.slice(base.length + 1));
  }
  return out;
}

export function hashDir(dir: string): string {
  const h = createHash("sha256");
  for (const rel of walk(dir)) {
    h.update(rel);
    h.update(readFileSync(join(dir, rel)));
  }
  return h.digest("hex").slice(0, 16);
}

export type InstallState = "installed" | "unchanged" | "updated" | "removed" | "not_installed" | "foreign";

export interface Result {
  skill: string;
  state: InstallState;
  path: string;
}

function readMarker(dest: string): { version: string; hash: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(dest, MARKER), "utf8"));
  } catch {
    return undefined;
  }
}

/** Idempotent: identical content is a silent no-op. A directory dfly did not create is never overwritten. */
export function installSkill(name: string, root: string, src = bundledSkillsDir()): Result {
  const from = join(src, name);
  const dest = join(root, name);
  const hash = hashDir(from);
  if (existsSync(dest)) {
    const m = readMarker(dest);
    if (!m) return { skill: name, state: "foreign", path: dest };
    if (m.hash === hash) return { skill: name, state: "unchanged", path: dest };
    rmSync(dest, { recursive: true, force: true });
    cpSync(from, dest, { recursive: true });
    writeFileSync(join(dest, MARKER), JSON.stringify({ version: VERSION, hash }));
    return { skill: name, state: "updated", path: dest };
  }
  mkdirSync(root, { recursive: true });
  cpSync(from, dest, { recursive: true });
  writeFileSync(join(dest, MARKER), JSON.stringify({ version: VERSION, hash }));
  return { skill: name, state: "installed", path: dest };
}

export function uninstallSkill(name: string, root: string): Result {
  const dest = join(root, name);
  if (!existsSync(dest)) return { skill: name, state: "not_installed", path: dest };
  if (!readMarker(dest)) return { skill: name, state: "foreign", path: dest };
  rmSync(dest, { recursive: true, force: true });
  return { skill: name, state: "removed", path: dest };
}

export function statusOf(name: string, root: string, src = bundledSkillsDir()): "installed" | "outdated" | "missing" | "foreign" {
  const dest = join(root, name);
  if (!existsSync(dest)) return "missing";
  const m = readMarker(dest);
  if (!m) return "foreign";
  return m.hash === hashDir(join(src, name)) ? "installed" : "outdated";
}
