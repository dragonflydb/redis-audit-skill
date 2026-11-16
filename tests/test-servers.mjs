#!/usr/bin/env node
// Starts real servers in Docker for the integration tests and prints the `export` lines the tests read.
//   node test-servers.mjs redis [image]    password-protected Redis or Dragonfly (default redis:7), with secret-looking keys
//   node test-servers.mjs tls              TLS-only Redis whose certificate is valid only for redis.test.internal (the tunnel case)
//   node test-servers.mjs cluster [image]  3-primary cluster for --all-nodes
//   node test-servers.mjs sentinel         a master plus Sentinel with its own password
// Needs Docker (and openssl for `tls`). Example: eval "$(node test-servers.mjs redis)" && node --test integration.test.mjs
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aclFor } from "../skills/redis-audit/doctor-access.mjs";

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });
function must(cmd, args, opts) {
  const r = run(cmd, args, opts);
  if (r.status !== 0) {
    process.stderr.write(`${cmd} ${args.join(" ")} failed:\n${r.stderr}`);
    process.exit(1);
  }
  return r.stdout.trim();
}
const docker = (...args) => must("docker", args);
const dockerIgnore = (...args) => run("docker", args);
const sleep = (seconds) => run("sleep", [String(seconds)]);
const env = (name, fallback) => process.env[name] ?? fallback;

function redis(image = "redis:7") {
  const name = `redis-audit-it-${image.replace(/[:/.]/g, "-")}`;
  const port = env("REDIS_AUDIT_IT_PORT", "16379");
  const pw = "s3cretPassw0rd";
  let maxmb = 64;
  dockerIgnore("rm", "-f", name);
  if (image.includes("dragonfly")) {
    maxmb = 2048; // Dragonfly needs 256 MB per thread
    docker("run", "-d", "--name", name, "-p", `${port}:6379`, "--ulimit", "memlock=-1", image, "dragonfly", "--requirepass", pw, "--maxmemory", `${maxmb}mb`, "--proactor_threads", "8");
  } else {
    docker("run", "-d", "--name", name, "-p", `${port}:6379`, image, "redis-server", "--requirepass", pw, "--maxmemory", `${maxmb}mb`, "--maxmemory-policy", "allkeys-lru");
  }
  sleep(3);
  // The keys go in through a throwaway redis-cli container on the server's network (the Dragonfly image has no CLI).
  const cli = (...args) => docker("run", "--rm", "--network", `container:${name}`, "redis:7", "redis-cli", "-a", pw, "--no-auth-warning", ...args);
  cli("SET", "user:alice:session", "TOPSECRETVALUE", "EX", "300");
  cli("SET", "cache:invoice:ACME-9912", "v");
  const provider = image.includes("dragonfly") ? "dragonfly" : "self";
  const version = /^redis_version:([^\r\n]+)/m.exec(cli("INFO", "SERVER"))?.[1];
  const aclPw = "readOnlyTestPass-123";
  const acl = aclFor(provider, provider === "dragonfly" ? "dragonfly" : "redis", version).access_string
    .split(/\s+/).map((arg) => arg.startsWith(">REPLACE_") ? `>${aclPw}` : arg);
  if (cli(...acl) !== "OK") throw new Error("could not create the generated read-only ACL user");
  return [
    `export REDIS_AUDIT_TEST_URL=redis://:${pw}@127.0.0.1:${port}`,
    `export REDIS_AUDIT_TEST_MAXMEMORY_MB=${maxmb}`,
    `export REDIS_AUDIT_TEST_ACL_URL=redis://${acl[2]}:${aclPw}@127.0.0.1:${port}`,
  ];
}

function tls() {
  const dir = env("REDIS_AUDIT_IT_TLS_DIR", mkdtempSync(join(tmpdir(), "redis-audit-tls-")));
  const port = env("REDIS_AUDIT_IT_TLS_PORT", "16390");
  const openssl = (...args) => must("openssl", args, { cwd: dir });
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=redis-audit-test-ca");
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=redis.test.internal");
  writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:redis.test.internal\n");
  openssl("x509", "-req", "-in", "srv.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.crt", "-days", "2", "-extfile", "ext.cnf");
  for (const f of readdirSync(dir).filter((n) => /\.(key|crt)$/.test(n))) chmodSync(join(dir, f), 0o644);
  dockerIgnore("rm", "-f", "redis-audit-it-tls");
  docker("run", "-d", "--name", "redis-audit-it-tls", "-p", `${port}:6379`, "-v", `${dir}:/tls:ro`, "redis:7", "redis-server", "--port", "0", "--tls-port", "6379",
    "--tls-cert-file", "/tls/srv.crt", "--tls-key-file", "/tls/srv.key", "--tls-ca-cert-file", "/tls/ca.crt", "--tls-auth-clients", "no", "--requirepass", "tlspw");
  sleep(2);
  return [`export REDIS_AUDIT_TEST_TLS_URL=rediss://:tlspw@127.0.0.1:${port} REDIS_AUDIT_TEST_TLS_CA=${dir}/ca.crt`];
}

function cluster(image = "redis:7") {
  // Nodes tell clients to connect to "localhost:<published port>" (cluster-preferred-endpoint-type hostname) while gossiping over the Docker network.
  const base = Number(env("REDIS_AUDIT_IT_CLUSTER_PORT", "17001"));
  const net = "redis-audit-cl-net";
  dockerIgnore("network", "rm", net);
  for (const i of [1, 2, 3]) dockerIgnore("rm", "-f", `redis-audit-cl${i}`);
  dockerIgnore("network", "rm", net);
  docker("network", "create", net);
  for (const i of [1, 2, 3]) {
    const p = base + i - 1;
    docker("run", "-d", "--name", `redis-audit-cl${i}`, "--network", net, "-p", `${p}:6379`, image, "redis-server", "--cluster-enabled", "yes", "--cluster-node-timeout", "5000",
      "--cluster-announce-hostname", "localhost", "--cluster-preferred-endpoint-type", "hostname", "--cluster-announce-port", String(p), "--requirepass", "cpw", "--masterauth", "cpw", "--maxmemory", "64mb");
  }
  sleep(2);
  const ips = [1, 2, 3].map((i) => `${docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, `redis-audit-cl${i}`)}:6379`);
  docker("exec", "redis-audit-cl1", "redis-cli", "-a", "cpw", "--no-auth-warning", "--cluster", "create", ...ips, "--cluster-yes");
  sleep(4);
  return [`export REDIS_AUDIT_TEST_CLUSTER_URL=redis://:cpw@127.0.0.1:${base}`];
}

function sentinel() {
  // The master address Sentinel announces is host.docker.internal:<port> so it is reachable from the host machine.
  const mport = env("REDIS_AUDIT_IT_MASTER_PORT", "16391");
  const sport = env("REDIS_AUDIT_IT_SENTINEL_PORT", "26391");
  dockerIgnore("rm", "-f", "redis-audit-sn-master", "redis-audit-sn-sentinel");
  docker("run", "-d", "--name", "redis-audit-sn-master", "-p", `${mport}:${mport}`, "redis:7", "redis-server", "--port", mport, "--requirepass", "datapw");
  const dir = mkdtempSync(join(tmpdir(), "redis-audit-sentinel-"));
  writeFileSync(
    join(dir, "sentinel.conf"),
    [`port ${sport}`, "requirepass sentinelpw", "sentinel resolve-hostnames yes", "sentinel announce-hostnames yes", `sentinel monitor mymaster host.docker.internal ${mport} 1`, "sentinel auth-pass mymaster datapw", "sentinel down-after-milliseconds mymaster 2000", ""].join("\n"),
  );
  chmodSync(join(dir, "sentinel.conf"), 0o666);
  docker("run", "-d", "--name", "redis-audit-sn-sentinel", "-p", `${sport}:${sport}`, "-v", `${dir}:/conf`, "redis:7", "redis-server", "/conf/sentinel.conf", "--sentinel");
  sleep(3);
  return [`export REDIS_AUDIT_TEST_SENTINEL=127.0.0.1:${sport} REDIS_AUDIT_TEST_SENTINEL_PW=sentinelpw REDIS_AUDIT_TEST_SENTINEL_DATA_URL=redis://:datapw@placeholder:${mport}`];
}

const [kind, image] = process.argv.slice(2);
const servers = { redis, tls, cluster, sentinel };
if (!servers[kind]) {
  process.stderr.write("usage: node test-servers.mjs redis [image] | tls | cluster [image] | sentinel\n");
  process.exit(2);
}
console.log(servers[kind](image).join("\n"));
