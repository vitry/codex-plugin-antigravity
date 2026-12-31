---
name: codex-result
description: Show the stored final output and Codex resume command for a finished Codex job in this repository.
---

# Codex Result (`/codex-result`)

Retrieve the complete stored result of a finished Codex review or rescue job.

Supported arguments:
- `[job-id]` (optional job ID or unique prefix; defaults to the latest finished job)

## Steps

1. Call the `codex_result` MCP tool with `cwd` (current workspace) and `jobId` (if provided).
2. Present the full tool output verbatim. Do not summarize or condense it. Preserve:
   - Job ID, status, and Codex session ID / `codex resume <session-id>` command
   - Verdict, summary, findings, file paths, line numbers, recommendations, and next steps
   - Any error messages or parse errors
3. If the result is from a code review, STOP after presenting it and do not automatically edit files.
