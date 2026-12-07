import { ALL_RULES } from "./engine.mjs";

/**
 * What each rule needs from the deployment, so every deployment gets the same report and a gap says why. `needs` values:
 *  info      INFO (any live read)          two      two INFO reads (rates)          config   CONFIG GET (settings)
 *  cpu       a CPU figure                  history  Prometheus history             slowlog  SLOWLOG/LATENCY commands
 *  cmds      INFO commandstats             cluster  --all-nodes / several nodes     broker   LLEN/ZCARD/HLEN/SMEMBERS on Celery and Sidekiq keys
 *  (cpu is measured on a Prometheus-only run when the exporter reports main-thread CPU, Redis 7.2+)
 *  host      a self-hosted server (fork, swap, memory limit are the service's job elsewhere)
 */
export const NEEDS = {
  "MEM-NEAR-MAX": ["info"], "MEM-EVICTING": ["two"], "CACHE-HIT-RATE": ["two"], "MEM-OOM-WRITES": ["two"], "POLICY-MISMATCH": ["info"],
  "TTL-COVERAGE": ["info"], "MEM-FRAG": ["info", "host"], "MEM-SWAP": ["info", "host"], "FORK-HEADROOM": ["info", "host"],
  "CPU-MAIN": ["two", "cpu"], "CONN-NEAR-MAX": ["info"], "CONN-CHURN": ["two"], "LAT-COMMANDS": ["two", "cmds"], "THROUGHPUT": ["two"],
  "LAT-MEAN": ["two", "cmds"], "LAT-SLOWLOG": ["two", "slowlog"], "LAT-FORK": ["info", "host"], "REPL-LAG": ["info"],
  "EXPIRE-BACKLOG": ["two"], "LUA-RISK": ["two", "cmds"], "CROSSSLOT": ["two"], "CLUSTER-SKEW": ["cluster"], "OVERSIZED": ["info"],
  "PERSIST-CFG": ["config", "host"], "MAXMEM-UNSET": ["info", "host"], "EVICT-SAMPLES": ["two", "config"], "BUF-OMEM": ["two"],
  "CELERY-BROKER": ["broker"], "SIDEKIQ-QUEUES": ["broker"], "HEADROOM": ["info"],
  "CLOUD-MEM": ["history"], "CLOUD-EVICTIONS": ["history"], "CLOUD-CPU": ["history", "cpu"], "CLOUD-REPL-LAG": ["history"], "CLOUD-CONN": ["history"],
  "CLOUD-THROUGHPUT": ["history"], "CLOUD-LATENCY": ["history"], "CLOUD-SKEW": ["history"],
  "DF-FIT": ["two", "cpu", "cmds"],
};

/** Capabilities per deployment, from what each was probed to answer (see DEPLOYMENTS.md). true = measured, "prom" = only with a saved Prometheus. */
export const DEPLOYMENTS = {
  "self-hosted": { info: true, two: true, config: true, cpu: true, history: "prom", slowlog: true, cmds: true, cluster: true, broker: true, host: true },
  "Redis Cloud free": { info: true, two: true, config: false, cpu: false, history: false, slowlog: false, cmds: true, cluster: false, broker: true, host: false },
  "Redis Cloud Pro": { info: true, two: true, config: false, cpu: "prom", history: "prom", slowlog: false, cmds: true, cluster: false, broker: true, host: false },
  Upstash: { info: true, two: true, config: false, cpu: false, history: false, slowlog: false, cmds: true, cluster: false, broker: true, host: false },
  "Prometheus only": { info: false, two: false, config: false, cpu: true, history: true, slowlog: false, cmds: true, cluster: false, broker: false, host: false },
  "team Prometheus": { info: true, two: true, config: true, cpu: "prom", history: "prom", slowlog: true, cmds: true, cluster: true, broker: true, host: true },
};

const HOW = {
  info: "needs a live Redis login: add one with `redis-audit login` (the Prometheus alone has no INFO)",
  two: "needs a live Redis login: rates over a sample window come from INFO",
  broker: "needs a live Redis login (Celery and Sidekiq queue sizes are read with LLEN/ZCARD/HLEN/SMEMBERS)",
  cpu: "save the Prometheus that scrapes this Redis with `redis-audit login`",
  history: "save a Prometheus with `redis-audit login`",
  config: "run as a user that may CONFIG GET (hosted services refuse it)",
  slowlog: "the service blocks these commands: measure latency on the client side",
  host: "the provider runs the host: fork and swap are not visible, review the config files in the code",
  cluster: "use --all-nodes on a cluster",
};

/** Per rule and deployment: "measured", "needs Prometheus", or "not available: <how>". Pure data, so a test can check every rule is present. */
export function coverageMatrix() {
  return ALL_RULES.map((r) => {
    const needs = NEEDS[r.id] ?? [];
    const row = { rule: r.id };
    for (const [dep, cap] of Object.entries(DEPLOYMENTS)) {
      const missing = needs.filter((n) => cap[n] !== true);
      row[dep] = missing.length === 0 ? "measured" : missing.every((n) => cap[n] === "prom") ? "needs Prometheus" : `not available: ${missing.filter((n) => cap[n] !== "prom" && cap[n] !== true).map((n) => HOW[n] ?? n).join("; ")}`;
    }
    return row;
  });
}

/** The markdown table kept between the coverage markers in DEPLOYMENTS.md. */
export function coverageMarkdown() {
  const deps = Object.keys(DEPLOYMENTS);
  const short = (v) => (v === "measured" ? "measured" : v === "needs Prometheus" ? "needs Prometheus" : "not available");
  return [
    `| Rule | ${deps.join(" | ")} |`,
    `|---|${deps.map(() => "---").join("|")}|`,
    ...coverageMatrix().map((r) => `| ${r.rule} | ${deps.map((d) => short(r[d])).join(" | ")} |`),
  ].join("\n");
}
