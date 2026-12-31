import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildAntigravityTransferPrompt,
  isAntigravityTranscriptFile,
  resolveActiveSessionId,
  resolveActiveTranscriptPath
} from "./antigravity-session.mjs";
import { BROKER_ENDPOINT_ENV } from "./app-server.mjs";
import {
  clearBrokerSession,
  loadBrokerSession,
  LOG_FILE_ENV,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./broker-lifecycle.mjs";
import { resolveClaudeSessionPath } from "./claude-session-transfer.mjs";
import {
  buildPersistentTaskThreadName,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskThread,
  getCodexAuthStatus,
  getCodexAvailability,
  getSessionRuntimeStatus,
  importExternalAgentSession,
  interruptAppServerTurn,
  parseStructuredOutput,
  readOutputSchema,
  runAppServerReview,
  runAppServerTurn
} from "./codex.mjs";
import { ensureAbsolutePath } from "./fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./git.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  sortJobsNewestFirst
} from "./job-control.mjs";
import { binaryAvailable, terminateProcessTree } from "./process.mjs";
import { interpolateTemplate, loadPromptTemplate } from "./prompts.mjs";
import {
  renderCancelReport,
  renderJobStatusReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult
} from "./render.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  loadState,
  resolveStateFile,
  saveState,
  setConfig,
  upsertJob,
  writeJobFile
} from "./state.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob
} from "./tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const MODEL_ALIASES = new Map([["spark", "gpt-5.3-codex-spark"]]);
const STOP_REVIEW_TASK_MARKERS = [
  "Run a stop-gate review of the previous agent turn.",
  "Run a stop-gate review of the previous Claude turn."
];

export function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

export function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh.`
    );
  }
  return normalized;
}

export function resolveCommandCwd(cwdOption) {
  return cwdOption ? path.resolve(process.cwd(), cwdOption) : process.cwd();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

function resolveUserPath(cwd, value) {
  if (value === "~") {
    return os.homedir();
  }
  if (String(value).startsWith("~/")) {
    return path.join(os.homedir(), String(value).slice(2));
  }
  return ensureAbsolutePath(cwd, value);
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex-setup`."
    );
  }
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

export function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex-review\` maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex-adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error(
      "This `/codex-review` target is not supported by the built-in reviewer. Retry with `/codex-adversarial-review` for custom targeting."
    );
  }

  return nativeTarget;
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function filterJobsForCurrentSession(workspaceRoot, jobs) {
  const sessionId = resolveActiveSessionId(workspaceRoot);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = resolveActiveSessionId(workspaceRoot);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentSession(workspaceRoot, jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && isActiveJobStatus(job.status));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex-status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  const promptText = String(prompt ?? "");
  if (!resumeLast && STOP_REVIEW_TASK_MARKERS.some((marker) => promptText.includes(marker))) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous turn"
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write
  });
}

function renderQueuedJobLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex-status ${payload.jobId} for progress.\n`;
}

function spawnDetachedWorker(workerSubcommand, cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, workerSubcommand, "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

function enqueueBackgroundJob(workerSubcommand, cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  const child = spawnDetachedWorker(workerSubcommand, cwd, job.id);
  if (child.pid) {
    upsertJob(job.workspaceRoot, { id: job.id, pid: child.pid });
  }

  const payload = {
    jobId: job.id,
    status: "queued",
    title: job.title,
    summary: job.summary,
    logFile
  };

  return {
    payload,
    rendered: renderQueuedJobLaunch(payload),
    exitStatus: 0
  };
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary:
      parsed.parsed?.summary ??
      parsed.parseError ??
      firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const result = await runAppServerTurn(workspaceRoot, {
    resumeThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.write ? "workspace-write" : "read-only",
    onProgress: request.onProgress,
    persistThread: true,
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write)
  };
}

export async function runSetup({
  cwd: rawCwd,
  enableReviewGate = false,
  disableReviewGate = false
} = {}) {
  if (enableReviewGate && disableReviewGate) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const actionsTaken = [];

  if (enableReviewGate) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (disableReviewGate) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `codex login` in your terminal.");
    nextSteps.push("If browser login is blocked, retry with `codex login --device-auth` or `codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex-setup --enable-review-gate` to require a fresh review before stop.");
  }

  const payload = {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };

  return {
    payload,
    rendered: renderSetupReport(payload),
    exitStatus: 0
  };
}

export async function runReview({
  cwd: rawCwd,
  base,
  scope,
  model,
  focusText = "",
  reviewName = "Review",
  background = false,
  progressToStderr = false
} = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const normalizedFocus = String(focusText ?? "").trim();
  const normalizedModel = normalizeRequestedModel(model);
  const target = resolveReviewTarget(cwd, { base, scope });

  if (reviewName === "Review") {
    validateNativeReviewRequest(target, normalizedFocus);
  }

  const metadata = buildReviewJobMetadata(reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });

  const request = {
    cwd,
    base: base ?? null,
    scope: scope ?? null,
    model: normalizedModel,
    focusText: normalizedFocus,
    reviewName
  };

  if (background) {
    ensureCodexAvailable(cwd);
    ensureGitRepository(cwd);
    return enqueueBackgroundJob("review-worker", cwd, job, request);
  }

  const { logFile, progress } = createTrackedProgress(job, {
    stderr: progressToStderr
  });
  return runTrackedJob(job, () => executeReviewRun({ ...request, onProgress: progress }), { logFile });
}

export async function runTask({
  cwd: rawCwd,
  prompt = "",
  write = false,
  resumeLast = false,
  fresh = false,
  model = null,
  effort = null,
  background = false,
  progressToStderr = false
} = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const normalizedModel = normalizeRequestedModel(model);
  const normalizedEffort = normalizeReasoningEffort(effort);

  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }

  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  if (background) {
    ensureCodexAvailable(cwd);
    if (!prompt && !resumeLast) {
      throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
    }
    const job = buildTaskJob(workspaceRoot, taskMetadata, write);
    const request = {
      cwd,
      model: normalizedModel,
      effort: normalizedEffort,
      prompt,
      write: Boolean(write),
      resumeLast: Boolean(resumeLast),
      jobId: job.id
    };
    return enqueueBackgroundJob("task-worker", cwd, job, request);
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write);
  const { logFile, progress } = createTrackedProgress(job, {
    stderr: progressToStderr
  });
  return runTrackedJob(
    job,
    () =>
      executeTaskRun({
        cwd,
        model: normalizedModel,
        effort: normalizedEffort,
        prompt,
        write: Boolean(write),
        resumeLast: Boolean(resumeLast),
        jobId: job.id,
        onProgress: progress
      }),
    { logFile }
  );
}

export async function runTaskWorker({ cwd: rawCwd, jobId }) {
  if (!jobId) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const storedJob = readStoredJob(workspaceRoot, jobId);
  if (!storedJob) {
    throw new Error(`No stored job found for ${jobId}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${jobId} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  return runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

export async function runReviewWorker({ cwd: rawCwd, jobId }) {
  if (!jobId) {
    throw new Error("Missing required --job-id for review-worker.");
  }

  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const storedJob = readStoredJob(workspaceRoot, jobId);
  if (!storedJob) {
    throw new Error(`No stored job found for ${jobId}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${jobId} is missing its review request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  return runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeReviewRun({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

function renderTransferResult(payload) {
  const lines = [
    payload.sourceKind === "antigravity"
      ? "Transferred the Antigravity session into a persistent Codex thread."
      : "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  if (payload.confirmation) {
    lines.push("", "Codex handoff summary:", payload.confirmation.trim());
  }
  return `${lines.join("\n")}\n`;
}

export async function runTransfer({ cwd: rawCwd, source } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const requestedSource = source || resolveActiveTranscriptPath(workspaceRoot);

  if (!requestedSource) {
    throw new Error(
      "Could not identify the current Antigravity or Claude transcript. Retry with `--source <path-to-transcript.jsonl>`."
    );
  }

  const resolvedPath = resolveUserPath(cwd, requestedSource);
  const useAntigravityTransfer =
    fs.existsSync(resolvedPath) &&
    path.extname(resolvedPath) === ".jsonl" &&
    isAntigravityTranscriptFile(resolvedPath);

  if (useAntigravityTransfer) {
    ensureCodexAvailable(cwd);
    const transferContext = buildAntigravityTransferPrompt(resolvedPath);
    const result = await runAppServerTurn(workspaceRoot, {
      prompt: transferContext.prompt,
      sandbox: "read-only",
      persistThread: true,
      threadName: `Antigravity Handoff: ${transferContext.titleHint}`
    });

    if (result.status !== 0 || !result.threadId) {
      const detail = result.error?.message || result.stderr || "Codex failed to create a handoff thread.";
      throw new Error(`Failed to transfer Antigravity session to Codex: ${detail}`);
    }

    const payload = {
      threadId: result.threadId,
      resumeCommand: `codex resume ${result.threadId}`,
      sourcePath: resolvedPath,
      sourceKind: "antigravity",
      turnCount: transferContext.turnCount,
      includedTurnCount: transferContext.includedTurnCount,
      touchedFiles: transferContext.touchedFiles,
      confirmation: typeof result.finalMessage === "string" ? result.finalMessage.trim() : ""
    };
    return {
      payload,
      rendered: renderTransferResult(payload),
      exitStatus: 0
    };
  }

  const claudeSourcePath = resolveClaudeSessionPath(cwd, { source: requestedSource });
  const result = await importExternalAgentSession(cwd, { sourcePath: claudeSourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath: claudeSourcePath,
    sourceKind: "claude",
    sessionId: path.basename(claudeSourcePath, ".jsonl")
  };
  return {
    payload,
    rendered: renderTransferResult(payload),
    exitStatus: 0
  };
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

export async function getStatus({
  cwd: rawCwd,
  jobId = "",
  wait = false,
  timeoutMs,
  pollIntervalMs,
  all = false
} = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const reference = String(jobId ?? "").trim();

  if (reference) {
    const payload = wait
      ? await waitForSingleJobSnapshot(cwd, reference, { timeoutMs, pollIntervalMs })
      : buildSingleJobSnapshot(cwd, reference);
    return {
      payload,
      rendered: renderJobStatusReport(payload.job),
      exitStatus: 0
    };
  }

  if (wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const payload = buildStatusSnapshot(cwd, { all: Boolean(all) });
  return {
    payload,
    rendered: renderStatusReport(payload),
    exitStatus: 0
  };
}

export function getResult({ cwd: rawCwd, jobId = "" } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const reference = String(jobId ?? "").trim();
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = { job, storedJob };
  return {
    payload,
    rendered: renderStoredJobResult(job, storedJob),
    exitStatus: 0
  };
}

export function getTaskResumeCandidate({ cwd: rawCwd } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = resolveActiveSessionId(workspaceRoot);
  const jobs = filterJobsForCurrentSession(workspaceRoot, sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  return {
    payload,
    rendered,
    exitStatus: 0
  };
}

export async function cancelJob({ cwd: rawCwd, jobId = "" } = {}) {
  const cwd = resolveCommandCwd(rawCwd);
  const reference = String(jobId ?? "").trim();
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  const interrupt = await interruptAppServerTurn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  return {
    payload,
    rendered: renderCancelReport(nextJob),
    exitStatus: 0
  };
}

export async function cleanupWorkspaceSession(cwd, explicitSessionId = null) {
  if (!cwd) {
    return;
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const brokerSession =
    loadBrokerSession(workspaceRoot) ??
    (process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);

  if (brokerSession?.endpoint) {
    await sendBrokerShutdown(brokerSession.endpoint).catch(() => {});
  }

  const sessionId = explicitSessionId ?? resolveActiveSessionId(workspaceRoot);
  const stateFile = resolveStateFile(workspaceRoot);
  if (sessionId && fs.existsSync(stateFile)) {
    const state = loadState(workspaceRoot);
    const removedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
    for (const job of removedJobs) {
      if (!isActiveJobStatus(job.status)) {
        continue;
      }
      try {
        terminateProcessTree(job.pid ?? Number.NaN);
      } catch {
        // Ignore teardown failures during shutdown.
      }
    }
    if (removedJobs.length > 0) {
      saveState(workspaceRoot, {
        ...state,
        jobs: state.jobs.filter((job) => job.sessionId !== sessionId)
      });
    }
  }

  if (brokerSession) {
    teardownBrokerSession({
      endpoint: brokerSession.endpoint ?? null,
      pidFile: brokerSession.pidFile ?? null,
      logFile: brokerSession.logFile ?? null,
      sessionDir: brokerSession.sessionDir ?? null,
      pid: brokerSession.pid ?? null,
      killProcess: terminateProcessTree
    });
    clearBrokerSession(workspaceRoot);
  }
}
