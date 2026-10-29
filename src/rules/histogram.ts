/** LATENCY HISTOGRAM returns cumulative counts per upper bound (usec). Window = t1 minus t0. */
export type Histogram = [number, number][];

export function windowP(h0: Histogram | undefined, h1: Histogram | undefined, p: number): number | undefined {
  if (!h1 || h1.length === 0) return undefined;
  const base = new Map(h0 ?? []);
  const delta = h1.map(([ub, c]) => [ub, c - (base.get(ub) ?? 0)] as [number, number]);
  const total = delta[delta.length - 1][1];
  if (total <= 0) return undefined;
  const want = total * p;
  for (const [ub, c] of delta) if (c >= want) return ub;
  return delta[delta.length - 1][0];
}
