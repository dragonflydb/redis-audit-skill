export function redactCheck(serialized, forbidden) {
    const hits = [];
    for (const f of forbidden) {
        const v = f.value;
        if (!v || v.length < 3)
            continue; // single digits and tiny ports match too much noise; see ports below
        if (serialized.includes(v))
            hits.push(f.label);
    }
    return { ok: hits.length === 0, hits };
}
/** Ports are short numbers; match them only where they could plausibly be an address or port field. */
export function portHit(serialized, port) {
    if (!port)
        return false;
    const p = String(port);
    return new RegExp(`(:${p}\\b|"port":\\s*${p}\\b|port=${p}\\b)`).test(serialized);
}
/** Patterns that should never appear in any snapshot, whatever the source: IPv4 addresses and absolute server paths. */
export function genericLeaks(serialized) {
    const hits = [];
    if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(serialized))
        hits.push("ip_address");
    if (/"\/(?:data|etc|var|usr|home|opt|root)\//.test(serialized))
        hits.push("file_path");
    return hits;
}
/**
 * Identifiers (hosts, usernames, cloud resource names...) are checked against the snapshot text, but a common name
 * ("redis", "cache", "prod") would collide with legitimate vocabulary and cause a false alarm. Only distinctive ids are checked;
 * the snapshot never reads these values in the first place, so this is a second line of defense, not the first.
 * The generated ACL username "redis-audit" is also tool vocabulary in the snapshot schema.
 * This filter applies only to identifiers; passwords and other secrets are always passed to redactCheck.
 */
const GENERIC = new Set(["redis-audit", "redis", "dragonfly", "prometheus", "cache", "primary", "replica", "default", "test", "prod", "dev", "staging", "node", "enabled", "disabled"]);
export const distinctive = (id) => id.length >= 6 && !GENERIC.has(id.toLowerCase());
