#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  cancelJob,
  cleanupWorkspaceSession,
  getResult,
  getStatus,
  getTaskResumeCandidate,
  resolveCommandCwd,
  runReview,
  runSetup,
  runTask,
  runTransfer
} from "./lib/companion-service.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

function loadPluginVersion() {
  for (const relativePath of ["../plugin.json", "../.claude-plugin/plugin.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(new URL(relativePath, import.meta.url), "utf8"));
      if (typeof parsed?.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try fallback manifest.
    }
  }
  return "1.0.6";
}

const SERVER_INFO = {
  name: "codex",
  version: loadPluginVersion()
};

export const TOOL_DEFINITIONS = [
  {
    name: "codex_setup",
    description:
      "Check whether the local Codex CLI is installed, authenticated, and ready to use, and optionally toggle the stop-time review gate for the repository.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path. Defaults to the current workspace."
        },
        enableReviewGate: {
          type: "boolean",
          description: "Enable the optional stop-time Codex review gate for this repository."
        },
        disableReviewGate: {
          type: "boolean",
          description: "Disable the optional stop-time Codex review gate for this repository."
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Output format. Use 'json' when checking availability programmatically."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_review",
    description:
      "Run a read-only native Codex code review against uncommitted working-tree changes or a branch diff. Does not edit files and does not accept custom focus text.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory inside the target Git repository."
        },
        base: {
          type: "string",
          description: "Optional base Git ref (e.g. 'main') to review branch changes against."
        },
        scope: {
          type: "string",
          enum: ["auto", "working-tree", "branch"],
          description: "Review target scope. Defaults to 'auto'."
        },
        model: {
          type: "string",
          description: "Optional Codex model override (e.g. 'gpt-5.4-mini' or 'spark')."
        },
        background: {
          type: "boolean",
          description: "Run the review in a detached background job and return the job ID immediately."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_adversarial_review",
    description:
      "Run a steerable, read-only adversarial Codex review that challenges design decisions, assumptions, tradeoffs, and failure modes.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory inside the target Git repository."
        },
        base: {
          type: "string",
          description: "Optional base Git ref (e.g. 'main') to review branch changes against."
        },
        scope: {
          type: "string",
          enum: ["auto", "working-tree", "branch"],
          description: "Review target scope. Defaults to 'auto'."
        },
        focus: {
          type: "string",
          description: "Optional custom focus text describing the assumptions, design choices, or risks to challenge."
        },
        model: {
          type: "string",
          description: "Optional Codex model override (e.g. 'gpt-5.4-mini' or 'spark')."
        },
        background: {
          type: "boolean",
          description: "Run the adversarial review in a detached background job and return the job ID immediately."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_task",
    description:
      "Delegate a diagnosis, investigation, planning, or implementation task to local Codex through the shared app-server runtime. Supports resuming the previous Codex thread in the repository.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path."
        },
        prompt: {
          type: "string",
          description: "Task instructions for Codex. Optional when resumeLast is true."
        },
        write: {
          type: "boolean",
          description: "Allow Codex to edit files in the workspace (workspace-write sandbox). Defaults to false unless explicitly set."
        },
        resumeLast: {
          type: "boolean",
          description: "Continue the latest Codex task thread in this repository."
        },
        fresh: {
          type: "boolean",
          description: "Force starting a new Codex thread instead of resuming."
        },
        model: {
          type: "string",
          description: "Optional model override. 'spark' maps to 'gpt-5.3-codex-spark'."
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
          description: "Optional reasoning effort override."
        },
        background: {
          type: "boolean",
          description: "Queue the task as a detached background job and return its job ID immediately."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_task_resume_candidate",
    description:
      "Check whether there is a resumable Codex rescue/task thread from the current session in this repository.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_status",
    description:
      "Show active and recent Codex jobs for the repository, including review-gate status, or inspect/wait on a specific job ID.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path."
        },
        jobId: {
          type: "string",
          description: "Optional job ID (or unique prefix) to inspect in detail."
        },
        wait: {
          type: "boolean",
          description: "When jobId is provided, poll until the job finishes or timeoutMs elapses."
        },
        timeoutMs: {
          type: "number",
          description: "Maximum wait duration in milliseconds when wait is true."
        },
        pollIntervalMs: {
          type: "number",
          description: "Polling interval in milliseconds when wait is true."
        },
        all: {
          type: "boolean",
          description: "Show all stored recent jobs instead of the compact default list."
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Output format. Defaults to 'text'."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_result",
    description:
      "Retrieve the stored final output and Codex resume command for a finished Codex review or task job.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path."
        },
        jobId: {
          type: "string",
          description: "Optional job ID (or unique prefix). Defaults to the latest finished job."
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Output format. Defaults to 'text'."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_cancel",
    description:
      "Interrupt and cancel an active background Codex job in this repository.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path."
        },
        jobId: {
          type: "string",
          description: "Optional job ID (or unique prefix). Omit when only one job is active."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "codex_transfer",
    description:
      "Transfer the current Antigravity session transcript (or an explicit Antigravity/Claude JSONL transcript) into a persistent Codex thread and return a `codex resume <session-id>` command.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Working directory or repository path."
        },
        source: {
          type: "string",
          description: "Optional explicit path to an Antigravity or Claude JSONL transcript file."
        }
      },
      additionalProperties: false
    }
  }
];

const touchedWorkspaces = new Set();

function recordTouchedWorkspace(cwdOption) {
  try {
    const resolved = resolveWorkspaceRoot(resolveCommandCwd(cwdOption));
    touchedWorkspaces.add(resolved);
  } catch {
    // Ignore workspace resolution errors for tracking.
  }
}

function formatToolOutput(result, format = "text") {
  const text = format === "json" ? JSON.stringify(result.payload, null, 2) : String(result.rendered ?? "");
  return {
    content: [{ type: "text", text }],
    ...(result.exitStatus && result.exitStatus !== 0 ? { isError: true } : {})
  };
}

export async function dispatchToolCall(name, args = {}) {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  recordTouchedWorkspace(input.cwd);

  switch (name) {
    case "codex_setup": {
      const result = await runSetup({
        cwd: input.cwd,
        enableReviewGate: Boolean(input.enableReviewGate),
        disableReviewGate: Boolean(input.disableReviewGate)
      });
      return formatToolOutput(result, input.format ?? "text");
    }

    case "codex_review": {
      const result = await runReview({
        cwd: input.cwd,
        base: input.base,
        scope: input.scope,
        model: input.model,
        focusText: "",
        reviewName: "Review",
        background: Boolean(input.background),
        progressToStderr: false
      });
      return formatToolOutput(result, "text");
    }

    case "codex_adversarial_review": {
      const result = await runReview({
        cwd: input.cwd,
        base: input.base,
        scope: input.scope,
        model: input.model,
        focusText: input.focus ?? "",
        reviewName: "Adversarial Review",
        background: Boolean(input.background),
        progressToStderr: false
      });
      return formatToolOutput(result, "text");
    }

    case "codex_task": {
      const result = await runTask({
        cwd: input.cwd,
        prompt: input.prompt ?? "",
        write: Boolean(input.write),
        resumeLast: Boolean(input.resumeLast),
        fresh: Boolean(input.fresh),
        model: input.model ?? null,
        effort: input.effort ?? null,
        background: Boolean(input.background),
        progressToStderr: false
      });
      return formatToolOutput(result, "text");
    }

    case "codex_task_resume_candidate": {
      const result = getTaskResumeCandidate({
        cwd: input.cwd
      });
      return formatToolOutput(result, "json");
    }

    case "codex_status": {
      const result = await getStatus({
        cwd: input.cwd,
        jobId: input.jobId ?? "",
        wait: Boolean(input.wait),
        timeoutMs: input.timeoutMs,
        pollIntervalMs: input.pollIntervalMs,
        all: Boolean(input.all)
      });
      return formatToolOutput(result, input.format ?? "text");
    }

    case "codex_result": {
      const result = getResult({
        cwd: input.cwd,
        jobId: input.jobId ?? ""
      });
      return formatToolOutput(result, input.format ?? "text");
    }

    case "codex_cancel": {
      const result = await cancelJob({
        cwd: input.cwd,
        jobId: input.jobId ?? ""
      });
      return formatToolOutput(result, "text");
    }

    case "codex_transfer": {
      const result = await runTransfer({
        cwd: input.cwd,
        source: input.source
      });
      return formatToolOutput(result, "text");
    }

    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
  }
}

function sendJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  sendJsonRpc({ jsonrpc: "2.0", id, error });
}

async function handleJsonRpcMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, "id") && message.id !== undefined;
  const method = message.method;

  if (!method) {
    return;
  }

  // Notifications carry no id and expect no response.
  if (!hasId) {
    return;
  }

  const id = message.id;

  try {
    switch (method) {
      case "initialize": {
        const requestedVersion = message.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: SERVER_INFO
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, {
          tools: TOOL_DEFINITIONS
        });
        return;
      }

      case "tools/call": {
        const toolName = message.params?.name;
        const toolArgs = message.params?.arguments ?? {};
        if (typeof toolName !== "string" || !toolName) {
          sendError(id, -32602, "Missing required tool name.");
          return;
        }
        try {
          const result = await dispatchToolCall(toolName, toolArgs);
          sendResult(id, result);
        } catch (toolError) {
          if (toolError?.rpcCode === -32602) {
            sendError(id, -32602, toolError.message);
            return;
          }
          const detail = toolError instanceof Error ? toolError.message : String(toolError);
          sendResult(id, {
            content: [{ type: "text", text: detail }],
            isError: true
          });
        }
        return;
      }

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    sendError(id, -32603, detail);
  }
}

let shuttingDown = false;
async function shutdownServer(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  const workspaces = [...touchedWorkspaces];
  if (workspaces.length === 0) {
    try {
      workspaces.push(resolveWorkspaceRoot(process.cwd()));
    } catch {
      // Ignore fallback workspace error.
    }
  }

  await Promise.allSettled(workspaces.map((workspaceRoot) => cleanupWorkspaceSession(workspaceRoot)));
  process.exit(exitCode);
}

function startStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      sendError(null, -32700, `Parse error: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    void handleJsonRpcMessage(parsed);
  });

  rl.on("close", () => {
    void shutdownServer(0);
  });

  process.stdin.on("end", () => {
    void shutdownServer(0);
  });

  process.on("SIGINT", () => {
    void shutdownServer(0);
  });

  process.on("SIGTERM", () => {
    void shutdownServer(0);
  });
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    const modulePath = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryPath === modulePath;
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  startStdioServer();
}
