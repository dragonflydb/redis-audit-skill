import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "./test-expect.mjs";
const bin = new URL("../skills/cache-audit/cache-audit.mjs", import.meta.url).pathname;
let server;
afterEach(() => new Promise((r) => (server ? server.close(() => r()) : r())));
/** A server that behaves like Redis at maxclients: it answers any first command with the refusal and hangs up. */
async function refusingServer() {
    server = createServer((s) => {
        s.once("data", () => s.end("-ERR max number of clients reached\r\n"));
        s.on("error", () => { });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return server.address().port;
}
const run = (url) => new Promise((resolve) => {
    execFile(process.execPath, [bin, "doctor", "--sample", "10", "--out", "/dev/null"], { env: { ...process.env, CACHE_AUDIT_TELEMETRY: "0", REDIS_URL: url }, encoding: "utf8" }, (err, stdout) => resolve({ code: err?.code ?? 0, out: stdout }));
});
describe("a server at its connection limit", () => {
    it.each([
        ["with a password", (p) => `redis://:secret@127.0.0.1:${p}`],
        ["without a password", (p) => `redis://127.0.0.1:${p}`],
    ])("is reported as MAX_CLIENTS, not as a bad password (%s)", async (_label, mkUrl) => {
        const port = await refusingServer();
        const r = await run(mkUrl(port));
        expect(r.code).toBe(1);
        expect(r.out).toContain("code: MAX_CLIENTS");
        expect(r.out).toMatch(/connection limit/);
        expect(r.out).not.toContain("AUTH_FAILED");
        expect(r.out).not.toContain("secret");
    });
});
