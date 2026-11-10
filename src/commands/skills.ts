import { AxiError } from "axi-sdk-js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flagHelp, parseFlags, wantsHelp, type FlagSpecs } from "../output/flags.js";
import { tilde } from "../output/tilde.js";
import { AGENT_TARGETS, AGENTS, installSkill, SKILL, skillDir, statusOf, targetDir, uninstallSkill, type Agent } from "../skills/install.js";
import { listProfiles } from "../redis/profiles.js";
import { defaultDeps } from "../redis/credentials.js";
import { removeBlock, upsertBlock } from "../skills/pointer.js";

const SHOW_FLAGS: FlagSpecs = {
  ref: { type: "string", desc: "print one reference instead of the main instructions (see `dfly skills show --refs` for the list)" },
  refs: { type: "boolean", desc: "print the main instructions followed by every reference" },
};

const INSTALL_FLAGS: FlagSpecs = {
  agent: { type: "string", desc: `${AGENTS.join(" | ")} (default claude-code). agents is the shared .agents/skills folder (Codex, Cursor, OpenCode, Copilot)` },
  scope: { type: "string", desc: "user (default, every project) or project (this repository only)" },
  dir: { type: "string", desc: "install into this skills directory instead of an agent's default" },
  format: { type: "string", desc: "skill (default) | agents-md: a short pointer block for agents without skill support" },
  file: { type: "string", desc: "with --format agents-md: the file to write (default AGENTS.md; e.g. GEMINI.md, CONVENTIONS.md)" },
};

const SKILLS_HELP = `dfly skills — give a coding agent the dfly instructions, so it knows when and how to run the audit.

usage:
  dfly skills                        where the dfly skill is installed, for each agent
  dfly skills show [--ref <name>]    print the instructions (no install needed: any agent can run this)
  dfly skills install [flags]        install the skill; re-running is a no-op, a newer version replaces the old one
  dfly skills uninstall [flags]      with no flags, remove dfly from every agent and the pointer in this folder's instruction files;
                                     flags narrow it to one place. Never touches a folder dfly did not create

show flags:
${flagHelp(SHOW_FLAGS)}

install / uninstall flags:
${flagHelp(INSTALL_FLAGS)}

Once installed, an agent picks the skill up by itself when asked about Redis, Valkey, Dragonfly or a cache.
Claude Code can also install it as a plugin: /plugin marketplace add dragonflydb/dfly, then /plugin install dfly@dragonflydb.

examples:
  dfly skills install
  dfly skills install --agent agents --scope project
  dfly skills install --format agents-md
  dfly skills uninstall
  dfly skills show --ref code-review`;


function references(): string[] {
  const dir = join(skillDir(), "references");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort() : [];
}

export function skillsCommand(args: string[]): Record<string, unknown> {
  if (wantsHelp(args)) {
    process.stdout.write(SKILLS_HELP);
    return {};
  }
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "list";
  const rest = sub === args[0] ? args.slice(1) : args;
  if (sub === "show") return show(rest);
  if (sub === "list") {
    parseFlags("skills", rest, {});
    return list();
  }
  if (sub !== "install" && sub !== "uninstall") {
    throw new AxiError(`unknown skills subcommand: ${sub}`, "VALIDATION_ERROR", ["subcommands: show, install, uninstall (or none, to see where it is installed). Run `dfly skills --help`"]);
  }
  const { flags } = parseFlags(`skills ${sub}`, rest, INSTALL_FLAGS);
  if (sub === "uninstall" && Object.keys(flags).length === 0) return uninstallEverywhere();

  const format = (flags.format as string | undefined) ?? "skill";
  if (format === "agents-md") {
    const file = (flags.file as string | undefined) ?? "AGENTS.md";
    return {
      result: { file, state: sub === "install" ? upsertBlock(file) : removeBlock(file) },
      help: sub === "install" ? ["Commit the file if your whole team's agents should use it"] : undefined,
    };
  }
  if (format !== "skill") throw new AxiError(`unknown --format ${format}`, "VALIDATION_ERROR", ["formats: skill, agents-md"]);

  const agent = (flags.agent as string | undefined) ?? "claude-code";
  if (!flags.dir && !AGENTS.includes(agent as Agent)) {
    throw new AxiError(`no known skills folder for agent "${agent}"`, "VALIDATION_ERROR", [`agents: ${AGENTS.join(", ")}; or pass --dir <skills directory>`]);
  }
  const scope = (flags.scope as string | undefined) ?? "user";
  if (scope !== "user" && scope !== "project") throw new AxiError("--scope must be user or project", "VALIDATION_ERROR", [`dfly skills ${sub} --scope project`]);
  const root = (flags.dir as string | undefined) ?? targetDir(agent as Agent, scope, process.cwd());
  const r = sub === "install" ? installSkill(root) : uninstallSkill(root);
  return {
    result: { skill: SKILL, state: r.state, path: tilde(r.path) },
    ...(r.state === "foreign" ? { note: "a folder dfly did not create is already there; rename or remove it, or pass --dir" } : {}),
    ...(sub === "install" && !flags.dir && AGENT_TARGETS[agent as Agent].source === "third-party"
      ? { note: "the .agents/skills path is from third-party documentation; if your agent does not pick it up, use --format agents-md" }
      : {}),
    help: sub === "install" && (r.state === "installed" || r.state === "updated") ? ["Restart your agent so it loads the skill"] : undefined,
  };
}

/** Instruction files `--format agents-md` may have written a pointer block into. */
const POINTER_FILES = ["AGENTS.md", "GEMINI.md", "CONVENTIONS.md", ".github/copilot-instructions.md"];

function uninstallEverywhere(): Record<string, unknown> {
  const rows = [
    ...AGENTS.flatMap((agent) =>
      (["user", "project"] as const).map((scope) => {
        const r = uninstallSkill(targetDir(agent, scope, process.cwd()));
        return { what: `skill (${agent}, ${scope})`, state: r.state, path: tilde(r.path) };
      }),
    ),
    ...POINTER_FILES.map((f) => ({ what: "pointer block", state: removeBlock(join(process.cwd(), f)), path: f })),
  ];
  const removed = rows.filter((r) => r.state === "removed");
  const foreign = rows.filter((r) => r.state === "foreign");
  const saved = listProfiles(defaultDeps.profilePath);
  return {
    removed: removed.length ? removed : "nothing: dfly is not installed in any agent, user or project, or in this folder's instruction files",
    ...(foreign.length ? { skipped: foreign, note: "skipped folders that dfly did not create" } : {}),
    count: `${removed.length} of ${rows.length} locations had dfly`,
    help: [
      ...(saved.length ? [`Saved connections stay in ${tilde(defaultDeps.profilePath)}; remove one with \`dfly login --remove <name>\` (saved: ${saved.join(", ")})`] : []),
      "Run `npm uninstall -g @dragonflydb/dfly` to remove the CLI itself",
    ],
  };
}

function list(): Record<string, unknown> {
  const rows = AGENTS.flatMap((agent) =>
    (["user", "project"] as const).map((scope) => {
      const path = targetDir(agent, scope, process.cwd());
      return { agent, scope, status: statusOf(path), path: tilde(join(path, SKILL)) };
    }),
  );
  const installed = rows.filter((r) => r.status === "installed").length;
  return {
    skill: rows,
    count: `${installed} of ${rows.length} locations have the current version`,
    help:
      installed === 0
        ? ["Run `dfly skills install` (Claude Code), or `dfly skills install --agent agents` (Codex, Cursor, OpenCode, Copilot)"]
        : rows.some((r) => r.status === "outdated")
          ? ["Run `dfly skills install` with the same --agent and --scope to update the outdated copy"]
          : undefined,
  };
}

function show(args: string[]): Record<string, unknown> {
  const { flags } = parseFlags("skills show", args, SHOW_FLAGS);
  const dir = skillDir();
  const refs = references();
  const print = (text: string) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  if (typeof flags.ref === "string") {
    const want = flags.ref.replace(/\.md$/, "");
    if (!refs.includes(want)) throw new AxiError(`no reference named ${flags.ref}`, "VALIDATION_ERROR", [`references: ${refs.join(", ")}`]);
    print(readFileSync(join(dir, "references", `${want}.md`), "utf8"));
    return {};
  }
  let out = readFileSync(join(dir, "SKILL.md"), "utf8");
  if (flags.refs) {
    for (const r of refs) out += `\n\n---\n<!-- reference: ${r} -->\n\n${readFileSync(join(dir, "references", `${r}.md`), "utf8")}`;
  }
  print(out);
  return {};
}
