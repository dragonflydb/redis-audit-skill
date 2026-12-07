import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "./axi.mjs";
import { flagHelp, parseFlags, wantsHelp } from "./flags.mjs";
import { summarize } from "./doctor.mjs";
import { SCHEMA } from "./schema.mjs";
import { CONFIDENCE_WORD, PLAIN, PLAIN_SAW, SEVERITY_WORD, plainCaveat, plainText } from "./report-text.mjs";
import { DEFAULT_THRESHOLDS } from "./thresholds.mjs";

/**
 * The health report: one markdown file with a fixed structure. The script writes everything that is a number or a verdict (header, key
 * numbers, scorecard, findings per area) and locks it with a hash. The agent fills only the narrative placeholders, and `report --check`
 * fails if a locked block was changed or a placeholder is left. Code findings come in as a small structured file, so they are scored by the same
 * script and cannot be free-form. DF-FIT is deliberately not in any area: it never appears in this report.
 */

/** Every rule belongs to one area. A test checks that none is missing. */
export const AREAS = [
    { id: "memory", title: "Memory and evictions", rules: ["MEM-NEAR-MAX", "MEM-EVICTING", "MEM-OOM-WRITES", "POLICY-MISMATCH", "TTL-COVERAGE", "CACHE-HIT-RATE", "MEM-FRAG", "MEM-SWAP", "MAXMEM-UNSET", "EVICT-SAMPLES", "BUF-OMEM", "OVERSIZED", "CLOUD-MEM", "CLOUD-EVICTIONS"] },
    { id: "cpu", title: "CPU and throughput", rules: ["CPU-MAIN", "THROUGHPUT", "CLOUD-CPU", "CLOUD-THROUGHPUT"] },
    { id: "latency", title: "Latency", rules: ["LAT-COMMANDS", "LAT-MEAN", "LAT-SLOWLOG", "LAT-FORK", "EXPIRE-BACKLOG", "LUA-RISK", "CLOUD-LATENCY"] },
    { id: "connections", title: "Connections", rules: ["CONN-NEAR-MAX", "CONN-CHURN", "CLOUD-CONN"] },
    { id: "replication", title: "Replication and shards", rules: ["REPL-LAG", "CLUSTER-SKEW", "CROSSSLOT", "CLOUD-REPL-LAG", "CLOUD-SKEW"] },
    { id: "settings", title: "Settings", rules: ["PERSIST-CFG", "FORK-HEADROOM", "CELERY-BROKER", "SIDEKIQ-QUEUES"] },
    { id: "headroom", title: "Headroom as traffic grows", rules: ["HEADROOM"] },
];
const EXCLUDED = new Set(["DF-FIT"]);
// Titles lose any parenthetical (the CPU rule names other engines there); the report is about this instance.
// On a cluster the engine appends "(node-0 shown; ok on all 6 nodes)" to a summary; say it plainly instead.
// The number in the summary comes from one node, so the note keeps saying which: "all nodes passed" does not mean "all nodes measured the same".
const tidy = (t) =>
    String(t ?? "").replace(/ \((node-\d+) shown; (ok|same status) on all (\d+) nodes\)$/, (_m, node, kind, n) => ` (measured on ${node}; ${kind === "ok" ? `all ${n} nodes passed` : `same result on all ${n} nodes`})`);
const SEV_RANK = { high: 3, warn: 2, info: 1 };
const CODE_SEV = ["high", "medium", "low"];
const CODE_RANK = { high: 3, medium: 2, low: 1 };
const ABOVE_THRESHOLD = new Set(["high", "warn", "medium"]);

const SECRET_PATTERNS = [/redis(s)?:\/\/[^\s/]*:[^\s@/]+@/i, /\b(api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[A-Za-z0-9_\-/+=]{12,}/i];
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
const bold = (s, on) => (on ? `**${s}**` : String(s));
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Groups the same rule across nodes: worst severity wins, and the number of nodes is kept. The caveats of every grouped node are kept too (each once),
 * whichever node supplies the summary: a recently restarted node's warning must not disappear because a settled node came first.
 */
function firingByRule(findings) {
    const byRule = new Map();
    // A caveat is several sentences, and nodes differ only in small numbers (an uptime of 239s or 240s), so each sentence is kept once, compared with digits ignored.
    const addCaveat = (into, caveat) => {
        for (const s of String(caveat ?? "").replace(/\s+/g, " ").trim().split(/(?<=\.)\s+(?=[A-Z])/)) {
            const sentence = s.trim();
            const key = sentence.toLowerCase().replace(/\d+/g, "#").replace(/[.\s]+$/, "");
            if (sentence && !into.has(key)) into.set(key, sentence);
        }
    };
    for (const f of findings) {
        if (f.status !== "firing" || EXCLUDED.has(f.rule)) continue;
        const cur = byRule.get(f.rule);
        if (!cur) {
            const caveats = new Map();
            addCaveat(caveats, f.caveat);
            byRule.set(f.rule, { ...f, nodes: 1, caveats });
        } else {
            cur.nodes += 1;
            addCaveat(cur.caveats, f.caveat);
            if ((SEV_RANK[f.severity] ?? 0) > (SEV_RANK[cur.severity] ?? 0)) Object.assign(cur, { ...f, nodes: cur.nodes, caveats: cur.caveats });
        }
    }
    return byRule;
}

/** Pure scoring, used by the report and its tests. `code` is the validated list of code findings, or undefined when none was given. */
export function scoreReport(findings, code, t = DEFAULT_THRESHOLDS) {
    const firing = firingByRule(findings);
    const deduct = { high: t.score_deduct_high, warn: t.score_deduct_warn, info: t.score_deduct_info };
    const known = new Set(AREAS.flatMap((a) => a.rules));
    const areas = AREAS.map((a) => ({ ...a, rules: [...a.rules] }));
    const extra = [...firing.keys()].filter((r) => !known.has(r));
    if (extra.length) areas.push({ id: "other", title: "Other", rules: extra });
    const rows = areas.map((a) => {
        const mine = findings.filter((f) => a.rules.includes(f.rule) && !EXCLUDED.has(f.rule));
        const measured = mine.filter((f) => f.status === "ok" || f.status === "firing").length;
        const fired = a.rules.map((r) => firing.get(r)).filter(Boolean).sort((x, y) => (SEV_RANK[y.severity] ?? 0) - (SEV_RANK[x.severity] ?? 0));
        const score = measured === 0 ? null : Math.max(0, 100 - fired.reduce((s, f) => s + (deduct[f.severity] ?? 0), 0));
        const severity = fired.length ? fired[0].severity : measured === 0 ? null : "none";
        const okRules = new Set(mine.filter((f) => f.status === "ok").map((f) => f.rule)).size;
        // Every rule that ran, once: the worst result across nodes wins (firing, then passed, then could not be measured).
        const checks = a.rules.filter((r) => mine.some((f) => f.rule === r)).map((r) => {
            const all = mine.filter((f) => f.rule === r);
            const fire = firing.get(r);
            const pick = fire ?? all.find((f) => f.status === "ok") ?? all[0];
            return { rule: r, title: PLAIN[r]?.name ?? r, status: fire ? "firing" : pick.status, severity: fire?.severity, summary: plainText(tidy(PLAIN_SAW[r]?.(pick.evidence) ?? pick.summary)), nodes: all.length };
        });
        return { id: a.id, title: a.title, kind: "instance", score, severity, firing: fired, okRules, checks };
    });
    if (code) {
        const dd = { high: t.code_deduct_high, medium: t.code_deduct_medium, low: t.code_deduct_low };
        const worst = code.reduce((w, c) => (CODE_RANK[c.severity] > (CODE_RANK[w] ?? 0) ? c.severity : w), null);
        rows.push({ id: "code", title: "Code review", kind: "code", score: Math.max(0, 100 - code.reduce((s, c) => s + dd[c.severity], 0)), severity: worst ?? "none", code });
    } else {
        rows.push({ id: "code", title: "Code review", kind: "code", score: null, severity: null, code: undefined });
    }
    const scored = rows.filter((r) => r.score !== null);
    const overallScore = scored.length ? Math.round(scored.reduce((s, r) => s + r.score, 0) / scored.length) : null;
    const rank = (r) => (r.kind === "code" ? CODE_RANK[r.severity] : SEV_RANK[r.severity]) ?? 0;
    const worstRow = scored.reduce((w, r) => (rank(r) > rank(w) ? r : w), { severity: "none", kind: "instance" });
    return { rows, overall: { score: overallScore, scored: scored.length, total: rows.length, severity: scored.length ? worstRow.severity : null } };
}

/** Validates the code findings file. Throws an AxiError that says which entry is wrong. */
export function parseCodeFindings(text) {
    let data;
    try { data = JSON.parse(text); } catch { throw new AxiError("the code findings file is not valid JSON", "VALIDATION_ERROR", ['expected a list like [{"severity":"high","title":"...","where":"src/a.js:10","fix":"..."}]']); }
    if (!Array.isArray(data)) throw new AxiError("the code findings file must be a list", "VALIDATION_ERROR");
    return data.map((c, i) => {
        const at = `code finding ${i + 1}`;
        if (!c || typeof c !== "object") throw new AxiError(`${at} is not an object`, "VALIDATION_ERROR");
        if (!CODE_SEV.includes(c.severity)) throw new AxiError(`${at}: severity must be one of ${CODE_SEV.join(", ")}`, "VALIDATION_ERROR");
        for (const k of ["title", "where", "fix"]) {
            if (typeof c[k] !== "string" || !c[k].trim()) throw new AxiError(`${at}: ${k} is required`, "VALIDATION_ERROR");
            if (c[k].length > 400) throw new AxiError(`${at}: ${k} is longer than 400 characters`, "VALIDATION_ERROR");
        }
        if (c.pattern !== undefined && (typeof c.pattern !== "string" || c.pattern.length > 500)) throw new AxiError(`${at}: pattern must be a string under 500 characters`, "VALIDATION_ERROR");
        if (c.pairs_with !== undefined && !/^[A-Z0-9-]+$/.test(String(c.pairs_with))) throw new AxiError(`${at}: pairs_with must be a rule id such as CONN-NEAR-MAX`, "VALIDATION_ERROR");
        if (/^(\/|[A-Za-z]:\\)/.test(c.where)) throw new AxiError(`${at}: where must be a path relative to the repository, not an absolute path`, "VALIDATION_ERROR");
        for (const v of [c.title, c.where, c.fix, c.pattern ?? ""]) if (SECRET_PATTERNS.some((p) => p.test(v))) throw new AxiError(`${at} contains something that looks like a secret; remove it`, "SECRET_IN_REPORT");
        return { severity: c.severity, title: c.title.trim(), where: c.where.trim(), fix: c.fix.trim(), ...(c.pattern ? { pattern: c.pattern.trim() } : {}), ...(c.pairs_with ? { pairs_with: String(c.pairs_with) } : {}) };
    });
}

const sev = (v) => SEVERITY_WORD[v] ?? v ?? "n/a";
const capital = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);
const when = (iso) => String(iso).replace("T", " ").slice(0, 16) + " UTC";

function keyNumbers(snap) {
    if (!snap.nodes.length) return [];
    const s = summarize(snap, "");
    const out = [];
    const num = (n) => Math.round(Number(n)).toLocaleString("en-US");
    if (s.ops_per_sec !== undefined) out.push(["Traffic", `${num(s.ops_per_sec)} commands per second`]);
    if (s.memory) {
        const m = s.memory;
        let value;
        // Chosen by how many nodes were read, not by whether a limit exists: a standalone server can have no limit at all.
        if (snap.nodes.length > 1) {
            const fullest = /^(\S+) at (\d+(?:\.\d+)?)% of its maxmemory$/.exec(String(m.fullest_node));
            value = `${num(m.used_mb_total)} MB used across the cluster; ${fullest ? `the fullest node is ${fullest[1]}, at ${fullest[2]}% of its limit` : "no memory limit is set on the nodes"}`;
        } else if (m.used_pct_of_max !== undefined) value = `${num(m.used_mb)} MB used of ${num(m.maxmemory_mb)} MB allowed (${Math.round(m.used_pct_of_max)}%)`;
        else value = `${num(m.used_mb)} MB used, ${m.maxmemory_mb === "unlimited" ? "with no memory limit set" : "and this server does not report its memory limit"}`;
        out.push(["Memory", value]);
    }
    if (s.hit_rate_window !== undefined) out.push(["Reads that found their key", `${Math.round(s.hit_rate_window * 100)}% (during this sample)`]);
    if (s.evictions_per_sec !== undefined) out.push(["Keys deleted to make room", `${num(s.evictions_per_sec)} per second`]);
    if (snap.meta.engine === "dragonfly") {
        // Dragonfly runs commands on every thread, so there is no single main thread to quote.
        if (s.cpu_all_threads_pct !== undefined) out.push(["CPU across all threads", String(s.cpu_all_threads_pct).replace(/^([\d.]+)/, (v) => `${Math.round(Number(v))}%`)]);
    } else if (s.cpu_main_pct !== undefined) {
        const m = /^([\d.]+) \((?:hottest: )?(.*)\)$/.exec(String(s.cpu_main_pct));
        out.push(["Busiest Redis thread", m ? `${Math.round(Number(m[1]))}% of one core (on ${m[2]})` : `${Math.round(Number(s.cpu_main_pct))}% of one core`]);
    }
    if (s.clients) out.push(["Connected clients", String(s.clients).replace(" across ", " across ").replace(/ nodes$/, " nodes")]);
    return out;
}

const region = (id, body) => ({ id, text: `<!-- redis-audit:begin ${id} -->\n${body}\n<!-- redis-audit:end ${id} -->` });
const ph = (id, instruction) => `<!-- AGENT:${id}: ${instruction} -->`;

export function buildReport(snap, code, t = DEFAULT_THRESHOLDS) {
    const { rows, overall } = scoreReport(snap.findings, code, t);
    const regions = [];
    const lock = (id, body) => { const r = region(id, body); regions.push(r); return r.text; };
    const engine = capital(snap.meta.engine);
    const provider = String(snap.meta.provider_hint).replace(/-/g, " ");
    const target = snap.nodes.length
        ? `${engine} ${snap.meta.version ?? ""}, ${snap.nodes.length > 1 ? `${snap.nodes.length} primaries (shards)` : `role ${snap.nodes[0].role ?? "unknown"}`}, provider: ${provider}`.replace("  ", " ")
        : `${engine} ${snap.meta.version ?? ""}, provider: ${provider} (read from metrics only)`.replace("  ", " ");
    const all = rows.filter((x) => x.kind === "instance").flatMap((x) => x.checks);
    const totals = { run: all.length, firing: all.filter((c) => c.status === "firing").length, ok: all.filter((c) => c.status === "ok").length, na: all.filter((c) => c.status === "insufficient_data").length };
    const lines = [];
    lines.push("# Redis health report", "");
    // A primary that could not be read is left out of `nodes`, so without this line a 3-primary cluster with one failed read would look like a 2-primary one.
    const unreadable = (snap.unavailable ?? []).filter((u) => /^node-\d+$/.test(u.section) && /^unreachable/.test(u.reason)).length;
    const coverage = unreadable > 0 ? `**Coverage:** ${snap.nodes.length} of ${snap.nodes.length + unreadable} primaries could be read. The numbers, scores and findings below cover only those ${snap.nodes.length}.` : null;
    const head = [`**Instance:** ${target}`, `**Sample:** ${snap.meta.sample_s ? `${snap.meta.sample_s} seconds` : "history only"}`, snap.meta.workload ? `**Workload:** ${snap.meta.workload.class}` : null, `**Captured:** ${when(snap.meta.captured_at)}`, coverage].filter(Boolean).join("  \n");
    lines.push(lock("header", head), "");
    const nums = keyNumbers(snap);
    if (nums.length) lines.push(lock("numbers", ["| Measure | Value |", "|---|---|", ...nums.map(([k, v]) => `| ${cell(k)} | ${cell(v)} |`)].join("\n")), "");
    lines.push("## Summary", "", ph("SUMMARY", "write two or three plain sentences, the way you would tell a teammate: how the instance is doing and what matters most. Use only facts from this report. No jargon, no migration advice and no product comparison"), "");

    const scoreRows = rows.map((r) => {
        const on = r.score !== null && ABOVE_THRESHOLD.has(r.severity);
        const sc = r.score === null ? "n/a" : String(r.score);
        const found = r.kind === "instance"
            ? (r.score === null ? "could not be measured here" : r.firing.length ? r.firing.map((f) => PLAIN[f.rule]?.short ?? f.rule).join("; ") : "nothing wrong found")
            : r.score === null ? "no code review was supplied" : r.code.length ? `${r.code.length} problem${r.code.length === 1 ? "" : "s"} in the code` : "nothing wrong found";
        return `| ${bold(cell(r.title), on)} | ${bold(sc, on)} | ${bold(sev(r.severity), on)} | ${cell(found)} |`;
    });
    const o = overall;
    const overallOn = o.score !== null && ABOVE_THRESHOLD.has(o.severity);
    const scoreBody = [
        "| Area | Score (out of 100) | Severity | What we found |",
        "|---|---|---|---|",
        ...scoreRows,
        "",
        o.score === null ? "**Overall:** not enough could be measured to give a score." : `${bold(`Overall: ${o.score} out of 100`, overallOn)} (scored on ${o.scored} of ${o.total} areas; worst severity: ${sev(o.severity)})`,
        "",
        `**Checks:** ${totals.run} ran: ${totals.firing} found a problem, ${totals.ok} ${totals.ok === 1 ? "was" : "were"} fine${totals.na ? `, ${totals.na} could not be measured here` : ""}. Every one is listed below.`,
        "",
        `How the score works: every area starts at 100. It loses ${t.score_deduct_high} points for each High problem, ${t.score_deduct_warn} for each Medium and ${t.score_deduct_info} for each Low. The code review loses ${t.code_deduct_high}, ${t.code_deduct_medium} and ${t.code_deduct_low}. If the same problem shows up on several nodes it counts once. An area we could not measure shows n/a and is left out of the overall score. The weights are our own choice, not an industry standard. Bold rows are Medium or High.`,
    ].join("\n");
    lines.push("## Scorecard", "", lock("scorecard", scoreBody), "");

    lines.push("## What we checked", "");
    for (const r of rows.filter((x) => x.kind === "instance")) {
        const on = r.score !== null && ABOVE_THRESHOLD.has(r.severity);
        const head2 = `### ${bold(r.title, on)}: ${r.score === null ? "could not be scored" : `${r.score} out of 100 (${sev(r.severity)})`}`;
        const n = (st) => r.checks.filter((c) => c.status === st).length;
        const count = `${r.checks.length} check${r.checks.length === 1 ? "" : "s"} ran: ${n("firing")} found a problem, ${n("ok")} ${n("ok") === 1 ? "was" : "were"} fine${n("insufficient_data") ? `, ${n("insufficient_data")} could not be measured here` : ""}.`;
        const resultOf = (c) => {
            if (c.status === "firing") return bold(`${sev(c.severity)}: ${cell(c.summary)}`, ABOVE_THRESHOLD.has(c.severity));
            if (c.status === "ok") return `Fine: ${cell(c.summary)}`;
            return `Could not be measured here: ${cell(c.summary)}`;
        };
        const table = r.checks.length
            ? ["| What we checked | Result | Rule |", "|---|---|---|", ...r.checks.map((c) => `| ${bold(cell(c.title), c.status === "firing" && ABOVE_THRESHOLD.has(c.severity))} | ${resultOf(c)} | ${c.rule} |`)].join("\n")
            : "No checks in this area ran on this deployment.";
        const details = r.firing.length
            ? `\n\nWhat we found:\n\n${r.firing.map((f) => {
                const plain = PLAIN[f.rule] ?? { name: f.rule, meaning: "" };
                const sure = CONFIDENCE_WORD[f.confidence] ?? f.confidence;
                // Every caveat of every grouped node, each once. They carry what a reader needs to act correctly (for example that lowering appendfsync
                // trades durability for speed, or that the busy shard may belong to another database), so none is dropped.
                const caveats = [...(f.caveats?.values() ?? [])].map((c) => plainCaveat(c).replace(/[.\s]+$/, "")).filter(Boolean);
                const keep = caveats.length ? ` Keep in mind: ${caveats.join(". ")}.` : "";
                return `- ${bold(plain.name, ABOVE_THRESHOLD.has(f.severity))} (${sev(f.severity)}) ${plain.meaning} What we saw: ${plainText(tidy(PLAIN_SAW[f.rule]?.(f.evidence) ?? f.summary))}${f.nodes > 1 ? ` (on ${f.nodes} nodes)` : ""}. How sure we are: ${sure}.${keep}`;
            }).join("\n")}`
            : "";
        lines.push(lock(`area-${r.id}`, `${head2}\n\n${count}\n\n${table}${details}`), "");
        if (r.firing?.length) lines.push(ph(`AREA-${r.id}`, `one to three plain sentences on what the ${r.title.toLowerCase()} problems mean here, using only the facts above and no jargon`), "");
    }

    const codeRow = rows.find((r) => r.kind === "code");
    lines.push("## The code", "");
    if (codeRow.score === null) lines.push("No code review was supplied for this report.", "");
    else {
        const related = (id) => (id ? `${PLAIN[id]?.name ?? id} (${id})` : "");
        const tableRows = codeRow.code.length
            ? codeRow.code.map((c, i) => { const on = ABOVE_THRESHOLD.has(c.severity); return `| ${bold(`C${i + 1}`, on)} | ${bold(sev(c.severity), on)} | ${cell(c.title)} | \`${cell(c.where).replace(/`/g, "")}\` | ${cell(c.fix)} | ${cell(related(c.pairs_with))} |`; })
            : ["| | | Nothing wrong found | | | |"];
        lines.push(lock("code", ["| # | Severity | Problem | Where | How to fix it | Related check |", "|---|---|---|---|---|---|", ...tableRows].join("\n")), "");
    }
    lines.push("## What to do next", "", ph("NEXT", "an ordered list of concrete fixes in plain words, most important first, each naming the check or the code row (C1, C2) it fixes. No jargon, no migration advice and no product comparison"), "");
    const manifest = Object.fromEntries(regions.map((r) => [r.id, sha(r.text)]));
    lines.push(`<!-- redis-audit:manifest ${JSON.stringify(manifest)} -->`, "");
    return { markdown: lines.join("\n"), overall, rows };
}

const REGION_RE = /<!-- redis-audit:begin (\S+) -->\n[\s\S]*?\n<!-- redis-audit:end \1 -->/g;

/** Mechanical check of a filled report. Returns a list of problems; empty means it is good. */
export function checkReport(markdown) {
    const problems = [];
    const m = /<!-- redis-audit:manifest (\{.*\}) -->/.exec(markdown);
    if (!m) return ["the manifest comment is missing: this is not a redis-audit report, or the end of the file was cut off"];
    let manifest;
    try { manifest = JSON.parse(m[1]); } catch { return ["the manifest comment is damaged"]; }
    const found = new Map();
    for (const r of markdown.matchAll(REGION_RE)) found.set(r[1], r[0]);
    for (const [id, hash] of Object.entries(manifest)) {
        if (!found.has(id)) problems.push(`the locked block "${id}" is missing`);
        else if (sha(found.get(id)) !== hash) problems.push(`the locked block "${id}" was changed: numbers, scores and findings come from the script and must not be edited`);
    }
    for (const id of found.keys()) if (!(id in manifest)) problems.push(`an unexpected locked block "${id}" was added`);
    const left = [...markdown.matchAll(/<!--\s*AGENT:([A-Za-z-]+)/g)].map((x) => x[1]);
    for (const id of left) problems.push(`the placeholder ${id} was not filled in`);
    const outside = markdown.replace(REGION_RE, "").replace(/<!--[\s\S]*?-->/g, "");
    for (const p of SECRET_PATTERNS) if (p.test(outside)) problems.push("the narrative text contains something that looks like a secret; remove it");
    const section = (title) => {
        const m = new RegExp(`## ${title}\\n([\\s\\S]*?)(?=\\n## |<!-- redis-audit:manifest)`).exec(markdown);
        return (m?.[1] ?? "").replace(/<!--[\s\S]*?-->/g, "").trim();
    };
    if (section("Summary").length < 20) problems.push("the Summary is empty or too short");
    if (section("What to do next").length < 10) problems.push("the \"What to do next\" section is empty");
    return problems;
}

const FLAGS = {
    out: { type: "string", desc: "where to write the report (default: a file in the temp folder)" },
    code: { type: "string", desc: "a JSON file of code findings: [{severity: high|medium|low, title, where, fix, pattern?, pairs_with?}]" },
    check: { type: "boolean", desc: "check a filled report instead of generating one: locked blocks unchanged, placeholders filled, no secrets" },
};
const help = () => `redis-audit report: build a health report (markdown) from a snapshot, with a scorecard, then check it after the agent fills the text.

usage:
  redis-audit report <snapshot.json> [--code <code-findings.json>] [--out <file>]
  redis-audit report --check <report.md>

The script writes the header, key numbers, scorecard and findings (locked with a hash). The agent fills only the AGENT placeholders.
Code findings come from a JSON file so they are scored by the same rules.

flags:
${flagHelp(FLAGS)}`;

export function reportCommand(args) {
    if (wantsHelp(args)) { process.stdout.write(help()); return {}; }
    const { flags, positionals } = parseFlags("report", args, FLAGS, 1);
    const path = positionals[0];
    if (!path) throw new AxiError(flags.check ? "a report file is required" : "a snapshot file is required", "VALIDATION_ERROR", ["redis-audit report <snapshot.json>", "redis-audit report --check <report.md>"]);
    if (flags.check) {
        let text;
        try { text = readFileSync(path, "utf8"); } catch { throw new AxiError("could not read that report file", "BAD_REPORT"); }
        const problems = checkReport(text);
        if (problems.length) throw new AxiError(`the report has ${problems.length} problem${problems.length === 1 ? "" : "s"}`, "REPORT_INVALID", problems);
        return { report: path, check: "ok: locked blocks unchanged, placeholders filled, no secrets found" };
    }
    let snap;
    try { snap = JSON.parse(readFileSync(path, "utf8")); } catch { throw new AxiError("could not read that file as a redis-audit snapshot", "BAD_SNAPSHOT", ["collect one with `redis-audit doctor`"]); }
    if (snap.schema !== SCHEMA) throw new AxiError(`not a ${SCHEMA} file`, "BAD_SNAPSHOT", ["collect one with `redis-audit doctor`"]);
    let code;
    if (flags.code) {
        let text;
        try { text = readFileSync(flags.code, "utf8"); } catch { throw new AxiError("could not read the code findings file", "BAD_CODE_FINDINGS"); }
        code = parseCodeFindings(text);
    }
    // Thresholds the person overrode when the snapshot was collected (`doctor --thresholds`) apply to the scores too, and the report says what it used.
    const thresholds = { ...DEFAULT_THRESHOLDS, ...(snap.meta?.threshold_overrides ?? {}) };
    const { markdown, overall } = buildReport(snap, code, thresholds);
    let out = flags.out;
    if (out) writeFileSync(out, markdown);
    else {
        // No path given: a private, randomly named folder (mode 0700) and exclusive creation, so a pre-made symlink in the shared temp folder cannot make this
        // write somewhere else, and two reports never overwrite each other.
        out = join(mkdtempSync(join(tmpdir(), "redis-audit-report-")), "report.md");
        writeFileSync(out, markdown, { flag: "wx", mode: 0o600 });
    }
    return {
        report: out,
        overall: overall.score === null ? "not scored" : `${overall.score} / 100 (scored on ${overall.scored} of ${overall.total} areas)`,
        next: ["fill each <!-- AGENT:... --> placeholder with plain text, do not edit anything else", `then run: redis-audit report --check ${out}`],
    };
}
