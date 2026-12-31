---
name: codex-cancel
description: Interrupt and cancel an active background Codex job in this repository.
---

# Codex Cancel (`/codex-cancel`)

Cancel a running or queued background Codex job and send an interrupt to its active `codex app-server` turn.

Supported arguments:
- `[job-id]` (optional job ID or unique prefix; may be omitted if only one job is active)

## Steps

1. Call the `codex_cancel` MCP tool with `cwd` (current workspace) and `jobId` (if provided).
2. Present the cancellation report verbatim to the user.
