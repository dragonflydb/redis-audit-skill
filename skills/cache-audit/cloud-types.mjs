/** Aggregate per-period datapoints: peak of the maxima, mean of the averages, total of the sums, floor of the minima. */
export function aggregate(series) {
    const out = { points: 0 };
    for (const { stat, values } of series) {
        if (!values.length)
            continue;
        out.points = Math.max(out.points, values.length);
        if (stat === "Maximum")
            out.max = Math.max(...values);
        else if (stat === "Minimum")
            out.min = Math.min(...values);
        else if (stat === "Average")
            out.avg = values.reduce((a, b) => a + b, 0) / values.length;
        else if (stat === "Sum")
            out.sum = values.reduce((a, b) => a + b, 0);
    }
    return out;
}
