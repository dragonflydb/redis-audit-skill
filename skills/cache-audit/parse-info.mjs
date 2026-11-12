/** Parse `INFO` text (CRLF or LF, with or without `# Section` headers) into section -> key -> raw value. */
export function parseInfo(text) {
    const out = {};
    let section = "default";
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line)
            continue;
        if (line.startsWith("#")) {
            section = line.slice(1).trim().toLowerCase();
            continue;
        }
        const i = line.indexOf(":");
        if (i === -1)
            continue;
        (out[section] ??= {})[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
}
/** `a=1,b=two` -> { a: "1", b: "two" } */
export function parseKv(value) {
    const out = {};
    for (const part of value.split(",")) {
        const i = part.indexOf("=");
        if (i > 0)
            out[part.slice(0, i)] = part.slice(i + 1);
    }
    return out;
}
export function num(v) {
    if (v === undefined || v === "")
        return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}
