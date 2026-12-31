---
name: codex-setup
description: Check whether the local Codex CLI is installed and authenticated, offer installation if missing, and optionally enable or disable the stop-time review gate.
---

# Codex Setup (`/codex-setup`)

Check local Codex readiness and optionally toggle the stop-time review gate.

Supported arguments:
- `--enable-review-gate`
- `--disable-review-gate`

## Steps

1. Call the `codex_setup` MCP tool with:
   - `cwd`: the current workspace path
   - `format`: `"json"`
   - `enableReviewGate`: `true` if `--enable-review-gate` was requested
   - `disableReviewGate`: `true` if `--disable-review-gate` was requested

2. If the JSON result reports `codex.available === false` and `npm.available === true`:
   - Use `ask_question` exactly once to ask whether to install Codex now with these two options:
     - `(Recommended) Install Codex`
     - `Skip for now`
   - If the user chooses to install, run `npm install -g @openai/codex` (outside the sandbox if network access is required), then call `codex_setup` again with the same flags to report the refreshed status.

3. If Codex is already installed or `npm` is unavailable, do not ask about installation.

## Output rules

- Present the setup status clearly (Node, npm, Codex CLI, authentication, session runtime, review gate status, actions taken, and next steps).
- If Codex is installed but not authenticated, preserve the guidance to run `codex login` (or `codex login --device-auth` / `codex login --with-api-key`) in a terminal.
