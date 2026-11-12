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
