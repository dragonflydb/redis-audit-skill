import net from "node:net";
import { afterEach, describe, expect, it } from "./test-expect.mjs";
import { RedisError, RespClient, classifyError, parseReply, safeConnectError } from "../skills/cache-audit/resp.mjs";
describe("parseReply", () => {
    it("parses simple types", () => {
        expect(parseReply(Buffer.from("+OK\r\n"))?.value).toBe("OK");
        expect(parseReply(Buffer.from(":42\r\n"))?.value).toBe(42);
        expect(parseReply(Buffer.from("$-1\r\n"))?.value).toBeNull();
        const err = parseReply(Buffer.from("-NOPERM no\r\n"))?.value;
        expect(err).toBeInstanceOf(RedisError);
    });
    it("parses bulk strings with embedded CRLF and multibyte", () => {
        const body = "a\r\nb é";
        const len = Buffer.byteLength(body);
        expect(parseReply(Buffer.from(`$${len}\r\n${body}\r\n`))?.value).toBe(body);
    });
    it("returns null on incomplete input at every cut point", () => {
        const full = Buffer.from("*2\r\n$3\r\nfoo\r\n:7\r\n");
        for (let i = 0; i < full.length; i++) {
            expect(parseReply(full.subarray(0, i))).toBeNull();
        }
        expect(parseReply(full)?.value).toEqual(["foo", 7]);
    });
    it("parses nested arrays", () => {
        const v = parseReply(Buffer.from("*2\r\n*1\r\n:1\r\n$2\r\nhi\r\n"))?.value;
        expect(v).toEqual([[1], "hi"]);
    });
});
describe("classifyError", () => {
    it.each([
        ["NOAUTH Authentication required.", "auth_required"],
        ["WRONGPASS invalid username-password pair or user is disabled.", "auth_failed"],
        ["NOPERM this user has no permissions to run the 'config' command", "denied"],
        ["ERR unknown command 'CONFIG', with args beginning with:", "unsupported"],
        ["ERR This instance has cluster support disabled", "unsupported"],
        ["ERR something else", "error"],
    ])("%s -> %s", (msg, cls) => {
        expect(classifyError(msg)).toBe(cls);
    });
});
describe("safeConnectError", () => {
    it("never echoes addresses", () => {
        const e = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:6379"), { code: "ECONNREFUSED" });
        const out = safeConnectError(e);
        expect(JSON.stringify(out)).not.toMatch(/10\.0\.0\.5|6379/);
    });
});
describe("RespClient", () => {
    let server;
    const received = [];
    afterEach(() => server?.close());
    async function fake(reply) {
        received.length = 0;
        server = net.createServer((s) => {
            s.on("data", (d) => {
                received.push(d);
                s.write(reply);
            });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        return server.address().port;
    }
    it("round-trips an allowed command", async () => {
        const port = await fake("+PONG\r\n");
        const c = await RespClient.connect({ host: "127.0.0.1", port });
        expect(await c.send(["PING"])).toBe("PONG");
        c.close();
    });
    it.each([
        ["FLUSHALL"],
        ["CONFIG", "SET", "maxmemory", "1"],
        ["DEBUG", "SLEEP", "1"],
        ["SLOWLOG", "GET"],
        ["CLIENT", "LIST"],
        ["KEYS", "*"],
        ["SET", "a", "b"],
    ])("refuses %s without writing a single byte", async (...cmd) => {
        const port = await fake("+OK\r\n");
        const c = await RespClient.connect({ host: "127.0.0.1", port });
        await expect(c.send(cmd)).rejects.toThrow(/refused/);
        expect(c.bytesWritten).toBe(0);
        expect(received.length).toBe(0);
        c.close();
    });
    it("encodes AUTH only through authenticate()", async () => {
        const port = await fake("+OK\r\n");
        const c = await RespClient.connect({ host: "127.0.0.1", port });
        await expect(c.send(["AUTH", "pw"])).rejects.toThrow(/refused/);
        expect(await c.authenticate("u", "pw")).toBe("OK");
        expect(Buffer.concat(received).toString()).toBe("*3\r\n$4\r\nAUTH\r\n$1\r\nu\r\n$2\r\npw\r\n");
        c.close();
    });
});
