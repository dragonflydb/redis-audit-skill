/** Cumulative count at or below `ub`: the count of the nearest listed bucket that is not above it (0 if there is none). */
function cumulativeAt(h, ub) {
    let c = 0;
    for (const [bound, count] of h) {
        if (bound > ub)
            break;
        c = count;
    }
    return c;
}
/** The p-th percentile (usec upper bound) of the commands that ran between the two reads. */
export function windowP(h0, h1, p) {
    if (!h1 || h1.length === 0)
        return undefined;
    const before = [...(h0 ?? [])].sort((a, b) => a[0] - b[0]);
    const after = [...h1].sort((a, b) => a[0] - b[0]);
    const delta = after.map(([ub, c]) => [ub, c - cumulativeAt(before, ub)]);
    const total = delta[delta.length - 1][1];
    if (total <= 0)
        return undefined;
    const want = total * p;
    for (const [ub, c] of delta)
        if (c >= want)
            return ub;
    return delta[delta.length - 1][0];
}
