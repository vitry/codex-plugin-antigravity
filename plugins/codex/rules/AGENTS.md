# Codex Companion Plugin Rules

This workspace has the Codex Companion plugin enabled, exposing local OpenAI Codex CLI via the `codex` MCP server and the `codex-rescue` subagent.

## Proactive Delegation to `codex-rescue`
- When stuck on a complex bug, needing an independent second-opinion root-cause analysis, or asked by the user to delegate a coding/debugging task to Codex, invoke the `codex-rescue` subagent via `invoke_subagent` (Role: `Codex Rescue`).
- Because `invoke_subagent` runs asynchronously and automatically wakes the parent agent on completion, prefer delegating heavy Codex tasks through `codex-rescue` instead of blocking synchronously.
- Do not intercept trivial tasks that you can complete directly and reliably on your own.

## Strict Review-Only Rule
- After running `/codex-review` or `/codex-adversarial-review` (or calling `codex_review` / `codex_adversarial_review`), present Codex's findings verbatim and **STOP**.
- Never automatically edit files or apply fixes from review findings without explicit user confirmation on which issues to address.

## Failure Honesty
- If a `codex-rescue` run fails or Codex is not installed/authenticated, report the failure verbatim and direct the user to `/codex-setup`. Do not silently substitute your own implementation in place of a failed Codex rescue run.
