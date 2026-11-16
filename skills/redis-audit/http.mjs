import { CollectError } from "./live.mjs";
export class HttpError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Pull the error code/message out of a JSON error body (Prometheus: {"status":"error","error":"..."}). Never includes the token. */
function errorFrom(status, text) {
    let code = String(status);
    let message = "";
    try {
        const j = JSON.parse(text);
        if (typeof j.error === "string")
            message = j.error; // Prometheus: {"status":"error","errorType":"bad_data","error":"..."}
        else {
            code = (typeof j.error?.code === "string" ? j.error.code : j.error?.status) ?? code;
            message = j.error?.message ?? "";
        }
    }
    catch {
        /* not JSON */
    }
    return new HttpError(status, code, message.slice(0, 300));
}
export async function getJson(url, o) {
    const retries = o.retries ?? 3;
    for (let attempt = 0;; attempt++) {
        let res;
        try {
            const headers = { accept: "application/json", ...(o.headers ?? {}) };
            if (o.token)
                headers.authorization = `Bearer ${o.token}`;
            res = await fetch(url, { headers, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) });
        }
        catch (e) {
            if (attempt < retries) {
                await sleep(300 * 2 ** attempt);
                continue;
            }
            const timeout = e.name === "TimeoutError";
            throw new CollectError(timeout ? "the provider API timed out" : "could not reach the provider API", timeout ? "TIMEOUT" : "UNREACHABLE", [
                "check your network or proxy; the API host is the provider's public endpoint",
            ]);
        }
        const text = await res.text();
        if (res.ok) {
            try {
                return JSON.parse(text);
            }
            catch {
                throw new CollectError("the provider returned something that is not JSON", "BAD_RESPONSE");
            }
        }
        if ((res.status === 429 || res.status === 503) && attempt < retries) {
            const ra = Number(res.headers.get("retry-after"));
            await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : 300 * 2 ** attempt);
            continue;
        }
        throw errorFrom(res.status, text);
    }
}
