import { describe, expect, it } from "./test-expect.mjs";
import { aclFor } from "../skills/cache-audit/doctor-access.mjs";
import { ACCESS, accessView } from "../skills/cache-audit/doctor-access.mjs";
describe("doctor access", () => {
    it("covers every way teams run it, and says how far each path was tested", () => {
        expect(Object.keys(ACCESS)).toEqual(["self-hosted", "dragonfly", "prometheus", "redis-cloud", "upstash", "hosted-other", "sre-managed"]);
        for (const a of Object.values(ACCESS))
            expect(a.tested.length).toBeGreaterThan(10);
    });
    it("never claims a path was tested when it was not", () => {
        expect(ACCESS["redis-cloud"].tested).toMatch(/^not tested/);
        expect(ACCESS["hosted-other"].tested).toMatch(/^not tested/);
    });
    it("gives the SRE hand-off a message to send", () => {
        expect(accessView("sre-managed").message_to_send).toMatch(/read-only/);
    });
    it("rejects unknown deployments with the valid list", () => {
        expect(() => accessView("nope")).toThrow(/unknown deployment/);
    });
});
describe("minimal ACLs", () => {
    it("never grant CONFIG GET (an ACL cannot limit it to some parameters, so it would expose requirepass)", () => {
        for (const p of ["self", "dragonfly"]) {
            expect(aclFor(p, "redis", "7.4").access_string ?? "").not.toMatch(/config/i);
        }
    });
    it("never grant anything that reads keys, values or client addresses", () => {
        for (const p of ["self", "dragonfly"]) {
            const s = aclFor(p, "redis", "7.4").access_string ?? "";
            expect(s).toMatch(/-@all/);
            expect(s).not.toMatch(/\+@|\+get\b|\+scan|\+keys|\+slowlog(?!\|len)|\+client|\+monitor|~/i);
        }
    });
    it("Dragonfly's ACL uses no command|subcommand rules (Dragonfly rejects them)", () => {
        expect(aclFor("dragonfly", "dragonfly").access_string).not.toMatch(/\|/);
    });
});
