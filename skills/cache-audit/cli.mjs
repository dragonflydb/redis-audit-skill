import { encode } from "./toon-encode.mjs";
import { runAxiCli } from "./axi.mjs";
import { doctorCommand } from "./doctor.mjs";
import { homeView } from "./home.mjs";
import { loginCommand } from "./login.mjs";
import { instructionsCommand } from "./instructions.mjs";
import { compact } from "./compact.mjs";
import { VERSION } from "./version.mjs";
const DESCRIPTION = "Read-only audit of Redis (self-hosted, Redis Cloud, Upstash, Prometheus-scraped). Writes a sanitized snapshot; never changes your data.";
const TOP_LEVEL_HELP = `cache-audit — ${DESCRIPTION}

usage: cache-audit <command> [flags]

commands:
  doctor   collect a read-only snapshot and list findings
  login    save a Redis connection by name, in your own terminal (hidden password prompt)
  instructions   print the audit instructions an agent follows (they sit next to this script)

run \`cache-audit <command> --help\` for flags and examples`;
export async function main(argv = process.argv.slice(2)) {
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
            instructions: async (args) => compact(instructionsCommand(args)),
        },
        renderUnknownCommand: (command) => `${encode({ error: `unknown command: ${command}`, code: "VALIDATION_ERROR", help: ["commands: doctor, login, instructions. Run `cache-audit --help`"] })}\n`,
    });
}
