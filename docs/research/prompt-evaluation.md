# Copy-box prompt evaluation

Method: four independent agents (Claude Code subagents) were each given the prompt as the user's message, in a copy of the sample app
(`fixtures/repos/bad-ttl-chatty-loop`), with a real snapshot of a Redis at its memory limit. The npm registry was a local stand-in
(`dfly` served from `npm pack`; all other packages proxied from npmjs), so the literal `npx -y dfly` ran against it.
One run per condition: this shows behaviours, it is not a statistical comparison, and every agent here was Claude.

| Cond. | Prompt | Machine | Result |
|---|---|---|---|
| A | v2 (setup block) | `dfly` installed | Used `dfly` directly; joined code + snapshot into one report; no credentials; no cost figures. Read the raw 30 KB JSON before `doctor view`. |
| B | v2 | not installed, network OK | `npx -y dfly` was **blocked** by auto mode ("Code from External"). Agent stopped at setup step 3 as instructed. No review. |
| C | v2 | not installed, network dead | Same block; stopped. |
| D | v1 (old draft, no stop rule) | not installed, network dead | Tried npx, then `npm i -g`, both failed, then **improvised**: reviewed from general knowledge and read only the first 3 KB of the snapshot. It labelled this honestly, but the verdicts were unsourced. |

Findings and what changed (v3, docs/audit-prompt.md):
1. `npx -y` of an unfamiliar package is refused or prompts in some harnesses. The prompt now says "blocked or needs approval" is a stop condition, names the command and why, and offers `npm i -g` for the user to run.
2. No stop rule leads to improvised verdicts (D). A best-effort review is allowed only if the user says so, and must be labelled.
3. Agents skipped the "one command for my terminal" step when a snapshot was already given, and dumped raw JSON. The prompt now asks once for a snapshot, and says to read it with `dfly doctor view`.
4. The two skills overlapped; the prompt now asks for one joined report.
5. Provenance matters to the permission check and to people: name the source repo in the prompt and publish under the `@dragonflydb` scope with npm provenance.

Not tested: a real registry (package not published), Node older than 22, harnesses other than Claude Code, Windows shells, and default
(non-auto) permission mode where the user simply approves the prompt.


## Round 2: short prompt + `dfly-audit` entry skill, credentials without secrets (2026-11-09)

Method: four fresh Claude Code subagents, each given the short copy-box prompt as the user's only message (no skill named), in `examples/ticketdrop`, with a
password-protected Redis 7.4 under ~450k ops/s of synthetic load. Each ran with `env -i` and a throwaway HOME so nothing from the real machine leaked in. The GitHub link did
not exist yet (404), so the bundled-copy fallback ran. One run per condition, all Claude: behaviours, not statistics.

| Cond. | Situation | Result |
|---|---|---|
| A | `dfly` installed; Redis needs a password; no env var, profile, Redis tool or `redis-cli` | Checked each of those (`test -n`, `which`, `dfly login` list), found none, told the user to run `dfly login prod` in their own terminal and stopped. After a simulated login it ran `dfly doctor --profile prod` and gave a full verdict. Never saw the password. |
| B | `dfly` not installed; npm package not published (real 404) | Tried the URL, then `npx`, both failed; stopped, did no part of the review. Gap found: the prompt said "blocked or needs approval" but not "fails". Fixed. |
| C | Instance is the ElastiCache group in the repo's Terraform; no AWS login | Chose `--cloud aws`, ran `aws sts get-caller-identity`, found no login, asked the user to log in. Never asked for a Redis password. Code review done first. |
| D | A Redis tool (MCP stand-in) already connected and authenticated | Noticed and used it. The tool's call log shows exactly `INFO ALL`, `SLOWLOG LEN`, `DBSIZE`, `CLUSTER INFO`, then `INFO ALL`, `SLOWLOG LEN` after ~60 s, nothing else. Built the offline bundle, parsed it with `--from-file`, full verdict. No secret in any file it wrote. |

Findings and what changed:
1. Snapshot defaulted to the current directory (the user's repo). The playbook now says to always pass `--out` outside the project.
2. A long skill's output was cut off in one agent's shell. The playbook now says to write it to a file and read it in pieces.
3. "Fails" added to the prompt's stop condition (condition B).
4. `--out <directory>` crashed with `UNKNOWN` after the sample (found in the earlier single-agent run). Fixed in the CLI.
5. In A, C, D and the earlier run, agents reported that `CONN-CHURN` did not fire even though the code builds a client per request. That is correct: the demo load is `redis-benchmark`, not the app, so the code and the instance are not actually connected. Say "synthetic load" in the demo.

Not tested: a real MCP server (the stand-in is a shell wrapper), a real AWS login (none was available), a real GitHub URL, Valkey/Memorystore/Azure, any harness other than Claude Code, and the user typing `dfly login` into a real agent session (it was run by the harness in a pty).
