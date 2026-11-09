import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../version.js";

/** The one skill dfly ships. Its references are loaded on demand with `dfly skills show --ref <name>`. */
export const SKILL = "dfly";

/** Written inside an installed copy, so dfly never overwrites or removes a folder it did not create. */
const MARKER = ".dfly-skill.json";

export const AGENTS = ["claude-code", "gemini-cli", "agents"] as const;
export type Agent = (typeof AGENTS)[number];

/**
 * Where each agent looks for skills.
 *  claude-code: Claude Code docs (https://code.claude.com/docs/en/skills)
 *  gemini-cli:  Gemini CLI docs (https://geminicli.com/docs/cli/skills/)
 *  agents:      the shared .agents/skills convention; Gemini documents it, the others (Codex, Cursor, OpenCode, Copilot) only
 *               through third-party docs, so the CLI says so when it installs there.
 */
export const AGENT_TARGETS: Record<Agent, { dir: string[]; source: "vendor-docs" | "third-party" }> = {
  "claude-code": { dir: [".claude", "skills"], source: "vendor-docs" },
  "gemini-cli": { dir: [".gemini", "skills"], source: "vendor-docs" },
  agents: { dir: [".agents", "skills"], source: "third-party" },
};

export function targetDir(agent: Agent, scope: "user" | "project", cwd: string): string {
  return join(scope === "user" ? homedir() : cwd, ...AGENT_TARGETS[agent].dir);
}

/** The bundled skill: <package>/skills/dfly, from both dist/skills/install.js and src/skills/install.ts. */
export function skillDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", SKILL);
}

function files(dir: string, base = dir): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((n) => {
      if (n === MARKER) return [];
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p, base) : [p.slice(base.length + 1)];
    });
}

function hash(dir: string): string {
  const h = createHash("sha256");
  for (const rel of files(dir)) h.update(rel).update(readFileSync(join(dir, rel)));
  return h.digest("hex").slice(0, 16);
}

function marker(dest: string): { version: string; hash: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(dest, MARKER), "utf8"));
  } catch {
    return undefined;
  }
}

type State = "installed" | "unchanged" | "updated" | "removed" | "not_installed" | "foreign";

/** Idempotent: identical content is a no-op. A folder dfly did not create is never touched. */
export function installSkill(root: string, src = skillDir()): { state: State; path: string } {
  const dest = join(root, SKILL);
  const h = hash(src);
  const existing = existsSync(dest) ? marker(dest) : undefined;
  if (existsSync(dest) && !existing) return { state: "foreign", path: dest };
  if (existing?.hash === h) return { state: "unchanged", path: dest };
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  cpSync(src, dest, { recursive: true });
  writeFileSync(join(dest, MARKER), JSON.stringify({ version: VERSION, hash: h }));
  return { state: existing ? "updated" : "installed", path: dest };
}

export function uninstallSkill(root: string): { state: State; path: string } {
  const dest = join(root, SKILL);
  if (!existsSync(dest)) return { state: "not_installed", path: dest };
  if (!marker(dest)) return { state: "foreign", path: dest };
  rmSync(dest, { recursive: true, force: true });
  return { state: "removed", path: dest };
}

export function statusOf(root: string, src = skillDir()): "installed" | "outdated" | "missing" | "foreign" {
  const dest = join(root, SKILL);
  if (!existsSync(dest)) return "missing";
  const m = marker(dest);
  if (!m) return "foreign";
  return m.hash === hash(src) ? "installed" : "outdated";
}
