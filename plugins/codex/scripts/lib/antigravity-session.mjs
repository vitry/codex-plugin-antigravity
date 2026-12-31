import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { resolveStateDir } from "./state.mjs";
import { SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { TRANSCRIPT_PATH_ENV } from "./claude-session-transfer.mjs";

const SESSION_CONTEXT_FILE = "session.json";
const MAX_TRANSFER_TRANSCRIPT_CHARS = 24000;
const MAX_TURN_SNIPPET_CHARS = 3000;
const EDITING_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "run_command"
]);

function resolveSessionContextFile(cwd) {
  return path.join(resolveStateDir(cwd), SESSION_CONTEXT_FILE);
}

export function saveSessionContext(cwd, context = {}) {
  if (!cwd) {
    return null;
  }
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = loadSessionContext(cwd) ?? {};
  const next = {
    ...existing,
    conversationId: context.conversationId ?? existing.conversationId ?? null,
    transcriptPath: context.transcriptPath ?? existing.transcriptPath ?? null,
    artifactDirectoryPath: context.artifactDirectoryPath ?? existing.artifactDirectoryPath ?? null,
    cwd: context.cwd ?? existing.cwd ?? cwd,
    workspacePaths: Array.isArray(context.workspacePaths) ? context.workspacePaths : (existing.workspacePaths ?? []),
    modelName: context.modelName ?? existing.modelName ?? null,
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(resolveSessionContextFile(cwd), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

export function loadSessionContext(cwd) {
  if (!cwd) {
    return null;
  }
  const filePath = resolveSessionContextFile(cwd);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function resolveActiveSessionId(cwd, env = process.env) {
  const fromEnv = env?.[SESSION_ID_ENV];
  if (fromEnv) {
    return fromEnv;
  }
  return loadSessionContext(cwd)?.conversationId ?? null;
}

export function resolveActiveTranscriptPath(cwd, env = process.env) {
  const fromEnv = env?.[TRANSCRIPT_PATH_ENV];
  if (fromEnv) {
    return fromEnv;
  }
  return loadSessionContext(cwd)?.transcriptPath ?? null;
}

function parseJsonLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, "utf8");
  const entries = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // Ignore malformed lines in partial transcripts.
    }
  }
  return entries;
}

export function isAntigravityTranscriptFile(filePath) {
  const entries = parseJsonLines(filePath);
  return entries.some(
    (entry) =>
      typeof entry.step_index === "number" &&
      (entry.type === "USER_INPUT" || entry.type === "PLANNER_RESPONSE" || entry.source === "USER_EXPLICIT")
  );
}

export function cleanUserInputContent(raw) {
  const text = String(raw ?? "");
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) {
    return match[1].trim();
  }
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

function truncateText(text, limit) {
  const normalized = String(text ?? "").trim();
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, limit - 16))}\n...[truncated]`;
}

function parseToolCallPath(args) {
  if (!args || typeof args !== "object") {
    return null;
  }
  for (const key of ["Path", "TargetFile", "path", "filePath"]) {
    const raw = args[key];
    if (typeof raw === "string" && raw.trim()) {
      return raw.trim().replace(/^"(.*)"$/, "$1");
    }
  }
  return null;
}

export function extractLastAssistantTurn(transcriptPath) {
  const entries = parseJsonLines(transcriptPath);
  if (entries.length === 0) {
    return {
      lastUserInput: "",
      lastAssistantMessage: "",
      toolNames: [],
      touchedFiles: [],
      performedWriteOrCommand: false
    };
  }

  let lastUserIndex = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].type === "USER_INPUT" && entries[i].source === "USER_EXPLICIT") {
      lastUserIndex = i;
      break;
    }
  }

  const turnEntries = lastUserIndex >= 0 ? entries.slice(lastUserIndex) : entries;
  const lastUserInput = lastUserIndex >= 0 ? cleanUserInputContent(entries[lastUserIndex].content) : "";

  let lastAssistantMessage = "";
  const toolNames = new Set();
  const touchedFiles = new Set();

  for (const entry of turnEntries) {
    if (entry.type !== "PLANNER_RESPONSE") {
      continue;
    }
    if (typeof entry.content === "string" && entry.content.trim()) {
      lastAssistantMessage = entry.content.trim();
    }
    if (Array.isArray(entry.tool_calls)) {
      for (const call of entry.tool_calls) {
        if (typeof call?.name === "string" && call.name.trim()) {
          toolNames.add(call.name.trim());
        }
        const maybePath = parseToolCallPath(call?.args);
        if (maybePath && (call?.name === "edit_file" || call?.name === "write_file")) {
          touchedFiles.add(maybePath);
        }
      }
    }
  }

  const performedWriteOrCommand = [...toolNames].some((name) => EDITING_TOOLS.has(name));

  return {
    lastUserInput,
    lastAssistantMessage,
    toolNames: [...toolNames],
    touchedFiles: [...touchedFiles],
    performedWriteOrCommand
  };
}

export function buildAntigravityTransferPrompt(transcriptPath, options = {}) {
  const entries = parseJsonLines(transcriptPath);
  if (entries.length === 0) {
    throw new Error(`Antigravity transcript is empty or unreadable: ${transcriptPath}`);
  }

  const turns = [];
  const touchedFiles = new Set();
  for (const entry of entries) {
    if (entry.type === "USER_INPUT" && entry.source === "USER_EXPLICIT") {
      const cleaned = cleanUserInputContent(entry.content);
      if (cleaned) {
        turns.push({ role: "User", text: truncateText(cleaned, MAX_TURN_SNIPPET_CHARS) });
      }
      continue;
    }
    if (entry.type === "PLANNER_RESPONSE") {
      if (Array.isArray(entry.tool_calls)) {
        for (const call of entry.tool_calls) {
          const maybePath = parseToolCallPath(call?.args);
          if (maybePath && (call?.name === "edit_file" || call?.name === "write_file")) {
            touchedFiles.add(maybePath);
          }
        }
      }
      if (typeof entry.content === "string" && entry.content.trim()) {
        turns.push({ role: "Antigravity", text: truncateText(entry.content, MAX_TURN_SNIPPET_CHARS) });
      }
    }
  }

  if (turns.length === 0) {
    throw new Error(`No user or assistant turns were found in Antigravity transcript: ${transcriptPath}`);
  }

  const maxChars = options.maxChars ?? MAX_TRANSFER_TRANSCRIPT_CHARS;
  const selectedBlocks = [];
  let usedChars = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    const block = `### ${turn.role}\n${turn.text}`;
    if (selectedBlocks.length > 0 && usedChars + block.length > maxChars) {
      break;
    }
    selectedBlocks.unshift(block);
    usedChars += block.length + 2;
  }

  const lines = [
    "<session_transfer>",
    "This Codex thread is a handoff from an active Google Antigravity session in this repository.",
    "Absorb the transferred conversation context below so the user can continue seamlessly with `codex resume`.",
    "Do NOT edit files or run destructive commands during this handoff turn.",
    "Reply with a concise 3-5 bullet confirmation of the current goal, progress so far, and ready next step.",
    "</session_transfer>",
    ""
  ];

  if (touchedFiles.size > 0) {
    lines.push("Files edited during the Antigravity session:");
    for (const filePath of touchedFiles) {
      lines.push(`- ${filePath}`);
    }
    lines.push("");
  }

  lines.push("Transferred conversation transcript (chronological):", "", selectedBlocks.join("\n\n"));

  const firstUserTurn = turns.find((turn) => turn.role === "User")?.text ?? "Antigravity session handoff";
  return {
    prompt: lines.join("\n"),
    turnCount: turns.length,
    includedTurnCount: selectedBlocks.length,
    touchedFiles: [...touchedFiles],
    titleHint: firstUserTurn.replace(/\s+/g, " ").trim().slice(0, 56)
  };
}
