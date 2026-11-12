import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AxiError } from "./axi.mjs";
import { flagHelp, parseFlags, wantsHelp } from "./flags.mjs";

/** The skill folder: this file sits next to SKILL.md and the other markdown files. */
const SKILL_DIR = fileURLToPath(new URL("./", import.meta.url));

const FLAGS = {
  ref: { type: "string", desc: "print one reference instead of the main instructions (see --help for the list)" },
  refs: { type: "boolean", desc: "print the main instructions followed by every reference" },
};

/** Every markdown file next to SKILL.md except SKILL.md itself. */
function references() {
  return readdirSync(SKILL_DIR).filter((f) => f.endsWith(".md") && f !== "SKILL.md").map((f) => f.slice(0, -3)).sort();
}

const help = () => `cache-audit instructions — print the audit instructions that sit next to this script (what a coding agent follows).

usage:
  cache-audit instructions                  the main instructions (SKILL.md)
  cache-audit instructions --ref <name>     one reference
  cache-audit instructions --refs           the main instructions followed by every reference

references: ${references().join(", ")}

flags:
${flagHelp(FLAGS)}

They are plain markdown files in the skill folder (SKILL.md and the other .md files), so an agent can also just read them.`;

export function instructionsCommand(args) {
  if (wantsHelp(args)) {
    process.stdout.write(help());
    return {};
  }
  const { flags } = parseFlags("instructions", args, FLAGS);
  const print = (text) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  const names = references();
  if (typeof flags.ref === "string") {
    const given = flags.ref.replace(/\.md$/, "");
    const want = names.find((n) => n.toLowerCase() === given.toLowerCase()) ?? given;
    if (!names.includes(want)) throw new AxiError(`no reference named ${flags.ref}`, "VALIDATION_ERROR", [`references: ${names.join(", ")}`]);
    print(readFileSync(join(SKILL_DIR, `${want}.md`), "utf8"));
    return {};
  }
  let out = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  if (flags.refs) for (const r of names) out += `\n\n---\n<!-- reference: ${r} -->\n\n${readFileSync(join(SKILL_DIR, `${r}.md`), "utf8")}`;
  print(out);
  return {};
}
