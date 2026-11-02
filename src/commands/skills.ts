import { AxiError } from "axi-sdk-js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { removeBlock, upsertBlock, writeCursorRule, POINTER_BODY } from "../skills/pointer.js";
import { homedir } from "node:os";
import { flagHelp, parseFlags, type FlagSpecs } from "../output/flags.js";
import { AGENT_TARGETS, bundledSkillsDir, installSkill, listBundled, statusOf, targetDir, uninstallSkill, type Agent } from "../skills/install.js";

const FLAGS: FlagSpecs = {
  agent: { type: "string", desc: "claude-code (default) | gemini-cli | agents (shared .agents/skills: Codex, Cursor, OpenCode, Copilot per third-party docs). Or --dir" },
  scope: { type: "string", desc: "user (default) or project" },
  format: { type: "string", desc: "skill (default: SKILL.md directories) | agents-md (short pointer block in AGENTS.md or --file) | cursor-rule (.cursor/rules/dfly.mdc)" },
  file: { type: "string", desc: "with --format agents-md: the instruction file to write (default AGENTS.md; e.g. GEMINI.md, CONVENTIONS.md, .github/copilot-instructions.md)" },
  refs: { type: "boolean", desc: "with `show`: also print the skill's reference files" },
  ref: { type: "string", desc: "with `show`: print only one reference file, e.g. --ref checks (use when a shell truncates long output)" },
  dir: { type: "string", desc: "install into this skills directory instead (for agents other than Claude Code)" },
};

export const SKILLS_HELP = `dfly skills — install the review skills into your coding agent.

Works with any agent that can run a shell command: 'dfly skills show <name>' prints the instructions to stdout, no install needed.

usage:
  dfly skills                          list bundled skills and where they are installed
  dfly skills show <name> [--refs|--ref <file>]  print a skill's instructions (all reference files, or one) to stdout
  dfly skills install [<name>...]      copy skills (all if none named); re-running is a no-op
  dfly skills uninstall [<name>...]    remove skills dfly installed

flags:
${flagHelp(FLAGS)}

examples:
  dfly skills show cache-code-review --refs
  dfly skills install --format agents-md          # adds a short pointer block to ./AGENTS.md (Codex, Cursor, Copilot, Windsurf, Cline, Roo, Aider...)
  dfly skills install --format cursor-rule        # .cursor/rules/dfly.mdc
  dfly skills install redis-cost-audit
  dfly skills install --scope project
  dfly skills install --dir ~/.my-agent/skills`;

const tilde = (p: string) => p.replace(homedir(), "~");

export function skillsCommand(args: string[]): Record<string, unknown> {
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "list";
  if (sub === "show") return showSkill(args.slice(1));
  const rest = sub === args[0] ? args.slice(1) : args;
  const { flags, positionals } = parseFlags(`skills ${sub}`, rest, FLAGS);

  if (["install", "uninstall"].includes(sub) && flags.format && flags.format !== "skill") {
    const fmt = flags.format as string;
    if (fmt !== "agents-md" && fmt !== "cursor-rule") {
      throw new AxiError(`unknown --format ${fmt}`, "VALIDATION_ERROR", ["formats: skill, agents-md, cursor-rule"]);
    }
    const file = fmt === "cursor-rule" ? join(process.cwd(), ".cursor", "rules", "dfly.mdc") : ((flags.file as string | undefined) ?? "AGENTS.md");
    const res = sub === "install" ? (fmt === "cursor-rule" ? writeCursorRule(file) : upsertBlock(file)) : removeBlock(file);
    return {
      result: { format: fmt, file, state: res },
      note: sub === "install" ? "the block only tells the agent to run `dfly skills show <name>`; the full instructions are always pulled fresh" : undefined,
      help: sub === "install" ? ["Run `dfly skills show cache-code-review --refs` to read what the agent will read", "Commit the file if you want your whole team's agents to use it"] : ["Run `dfly skills` to see what is installed"],
    };
  }
  if (!["list", "install", "uninstall"].includes(sub)) {
    throw new AxiError(`unknown skills command: ${sub}`, "VALIDATION_ERROR", ["usage: dfly skills [install|uninstall] [<name>...]"]);
  }
  const agent = ((flags.agent as string | undefined) ?? "claude-code") as Agent;
  const scope = (flags.scope as string | undefined) ?? "user";
  if (!flags.dir && !(agent in AGENT_TARGETS)) {
    throw new AxiError(`no known install path for agent "${agent}"`, "VALIDATION_ERROR", [
      `known agents: ${Object.keys(AGENT_TARGETS).join(", ")}; or pass --dir <skills directory>, or run \`npx skills add dragonflydb/dfly\``,
    ]);
  }
  if (scope !== "user" && scope !== "project") {
    throw new AxiError("--scope must be user or project", "VALIDATION_ERROR");
  }
  const root = (flags.dir as string | undefined) ?? targetDir(agent, scope as "user" | "project", process.cwd());
  const pathSource = flags.dir ? "custom" : AGENT_TARGETS[agent].source;
  const bundled = listBundled();
  if (bundled.length === 0) {
    throw new AxiError("no bundled skills found next to this install", "SKILLS_MISSING", ["reinstall dfly: npx -y @dragonflydb/dfly@latest skills install"]);
  }

  if (sub === "list") {
    return {
      skills: bundled.map((n) => ({ skill: n, status: statusOf(n, root) })),
      count: `${bundled.length} bundled; target ${tilde(root)} (${pathSource})`,
      help: ["Run `dfly skills install <name>` to install one, or `dfly skills install` for all"],
    };
  }

  const names = positionals.length ? positionals : bundled;
  const unknown = names.filter((n) => !bundled.includes(n));
  if (unknown.length) {
    throw new AxiError(`unknown skill: ${unknown.join(", ")}`, "VALIDATION_ERROR", [`available: ${bundled.join(", ")}`]);
  }
  const results = names.map((n) => (sub === "install" ? installSkill(n, root) : uninstallSkill(n, root)));
  const foreign = results.filter((r) => r.state === "foreign");
  return {
    results: results.map((r) => ({ skill: r.skill, state: r.state, path: tilde(r.path) })),
    count: `${results.length} skill(s) processed`,
    ...(pathSource === "third-party" ? { note_path: "this path comes from third-party docs; confirm your agent reads it, or use `npx skills add dragonflydb/dfly`" } : {}),
    ...(foreign.length ? { note: "skipped directories that dfly did not create; rename or remove them to install" } : {}),
    help:
      sub === "install"
        ? ["Restart or reload your agent so it picks up the skills", "Run `dfly doctor --help` to collect a read-only snapshot"]
        : ["Run `dfly skills` to see what is installed"],
  };
}

function showSkill(args: string[]): Record<string, unknown> {
  const { flags, positionals } = parseFlags("skills show", args, {
    refs: { type: "boolean", desc: "also print reference files" },
    ref: { type: "string", desc: "print only this reference file (name without .md); use it when a shell truncates long output" },
  });
  const bundled = listBundled();
  const name = positionals[0];
  if (!name) {
    throw new AxiError("a skill name is required", "VALIDATION_ERROR", [`dfly skills show <${bundled.join("|")}> [--refs]`]);
  }
  if (!bundled.includes(name)) {
    throw new AxiError(`unknown skill: ${name}`, "VALIDATION_ERROR", [`available: ${bundled.join(", ")}`]);
  }
  const dir = join(bundledSkillsDir(), name);
  if (typeof flags.ref === "string") {
    const refDir = join(dir, "references");
    const have = existsSync(refDir) ? readdirSync(refDir).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, "")) : [];
    const want = flags.ref.replace(/\.md$/, "");
    if (!have.includes(want)) throw new AxiError(`${name} has no reference named ${flags.ref}`, "VALIDATION_ERROR", [have.length ? `available: ${have.join(", ")}` : `${name} has no references`]);
    const text = readFileSync(join(refDir, `${want}.md`), "utf8");
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    return {};
  }
  let out = readFileSync(join(dir, "SKILL.md"), "utf8");
  if (flags.refs) {
    const refDir = join(dir, "references");
    if (existsSync(refDir)) {
      for (const f of readdirSync(refDir).sort()) {
        const p = join(refDir, f);
        if (statSync(p).isFile()) out += `\n\n---\n<!-- reference: references/${f} -->\n\n${readFileSync(p, "utf8")}`;
      }
    }
  }
  process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
  void POINTER_BODY;
  return {};
}
