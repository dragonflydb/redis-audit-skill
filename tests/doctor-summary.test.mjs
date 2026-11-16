import { describe, expect, it } from "./test-expect.mjs";
import { groupByRule } from "../skills/redis-audit/doctor.mjs";

describe("a cluster report groups the same finding across nodes", () => {
  const f = (rule, node, summary, severity = "warn") => ({ rule, node, severity, confidence: "confirmed_now", summary });
  it("shows one row per rule with how many nodes and which node is shown", () => {
    const rows = groupByRule([
      f("MEM-NEAR-MAX", "node-0", "memory is at 100% of maxmemory"),
      f("MEM-NEAR-MAX", "node-1", "memory is at 100% of maxmemory"),
      f("MEM-NEAR-MAX", "node-2", "memory is at 99% of maxmemory"),
      f("CPU-MAIN", "node-4", "main thread at 86% of a core"),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0].summary).toBe("memory is at 100% of maxmemory (3 nodes; node-0 shown)");
    expect(rows[1].summary).toBe("main thread at 86% of a core");
  });
  it("keeps different severities of one rule apart and leaves a single-node report unchanged", () => {
    expect(groupByRule([f("X", "node-0", "a", "high"), f("X", "node-1", "b", "warn")])).toHaveLength(2);
    expect(groupByRule([{ rule: "R", severity: "info", confidence: "confirmed_now", summary: "s" }])[0].summary).toBe("s");
  });
});
