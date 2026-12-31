---
name: codex-transfer
description: Transfer the current Antigravity session (or an explicit JSONL transcript) into a persistent Codex thread and return a `codex resume <session-id>` command.
---

# Codex Transfer (`/codex-transfer`)

Transfer the current conversation context into a persistent Codex thread so you can continue directly in Codex CLI or the Codex App.

Supported arguments:
- `[--source <path-to-transcript.jsonl>]` (optional override; supports Antigravity `transcript.jsonl` and Claude `~/.claude/projects/.../*.jsonl`)

## Steps

1. Call the `codex_transfer` MCP tool with:
   - `cwd`: the current workspace path
   - `source`: the `--source` path if provided by the user (otherwise omit to automatically transfer the active Antigravity session transcript)
2. Present the tool output to the user verbatim. Preserve the `Codex session ID` and the `codex resume <session-id>` command.
