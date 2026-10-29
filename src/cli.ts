import { runAxiCli } from "axi-sdk-js";
import { DOCTOR_HELP, doctorCommand } from "./commands/doctor.js";
import { homeView } from "./commands/home.js";
import { SKILLS_HELP, skillsCommand } from "./commands/skills.js";
import { VERSION } from "./version.js";

const DESCRIPTION =
  "Read-only evaluation of an existing Redis, Valkey or ElastiCache deployment. Writes a sanitized snapshot; never changes your data.";

const TOP_LEVEL_HELP = `dfly — ${DESCRIPTION}

usage: dfly <command> [flags]

commands:
  doctor   collect a read-only snapshot and list findings
  skills   install review skills into your coding agent

run \`dfly <command> --help\` for flags and examples`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  await runAxiCli({
    description: DESCRIPTION,
    version: VERSION,
    argv,
    topLevelHelp: TOP_LEVEL_HELP,
    home: () => homeView(process.cwd()),
    commands: { doctor: (args) => doctorCommand(args), skills: (args) => skillsCommand(args) },
    getCommandHelp: (command) => (command === "doctor" ? DOCTOR_HELP : command === "skills" ? SKILLS_HELP : null),
  });
}
