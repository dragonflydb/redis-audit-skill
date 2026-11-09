import { encode } from "@toon-format/toon";
import { runAxiCli } from "axi-sdk-js";
import { doctorCommand } from "./commands/doctor.js";
import { homeView } from "./commands/home.js";
import { loginCommand } from "./commands/login.js";
import { skillsCommand } from "./commands/skills.js";
import { compact } from "./output/compact.js";
import { VERSION } from "./version.js";

const DESCRIPTION =
  "Read-only audit of Redis, Valkey, Dragonfly and managed caches (ElastiCache, Memorystore, Azure). Writes a sanitized snapshot; never changes your data.";

const TOP_LEVEL_HELP = `dfly — ${DESCRIPTION}

usage: dfly <command> [flags]

commands:
  doctor   collect a read-only snapshot and list findings
  login    save a Redis, Valkey or Dragonfly connection by name, in your own terminal (hidden password prompt)
  skills   install review skills into your coding agent

run \`dfly <command> --help\` for flags and examples`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  await runAxiCli({
    description: DESCRIPTION,
    version: VERSION,
    argv,
    topLevelHelp: TOP_LEVEL_HELP,
    home: () => homeView(process.cwd()),
    // Every command prints its own --help/-h (so doctor subcommands get theirs), and no output ever carries null fields.
    commands: {
      doctor: async (args) => compact(await doctorCommand(args)),
      login: async (args) => compact(await loginCommand(args)),
      skills: async (args) => compact(skillsCommand(args)),
    },
    renderUnknownCommand: (command) =>
      `${encode({ error: `unknown command: ${command}`, code: "VALIDATION_ERROR", help: ["commands: doctor, login, skills. Run `dfly --help`"] })}\n`,
  });
}
