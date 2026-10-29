import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "vitest";
import { collectAzure } from "../src/collect/cloud-azure.js";
import { collectGcp } from "../src/collect/cloud-gcp.js";
import { defaultTokenDeps } from "../src/collect/tokens.js";
import { buildCloudSnapshot } from "../src/snapshot/build.js";
import { evaluate } from "../src/rules/engine.js";
import { rid, startAzureFake } from "./fakes/azure.js";
import { startGcpFake } from "./fakes/gcp.js";

// Regenerates fixtures/snapshots/{gcp,azure}-*.json from the documented-contract fakes: GEN_PROVIDER_FIXTURES=1 npx vitest run test/provider-fixtures.test.ts
const dir = new URL("../fixtures/snapshots/", import.meta.url).pathname;
const write = (name: string, data: Parameters<typeof buildCloudSnapshot>[0]) => {
  const s = buildCloudSnapshot(data);
  s.findings = evaluate(s).findings;
  s.meta.captured_at = "2026-10-29T00:00:00.000Z";
  s.cloud!.fetched_at = "2026-10-29T00:00:00.000Z";
  mkdirSync(dirname(`${dir}${name}`), { recursive: true });
  writeFileSync(`${dir}${name}`, `${JSON.stringify(s, null, 2)}\n`);
};

describe.skipIf(!process.env.GEN_PROVIDER_FIXTURES)("generate provider fixtures", () => {
  it("gcp + azure", async () => {
    for (const [name, profile, instance] of [["gcp-oversized-cluster.json", "oversized", "my-cluster"], ["gcp-pressured-redis.json", "pressured", "my-redis"]] as const) {
      const f = await startGcpFake({ profile });
      write(name, (await collectGcp({ project: "p", location: "l", instance, days: 14, deps: { ...defaultTokenDeps(), env: f.env } })).data);
      await f.close();
    }
    for (const [name, profile, cache, kind] of [["azure-oversized-cache.json", "oversized", "cache-p2", "redis"], ["azure-pressured-clustered.json", "pressured", "cache-clustered", "redis"]] as const) {
      const f = await startAzureFake({ profile });
      write(name, (await collectAzure({ resourceId: rid(cache, kind), days: 14, deps: { ...defaultTokenDeps(), env: f.env } })).data);
      await f.close();
    }
  });
});
