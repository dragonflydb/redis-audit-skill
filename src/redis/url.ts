export interface Target {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls: boolean;
}

/** Parse redis:// and rediss:// URLs. Throws a message that never includes the URL itself. */
export function parseRedisUrl(raw: string): Target {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("not a valid redis:// or rediss:// URL");
  }
  if (u.protocol !== "redis:" && u.protocol !== "rediss:") {
    throw new Error("URL scheme must be redis:// or rediss://");
  }
  if (!u.hostname) throw new Error("URL has no host");
  return {
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port: u.port ? Number(u.port) : 6379,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    tls: u.protocol === "rediss:",
  };
}
