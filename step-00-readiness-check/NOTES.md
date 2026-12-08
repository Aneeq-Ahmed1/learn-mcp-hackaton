# Step 00 — Readiness Check: My Notes

- **Live `/mcp` URL:** none — Step 00 builds and deploys nothing
- **Date:** 2026-12-09
- **Fork:** https://github.com/Aneeq-Ahmed1/learn-mcp-hackaton
- **Branch:** `main`
- **AI agent:** OpenCode with a free model (DeepSeek V4.1 Flash Free), the free route in
  [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md),
  instead of Claude Code in a Claude project

## Tool versions

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | v26.14.0 | Newer than the 24.22.1 minimum; not the Node 24 LTS the README names |
| npm | 11.21.3 | Run as `npm.cmd`, because PowerShell refuses `npm.ps1` on this machine |
| Git | 2.56.1.windows.2 | The agent uses it to read changes; my own Git work is in GitHub Desktop |
| Wrangler | 4.172.0 | Installed locally as a devDependency at the repo root and checked with `npx.cmd wrangler --version`; not a global install |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Partly — my fork is cloned on `main`; the diff, commit, tag and push part of the test is still to do after this file exists | — |
| 2. The terminal | Yes — passed through my own terminal tests, in Command Prompt: the four version commands ran, and the environment-variable test behaved as expected (`dev` in the same session, nothing in a new one). I did not use PowerShell, because its scripts are blocked here | — |
| 3. Reading TypeScript | Yes — on a second attempt, after reading the answer key beforehand. Not a blind sit; two mistakes in my first written answer were corrected (the call takes one object, and a 404 returns an object, not a string) | The answer key for the `checkStock` questions (Q1–Q3) in `step-00-readiness-check/README.md`, not the linked book lessons |
| 4. HTTP, JSON and APIs | Yes — passed through my own terminal test: I ran the `curl.exe` call myself and read `HTTP 200 OK`, `Content-Type: application/json`, `"default_branch": "main"`, and knew a missing repo answers 404 | — |
| 5. SQL basics | Yes — on a second attempt, after reading the answer key beforehand. Not a blind sit. I predicted the single `Karachi Foods \| 500` row, explained the `WHERE`-before-`GROUP BY` order, and named `customers.id` as the primary key and `orders.customer_id` as the foreign key that points at it | The answer key for the `customers`/`orders` query in `step-00-readiness-check/README.md`, not the linked book lessons |
| 6. Keeping secrets safe | Yes — on a second attempt, after reading the answer key beforehand. Not a blind sit. `.dev.vars` locally, `wrangler secret put NEON_URL` in production, and rotate first because a public fork may already have been copied from | The answer key on `.dev.vars`, `wrangler secret put` and rotating a leaked key in `step-00-readiness-check/README.md`, not the linked book lessons |
| 7. Working with an AI agent in a project | Partly — I use OpenCode with a free model instead of a Claude project, and not all of the test's evidence exists yet | `AGENTS.md`, this step's `README.md`, `docs/quratulain-zero-cost-ai-workflow.md` |

**How to read the "Passed?" cells.** "Second attempt, after reading the answer key" means
exactly that: I had already read the correct answers, so this was not a blind test. My
answers were my own and were marked against the key, and the mistakes found were corrected.
The tests I ran in my own terminal (checks 2 and 4) are marked plainly "Yes".

## Notes on this setup

- **PowerShell execution policy is unchanged** (all scopes `Undefined`), so `.ps1` shims
  such as `npm.ps1` and `npx.ps1` are refused. I used Command Prompt with `npm.cmd` and
  `npx.cmd` rather than changing the machine's policy.
- **Check 7 is adapted, not skipped.** The Student Guide and
  [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md)
  allow OpenCode with free models instead of a Claude project. Still missing: permissions
  that ask before commands and edits, a recorded refusal of `git push` and
  `wrangler deploy`, starting the `build-mcp-server` skill myself, and checking what the
  agent can actually reach.
- **Wrangler is installed at the repo root.** The bootcamp has no root workspace; each
  step from Step 01 carries its own `package.json` and Wrangler. This install is only for
  Step 00's version check, and it is not committed.

## Reflection — written by me, not by the AI

- **Learned:** I learned how to use terminal commands, check API responses, understand TypeScript validation, and handle project secrets safely.
- **Hard:** Understanding TypeScript function inputs and SQL primary and foreign keys was challenging. I improved by reviewing examples and corrections.
- **Next on my own:** I want to learn how to build, test, and deploy an MCP server independently using Cloudflare Workers.
