/**
 * Second line of defense. The allowlist mapper should never emit these, but the file is only kept
 * if a plain text search of the final JSON finds none of the caller's secrets or identifiers.
 */
interface Forbidden {
  label: string;
  value: string | undefined;
}

interface RedactResult {
  ok: boolean;
  /** Labels only; the matched text itself is never reported. */
  hits: string[];
}

export function redactCheck(serialized: string, forbidden: Forbidden[]): RedactResult {
  const hits: string[] = [];
  for (const f of forbidden) {
    const v = f.value;
    if (!v || v.length < 3) continue; // single digits and tiny ports match too much noise; see ports below
    if (serialized.includes(v)) hits.push(f.label);
  }
  return { ok: hits.length === 0, hits };
}

/** Ports are short numbers; match them only where they could plausibly be an address or port field. */
export function portHit(serialized: string, port: number | undefined): boolean {
  if (!port) return false;
  const p = String(port);
  return new RegExp(`(:${p}\\b|"port":\\s*${p}\\b|port=${p}\\b)`).test(serialized);
}

/** Patterns that should never appear in any snapshot, whatever the source: IPv4 addresses and absolute server paths. */
export function genericLeaks(serialized: string): string[] {
  const hits: string[] = [];
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(serialized)) hits.push("ip_address");
  if (/"\/(?:data|etc|var|usr|home|opt|root)\//.test(serialized)) hits.push("file_path");
  return hits;
}

/**
 * Cloud identifiers (cache name, project, resource group...) are checked against the snapshot text, but an id that is a common word
 * ("redis", "cache", "prod") would collide with legitimate vocabulary and cause a false alarm. Only distinctive ids are checked;
 * the snapshot never reads these values in the first place, so this is a second line of defense, not the first.
 */
const GENERIC = new Set(["redis", "valkey", "dragonfly", "prometheus", "cache", "memorystore", "elasticache", "primary", "replica", "default", "test", "prod", "dev", "staging", "node", "aws", "gcp", "azure", "enabled", "disabled"]);
export const distinctive = (id: string): boolean => id.length >= 6 && !GENERIC.has(id.toLowerCase());
