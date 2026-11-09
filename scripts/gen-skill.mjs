// Generates the flag reference in skills/dfly/references/cli.md from the CLI's own flag tables, so the skill cannot drift from
// the code (AXI: generate SKILL.md from the same source as the help output). `--check` exits 1 if the file is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { DOCTOR_FLAGS } from "../dist/commands/doctor.js";

const file = new URL("../skills/dfly/references/cli.md", import.meta.url).pathname;
const BEGIN = "<!-- BEGIN GENERATED: flags (scripts/gen-skill.mjs; do not edit by hand) -->";
const END = "<!-- END GENERATED: flags -->";

const lines = Object.entries(DOCTOR_FLAGS).map(([n, s]) => `- \`--${n}${s.type === "boolean" ? "" : ` <${s.type}>`}\`  ${s.desc}`);
const block = `${BEGIN}\n### \`doctor\` flags\n\n${lines.join("\n")}\n${END}`;

const cur = readFileSync(file, "utf8");
const a = cur.indexOf(BEGIN);
const b = cur.indexOf(END);
if (a === -1 || b === -1) {
  console.error("markers missing in skills/dfly/references/cli.md");
  process.exit(2);
}
const next = cur.slice(0, a) + block + cur.slice(b + END.length);
if (process.argv.includes("--check")) {
  if (next !== cur) {
    console.error("skills/dfly/references/cli.md is stale: run `npm run gen:skill`");
    process.exit(1);
  }
  console.log("skills/dfly/references/cli.md is up to date");
} else {
  writeFileSync(file, next);
  console.log("updated skills/dfly/references/cli.md");
}
