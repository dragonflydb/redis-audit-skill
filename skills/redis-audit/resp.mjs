import net from "node:net";
import tls from "node:tls";
import { checkCommand } from "./allowlist.mjs";
export class RedisError extends Error {
    constructor(message) {
        super(message);
        this.name = "RedisError";
    }
}
/** Map a server error string to what redis-audit should do next (plan: "Reply classification"). */
export function classifyError(message) {
    const m = message.toUpperCase();
    if (m.startsWith("NOAUTH") || m.includes("AUTHENTICATION REQUIRED"))
        return "auth_required";
    if (m.startsWith("WRONGPASS") || m.includes("INVALID PASSWORD") || m.includes("INVALID USERNAME-PASSWORD")) {
        return "auth_failed";
    }
    if (m.startsWith("NOPERM"))
        return "denied";
    if (m.includes("UNKNOWN COMMAND") ||
        m.includes("UNKNOWN SUBCOMMAND") ||
        m.includes("CLUSTER SUPPORT DISABLED") ||
        m.includes("NOT SUPPORTED") ||
        m.includes("COMMAND IS DISABLED") ||
        m.includes("NOT AVAILABLE") || // Upstash: "Command is not available: 'SLOWLOG'"
        m.includes("NOT ALLOWED") // Redis Cloud: "command is not allowed"
    ) {
        return "unsupported";
    }
    return "error";
}
/** Incremental RESP2 parser. Returns null when the buffer does not yet hold a full reply. */
export function parseReply(buf, offset = 0) {
    if (offset >= buf.length)
        return null;
    const type = String.fromCharCode(buf[offset]);
    const lineEnd = buf.indexOf("\r\n", offset);
    if (lineEnd === -1)
        return null;
    const line = buf.toString("utf8", offset + 1, lineEnd);
    const afterLine = lineEnd + 2;
    switch (type) {
        case "+":
            return { value: line, next: afterLine };
        case "-":
            return { value: new RedisError(line), next: afterLine };
        case ":":
            return { value: Number(line), next: afterLine };
        case "$": {
            const len = Number(line);
            if (len === -1)
                return { value: null, next: afterLine };
            if (buf.length < afterLine + len + 2)
                return null;
            return { value: buf.toString("utf8", afterLine, afterLine + len), next: afterLine + len + 2 };
        }
        case "*": {
            const count = Number(line);
            if (count === -1)
                return { value: null, next: afterLine };
            const items = [];
            let pos = afterLine;
            for (let i = 0; i < count; i++) {
                const item = parseReply(buf, pos);
                if (!item)
                    return null;
                items.push(item.value);
                pos = item.next;
            }
            return { value: items, next: pos };
        }
        // RESP3 types can appear on some servers even without HELLO; treat as protocol errors.
        default:
            throw new Error("unexpected reply type from server (not RESP2)");
    }
}
function encode(args) {
    const parts = [Buffer.from(`*${args.length}\r\n`)];
    for (const a of args) {
        const b = Buffer.from(a, "utf8");
        parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from("\r\n"));
    }
    return Buffer.concat(parts);
}
/** Strip anything that could carry an address or secret out of a socket-level error. */
export function safeConnectError(err) {
    const code = err?.code ?? "ECONNERROR";
    const text = String(err?.message ?? "");
    if (code === "ECONNREFUSED")
        return { code: "UNREACHABLE", message: "connection refused" };
    if (code === "ENOTFOUND" || code === "EAI_AGAIN")
        return { code: "UNREACHABLE", message: "host name did not resolve" };
    if (code === "ETIMEDOUT" || code === "TIMEOUT")
        return { code: "TIMEOUT", message: "connection timed out" };
    if (code === "ECONNRESET" || /wrong version number|ssl|tls/i.test(text)) {
        return { code: "TLS_MISMATCH", message: "connection was reset or TLS did not negotiate" };
    }
    if (/^(ERR_TLS_CERT_ALTNAME_INVALID|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_.*)$/.test(String(code)) ||
        /certificate|self.signed|hostname|altname/i.test(text)) {
        return { code: "TLS_VERIFY", message: "TLS certificate could not be verified" };
    }
    return { code: "CONNECT_FAILED", message: "could not connect" };
}
export class RespClient {
    socket;
    buf = Buffer.alloc(0);
    waiter = null;
    closed = false;
    timeoutMs = 10_000;
    /** Count of commands that reached the wire; tests assert this stays 0 for refused commands. */
    bytesWritten = 0;
    static async connect(opts) {
        const c = new RespClient();
        c.timeoutMs = opts.timeoutMs ?? 10_000;
        await new Promise((resolve, reject) => {
            let sock;
            let timer;
            const onError = (err) => {
                clearTimeout(timer);
                reject(err);
            };
            const ready = () => {
                clearTimeout(timer);
                sock?.off("error", onError);
                resolve();
            };
            try {
                if (opts.tls) {
                    // Build options conditionally: Node rejects explicit `undefined` for function options.
                    const o = {
                        host: opts.host,
                        port: opts.port,
                        // Node: servername must be a host name, never an IP address. For an IP the certificate is checked against the IP itself.
                        servername: opts.servername ?? (net.isIP(opts.host) ? undefined : opts.host),
                        rejectUnauthorized: !opts.insecure,
                    };
                    if (opts.ca)
                        o.ca = opts.ca;
                    if (opts.cert)
                        o.cert = opts.cert;
                    if (opts.key)
                        o.key = opts.key;
                    if (opts.insecure)
                        o.checkServerIdentity = () => undefined;
                    sock = tls.connect(o, ready);
                }
                else {
                    sock = net.connect({ host: opts.host, port: opts.port }, ready);
                }
            }
            catch (e) {
                reject(e);
                return;
            }
            timer = setTimeout(() => {
                sock?.destroy();
                reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" }));
            }, c.timeoutMs);
            sock.once("error", onError);
            c.socket = sock;
        });
        c.socket.on("data", (d) => c.onData(Buffer.isBuffer(d) ? d : Buffer.from(d)));
        c.socket.on("error", (e) => c.fail(e));
        c.socket.on("close", () => c.fail(new Error("connection closed")));
        return c;
    }
    onData(d) {
        this.buf = Buffer.concat([this.buf, d]);
        if (!this.waiter)
            return;
        let parsed;
        try {
            parsed = parseReply(this.buf);
        }
        catch (e) {
            this.fail(e);
            return;
        }
        if (!parsed)
            return;
        this.buf = this.buf.subarray(parsed.next);
        const w = this.waiter;
        this.waiter = null;
        w.resolve(parsed.value);
    }
    fail(err) {
        this.closed = true;
        const w = this.waiter;
        this.waiter = null;
        w?.reject(err);
    }
    write(args) {
        if (this.closed)
            return Promise.reject(new Error("connection closed"));
        return new Promise((resolve, reject) => {
            // A timed-out command's reply can still arrive later and would be read as the NEXT command's reply, so a
            // timeout ends the connection. Callers that want to carry on open a new one.
            const timer = setTimeout(() => {
                this.waiter = null;
                this.closed = true;
                this.socket.destroy();
                reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" }));
            }, this.timeoutMs);
            this.waiter = {
                resolve: (r) => {
                    clearTimeout(timer);
                    resolve(r);
                },
                reject: (e) => {
                    clearTimeout(timer);
                    reject(e);
                },
            };
            const out = encode(args);
            this.bytesWritten += out.length;
            this.socket.write(out);
            // A reply may already be buffered from a previous read.
            if (this.buf.length)
                this.onData(Buffer.alloc(0));
        });
    }
    /** The only way to send a command. Refuses anything off the allowlist before any bytes are written. */
    async send(args) {
        const verdict = checkCommand(args);
        if (!verdict.ok) {
            throw new Error(`refused: ${verdict.reason}`);
        }
        return this.write(args);
    }
    /** AUTH is not on the allowlist; it can only be built from credentials, never from caller-supplied argv. */
    async authenticate(username, password) {
        return this.write(username ? ["AUTH", username, password] : ["AUTH", password]);
    }
    close() {
        this.closed = true;
        this.socket?.destroy();
    }
}
