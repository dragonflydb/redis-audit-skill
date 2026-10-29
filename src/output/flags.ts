import { AxiError } from "axi-sdk-js";

export type FlagType = "string" | "boolean" | "number";

export interface FlagSpec {
  type: FlagType;
  desc: string;
  /** Renamed or removed flags get a targeted hint instead of a generic error. */
  hint?: string;
}

export type FlagSpecs = Record<string, FlagSpec>;

export interface Parsed {
  flags: Record<string, string | number | boolean>;
  positionals: string[];
}

/** Strict parser: unknown flags fail with exit 2 and list the valid flags inline (AXI #6). */
export function parseFlags(command: string, args: string[], specs: FlagSpecs): Parsed {
  const flags: Parsed["flags"] = {};
  const positionals: string[] = [];
  const valid = Object.keys(specs).map((n) => `--${n}`);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") continue; // handled by the runtime
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const spec = specs[name];
    if (!spec) {
      throw new AxiError(`unknown flag --${name} for \`${command}\``, "VALIDATION_ERROR", [
        `valid flags for \`${command}\`: ${valid.join(", ")} (--help always allowed)`,
      ]);
    }
    if (spec.hint) {
      throw new AxiError(`--${name} was removed`, "VALIDATION_ERROR", [spec.hint]);
    }
    if (spec.type === "boolean") {
      flags[name] = eq === -1 ? true : arg.slice(eq + 1) !== "false";
      continue;
    }
    const raw = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (raw === undefined || (eq === -1 && raw.startsWith("--"))) {
      throw new AxiError(`--${name} requires a value`, "VALIDATION_ERROR", [
        `usage: --${name} <${spec.type}>`,
      ]);
    }
    if (spec.type === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        throw new AxiError(`--${name} must be a number, got "${raw}"`, "VALIDATION_ERROR");
      }
      flags[name] = n;
    } else {
      flags[name] = raw;
    }
  }
  return { flags, positionals };
}

export function flagHelp(specs: FlagSpecs): string {
  return Object.entries(specs)
    .map(([n, s]) => `  --${n} <${s.type}>  ${s.desc}`.replace(" <boolean>", ""))
    .join("\n");
}
