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
