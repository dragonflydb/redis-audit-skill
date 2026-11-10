import { CollectError } from "./live.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pull the provider's error code/message out of the two JSON error shapes (Google: error.status, ARM: error.code). Never includes the token. */
function errorFrom(status: number, text: string): HttpError {
  let code = String(status);
  let message = "";
  try {
    const j = JSON.parse(text) as { error?: string | { code?: string | number; status?: string; message?: string } };
    if (typeof j.error === "string") message = j.error; // Prometheus: {"status":"error","errorType":"bad_data","error":"..."}
    else {
      code = (typeof j.error?.code === "string" ? j.error.code : j.error?.status) ?? code;
      message = j.error?.message ?? "";
    }
  } catch {
    /* not JSON */
  }
  return new HttpError(status, code, message.slice(0, 300));
}

interface GetOptions {
  token: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** retry throttled/transient answers (429, 503, and Azure Monitor's 529) with exponential backoff */
  retries?: number;
}

export async function getJson(url: string, o: GetOptions): Promise<unknown> {
  const retries = o.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      const headers: Record<string, string> = { accept: "application/json", ...(o.headers ?? {}) };
      if (o.token) headers.authorization = `Bearer ${o.token}`;
      res = await fetch(url, { headers, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000) });
    } catch (e) {
      if (attempt < retries) {
        await sleep(300 * 2 ** attempt);
        continue;
      }
      const timeout = (e as { name?: string }).name === "TimeoutError";
      throw new CollectError(timeout ? "the provider API timed out" : "could not reach the provider API", timeout ? "TIMEOUT" : "UNREACHABLE", [
        "check your network or proxy; the API host is the provider's public endpoint",
      ]);
    }
    const text = await res.text();
    if (res.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new CollectError("the provider returned something that is not JSON", "BAD_RESPONSE");
      }
    }
    if ((res.status === 429 || res.status === 503 || res.status === 529) && attempt < retries) {
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : 300 * 2 ** attempt);
      continue;
    }
    throw errorFrom(res.status, text);
  }
}

/** Form POST used by the OAuth token endpoints. The response body is never logged. */
export async function postForm(url: string, form: Record<string, string>, timeoutMs = 15_000): Promise<{ access_token?: string; expires_in?: number }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CollectError("could not reach the token endpoint", "UNREACHABLE");
  }
  const text = await res.text();
  if (!res.ok) throw errorFrom(res.status, text);
  return JSON.parse(text) as { access_token?: string; expires_in?: number };
}
