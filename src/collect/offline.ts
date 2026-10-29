import { mapInfo } from "../snapshot/map-allowlist.js";
import { parseInfo } from "../snapshot/parse-info.js";
import type { NodeCollection, Extras } from "./live.js";
import { CollectError } from "./live.js";

/** Sections are delimited by `### NAME` lines written by `dfly doctor script`. A bare INFO dump has none. */
function split(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let name = "";
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    const m = /^###\s+(.+?)\s*$/.exec(raw);
    if (m) {
      name = m[1];
      out.set(name, "");
    } else if (name) out.set(name, `${out.get(name)}${raw}\n`);
  }
  return out;
}

const firstInt = (s: string | undefined): number | undefined => {
  const m = /-?\d+/.exec(s ?? "");
  return m ? Number(m[0]) : undefined;
};

function kv(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (text ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function collectOffline(text: string): NodeCollection {
  const sections = split(text);
  const info0 = sections.get("INFO t0");
  const info1 = sections.get("INFO t1");

  const looksLikeInfo = (s: string) => /(^|\n)#?\s*Server\b/i.test(s) || /redis_version:|valkey_version:/.test(s);
  let t0text = info0;
  let t1text = info1;
  if (!t0text && !t1text) {
    if (!looksLikeInfo(text)) {
      throw new CollectError("that file does not look like INFO output", "NOT_REDIS", [
        "create it with `dfly doctor script`, or `redis-cli INFO ALL > info.txt`",
      ]);
    }
    t1text = text; // single dump: no window
  }
  const singleSample = !(t0text && t1text);
  const s1 = mapInfo(parseInfo((t1text ?? t0text)!));
  const s0 = t0text && t1text ? mapInfo(parseInfo(t0text)) : s1;
  if (!s1.version) throw new CollectError("no server version found in the INFO text", "NOT_REDIS");

  const window = singleSample ? 0 : Number(/\d+/.exec(sections.get("WINDOW") ?? "")?.[0] ?? 0);
  if (!singleSample && window <= 0) {
    throw new CollectError("the file has two INFO reads but no usable WINDOW seconds", "BAD_FILE", [
      "re-create it with `dfly doctor script`",
    ]);
  }

  const extras = (t: "t0" | "t1"): Extras => {
    const cl = kv(sections.get("CLUSTER INFO"));
    return {
      slowlog_len: firstInt(sections.get(`SLOWLOG LEN ${t}`)),
      dbsize: t === "t0" ? firstInt(sections.get("DBSIZE")) : undefined,
      cluster_state: t === "t0" ? cl.cluster_state : undefined,
      cluster_known_nodes: t === "t0" && cl.cluster_known_nodes ? Number(cl.cluster_known_nodes) : undefined,
    };
  };

  const probes: NodeCollection["probes"] = [];
  for (const [name, cmd] of [["SLOWLOG LEN t0", "SLOWLOG LEN"], ["DBSIZE", "DBSIZE"], ["CLUSTER INFO", "CLUSTER INFO"]] as const) {
    const body = sections.get(name);
    if (body === undefined || /cluster support disabled/i.test(body)) continue; // not a cluster: nothing is unavailable
    probes.push({ command: cmd, status: /^\s*(ERR|NOPERM|\(error\))/i.test(body) ? "unsupported" : "ok" });
  }

  return { t0: s0, t1: s1, window_s: window, extras0: extras("t0"), extras1: extras("t1"), probes };
}

export const COLLECT_SCRIPT = `#!/bin/sh
# dfly offline collection script. READ-ONLY: it runs INFO, SLOWLOG LEN, DBSIZE and CLUSTER INFO only.
# Run it where you can reach your Redis/Valkey, save the output, then: dfly doctor --from-file <output>
#
# Authentication: export REDISCLI_AUTH (or VALKEYCLI_AUTH) yourself. Do not put the password in this file.
# Connection:     export DFLY_CLI_ARGS="-h <host> -p <port> --tls"   (add --user <name> for ACL users)
# Optional:       DFLY_CLI=valkey-cli   DFLY_SAMPLE=60   (seconds between the two reads)
CLI="\${DFLY_CLI:-redis-cli}"
ARGS="\${DFLY_CLI_ARGS:-}"
WIN="\${DFLY_SAMPLE:-60}"
run() { $CLI $ARGS --no-auth-warning "$@" 2>&1; }

echo "### INFO t0";         run INFO ALL
echo "### SLOWLOG LEN t0";  run SLOWLOG LEN
echo "### DBSIZE";          run DBSIZE
echo "### CLUSTER INFO";    run CLUSTER INFO
T0=$(date +%s)
sleep "$WIN"
echo "### INFO t1";         run INFO ALL
echo "### SLOWLOG LEN t1";  run SLOWLOG LEN
T1=$(date +%s)
echo "### WINDOW";          echo $((T1 - T0))
`;
