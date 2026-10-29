import { execFile } from "node:child_process";
import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getJson, postForm } from "./http.js";
import { CollectError } from "./live.js";

/**
 * Access tokens for the cloud REST APIs, using the user's OWN credentials. dfly never stores a token, never prints one, and the
 * order below puts explicit choices before ambient ones. Sources are documented in docs/research/evaluation-sources.md.
 */
export interface TokenDeps {
  env: Record<string, string | undefined>;
  run: (cmd: string, args: string[]) => Promise<string>;
  home: string;
}

const defaultRun = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 20_000, encoding: "utf8" }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

export const defaultTokenDeps = (): TokenDeps => ({ env: process.env, run: defaultRun, home: homedir() });

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export interface Token {
  token: string;
  /** where it came from, by name; never the value */
  source: string;
}

// ---------------------------------------------------------------- Google
const GCP_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

async function adcToken(file: string, deps: TokenDeps): Promise<Token> {
  let j: Record<string, string>;
  try {
    j = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new CollectError("could not read the Google credentials file", "GCP_BAD_CREDENTIALS");
  }
  const tokenUrl = deps.env.DFLY_GCP_TOKEN_URL ?? "https://oauth2.googleapis.com/token";
  if (j.type === "authorized_user") {
    // Standard ADC refresh-token exchange. The authorized_user field names are the ones gcloud writes; Google's docs pages
    // read for this project do not list them, so treat this path as unverified against Google's own documentation.
    const r = await postForm(tokenUrl, { client_id: j.client_id, client_secret: j.client_secret, refresh_token: j.refresh_token, grant_type: "refresh_token" });
    if (!r.access_token) throw new CollectError("Google did not return a token", "GCP_NO_CREDENTIALS");
    return { token: r.access_token, source: "adc-authorized-user" };
  }
  if (j.type === "service_account") {
    // JWT bearer flow (https://developers.google.com/identity/protocols/oauth2/service-account): RS256, iss=client_email, aud=token endpoint.
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", ...(j.private_key_id ? { kid: j.private_key_id } : {}) };
    const claims = { iss: j.client_email, scope: GCP_SCOPE, aud: deps.env.DFLY_GCP_TOKEN_URL ?? j.token_uri ?? "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
    const sig = createSign("RSA-SHA256").update(input).sign(j.private_key);
    const r = await postForm(tokenUrl, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${input}.${b64u(sig)}` });
    if (!r.access_token) throw new CollectError("Google did not return a token", "GCP_NO_CREDENTIALS");
    return { token: r.access_token, source: "adc-service-account" };
  }
  throw new CollectError("this Google credentials file type is not supported (workload identity federation)", "GCP_UNSUPPORTED_CREDENTIALS", [
    "use `gcloud auth print-access-token` (log in with gcloud) or set DFLY_GCP_ACCESS_TOKEN",
  ]);
}

export async function gcpToken(deps: TokenDeps = defaultTokenDeps()): Promise<Token> {
  const e = deps.env;
  if (e.DFLY_GCP_ACCESS_TOKEN) return { token: e.DFLY_GCP_ACCESS_TOKEN.trim(), source: "env:DFLY_GCP_ACCESS_TOKEN" };
  // ADC order (Google docs): GOOGLE_APPLICATION_CREDENTIALS, then the gcloud ADC file, then the metadata server.
  if (e.GOOGLE_APPLICATION_CREDENTIALS && existsSync(e.GOOGLE_APPLICATION_CREDENTIALS)) return adcToken(e.GOOGLE_APPLICATION_CREDENTIALS, deps);
  try {
    const t = (await deps.run("gcloud", ["auth", "print-access-token"])).trim();
    if (t) return { token: t, source: "gcloud" };
  } catch {
    /* gcloud missing or not logged in: try the next source */
  }
  const adcDefault = join(deps.home, ".config", "gcloud", "application_default_credentials.json");
  if (existsSync(adcDefault)) return adcToken(adcDefault, deps);
  try {
    const url = e.DFLY_GCP_METADATA_URL ?? "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
    const r = (await getJson(url, { token: "", timeoutMs: 1500, retries: 0, headers: { "metadata-flavor": "Google", authorization: "" } })) as { access_token?: string };
    if (r.access_token) return { token: r.access_token, source: "metadata-server" };
  } catch {
    /* not on Google infrastructure */
  }
  throw new CollectError("no Google Cloud credentials were found", "GCP_NO_CREDENTIALS", [
    "log in: gcloud auth login (or gcloud auth application-default login)",
    "or export DFLY_GCP_ACCESS_TOKEN=$(gcloud auth print-access-token) yourself so the agent never handles it",
  ]);
}

// ---------------------------------------------------------------- Azure
const ARM = "https://management.azure.com";

export async function azureToken(deps: TokenDeps = defaultTokenDeps()): Promise<Token> {
  const e = deps.env;
  if (e.DFLY_AZURE_ACCESS_TOKEN) return { token: e.DFLY_AZURE_ACCESS_TOKEN.trim(), source: "env:DFLY_AZURE_ACCESS_TOKEN" };
  if (e.AZURE_TENANT_ID && e.AZURE_CLIENT_ID && e.AZURE_CLIENT_SECRET) {
    // Client-credentials flow (Microsoft identity platform docs): scope is the resource's application ID URI plus /.default.
    const base = e.DFLY_AZURE_LOGIN_URL ?? "https://login.microsoftonline.com";
    const r = await postForm(`${base}/${encodeURIComponent(e.AZURE_TENANT_ID)}/oauth2/v2.0/token`, {
      client_id: e.AZURE_CLIENT_ID,
      client_secret: e.AZURE_CLIENT_SECRET,
      scope: `${ARM}/.default`,
      grant_type: "client_credentials",
    });
    if (!r.access_token) throw new CollectError("Azure did not return a token", "AZURE_NO_CREDENTIALS");
    return { token: r.access_token, source: "client-credentials" };
  }
  try {
    const t = (await deps.run("az", ["account", "get-access-token", "--resource", ARM, "--query", "accessToken", "-o", "tsv"])).trim();
    if (t) return { token: t, source: "az-cli" };
  } catch {
    /* az missing or not logged in */
  }
  try {
    const url = e.DFLY_AZURE_IMDS_URL ?? `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${encodeURIComponent(`${ARM}/`)}`;
    const r = (await getJson(url, { token: "", timeoutMs: 1500, retries: 0, headers: { metadata: "true", authorization: "" } })) as { access_token?: string };
    if (r.access_token) return { token: r.access_token, source: "managed-identity" };
  } catch {
    /* not on an Azure VM with a managed identity */
  }
  throw new CollectError("no Azure credentials were found", "AZURE_NO_CREDENTIALS", [
    "log in: az login",
    "or export DFLY_AZURE_ACCESS_TOKEN=$(az account get-access-token --resource https://management.azure.com --query accessToken -o tsv) yourself so the agent never handles it",
  ]);
}
