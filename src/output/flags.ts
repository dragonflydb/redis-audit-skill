import { AxiError } from "axi-sdk-js";

interface FlagSpec {
  type: "string" | "boolean" | "number";
  desc: string;
}

export type FlagSpecs = Record<string, FlagSpec>;

interface Parsed {
  flags: Record<string, string | number | boolean>;
  positionals: string[];
}

export const wantsHelp = (args: string[]) => args.includes("--help") || args.includes("-h");

/**
 * Strict parser (AXI §6): an unknown flag, or more positional arguments than the command takes, fails with exit 2 and says
 * what is valid. `--help` and `-h` are left to the caller, which prints the command's own help.
 */
export function parseFlags(command: string, args: string[], specs: FlagSpecs, maxPositionals = 0): Parsed {
  const flags: Parsed["flags"] = {};
  const positionals: string[] = [];
  const valid = Object.keys(specs).map((n) => `--${n}`);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const spec = specs[name];
    if (!spec) {
      throw new AxiError(`unknown flag --${name} for \`${command}\``, "VALIDATION_ERROR", [
        valid.length ? `valid flags for \`${command}\`: ${valid.join(", ")}` : `\`${command}\` takes no flags`,
      ]);
    }
    if (spec.type === "boolean") {
      flags[name] = eq === -1 ? true : arg.slice(eq + 1) !== "false";
      continue;
    }
    const raw = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (raw === undefined || (eq === -1 && raw.startsWith("--"))) {
      throw new AxiError(`--${name} requires a value`, "VALIDATION_ERROR", [`usage: --${name} <${spec.type}>`]);
    }
    if (spec.type === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new AxiError(`--${name} must be a number, got "${raw}"`, "VALIDATION_ERROR");
      flags[name] = n;
    } else {
      flags[name] = raw;
    }
  }
  if (positionals.length > maxPositionals) {
    throw new AxiError(`unexpected argument ${positionals[maxPositionals]} for \`${command}\``, "VALIDATION_ERROR", [`Run \`dfly ${command} --help\``]);
  }
  return { flags, positionals };
}

export function flagHelp(specs: FlagSpecs): string {
  const lines = Object.entries(specs).map(([n, s]) => `  --${n} <${s.type}>  ${s.desc}`.replace(" <boolean>", ""));
  return lines.length ? lines.join("\n") : "  (none)";
}
