import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluate } from "../src/rules/engine.js";
import { GB, MB, scenario } from "./helpers.js";

const dir = new URL("../fixtures/snapshots/", import.meta.url).pathname;

const SAMPLES = {
  "oversized-14d": () => scenario({ maxmemory: 10 * GB, used: 1 * GB, peak: 1.5 * GB, uptimeDays: 30, cpuPct: 3, opsPerSec: 500, keys: 50_000, expires: 49_000 }),
  evicting: () => scenario({ maxmemory: 1000 * MB, used: 990 * MB, peak: 995 * MB, evictPerSec: 120, hitsPerSec: 1000, missesPerSec: 800, cpuPct: 20, keys: 200_000, expires: 190_000 }),
  "high-mem-evicting": () => scenario({ maxmemory: 1000 * MB, used: 998 * MB, peak: 999 * MB, evictPerSec: 900, hitsPerSec: 900, missesPerSec: 900, cpuPct: 25, opsPerSec: 8000, keys: 500_000, expires: 480_000, mix: { get: 6000, set: 2000 } }),
  "queue-noeviction": () => scenario({ policy: "noeviction", used: 970 * MB, mix: { blpop: 300, lpush: 300, get: 10 }, keys: 5000, expires: 0, hitsPerSec: 5, missesPerSec: 5 }),
} as const;

describe("snapshot fixtures", () => {
  for (const [name, make] of Object.entries(SAMPLES)) {
    const file = `${dir}${name}.json`;
    it(`${name}.json is current (UPDATE_FIXTURES=1 to regenerate)`, () => {
      const snap = make();
      const ev = evaluate(snap);
      snap.findings = ev.findings;
      snap.meta.workload = ev.workload;
      snap.meta.captured_at = "2026-10-29T00:00:00.000Z";
      const text = `${JSON.stringify(snap, null, 2)}\n`;
      if (process.env.UPDATE_FIXTURES) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
      expect(readFileSync(file, "utf8")).toBe(text);
    });
  }
});
