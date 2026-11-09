/** LATENCY HISTOGRAM returns cumulative counts per upper bound (usec), and leaves out buckets that have no samples yet. */
type Histogram = [number, number][];

/** Cumulative count at or below `ub`: the count of the nearest listed bucket that is not above it (0 if there is none). */
function cumulativeAt(h: Histogram, ub: number): number {
  let c = 0;
  for (const [bound, count] of h) {
    if (bound > ub) break;
    c = count;
  }
  return c;
}

/** The p-th percentile (usec upper bound) of the commands that ran between the two reads. */
export function windowP(h0: Histogram | undefined, h1: Histogram | undefined, p: number): number | undefined {
  if (!h1 || h1.length === 0) return undefined;
  const before = [...(h0 ?? [])].sort((a, b) => a[0] - b[0]);
  const after = [...h1].sort((a, b) => a[0] - b[0]);
  const delta = after.map(([ub, c]) => [ub, c - cumulativeAt(before, ub)] as [number, number]);
  const total = delta[delta.length - 1][1];
  if (total <= 0) return undefined;
  const want = total * p;
  for (const [ub, c] of delta) if (c >= want) return ub;
  return delta[delta.length - 1][0];
}
