// A small command runner, following the AXI principles (https://github.com/kunchenguid/axi): results are TOON on stdout,
// errors are `error:`, `code:` and `help[]` on stdout, a usage error exits 2 and any other failure exits 1.
import { homedir } from "node:os";
import { basename } from "node:path";
import { encode } from "./toon-encode.mjs";

export class AxiError extends Error {
  constructor(message, code, suggestions = []) {
    super(message);
    this.code = code;
    this.suggestions = suggestions;
    this.name = "AxiError";
  }
}

const renderOutput = (output) => (typeof output === "string" ? output : encode(output));

function renderError(message, code, suggestions = []) {
  const out = { error: message, code };
  if (suggestions.length > 0) out.help = suggestions;
  return renderOutput(out);
}

const collapseHome = (path) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
const isVersionFlag = (f) => f === "-v" || f === "-V" || f === "--version";

function fail(error, stdout) {
  if (error instanceof AxiError) {
    stdout.write(`${renderError(error.message, error.code, error.suggestions)}\n`);
    process.exitCode = error.code === "VALIDATION_ERROR" ? 2 : 1;
  } else {
    stdout.write(`${renderError(error instanceof Error ? error.message : String(error), "UNKNOWN")}\n`);
    process.exitCode = 1;
  }
}

/**
 * options: { description, version, argv, topLevelHelp, home, commands, renderUnknownCommand }
 * `commands` maps a name to `async (args) => object | string`; `home` renders the no-argument view.
 */
export async function runAxiCli(options) {
  const stdout = options.stdout ?? process.stdout;
  if (typeof stdout.on === "function") {
    stdout.on("error", (e) => {
      if (e && e.code === "EPIPE") process.exitCode = 0;
      else throw e;
    });
  }
  const argv = options.argv ?? process.argv.slice(2);

  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write(options.topLevelHelp.endsWith("\n") ? options.topLevelHelp : `${options.topLevelHelp}\n`);
    return;
  }
  if (argv.length === 1 && isVersionFlag(argv[0])) {
    stdout.write(`${options.version}\n`);
    return;
  }
  const command = argv[0];
  if (!command) {
    try {
      const header = { bin: collapseHome(process.argv[1] ?? ""), description: options.description };
      const view = await options.home();
      if (typeof view === "string") stdout.write(`${renderOutput(header)}\n${view}\n`);
      else {
        const { bin: _bin, description: _description, ...rest } = view;
        stdout.write(`${renderOutput({ ...header, ...rest })}\n`);
      }
    } catch (e) {
      fail(e, stdout);
    }
    return;
  }
  if (command.startsWith("-")) {
    const bin = basename(process.argv[1] ?? "tool") || "tool";
    stdout.write(`${renderError("Flags must come after the command", "VALIDATION_ERROR", [`Run \`${bin} <command> [args] [flags]\``, `Move \`${command}\` after the command instead of before it`])}\n`);
    process.exitCode = 2;
    return;
  }
  const handler = options.commands[command];
  if (!handler) {
    stdout.write(options.renderUnknownCommand ? options.renderUnknownCommand(command) : `${renderError(`Unknown command: ${command}`, "VALIDATION_ERROR", ["Run `--help` to see available commands"])}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    stdout.write(`${renderOutput(await handler(argv.slice(1)))}\n`);
  } catch (e) {
    fail(e, stdout);
  }
}

/** Drop undefined/null so agents never read "null" as data. Arrays and nested objects are cleaned recursively. */
export function compact(value) {
    if (Array.isArray(value))
        return value.map(compact);
    if (value && typeof value === "object") {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (v === undefined || v === null)
                continue;
            out[k] = compact(v);
        }
        return out;
    }
    return value;
}
