// Nearest-rank percentile + latency-report formatting. Pure, offline, no I/O.
// Percentile method: for sorted samples x[0..n-1], the p-th percentile is
// x[ceil(p/100 * n) - 1] (nearest-rank). Small-sample p99 is flagged unstable.
// FAILURES and TIMEOUTS are reported as SEPARATE counts (never combined).
export const percentile = (sortedAsc, p) => {
  if (!sortedAsc.length) return null;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  return sortedAsc[Math.min(Math.max(rank, 1), sortedAsc.length) - 1];
};

// samples = end-to-end ms for SUCCESSFUL deliveries only.
// opts.attempted = total sends attempted (denominator for the within-2s %).
// opts.failures / opts.timeouts = separate, independent counts.
export const summarize = (samples, opts = {}) => {
  const { attempted = samples.length, failures = 0, timeouts = 0 } = opts;
  const asc = [...samples].sort((a, b) => a - b);
  const within = samples.filter((x) => x <= 2000).length;
  return {
    n: samples.length,
    attempted,
    failures,
    timeouts,
    successRateOverAttempts: attempted ? +((samples.length / attempted) * 100).toFixed(1) : null,
    p50: percentile(asc, 50),
    p95: percentile(asc, 95),
    p99: percentile(asc, 99),
    p99Unstable: samples.length < 100,
    pctWithin2sOfAllAttempts: attempted ? +((within / attempted) * 100).toFixed(1) : null,
    note: "p50/p95/p99 are SUCCESSFUL-only; failures and timeouts are separate counts.",
  };
};
