---
name: codex-review
description: Run a read-only native Codex code review against local uncommitted git changes or a branch diff.
---

# Codex Review (`/codex-review`)

Run a read-only Codex code review through the bundled `codex_review` MCP tool.

Supported arguments:
- `[--wait|--background]`
- `[--base <ref>]`
- `[--scope auto|working-tree|branch]`
- `[--model <model|spark>]`

## Core constraint

- This command is strictly **review-only**.
- Do not fix issues, edit files, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user, then STOP and ask the user which issues (if any) they want fixed.

## Execution mode rules

- If the user passed `--wait`, run in the foreground (`background: false`) without asking.
- If the user passed `--background`, run in the background (`background: true`) without asking.
- Otherwise, estimate the review size first using read-only git commands:
  - For working-tree review, check `git status --short --untracked-files=all`, `git diff --shortstat --cached`, and `git diff --shortstat`.
  - For base-branch review, check `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant working-tree status or branch diff is actually empty.
  - Recommend waiting only when the review is clearly tiny (roughly 1-2 files total and no broader directory-sized change).
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring nothing to review.
- Use `ask_question` exactly once with two options, placing the recommended option first with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

## Argument handling

- `/codex-review` maps directly to Codex's native built-in reviewer. It does not support staged-only review, unstaged-only review, or custom focus text.
- If the user needs custom review instructions or adversarial framing, direct them to `/codex-adversarial-review`.
- Pass `cwd` (current workspace), `base`, `scope`, `model`, and `background` directly to the `codex_review` MCP tool.

## Output rules

- For foreground runs (`background: false`), return the `codex_review` tool output **verbatim**, exactly as-is, without paraphrasing, summarizing, or adding commentary before or after it.
- For background runs (`background: true`), return the launched job message and remind the user they can check progress with `/codex-status` and view final output with `/codex-result`.
- Do not fix any issues mentioned in the review output.
