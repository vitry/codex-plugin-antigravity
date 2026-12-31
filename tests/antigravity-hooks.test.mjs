import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { loadSessionContext } from "../plugins/codex/scripts/lib/antigravity-session.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const COMPANION = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

function createCommittedRepo(files) {
  const repo = makeTempDir();
  initGitRepo(repo);
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(repo, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
  }
  run("git", ["add", "."], { cwd: repo });
  run("git", ["commit", "-m", "initial"], { cwd: repo });
  return repo;
}

function makeTranscript(repo) {
  const transcriptPath = path.join(makeTempDir(), "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nRefactor load()\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Updated src/app.js to refactor load().",
        tool_calls: [{ name: "edit_file", args: { Path: path.join(repo, "src/app.js") } }]
      })
    ].join("\n") + "\n",
    "utf8"
  );
  return transcriptPath;
}

test("Antigravity SessionStart hook persists camelCase session metadata and emits empty JSON object", () => {
  const repo = createCommittedRepo({ "a.txt": "hello\n" });
  const pluginData = makeTempDir();
  const transcriptPath = makeTranscript(repo);

  const result = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      PLUGIN_DATA: pluginData
    },
    input: JSON.stringify({
      conversationId: "conv-agy-123",
      workspacePaths: [repo],
      transcriptPath,
      artifactDirectoryPath: path.join(pluginData, "artifacts"),
      modelName: "auto",
      hookEventName: "SessionStart",
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});

  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = pluginData;
  try {
    const saved = loadSessionContext(repo);
    assert.equal(saved.conversationId, "conv-agy-123");
    assert.equal(saved.transcriptPath, transcriptPath);
    assert.equal(saved.cwd, repo);
  } finally {
    if (prevPluginData == null) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
  }
});

test("Antigravity Stop hook emits decision: continue when review gate blocks, and allows on continuationActive or non-NO_TOOL_CALL", () => {
  const binDir = makeTempDir();
  const pluginData = makeTempDir();
  const repo = createCommittedRepo({ "src/app.js": "export const x = 1;\n" });
  const transcriptPath = makeTranscript(repo);

  installFakeCodex(binDir, "review-ok");

  const env = {
    ...buildEnv(binDir),
    PLUGIN_DATA: pluginData
  };

  // Enable stop review gate for this repo.
  const enable = run("node", [COMPANION, "setup", "--enable-review-gate", "--json"], { cwd: repo, env });
  assert.equal(enable.status, 0, enable.stderr);

  // 1. Normal completion triggers Codex stop review -> BLOCK translates to Antigravity decision: "continue"
  const blocked = run("node", [STOP_HOOK], {
    cwd: PLUGIN_ROOT,
    env,
    input: JSON.stringify({
      conversationId: "conv-agy-stop",
      workspacePaths: [repo],
      transcriptPath,
      cwd: repo,
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      fullyIdle: true
    })
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  const blockedPayload = JSON.parse(blocked.stdout);
  assert.equal(blockedPayload.decision, "continue");
  assert.match(blockedPayload.reason, /Missing empty-state guard/);

  // 2. continuationActive: true prevents infinite Stop loops and emits {}
  const continued = run("node", [STOP_HOOK], {
    cwd: PLUGIN_ROOT,
    env,
    input: JSON.stringify({
      conversationId: "conv-agy-stop",
      workspacePaths: [repo],
      transcriptPath,
      cwd: repo,
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      continuationActive: true,
      fullyIdle: true
    })
  });
  assert.equal(continued.status, 0, continued.stderr);
  assert.deepEqual(JSON.parse(continued.stdout), {});

  // 3. USER_CANCELED skips stop review and emits {}
  const canceled = run("node", [STOP_HOOK], {
    cwd: PLUGIN_ROOT,
    env,
    input: JSON.stringify({
      conversationId: "conv-agy-stop",
      workspacePaths: [repo],
      transcriptPath,
      cwd: repo,
      hookEventName: "Stop",
      terminationReason: "USER_CANCELED",
      continuationActive: false,
      fullyIdle: true
    })
  });
  assert.equal(canceled.status, 0, canceled.stderr);
  assert.deepEqual(JSON.parse(canceled.stdout), {});
});

test("Antigravity Stop hook emits empty JSON object when Codex returns ALLOW", () => {
  const binDir = makeTempDir();
  const pluginData = makeTempDir();
  const repo = createCommittedRepo({ "src/app.js": "export const x = 1;\n" });
  const transcriptPath = makeTranscript(repo);

  installFakeCodex(binDir, "adversarial-clean");

  const env = {
    ...buildEnv(binDir),
    PLUGIN_DATA: pluginData
  };

  const enable = run("node", [COMPANION, "setup", "--enable-review-gate", "--json"], { cwd: repo, env });
  assert.equal(enable.status, 0, enable.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: PLUGIN_ROOT,
    env,
    input: JSON.stringify({
      conversationId: "conv-agy-allow",
      workspacePaths: [repo],
      transcriptPath,
      cwd: repo,
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      fullyIdle: true
    })
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), {});
});
