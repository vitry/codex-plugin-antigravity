---
name: codex-rescue
description: Delegate investigation, diagnosis, an explicit fix request, or follow-up rescue work to local Codex via the codex-rescue subagent.
---

# Codex Rescue (`/codex-rescue`)

Delegate a task to local Codex through the `codex-rescue` subagent via `invoke_subagent`.

Supported arguments:
- `[--background|--wait]`
- `[--resume|--fresh]`
- `[--model <model|spark>]`
- `[--effort <none|minimal|low|medium|high|xhigh>]`
- `[what Codex should investigate, solve, or continue]`

## Thread continuity check

1. If the user did not supply a task request and did not pass `--resume`, ask what Codex should investigate or fix.
2. If the user already passed `--resume` or `--fresh`, do not ask whether to continue.
3. Otherwise, call the `codex_task_resume_candidate` MCP tool with `cwd` (current workspace):
   - If it reports `"available": true`, call `ask_question` exactly once with these two options:
     - `Continue current Codex thread`
     - `Start a new Codex thread`
     - Put `(Recommended)` first on `Continue current Codex thread` if the user is clearly giving a follow-up instruction (such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper"); otherwise put `(Recommended)` first on `Start a new Codex thread`.
   - If the user chooses to continue, include `--resume` in the prompt forwarded to `codex-rescue`.
   - If the user chooses a new thread, include `--fresh` in the prompt forwarded to `codex-rescue`.
   - If `"available": false`, proceed normally without asking.

## Routing to the `codex-rescue` subagent

- Invoke the `codex-rescue` subagent using `invoke_subagent`:
  - `TypeName`: `"codex-rescue"`
  - `Role`: `"Codex Rescue"`
  - `Prompt`: include the workspace path (`cwd: <workspace>`), preserved runtime flags (`--resume` / `--fresh` / `--model` / `--effort` / `--background` if explicitly requested), and the user's task text.
- Do not re-enter `/codex-rescue` recursively.
- `codex-rescue` is a thin forwarder only: it calls `codex_task` once and returns Codex's output verbatim.
- Because `invoke_subagent` runs asynchronously in Antigravity and automatically wakes you when `codex-rescue` replies, let it run without polling. When `codex-rescue` returns, present Codex's output **verbatim** to the user without paraphrasing, summarizing, rewriting, or adding commentary before or after it.
- Leave `--effort` and `--model` unset unless the user explicitly requested them (`spark` maps to `gpt-5.3-codex-spark`).
- If `codex-rescue` reports that Codex is missing or unauthenticated, stop and direct the user to `/codex-setup`. Do not substitute your own implementation for a failed Codex rescue run.
