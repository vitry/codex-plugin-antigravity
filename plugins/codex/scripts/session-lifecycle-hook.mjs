#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { saveSessionContext } from "./lib/antigravity-session.mjs";
import { cleanupWorkspaceSession } from "./lib/companion-service.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";

const LEGACY_PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}=${shellEscape(value)}\n`, "utf8");
}

function resolveHookCwd(input) {
  if (typeof input.cwd === "string" && input.cwd.trim()) {
    return input.cwd.trim();
  }
  if (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && input.workspacePaths[0].trim()) {
    return input.workspacePaths[0].trim();
  }
  return process.cwd();
}

function isAntigravityPayload(input) {
  return (
    "conversationId" in input ||
    "transcriptPath" in input ||
    "workspacePaths" in input ||
    "hookEventName" in input
  );
}

function handleSessionStart(input) {
  const sessionId = input.conversationId ?? input.session_id ?? null;
  const transcriptPath = input.transcriptPath ?? input.transcript_path ?? null;
  const cwd = resolveHookCwd(input);

  saveSessionContext(cwd, {
    conversationId: sessionId,
    transcriptPath,
    artifactDirectoryPath: input.artifactDirectoryPath ?? null,
    cwd,
    workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : [cwd],
    modelName: input.modelName ?? null
  });

  // Preserve compatibility with legacy env-file hosts when present.
  appendEnvVar(SESSION_ID_ENV, sessionId);
  appendEnvVar(TRANSCRIPT_PATH_ENV, transcriptPath);
  appendEnvVar(LEGACY_PLUGIN_DATA_ENV, process.env[LEGACY_PLUGIN_DATA_ENV]);

  if (isAntigravityPayload(input)) {
    process.stdout.write("{}\n");
  }
}

async function handleSessionEnd(input) {
  const cwd = resolveHookCwd(input);
  const sessionId = input.conversationId || input.session_id || process.env[SESSION_ID_ENV] || null;
  await cleanupWorkspaceSession(cwd, sessionId);
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hookEventName ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
