---
name: codex-status
description: Show active and recent Codex jobs for this repository, including stop-time review-gate status.
---

# Codex Status (`/codex-status`)

Inspect running and recent Codex companion jobs for the current repository.

Supported arguments:
- `[job-id]` (optional job ID or unique prefix)
- `[--wait]` (when `job-id` is provided, wait until the job completes or times out)
- `[--timeout-ms <ms>]`
- `[--all]`

## Steps

1. Call the `codex_status` MCP tool with `cwd` (current workspace) and any parsed `jobId`, `wait`, `timeoutMs`, and `all` arguments.
2. Output rules:
   - If no `job-id` was passed, render the jobs as a compact Markdown table preserving actionable fields (job ID, kind, status, phase, elapsed/duration, Codex session ID, summary, and follow-up commands). Avoid extra prose outside the table.
   - If a `job-id` was passed, present the full tool output verbatim without summarizing or condensing it.
