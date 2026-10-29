# Audit prompt (for the website copy box)

Paste-ready text, written for ANY coding agent (Claude Code, Cursor, Codex, Copilot, Gemini CLI, Windsurf, Cline, Aider, ...).
It relies only on the agent being able to run a shell command. The page should show this in a copy box, count copies, and link
underneath to the repo and the install command `npx -y dfly skills install --format agents-md` (persistent setup for any harness).

```
Review how this project uses Redis (or Valkey / ElastiCache / Memorystore / Azure Cache). Work read-only: do not change any file,
do not run anything against production, and do not ask me for passwords or API keys.

1. Load the review instructions by running `npx -y dfly skills show cache-code-review --refs` and follow them on this repository.
   Report each problem with the file and line, why it matters, and a fix. Do not open a pull request and do not suggest migrating.
2. Then ask me whether I want you to look at the running instance. If I say yes, run `npx -y dfly skills show dfly` to see how I can
   create a read-only snapshot on my own machine without sharing credentials with you, wait for me to give you the snapshot file,
   then run `npx -y dfly skills show redis-cost-audit` and follow it. Tell me whether it is oversized, close to full or evicting,
   slow, or lagging, and what would break first if traffic grew. Do not invent cost or savings numbers.
3. Only if something real turned up, and I ask, run `npx -y dfly skills show dragonfly-migration-check --refs` and follow it. Never run
   a migration or edit production configuration.

If your sandbox blocks network access, run `npm i -g dfly` once and use `dfly ...` instead of `npx -y dfly ...`.
```
