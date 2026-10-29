/** Drop undefined/null so agents never read "null" as data. Arrays and nested objects are cleaned recursively. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      out[k] = compact(v);
    }
    return out as T;
  }
  return value;
}
