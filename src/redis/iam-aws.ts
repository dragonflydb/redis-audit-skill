import { CollectError } from "../collect/live.js";
import { elastiCacheIamToken } from "./sigv4.js";

export interface IamAuthOptions {
  cacheName: string;
  userId: string;
  region?: string;
  serverless?: boolean;
  profile?: string;
}

export interface IamAuth {
  password: string;
  username: string;
  /** values that must never appear in a snapshot */
  secrets: string[];
}

/** Generate a fresh 15-minute token right before connecting. Credentials come from the user's own AWS profile or environment. */
export async function iamAuth(o: IamAuthOptions): Promise<IamAuth> {
  const region = o.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region) throw new CollectError("no AWS region", "BAD_FLAGS", ["pass --region <name> or set AWS_REGION"]);

  let creds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined;
  if (!o.profile && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    creds = { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN };
  } else {
    let cp: typeof import("@aws-sdk/credential-providers");
    try {
      cp = await import("@aws-sdk/credential-providers");
    } catch {
      throw new CollectError("profile credentials need the AWS credential provider package", "CLOUD_SDK_MISSING", [
        "npx -y -p @aws-sdk/credential-providers -p @dragonflydb/dfly dfly doctor --aws-iam ...",
        "or export AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN and omit --aws-profile",
      ]);
    }
    try {
      creds = await (o.profile ? cp.fromIni({ profile: o.profile }) : cp.fromNodeProviderChain())();
    } catch {
      throw new CollectError("no AWS credentials were found", "AWS_NO_CREDENTIALS", ["log in first (aws sso login --profile <name>), then pass --aws-profile <name>"]);
    }
  }
  const token = elastiCacheIamToken({
    cacheName: o.cacheName,
    userId: o.userId,
    region,
    serverless: o.serverless,
    accessKeyId: creds!.accessKeyId,
    secretAccessKey: creds!.secretAccessKey,
    sessionToken: creds!.sessionToken,
  });
  return { password: token, username: o.userId, secrets: [token, creds!.accessKeyId, creds!.secretAccessKey, ...(creds!.sessionToken ? [creds!.sessionToken] : [])] };
}
