import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * For agents without skill support: nearly every harness reads a markdown instruction file (AGENTS.md, GEMINI.md,
 * CONVENTIONS.md...). The block is short, because some harnesses cap these files, and it makes the agent PULL the full
 * instructions with a shell command, so they are always the current version.
 */
const BEGIN = "<!-- dfly:begin -->";
const END = "<!-- dfly:end -->";

export const POINTER_BODY = `## Redis, Valkey, Dragonfly and cloud caches (dfly)
When asked to review how this project uses Redis or a cache, whether a running Redis, Valkey, Dragonfly, ElastiCache, Memorystore or Azure cache is the right size or will cope with more traffic, or whether Dragonfly is worth testing, do not improvise: run \`npx -y @dragonflydb/dfly@latest skills show\` and follow those instructions.
Never ask for a password or API key, run nothing against production except dfly's read-only commands and only after the user agrees, and never edit production configuration.`;

const block = () => `${BEGIN}\n${POINTER_BODY}\n${END}\n`;

type PointerResult = "created" | "updated" | "unchanged" | "removed" | "not_installed";

/** Insert or replace the managed block, leaving everything else in the file untouched. */
export function upsertBlock(file: string): PointerResult {
  const exists = existsSync(file);
  const cur = exists ? readFileSync(file, "utf8") : "";
  const a = cur.indexOf(BEGIN);
  const b = cur.indexOf(END);
  const next =
    a !== -1 && b > a ? cur.slice(0, a) + block().trimEnd() + cur.slice(b + END.length) : cur ? `${cur.replace(/\s*$/, "")}\n\n${block()}` : block();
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
  const next = (cur.slice(0, a) + cur.slice(b + END.length)).replace(/\n{3,}/g, "\n\n").trim();
  if (next === "") rmSync(file); // the file held only our block
  else writeFileSync(file, `${next}\n`);
  return "removed";
}
