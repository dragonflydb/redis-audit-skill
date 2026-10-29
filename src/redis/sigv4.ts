import { createHash, createHmac } from "node:crypto";

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data, "utf8").digest();
const sha256hex = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
export const EMPTY_SHA256 = sha256hex("");

/** RFC 3986 percent-encoding, as SigV4 requires (encodeURIComponent plus !'()*). */
export const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface PresignInput {
  method?: string;
  host: string;
  path?: string;
  query?: Record<string, string>;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  date?: Date;
  expires: number;
  /** hash of the request body. Empty body = EMPTY_SHA256; S3 uses "UNSIGNED-PAYLOAD". */
  payloadHash: string;
}

/** AWS Signature Version 4, query-string (presigned) form. Returns host + path + signed query, with no scheme. */
export function presign(i: PresignInput): string {
  const date = i.date ?? new Date();
  const amz = date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const day = amz.slice(0, 8);
  const scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const path = i.path ?? "/";

  const q: Record<string, string> = {
    ...(i.query ?? {}),
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${i.accessKeyId}/${scope}`,
    "X-Amz-Date": amz,
    "X-Amz-Expires": String(i.expires),
    "X-Amz-SignedHeaders": "host",
  };
  if (i.sessionToken) q["X-Amz-Security-Token"] = i.sessionToken;

  const canonicalQuery = Object.keys(q)
    .sort()
    .map((k) => `${enc(k)}=${enc(q[k])}`)
    .join("&");
  const canonicalRequest = [i.method ?? "GET", path, canonicalQuery, `host:${i.host}\n`, "host", i.payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amz, scope, sha256hex(canonicalRequest)].join("\n");

  const kDate = hmac(`AWS4${i.secretAccessKey}`, day);
  const kRegion = hmac(kDate, i.region);
  const kService = hmac(kRegion, i.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  return `${i.host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export interface IamTokenInput {
  /** replication group id or serverless cache name; lower-cased because ElastiCache stores names in lower case */
  cacheName: string;
  userId: string;
  region: string;
  serverless?: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  date?: Date;
}

/**
 * ElastiCache IAM authentication token (https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/auth-iam.html):
 * a SigV4 presigned GET http://<cache>/?Action=connect&User=<id>[&ResourceType=ServerlessCache], service "elasticache",
 * valid 900 s, with the "http://" prefix removed. Used as the password; the username is the (identical) user id.
 */
export function elastiCacheIamToken(i: IamTokenInput): string {
  const host = i.cacheName.toLowerCase();
  const query: Record<string, string> = { Action: "connect", User: i.userId };
  if (i.serverless) query.ResourceType = "ServerlessCache";
  return presign({
    host,
    query,
    accessKeyId: i.accessKeyId,
    secretAccessKey: i.secretAccessKey,
    sessionToken: i.sessionToken,
    region: i.region,
    service: "elasticache",
    date: i.date,
    expires: 900,
    payloadHash: EMPTY_SHA256,
  });
}
