# Codex Plugin for Antigravity

Use your local [OpenAI Codex CLI](https://developers.openai.com/codex/cli/) directly inside **Google Antigravity** (CLI, App, and IDE) as a **native subagent**, read-only code reviewer, and background task runner — on **Linux, macOS, and Windows**.

Adapted from [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) for Antigravity's native plugin architecture. It packages a **zero-dependency Stdio MCP server** (talking directly to `codex app-server`), a native **`codex-rescue` subagent**, **slash-command skills**, **lifecycle hooks**, and **workspace rules**.

## Highlights

- **`codex-rescue` native subagent** (`agents/codex-rescue.md`) — Antigravity delegates complex debugging, root-cause diagnosis, or implementation tasks to Codex asynchronously and wakes up automatically when Codex finishes.
- **Zero-sandbox-prompt execution** (`mcp_config.json`) — The bundled zero-dependency Node.js Stdio MCP server runs on the host outside Antigravity's terminal sandbox, inheriting your local `codex` binary, network access, and `~/.codex` authentication without repeated sandbox approvals.
- **Automatic process cleanup** — When an Antigravity session ends and closes MCP stdio, the server cleanly shuts down `codex app-server` and any active managed worker jobs.
- **Full command parity** — `/codex-setup`, `/codex-review`, `/codex-adversarial-review`, `/codex-rescue`, `/codex-transfer`, `/codex-status`, `/codex-result`, and `/codex-cancel`.
- **Optional stop-time review gate** (`hooks.json`) — Runs a targeted Codex review before Antigravity finishes a code-editing turn and prompts continuation if blocking issues remain.
- **Cross-platform** — Tested via CI on **Linux, macOS, and Windows** (Node.js 20 & 22).

## Requirements

- **Google Antigravity** (`agy` CLI, Antigravity App, or Antigravity IDE)
- **Node.js 18.18 or later** (Node 20+ recommended)
- **OpenAI Codex CLI** (`npm install -g @openai/codex`) with a ChatGPT subscription or OpenAI API key (`codex login`)

## Installation

### 1. Install the plugin globally (recommended)

```bash
git clone https://github.com/vitry/codex-plugin-antigravity.git
agy plugin install ./codex-plugin-antigravity/plugins/codex
agy plugin list
```

*(On Windows PowerShell/CMD, the same `agy plugin install .\codex-plugin-antigravity\plugins\codex` command works.)*

### 2. Or load in a specific workspace

Add `.agents/plugins.json` to your repository pointing at the `plugins` directory:

```json
{
  "entries": [
    {
      "path": "/path/to/codex-plugin-antigravity/plugins"
    }
  ]
}
```

*(Inside this repository, `.agents/plugins.json` is already preconfigured.)*

### 3. Verify Codex readiness

Open a new Antigravity session and run:

```text
/codex-setup
```

`/codex-setup` checks Node, npm, Codex CLI availability, authentication status, and stop-review-gate state:
- If Codex is missing and `npm` is available, it offers to run `npm install -g @openai/codex`.
- If Codex is installed but not signed in yet, run `codex login` in a terminal (or `codex login --device-auth` / `codex login --with-api-key`).

Once installed, Antigravity automatically loads:
- the `codex-rescue` subagent (visible in `/agents`)
- the `codex` MCP server and its 9 tools
- the 8 `/codex-*` slash commands below (3 internal helper skills stay hidden via `disable-slash-command: true`)

## Usage Guide

### Using Codex as an Antigravity Subagent

You can delegate to Codex either explicitly via `/codex-rescue` or naturally in conversation:

```text
Ask Codex to investigate why the WebSocket reconnect loop leaks timers and propose the smallest safe fix.
```

Antigravity's `codex-rescue` subagent runs asynchronously in the background and automatically wakes up the main conversation once Codex finishes—no manual polling required.

---

### `/codex-review`

Runs a read-only native Codex code review against uncommitted working-tree changes or a branch diff.

```text
/codex-review
/codex-review --base main
/codex-review --scope working-tree
/codex-review --background
/codex-review --wait
```

- Strictly **review-only**: Antigravity presents Codex's findings verbatim and stops without editing files.
- Maps directly to Codex's built-in reviewer (`review/start`) and does not accept custom focus text. For custom focus or design challenges, use `/codex-adversarial-review`.

---

### `/codex-adversarial-review`

Runs a steerable, read-only challenge review focused on design decisions, hidden assumptions, tradeoffs, and real-world failure modes. Uses the same target selection as `/codex-review` (`auto`, `working-tree`, `branch`, `--base <ref>`), plus optional focus text.

```text
/codex-adversarial-review
/codex-adversarial-review --base main challenge whether this was the right caching and retry design
/codex-adversarial-review --background look for race conditions and rollback hazards
```

---

### `/codex-rescue`

Routes a diagnosis, research, or coding task through the `codex-rescue` subagent.

```text
/codex-rescue investigate why the tests started failing
/codex-rescue fix the failing test with the smallest safe patch
/codex-rescue --resume apply the top fix from the last run
/codex-rescue --fresh rethink the state machine from scratch
/codex-rescue --model gpt-5.4-mini --effort medium investigate the flaky integration test
/codex-rescue --model spark fix the issue quickly
/codex-rescue --background investigate the regression
```

Options:
- `--resume` / `--fresh`: continue the latest Codex thread in this repository or force a new thread. When omitted and a prior thread exists, Antigravity asks which you prefer.
- `--model <model|spark>`: optional model override (`spark` maps to `gpt-5.3-codex-spark`).
- `--effort <none|minimal|low|medium|high|xhigh>`: optional reasoning effort override.
- `--background` / `--wait`: launch a detached companion job tracked by `/codex-status` or wait directly inside the subagent.

---

### `/codex-transfer`

Hands off your active Antigravity session into a persistent Codex thread and prints a `codex resume <session-id>` command so you can continue seamlessly in Codex CLI or the Codex App.

```text
/codex-transfer
/codex-transfer --source /path/to/transcript.jsonl
```

- Automatically reads the active Antigravity `transcript.jsonl` recorded by the `SessionStart` hook, extracts recent turns and edited files, and seeds a persistent Codex thread.
- If `--source` points to a Claude Code transcript under `~/.claude/projects`, it automatically falls back to Codex's built-in Claude importer.

---

### `/codex-status`

Displays active and recent Codex jobs for the repository (or inspects/waits on a specific job).

```text
/codex-status
/codex-status review-abc123
/codex-status task-abc123 --wait
/codex-status --all
```

---

### `/codex-result`

Prints the full stored output and `codex resume <session-id>` command for a finished job.

```text
/codex-result
/codex-result task-abc123
```

---

### `/codex-cancel`

Sends a `turn/interrupt` to `codex app-server` and terminates an active background Codex job.

```text
/codex-cancel
/codex-cancel task-abc123
```

---

### `/codex-setup`

Checks readiness and manages the optional stop-time review gate:

```text
/codex-setup
/codex-setup --enable-review-gate
/codex-setup --disable-review-gate
```

When enabled, Antigravity's `Stop` hook runs a targeted Codex review after turns that modify code and requests continuation (`{"decision": "continue"}`) if blocking issues remain.

> [!WARNING]
> The stop-time review gate can create multi-turn Antigravity/Codex loops and consume usage limits faster. Enable it only when actively monitoring a session.

## Bundled MCP Tools Reference

The bundled `codex` MCP server (`plugins/codex/scripts/mcp-server.mjs`) exposes these tools directly to Antigravity:

| Tool | Purpose |
| :--- | :--- |
| `codex_setup` | Check Node/npm/Codex/auth status and toggle the stop-time review gate |
| `codex_review` | Run read-only native Codex review (`uncommittedChanges` or `baseBranch`, foreground or background) |
| `codex_adversarial_review` | Run steerable read-only adversarial review with structured findings |
| `codex_task` | Delegate diagnosis or write-capable coding tasks to Codex (used by `codex-rescue`) |
| `codex_task_resume_candidate` | Check whether a resumable Codex thread exists in the current session |
| `codex_status` | List active/recent jobs or poll a single job with `wait: true` |
| `codex_result` | Fetch the full stored output and `codex resume` command for a finished job |
| `codex_cancel` | Interrupt and cancel an active background Codex job |
| `codex_transfer` | Transfer an Antigravity (or Claude) JSONL transcript into a persistent Codex thread |

## Architecture

```text
Antigravity (Primary Agent)
 ├── rules/AGENTS.md               (proactive delegation & review-only guardrails)
 ├── skills/codex-*/SKILL.md       (8 user slash commands + 3 hidden helper skills)
 ├── agents/codex-rescue.md        (native Antigravity subagent -> codex_task)
 ├── hooks.json                    (SessionStart context tracking & Stop review gate)
 └── mcp_config.json               (bundled zero-dependency Stdio MCP server)
       └── scripts/mcp-server.mjs  -> scripts/lib/* -> local `codex app-server`
```

## Codex Configuration

The plugin uses your existing local Codex CLI installation, authentication state, and configuration files:
- User-level config: `~/.codex/config.toml`
- Project-level overrides: `.codex/config.toml` (when the project is trusted in Codex)

For example, to override default model and reasoning effort for a project:

```toml
model = "gpt-5.4-mini"
model_reasoning_effort = "high"
```

## Development & Testing

```bash
# Install dev dependencies (TypeScript & @types/node for typecheck builds)
npm ci

# Validate plugin manifest, subagent, hooks, MCP config, rules, and skills (requires agy CLI)
npm run validate-plugin

# Verify version consistency across package.json, package-lock.json, and plugins/codex/plugin.json
npm run check-version

# Run the full unit and integration test suite
npm test

# Generate app-server types from local Codex CLI and run TypeScript checks
npm run build
```

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
