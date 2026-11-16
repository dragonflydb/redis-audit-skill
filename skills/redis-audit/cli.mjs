import { encode } from "./toon-encode.mjs";
import { compact, runAxiCli } from "./axi.mjs";
import { doctorCommand } from "./doctor.mjs";
import { homeView } from "./home.mjs";
import { loginCommand } from "./login.mjs";
import { instructionsCommand } from "./instructions.mjs";
import { reportCommand } from "./report.mjs";
import { VERSION } from "./version.mjs";
const DESCRIPTION = "Read-only audit for Redis, Valkey, and Dragonfly datastores. Writes a sanitized snapshot; never changes your data.";
const TOP_LEVEL_HELP = `Key-Value Audit (redis-audit) — ${DESCRIPTION}

usage: redis-audit <command> [flags]

commands:
  doctor   collect a read-only snapshot and list findings
  login    save a datastore connection by name, in your own terminal (hidden password prompt)
  report   build a health report (markdown) with a scorecard from a snapshot, and check it after the text is filled
  instructions   print the audit instructions an agent follows (they sit next to this script)

run \`redis-audit <command> --help\` for flags and examples`;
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
            report: async (args) => compact(reportCommand(args)),
            instructions: async (args) => compact(instructionsCommand(args)),
        },
        renderUnknownCommand: (command) => `${encode({ error: `unknown command: ${command}`, code: "VALIDATION_ERROR", help: ["commands: doctor, login, report, instructions. Run `redis-audit --help`"] })}\n`,
    });
}
