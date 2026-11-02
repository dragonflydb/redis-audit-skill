import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Harness-neutral entry point. SKILL.md is only confirmed for some agents, but nearly every harness reads a plain
 * markdown instruction file (AGENTS.md, or Cursor's .mdc rules, Copilot's copilot-instructions.md, Aider's CONVENTIONS.md...).
 * This block is deliberately short (some harnesses cap instruction files: Windsurf 12,000 chars/file, Codex 32 KiB total) and
 * tells the agent to PULL the full instructions with a shell command, so they are always the current version.
 */
export const BEGIN = "<!-- dfly:begin -->";
export const END = "<!-- dfly:end -->";

export const POINTER_BODY = `## Redis / Valkey / ElastiCache review (dfly)
When asked to review how this project uses Redis or a cache, to check whether a running Redis/ElastiCache/Memorystore/Azure cache is the right size or can take more traffic, or to check Dragonfly compatibility, do not improvise: load the instructions with a shell command and follow them.
- Code review: \`npx -y @dragonflydb/dfly skills show cache-code-review --refs\`
- Explain a snapshot, sizing, headroom: \`npx -y @dragonflydb/dfly skills show redis-cost-audit\`
- Dragonfly compatibility check: \`npx -y @dragonflydb/dfly skills show dragonfly-migration-check --refs\`
- How to use the CLI: \`npx -y @dragonflydb/dfly skills show dfly\`
Rules: never ask the user for a Redis password or API key, never run anything against production on your own, and never edit production configuration. If your sandbox blocks network access, install once with \`npm i -g @dragonflydb/dfly\` and run \`dfly ...\` instead of \`npx -y @dragonflydb/dfly ...\`.`;

export const block = () => `${BEGIN}\n${POINTER_BODY}\n${END}\n`;

export const CURSOR_RULE = `---
description: Review Redis/Valkey/ElastiCache usage, size a running cache, or check Dragonfly compatibility using dfly
alwaysApply: false
---
${block()}`;

export type PointerResult = "created" | "updated" | "unchanged" | "removed" | "not_installed";

/** Insert or replace the managed block, leaving everything else in the file untouched. */
export function upsertBlock(file: string): PointerResult {
  const exists = existsSync(file);
  const cur = exists ? readFileSync(file, "utf8") : "";
  const a = cur.indexOf(BEGIN);
  const b = cur.indexOf(END);
  let next: string;
  if (a !== -1 && b > a) next = cur.slice(0, a) + block().trimEnd() + cur.slice(b + END.length);
  else next = cur ? `${cur.replace(/\s*$/, "")}\n\n${block()}` : block();
  if (next === cur) return "unchanged";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, next);
  return exists ? "updated" : "created";
}

export function removeBlock(file: string): PointerResult {
  if (!existsSync(file)) return "not_installed";
  const cur = readFileSync(file, "utf8");
  const a = cur.indexOf(BEGIN);
  const b = cur.indexOf(END);
  if (a === -1 || b < a) return "not_installed";
  const next = (cur.slice(0, a) + cur.slice(b + END.length)).replace(/\n{3,}/g, "\n\n").replace(/^\s+|\s+$/g, "");
  if (next === "" || next.startsWith("---\ndescription: Review Redis")) rmSync(file); // a file we created entirely
  else writeFileSync(file, `${next}\n`);
  return "removed";
}

export function writeCursorRule(file: string): PointerResult {
  const cur = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (cur === CURSOR_RULE) return "unchanged";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, CURSOR_RULE);
  return cur === undefined ? "created" : "updated";
}
