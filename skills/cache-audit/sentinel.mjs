import { RedisError } from "./resp.mjs";
import { CollectError, openClient } from "./live.mjs";
export function parseSentinels(list) {
    const out = [];
    for (const part of list.split(",").map((x) => x.trim()).filter(Boolean)) {
        const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(part);
        if (!m)
            throw new CollectError("--sentinel must look like host:port,host:port", "BAD_SENTINEL");
        out.push({ host: m[1] ?? m[2], port: m[3] ? Number(m[3]) : 26379 });
    }
    if (out.length === 0)
        throw new CollectError("--sentinel needs at least one address", "BAD_SENTINEL");
    return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * Sentinel client discovery, as specified at https://redis.io/docs/latest/develop/reference/sentinel-clients/ :
 * 1. try each Sentinel in order with a short timeout; 2. SENTINEL get-master-addr-by-name; 3. connect to that address and
 * confirm with ROLE that it is a master, otherwise wait briefly and start over (a failover may be in progress).
 * Returns the master's address for the caller to connect to. The address is never written to the snapshot.
 */
export async function discoverMaster(sentinels, masterName, base, sentinelPassword, attempts = 3) {
    let sawSentinel = false;
    let authFailed = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
        for (const s of sentinels) {
            const target = {
                ...base.target,
                host: s.host,
                port: s.port,
                username: undefined,
                password: sentinelPassword,
                source: "sentinel",
            };
            let opened;
            try {
                opened = await openClient({ ...base, target, timeoutMs: Math.min(base.timeoutMs, 2000) });
            }
            catch (e) {
                if (e instanceof CollectError && (e.code === "AUTH_FAILED" || e.code === "AUTH_REQUIRED"))
                    authFailed = true;
                continue; // unreachable or wrong password: try the next Sentinel
            }
            sawSentinel = true;
            try {
                const r = await opened.client.send(["SENTINEL", "GET-MASTER-ADDR-BY-NAME", masterName]);
                if (r instanceof RedisError || !Array.isArray(r) || r.length < 2)
                    continue; // this Sentinel does not know the master
                const addr = { host: String(r[0]), port: Number(r[1]) };
                // Step 3: confirm the role.
                let role;
                try {
                    const probe = await openClient({ ...base, target: { ...base.target, host: addr.host, port: addr.port } });
                    try {
                        const rr = await probe.client.send(["ROLE"]);
                        role = Array.isArray(rr) ? String(rr[0]) : undefined;
                    }
                    finally {
                        probe.client.close();
                    }
                }
                catch (e) {
                    if (e instanceof CollectError && (e.code === "AUTH_FAILED" || e.code === "AUTH_REQUIRED"))
                        throw e;
                    continue;
                }
                if (role === "master")
                    return addr;
            }
            finally {
                opened.client.close();
            }
        }
        await sleep(300);
    }
    if (!sawSentinel && authFailed) {
        throw new CollectError("Sentinel rejected the password", "SENTINEL_AUTH_FAILED", [
            "pass the Sentinel password with --sentinel-password-file <path> or CACHE_AUDIT_SENTINEL_PASSWORD",
        ]);
    }
    if (!sawSentinel) {
        throw new CollectError("none of the Sentinels could be reached", "SENTINEL_UNREACHABLE", [
            "check --sentinel host:port,host:port and the Sentinel password (--sentinel-password-file)",
        ]);
    }
    throw new CollectError("the Sentinels did not return a reachable master", "SENTINEL_NO_MASTER", [
        "check --sentinel-master <name>; addresses a Sentinel announces may be private to its network",
    ]);
}
