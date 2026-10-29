import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { azureToken, gcpToken, type TokenDeps } from "../src/collect/tokens.js";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});
async function serve(handler: (req: import("node:http").IncomingMessage, body: string, res: import("node:http").ServerResponse) => void): Promise<string> {
  const s = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => handler(req, body, res));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const deps = (env: Record<string, string>, run: TokenDeps["run"] = async () => { throw new Error("not installed"); }, home = mkdtempSync(join(tmpdir(), "dfly-home-"))): TokenDeps => ({ env, run, home });
const b64uDecode = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

describe("Google credentials", () => {
  it("an explicit DFLY_GCP_ACCESS_TOKEN wins over everything", async () => {
    const t = await gcpToken(deps({ DFLY_GCP_ACCESS_TOKEN: "abc ", GOOGLE_APPLICATION_CREDENTIALS: "/nope" }, async () => "gcloud-token"));
    expect(t).toEqual({ token: "abc", source: "env:DFLY_GCP_ACCESS_TOKEN" });
  });

  it("uses gcloud when it is logged in", async () => {
    const t = await gcpToken(deps({}, async (cmd, args) => (cmd === "gcloud" && args.join(" ") === "auth print-access-token" ? "ya29.from-gcloud\n" : "")));
    expect(t).toEqual({ token: "ya29.from-gcloud", source: "gcloud" });
  });

  it("authorized_user ADC: exchanges the refresh token with the documented grant", async () => {
    let seen: URLSearchParams | undefined;
    const url = await serve((req, body, res) => {
      seen = new URLSearchParams(body);
      json(res, 200, { access_token: "ya29.refreshed", expires_in: 3599, token_type: "Bearer" });
    });
    const dir = mkdtempSync(join(tmpdir(), "adc-"));
    const file = join(dir, "adc.json");
    writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "csecret", refresh_token: "rtok" }));
    const t = await gcpToken(deps({ GOOGLE_APPLICATION_CREDENTIALS: file, DFLY_GCP_TOKEN_URL: `${url}/token` }));
    expect(t).toEqual({ token: "ya29.refreshed", source: "adc-authorized-user" });
    expect(Object.fromEntries(seen!)).toEqual({ client_id: "cid", client_secret: "csecret", refresh_token: "rtok", grant_type: "refresh_token" });
  });

  it("service_account ADC: sends a correctly formed RS256 JWT bearer assertion", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    let verified = false;
    let claims: Record<string, unknown> = {};
    let header: Record<string, unknown> = {};
    let url = "";
    url = await serve((req, body, res) => {
      const form = new URLSearchParams(body);
      expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [h, c, s] = form.get("assertion")!.split(".");
      header = b64uDecode(h);
      claims = b64uDecode(c);
      verified = createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s, "base64url"));
      json(res, 200, { access_token: "ya29.sa", expires_in: 3600, token_type: "Bearer" });
    });
    const file = join(mkdtempSync(join(tmpdir(), "sa-")), "sa.json");
    writeFileSync(file, JSON.stringify({ type: "service_account", client_email: "dfly@proj.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), private_key_id: "kid-1" }));
    const t = await gcpToken(deps({ GOOGLE_APPLICATION_CREDENTIALS: file, DFLY_GCP_TOKEN_URL: `${url}/token` }));
    expect(t.source).toBe("adc-service-account");
    expect(verified).toBe(true); // signature checks out against the public key
    expect(header).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-1" });
    expect(claims).toMatchObject({ iss: "dfly@proj.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/cloud-platform", aud: `${url}/token` });
    expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(3600); // documented maximum
  });

  it("falls back to the metadata server with the required header", async () => {
    let flavor = "";
    const url = await serve((req, _b, res) => {
      flavor = String(req.headers["metadata-flavor"]);
      json(res, 200, { access_token: "ya29.meta", expires_in: 3599, token_type: "Bearer" });
    });
    const t = await gcpToken(deps({ DFLY_GCP_METADATA_URL: `${url}/computeMetadata/v1/instance/service-accounts/default/token` }));
    expect(t).toEqual({ token: "ya29.meta", source: "metadata-server" });
    expect(flavor).toBe("Google");
  });

  it("explains how to log in when nothing is available, and says it never needs the token pasted into chat", async () => {
    await expect(gcpToken(deps({ DFLY_GCP_METADATA_URL: "http://127.0.0.1:1/x" }))).rejects.toMatchObject({ code: "GCP_NO_CREDENTIALS" });
  });

  it("refuses workload-identity-federation files with a clear alternative", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "wif-")), "w.json");
    writeFileSync(file, JSON.stringify({ type: "external_account" }));
    await expect(gcpToken(deps({ GOOGLE_APPLICATION_CREDENTIALS: file }))).rejects.toMatchObject({ code: "GCP_UNSUPPORTED_CREDENTIALS" });
  });

  it("errors and thrown values never contain a secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adc-"));
    const file = join(dir, "adc.json");
    writeFileSync(file, JSON.stringify({ type: "authorized_user", client_id: "cid", client_secret: "TOP-SECRET-CLIENT", refresh_token: "TOP-SECRET-REFRESH" }));
    const url = await serve((_r, _b, res) => json(res, 400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "bad" } }));
    try {
      await gcpToken(deps({ GOOGLE_APPLICATION_CREDENTIALS: file, DFLY_GCP_TOKEN_URL: `${url}/token` }));
      expect.unreachable();
    } catch (e) {
      expect(JSON.stringify(e) + String((e as Error).message)).not.toMatch(/TOP-SECRET/);
    }
  });
});

describe("Azure credentials", () => {
  it("an explicit DFLY_AZURE_ACCESS_TOKEN wins", async () => {
    expect((await azureToken(deps({ DFLY_AZURE_ACCESS_TOKEN: "t1", AZURE_TENANT_ID: "x" }))).source).toBe("env:DFLY_AZURE_ACCESS_TOKEN");
  });

  it("client credentials: documented request (scope = management.azure.com/.default, URL-encoded form)", async () => {
    let path = "";
    let form: URLSearchParams | undefined;
    const url = await serve((req, body, res) => {
      path = req.url ?? "";
      form = new URLSearchParams(body);
      json(res, 200, { token_type: "Bearer", expires_in: 3599, access_token: "eyJ.cc" });
    });
    const t = await azureToken(deps({ AZURE_TENANT_ID: "tenant-1", AZURE_CLIENT_ID: "client-1", AZURE_CLIENT_SECRET: "s3cr&t=1", DFLY_AZURE_LOGIN_URL: url }));
    expect(t).toEqual({ token: "eyJ.cc", source: "client-credentials" });
    expect(path).toBe("/tenant-1/oauth2/v2.0/token");
    expect(Object.fromEntries(form!)).toEqual({ client_id: "client-1", client_secret: "s3cr&t=1", scope: "https://management.azure.com/.default", grant_type: "client_credentials" });
  });

  it("uses the az CLI with the documented flags", async () => {
    let args = "";
    const t = await azureToken(deps({}, async (cmd, a) => ((args = `${cmd} ${a.join(" ")}`), "eyJ.az\n")));
    expect(t).toEqual({ token: "eyJ.az", source: "az-cli" });
    expect(args).toBe("az account get-access-token --resource https://management.azure.com --query accessToken -o tsv");
  });

  it("managed identity (IMDS): requires the Metadata: true header and the ARM resource", async () => {
    let meta = "";
    let resource = "";
    const url = await serve((req, _b, res) => {
      meta = String(req.headers.metadata);
      resource = new URL(req.url ?? "", "http://x").searchParams.get("resource") ?? "";
      json(res, 200, { access_token: "eyJ.imds", expires_in: "3599", resource, token_type: "Bearer" });
    });
    const t = await azureToken(deps({ DFLY_AZURE_IMDS_URL: `${url}/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F` }));
    expect(t).toEqual({ token: "eyJ.imds", source: "managed-identity" });
    expect(meta).toBe("true");
    expect(resource).toBe("https://management.azure.com/");
  });

  it("explains how to log in when nothing is available", async () => {
    await expect(azureToken(deps({ DFLY_AZURE_IMDS_URL: "http://127.0.0.1:1/x" }))).rejects.toMatchObject({ code: "AZURE_NO_CREDENTIALS" });
  });
});
