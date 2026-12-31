---
name: codex-adversarial-review
description: Run a steerable, read-only adversarial Codex review that challenges the implementation approach, design choices, tradeoffs, and assumptions.
---

# Codex Adversarial Review (`/codex-adversarial-review`)

Run a steerable challenge review through the bundled `codex_adversarial_review` MCP tool. Position it to question the chosen implementation, design choices, tradeoffs, hidden assumptions, and real-world failure modes.

Supported arguments:
- `[--wait|--background]`
- `[--base <ref>]`
- `[--scope auto|working-tree|branch]`
- `[--model <model|spark>]`
- `[focus ...]` (optional custom focus text after flags)

## Core constraint

- This command is strictly **review-only**.
- Do not fix issues, edit files, apply patches, or suggest that you are about to make changes.
- Return Codex's output verbatim to the user, then STOP and ask the user which issues (if any) they want fixed.

## Execution mode rules

- If the user passed `--wait`, run in the foreground (`background: false`) without asking.
- If the user passed `--background`, run in the background (`background: true`) without asking.
- Otherwise, estimate the review size first using read-only git commands:
  - For working-tree review, check `git status --short --untracked-files=all`, `git diff --shortstat --cached`, and `git diff --shortstat`.
  - For base-branch review, check `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work for `auto` or `working-tree` scope even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant scope is actually empty.
  - Recommend waiting only when the scoped review is clearly tiny (roughly 1-2 files total and no broader directory-sized change).
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring nothing to review.
- Use `ask_question` exactly once with two options, placing the recommended option first with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

## Argument handling

- Preserve the user's `focus` text without weakening the adversarial framing.
- Uses the same review target selection as `/codex-review` (`auto`, `working-tree`, `branch`, and `--base <ref>`). It does not support `--scope staged` or `--scope unstaged`.
- Call the `codex_adversarial_review` MCP tool with `cwd`, `base`, `scope`, `model`, `focus`, and `background`.

## Output rules

- For foreground runs (`background: false`), return the `codex_adversarial_review` output **verbatim**, exactly as-is, without paraphrasing, summarizing, or adding commentary before or after it.
- For background runs (`background: true`), return the launched job message and remind the user they can check `/codex-status` and `/codex-result`.
- Do not fix any issues mentioned in the review output.
