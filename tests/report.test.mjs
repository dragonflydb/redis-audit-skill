import { describe, expect, it } from "./test-expect.mjs";
import { AREAS, buildReport, checkReport, parseCodeFindings, scoreReport } from "../skills/redis-audit/report.mjs";
import { PLAIN, plainText } from "../skills/redis-audit/report-text.mjs";
import { NEEDS } from "../skills/redis-audit/coverage.mjs";

const f = (rule, status, severity, node) => ({ rule, status, severity, confidence: "confirmed_now", summary: `${rule} summary`, evidence: { a: 1 }, ...(node ? { node } : {}) });
const snap = (findings) => ({ schema: "redis-audit.snapshot/v1", meta: { engine: "redis", version: "7.4.12", provider_hint: "self-hosted-or-unknown", sample_s: 30, captured_at: "2026-11-12T00:00:00.000Z", warnings: [], workload: { class: "cache", evidence: [] } }, nodes: [], findings, unavailable: [] });
const snapOf2 = (findings) => snap(findings);
const row = (rows, id) => rows.find((r) => r.id === id);

describe("the scorecard", () => {
  it("takes points off per distinct finding, and counts the same rule on several nodes once", () => {
    const { rows } = scoreReport([f("MEM-NEAR-MAX", "firing", "warn", "n0"), f("MEM-NEAR-MAX", "firing", "warn", "n1"), f("TTL-COVERAGE", "firing", "info"), f("MEM-EVICTING", "ok")]);
    const mem = row(rows, "memory");
    expect(mem.score).toBe(100 - 20 - 5);
    expect(mem.severity).toBe("warn");
    expect(mem.firing).toHaveLength(2);
  });
  it("never scores below zero, and a high finding costs the most", () => {
    const { rows } = scoreReport([f("MEM-NEAR-MAX", "firing", "high"), f("MEM-EVICTING", "firing", "high"), f("TTL-COVERAGE", "firing", "high")]);
    expect(row(rows, "memory").score).toBe(0);
  });
  it("leaves an area that could not be measured as n/a and out of the overall score", () => {
    const { rows, overall } = scoreReport([f("CPU-MAIN", "insufficient_data"), f("CONN-NEAR-MAX", "ok"), f("MEM-NEAR-MAX", "firing", "warn")]);
    expect(row(rows, "cpu").score).toBe(null);
    expect(row(rows, "cpu").severity).toBe(null);
    expect(overall.scored).toBe(2); // memory and connections; the code review was not supplied
    expect(overall.score).toBe(Math.round((80 + 100) / 2));
  });
  it("scores code findings with their own weights and takes the worst severity", () => {
    const code = [{ severity: "high", title: "t", where: "a.js:1", fix: "f" }, { severity: "low", title: "t", where: "a.js:2", fix: "f" }];
    const { rows } = scoreReport([f("CONN-NEAR-MAX", "ok")], code);
    expect(row(rows, "code").score).toBe(100 - 30 - 5);
    expect(row(rows, "code").severity).toBe("high");
  });
  it("never includes the Dragonfly rule", () => {
    const { markdown } = buildReport(snap([f("DF-FIT", "firing", "info"), f("CPU-MAIN", "ok")]));
    expect(markdown).not.toMatch(/DF-FIT|Dragonfly/);
  });
  it("puts every rule in exactly one area", () => {
    const placed = AREAS.flatMap((a) => a.rules);
    expect(new Set(placed).size).toBe(placed.length);
    for (const id of Object.keys(NEEDS).filter((r) => r !== "DF-FIT")) expect(placed, id).toContain(id);
  });
});

describe("the report file", () => {
  const findings = [f("MEM-NEAR-MAX", "firing", "warn"), f("TTL-COVERAGE", "firing", "info"), f("CONN-NEAR-MAX", "ok")];
  const fill = (md) => md.replace(/<!-- AGENT:SUMMARY:[^>]*-->/, "The cache is full and evicting, and the keys never expire.").replace(/<!-- AGENT:AREA-memory:[^>]*-->/, "Memory is the first thing to break.").replace(/<!-- AGENT:NEXT:[^>]*-->/, "1. Set a TTL on every cache write (TTL-COVERAGE).");
  it("bolds the rows and findings at warn or above, and not the rest", () => {
    const { markdown } = buildReport(snap(findings));
    expect(markdown).toMatch(/\| \*\*Memory and evictions\*\* \| \*\*75\*\* \| \*\*Medium\*\* \|/);
    expect(markdown).toMatch(/\| \*\*Is memory close to its limit\?\*\* \| \*\*Medium: MEM-NEAR-MAX summary\*\* \| MEM-NEAR-MAX \|/);
    expect(markdown).toMatch(/\| Do keys expire\? \| Low: TTL-COVERAGE summary \| TTL-COVERAGE \|/);
    expect(markdown).toMatch(/\| Connections \| 100 \| None \|/);
  });
  it("passes the check when only the placeholders were filled in", () => {
    expect(checkReport(fill(buildReport(snap(findings)).markdown))).toEqual([]);
  });
  it("fails when a placeholder is left", () => {
    const md = buildReport(snap(findings)).markdown.replace(/<!-- AGENT:SUMMARY:[^>]*-->/, "A long enough summary sentence for the check.");
    expect(checkReport(md).join(" ")).toMatch(/placeholder/);
  });
  it("fails when a score or a number in a locked block is edited", () => {
    const md = fill(buildReport(snap(findings)).markdown).replace("| **Memory and evictions** | **75** |", "| **Memory and evictions** | **95** |");
    expect(checkReport(md).join(" ")).toMatch(/locked block "scorecard" was changed/);
  });
  it("fails when the manifest was removed, and when a secret is written into the text", () => {
    const ok = fill(buildReport(snap(findings)).markdown);
    expect(checkReport(ok.replace(/<!-- redis-audit:manifest.*-->/, "")).join(" ")).toMatch(/manifest/);
    expect(checkReport(ok.replace("Memory is the first thing", "Use redis://default:hunter2secret@cache.internal:6379. Memory is the first thing")).join(" ")).toMatch(/secret/);
  });
  it("marks the code review n/a when none was supplied, and lists the findings when one was", () => {
    expect(buildReport(snap(findings)).markdown).toMatch(/\| Code review \| n\/a \| n\/a \| no code review was supplied \|/);
    const code = [{ severity: "high", title: "Client per request", where: "app/src/redis.js:3-7", fix: "Share one client", pairs_with: "CONN-NEAR-MAX" }];
    const md = buildReport(snap(findings), code).markdown;
    expect(md).toMatch(/\*\*Code review\*\* \| \*\*70\*\* \| \*\*High\*\*/);
    expect(md).toMatch(/`app\/src\/redis\.js:3-7`/);
  });
});

describe("the checks table", () => {
  const snapOf = (findings) => ({ schema: "redis-audit.snapshot/v1", meta: { engine: "redis", version: "7.4.12", provider_hint: "self-hosted-or-unknown", sample_s: 30, captured_at: "2026-11-12T00:00:00.000Z", warnings: [], workload: { class: "cache", evidence: [] } }, nodes: [], findings, unavailable: [] });
  const mk = (rule, status, severity, summary) => ({ rule, status, severity, confidence: "confirmed_now", summary: summary ?? `${rule} summary` });
  it("lists every check that ran, with passed, firing and not-measurable results, and counts them", () => {
    const { markdown } = buildReport(snapOf([mk("MEM-NEAR-MAX", "firing", "warn", "memory is at 100%"), mk("MEM-OOM-WRITES", "ok", undefined, "no OOM errors"), mk("OVERSIZED", "insufficient_data", undefined, "uptime too short")]));
    expect(markdown).toMatch(/\*\*Checks:\*\* 3 ran: 1 found a problem, 1 was fine, 1 could not be measured here/);
    expect(markdown).toMatch(/\| \*\*Is memory close to its limit\?\*\* \| \*\*Medium: memory is at 100%\*\* \| MEM-NEAR-MAX \|/);
    expect(markdown).toMatch(/\| Are writes being refused because memory is full\? \| Fine: no out-of-memory errors \| MEM-OOM-WRITES \|/);
    expect(markdown).toMatch(/\| Is the instance bigger than it needs to be\? \| Could not be measured here: uptime too short \| OVERSIZED \|/);
  });
  it("shows a cluster's repeated passed check once, and does not name other engines in a title", () => {
    const { markdown } = buildReport(snapOf([mk("CPU-MAIN", "ok", undefined, "main thread at 10% of a core (node-0 shown; ok on all 6 nodes)")]));
    // The number comes from one node, so the note must still say which: "all nodes passed" does not mean "all nodes measured the same".
    expect(markdown).toMatch(/Fine: main thread at 10% of a core \(measured on node-0; all 6 nodes passed\)/);
    expect(markdown).not.toMatch(/\(all 6 nodes\)/);
    expect(markdown).not.toMatch(/Dragonfly/);
    expect(markdown).toMatch(/\| Is the CPU that runs commands busy\? \| Fine: .* \| CPU-MAIN \|/);
  });
});

describe("review fixes", () => {
  const fire = (rule, node, caveat) => ({ rule, status: "firing", severity: "warn", confidence: "confirmed_now", summary: `${rule} summary`, evidence: {}, node, ...(caveat ? { caveat } : {}) });

  it("keeps the caveats of every grouped node, each once, whichever node supplies the summary", () => {
    const md = buildReport(snap([fire("TTL-COVERAGE", "node-0", undefined), fire("TTL-COVERAGE", "node-1", "This instance has been up only 90s: it may be a fresh start"), fire("TTL-COVERAGE", "node-2", "This instance has been up only 90s: it may be a fresh start")])).markdown;
    expect(md).toMatch(/Keep in mind: This instance has been up only 90s: it may be a fresh start\./);
    expect(md.match(/up only 90s/g)).toHaveLength(1);
  });
  it("keeps a repeated caveat once even when the nodes differ only in a number, and names other checks in words", () => {
    const a = "Sessions are often meant to persist; confirm against the code. This instance has been up only 239s: it may be a fresh start. Read it with CACHE-HIT-RATE";
    const b = "Sessions are often meant to persist; confirm against the code. This instance has been up only 240s: it may be a fresh start. Read it with CACHE-HIT-RATE";
    const md = buildReport(snap([fire("TTL-COVERAGE", "node-0", a), fire("TTL-COVERAGE", "node-1", b)])).markdown;
    expect(md.match(/Sessions are often meant to persist/g)).toHaveLength(1);
    expect(md.match(/has been up only/g)).toHaveLength(1);
    expect(md).toMatch(/Read it with the “Are reads finding what they ask for\?” check/);
    expect(md).not.toMatch(/Read it with CACHE-HIT-RATE/);
  });
  it("includes a rule's own caveat in plain words, not only the restart warning", () => {
    const md = buildReport(snap([fire("PERSIST-CFG", undefined, "changing appendfsync trades durability for speed")])).markdown;
    expect(md).toMatch(/Keep in mind: changing appendfsync trades durability for speed\./);
  });
  it("wording stays true across each rule's whole firing range, and for both engines", () => {
    expect(PLAIN["CACHE-HIT-RATE"].meaning).not.toMatch(/most reads find nothing/i);
    expect(PLAIN["CACHE-HIT-RATE"].meaning).toMatch(/target/);
    expect(PLAIN.OVERSIZED.meaning).not.toMatch(/CPU both stayed low|CPU stayed low/);
    expect(PLAIN.OVERSIZED.meaning).toMatch(/Check the busiest CPU/);
    expect(PLAIN["CPU-MAIN"].meaning).not.toMatch(/one thread/i);
    expect(PLAIN["CPU-MAIN"].name).not.toMatch(/Redis thread/);
  });
});

describe("plain wording", () => {
  it("has a question, a meaning and a short phrase for every rule in the report, with no jargon in the question", () => {
    for (const id of AREAS.flatMap((a) => a.rules)) {
      const p = PLAIN[id];
      expect(p, id).toBeDefined();
      expect(p.name.endsWith("?"), `${id} name should be a question`).toBe(true);
      expect(p.meaning.length, id).toBeGreaterThan(20);
      expect(p.short.length, id).toBeGreaterThan(3);
    }
  });
  it("uses plain severity words and no raw field names in the text a reader sees", () => {
    const { markdown } = buildReport(snapOf2([]), undefined);
    expect(markdown).not.toMatch(/\b(warn|snapshot_only|confirmed_now|limit_basis|used_pct)\b/);
  });
});

describe("plain text", () => {
  it("replaces jargon in a result with plain words and formats numbers", () => {
    expect(plainText("memory is at 100% of maxmemory")).toBe("memory is at 100% of its memory limit");
    expect(plainText("100% of 9604004 keys have no TTL")).toBe("100% of 9,604,004 keys have no expiry time");
    expect(plainText("336023.57 keys/s evicted during the sample")).toBe("336,023 keys a second deleted during the sample");
    expect(plainText("enough RAM for the last save's copy-on-write")).toBe("there is enough memory for a background save");
    expect(plainText("1 commands crossed the 10 ms slow-log threshold")).toBe("1 command crossed the 10 ms slow-command limit");
    expect(plainText("no O(N) hot spots; p99 was not judged")).toBe("no commands that slow down as data grows; the slowest 1% of commands was not judged");
  });
});

describe("code findings input", () => {
  const ok = { severity: "high", title: "t", where: "src/a.js:10", fix: "f" };
  it("accepts a valid list and rejects bad severities, absolute paths, bad rule ids and secrets", () => {
    expect(parseCodeFindings(JSON.stringify([ok]))).toHaveLength(1);
    expect(() => parseCodeFindings(JSON.stringify([{ ...ok, severity: "critical" }]))).toThrow(/severity/);
    expect(() => parseCodeFindings(JSON.stringify([{ ...ok, where: "/Users/me/app/a.js:1" }]))).toThrow(/relative/);
    expect(() => parseCodeFindings(JSON.stringify([{ ...ok, pairs_with: "not a rule" }]))).toThrow(/pairs_with/);
    expect(() => parseCodeFindings(JSON.stringify([{ ...ok, fix: "use redis://default:supersecret99@host:6379" }]))).toThrow(/secret/);
    expect(() => parseCodeFindings("not json")).toThrow(/JSON/);
  });
});
