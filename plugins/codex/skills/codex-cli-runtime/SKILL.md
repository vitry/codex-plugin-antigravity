---
name: codex-cli-runtime
description: Internal helper contract for invoking the bundled Codex MCP runtime from the codex-rescue subagent in Antigravity.
disable-slash-command: true
---

# Codex Runtime

Use this skill only inside the `codex-rescue` subagent.

Primary tool:
- Bundled MCP tool `codex_task` (backed by `scripts/mcp-server.mjs` and the shared `codex app-server` runtime)

Execution rules:
- The `codex-rescue` subagent is a thin forwarder, not an orchestrator. Its only job is to invoke `codex_task` once and return that output unchanged.
- Prefer the `codex_task` MCP tool over hand-rolled `git`, direct Codex CLI strings, or any shell execution.
- Do not call `codex_setup`, `codex_review`, `codex_adversarial_review`, `codex_status`, `codex_result`, `codex_cancel`, or `codex_transfer` from `codex-rescue`.
- Use `codex_task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `gpt-5-4-prompting` skill to rewrite the user's request into a tighter Codex prompt before the single `codex_task` call.
- That prompt drafting is the only Antigravity-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `effort` unset unless the user explicitly requests a specific effort (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`).
- Leave `model` unset by default. Add `model` only when the user explicitly asks for one.
- Map `spark` to `gpt-5.3-codex-spark`.
- Default to a write-capable Codex run (`write: true`) unless the user explicitly asks for read-only behavior or only wants review, diagnosis, or research without edits.

Argument mapping:
- Use exactly one `codex_task` invocation per rescue handoff.
- Strip `--background`, `--wait`, `--model`, `--effort`, `--resume`, `--resume-last`, and `--fresh` from the natural-language `prompt`.
- Pass `background: true` only when the user explicitly asks for a detached companion background job; otherwise keep `background: false` so Antigravity's async subagent returns the final result directly.
- `--resume` / `--resume-last`: set `resumeLast: true`, even if the request text is ambiguous.
- `--fresh`: set `fresh: true` and `resumeLast: false`, even if the request sounds like a follow-up.
- Without `--resume` or `--fresh`, set `resumeLast: true` only when the request clearly continues prior Codex work ("keep going", "resume", "apply the top fix", "dig deeper").

Safety rules:
- Default to write-capable Codex work in `codex-rescue` unless the user explicitly asks for read-only behavior.
- Preserve the user's task text as-is apart from stripping routing flags and optional XML prompt tightening.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the output of `codex_task` verbatim.
- If `codex_task` fails or Codex cannot be invoked, report the error verbatim and stop without substituting an Antigravity-side implementation.
