#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { extractLastAssistantTurn, resolveActiveSessionId } from "./lib/antigravity-session.mjs";
import { getCodexAvailability } from "./lib/codex.mjs";
import { sortJobsNewestFirst } from "./lib/job-control.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./lib/prompts.mjs";
import { getConfig, listJobs } from "./lib/state.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function isAntigravityPayload(input) {
  return (
    "conversationId" in input ||
    "terminationReason" in input ||
    "continuationActive" in input ||
    "hookEventName" in input ||
    "workspacePaths" in input
  );
}

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

function resolveHookCwd(input) {
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    return input.cwd.trim();
  }
  if (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0].trim()) {
    return input.workspacePaths[0].trim();
  }
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

function filterJobsForCurrentSession(workspaceRoot, jobs, input = {}) {
  const sessionId = input.conversationId || input.session_id || resolveActiveSessionId(workspaceRoot);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function resolvePreviousTurnSummary(input = {}) {
  if (typeof input.last_assistant_message === "string" && input.last_assistant_message.trim()) {
    return {
      lastAssistantMessage: input.last_assistant_message.trim(),
      touchedFiles: []
    };
  }
  const transcriptPath = input.transcriptPath ?? input.transcript_path ?? null;
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    const turn = extractLastAssistantTurn(transcriptPath);
    return {
      lastAssistantMessage: turn.lastAssistantMessage,
      touchedFiles: turn.touchedFiles
    };
  }
  return {
    lastAssistantMessage: "",
    touchedFiles: []
  };
}

function buildStopReviewPrompt(input = {}) {
  const { lastAssistantMessage, touchedFiles } = resolvePreviousTurnSummary(input);
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const blocks = [];
  if (touchedFiles.length > 0) {
    blocks.push(`Files touched in the previous turn:\n${touchedFiles.map((file) => `- ${file}`).join("\n")}`);
  }
  if (lastAssistantMessage) {
    blocks.push(`Previous agent response:\n${lastAssistantMessage}`);
  }
  return interpolateTemplate(template, {
    AGENT_RESPONSE_BLOCK: blocks.join("\n\n")
  });
}

function buildSetupNote(cwd) {
  const availability = getCodexAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex-setup.`;
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex-review --wait manually or disable the review gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      reason: `Codex stop-time review found issues that still need fixes before stopping: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex-review --wait manually or disable the review gate."
  };
}

function runStopReview(cwd, input = {}) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const sessionId = input.conversationId || input.session_id || null;
  const childEnv = {
    ...process.env,
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {})
  };
  const result = spawnSync(process.execPath, [scriptPath, "task", "--json", prompt], {
    cwd,
    env: childEnv,
    encoding: "utf8",
    timeout: STOP_REVIEW_TIMEOUT_MS
  });

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 15 minutes. Run /codex-review --wait manually or disable the review gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex-review --wait manually or disable the review gate."
    };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex-review --wait manually or disable the review gate."
    };
  }
}

function emitAllow(antigravityMode) {
  if (antigravityMode) {
    emitJson({});
  }
}

function emitBlock(antigravityMode, reason) {
  if (antigravityMode) {
    emitJson({
      decision: "continue",
      reason
    });
    return;
  }
  emitJson({
    decision: "block",
    reason
  });
}

function main() {
  const input = readHookInput();
  const antigravityMode = isAntigravityPayload(input);
  const cwd = resolveHookCwd(input);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);

  // Guard against infinite loops or abnormal terminations in Antigravity Stop hooks.
  if (antigravityMode) {
    if (input.continuationActive) {
      emitAllow(true);
      return;
    }
    if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
      emitAllow(true);
      return;
    }
  }

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(workspaceRoot, listJobs(workspaceRoot), input));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex-status and use /codex-cancel ${runningJob.id} if you want to stop it.`
    : null;

  if (!config.stopReviewGate) {
    logNote(runningTaskNote);
    emitAllow(antigravityMode);
    return;
  }

  const setupNote = buildSetupNote(cwd);
  if (setupNote) {
    logNote(setupNote);
    logNote(runningTaskNote);
    emitAllow(antigravityMode);
    return;
  }

  const review = runStopReview(cwd, input);
  if (!review.ok) {
    const reason = runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason;
    emitBlock(antigravityMode, reason);
    return;
  }

  logNote(runningTaskNote);
  emitAllow(antigravityMode);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
