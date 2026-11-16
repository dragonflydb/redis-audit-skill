import { readFileSync } from "node:fs";
import { describe, expect, it } from "./test-expect.mjs";
import { derive } from "../skills/redis-audit/derive.mjs";
import { mapInfo } from "../skills/redis-audit/map-allowlist.mjs";
import { parseInfo } from "../skills/redis-audit/parse-info.mjs";
import { scenario } from "./test-helpers.mjs";
import { fixture } from "./test-fixtures.mjs";
const raw = fixture("redis-7.raw");
/** What Redis Cloud's INFO looks like for CPU: present, but 0.00 whatever the load (seen on a free-tier Redis 8.8 database). */
function sample(cpu, uptime, drop = []) {
    let text = raw;
    for (const [k, v] of Object.entries(cpu))
        text = text.replace(new RegExp(`^${k}:.*$`, "m"), `${k}:${v}`);
    text = text.replace(/^uptime_in_seconds:.*$/m, `uptime_in_seconds:${uptime}`);
    for (const k of drop)
        text = text.replace(new RegExp(`^${k}:.*\\r?\\n`, "m"), "");
    return mapInfo(parseInfo(text));
}
const ZERO = { used_cpu_sys: "0.00", used_cpu_user: "0.00", used_cpu_sys_main_thread: "0.00", used_cpu_user_main_thread: "0.00" };
describe("a server that reports every CPU counter as 0.00", () => {
    it("is 'CPU not reported', not 'CPU idle'", () => {
        const d = derive(sample(ZERO, "230000"), sample(ZERO, "230060"), 60);
        expect(d.cpu_main_pct).toBeUndefined();
        expect(d.cpu_source).toBeUndefined();
    });
    it("still measures CPU on a server that has really used some", () => {
        const t0 = sample({ ...ZERO, used_cpu_sys_main_thread: "10.00", used_cpu_user_main_thread: "10.00" }, "230000");
        const t1 = sample({ ...ZERO, used_cpu_sys_main_thread: "10.00", used_cpu_user_main_thread: "40.00" }, "230060");
        expect(derive(t0, t1, 60).cpu_main_pct).toBeCloseTo(50, 0);
    });
    it("does not mistake a just-started server (zero CPU so far) for a service that hides it", () => {
        const d = derive(sample(ZERO, "5"), sample(ZERO, "25"), 20);
        expect(d.cpu_main_pct).toBe(0);
    });
});
describe("Redis Cloud host names", () => {
    it.each(["redis-12345.c1.us-east-1-2.ec2.redns.redis-cloud.com", "redis-18000.example.db.redis.io", "x.c1.redislabs.com"])("%s is recognised", (host) => {
        expect(scenario({ host }).meta.provider_hint).toBe("redis-cloud");
    });
});
