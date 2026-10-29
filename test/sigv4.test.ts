import { describe, expect, it } from "vitest";
import { EMPTY_SHA256, elastiCacheIamToken, presign } from "../src/redis/sigv4.js";

describe("SigV4 presign", () => {
  it("reproduces AWS's published query-string signing example (S3, 'test.txt')", () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = presign({
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "s3",
      date: new Date("2013-05-24T00:00:00Z"),
      expires: 86400,
      payloadHash: "UNSIGNED-PAYLOAD",
    });
    expect(url).toContain("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("empty-body hash constant is correct", () => {
    expect(EMPTY_SHA256).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("ElastiCache IAM token", () => {
  const base = { cacheName: "My-Cache", userId: "app-user", region: "us-east-1", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", date: new Date("2026-10-29T12:00:00Z") };

  it("has the documented shape: no scheme, lower-cased name, 900 s, host-signed", () => {
    const t = elastiCacheIamToken(base);
    expect(t.startsWith("my-cache/?")).toBe(true);
    expect(t).not.toMatch(/^https?:/);
    expect(t).toContain("Action=connect");
    expect(t).toContain("User=app-user");
    expect(t).toContain("X-Amz-Expires=900");
    expect(t).toContain("X-Amz-SignedHeaders=host");
    expect(t).toContain("X-Amz-Credential=AKIDEXAMPLE%2F20261029%2Fus-east-1%2Felasticache%2Faws4_request");
    expect(t).not.toContain("ResourceType");
  });

  it("serverless adds ResourceType, session tokens are included, and the secret never appears", () => {
    const t = elastiCacheIamToken({ ...base, serverless: true, sessionToken: "TOK/EN+1" });
    expect(t).toContain("ResourceType=ServerlessCache");
    expect(t).toContain("X-Amz-Security-Token=TOK%2FEN%2B1");
    expect(t).not.toContain("secret");
  });

  it("matches the official Smithy SigV4 implementation byte for byte (the signer GLIDE's guide uses)", async () => {
    const { SignatureV4 } = await import("@smithy/signature-v4");
    const { HttpRequest } = await import("@smithy/protocol-http");
    const { Sha256 } = await import("@aws-crypto/sha256-js");
    const signer = new SignatureV4({ service: "elasticache", region: base.region, credentials: { accessKeyId: base.accessKeyId, secretAccessKey: base.secretAccessKey, sessionToken: "TOK" }, sha256: Sha256 });
    const req = new HttpRequest({ method: "GET", protocol: "http:", hostname: "my-cache", path: "/", query: { Action: "connect", User: "app-user" }, headers: { host: "my-cache" } });
    const signed = await signer.presign(req, { expiresIn: 900, signingDate: base.date });
    const q = signed.query as Record<string, string>;
    const ours = new URLSearchParams(elastiCacheIamToken({ ...base, sessionToken: "TOK" }).split("?")[1]);
    for (const k of Object.keys(q)) expect(ours.get(k), k).toBe(q[k]);
    expect([...ours.keys()].sort()).toEqual(Object.keys(q).sort());
  });
});
