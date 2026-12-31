import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SERVER = path.join(ROOT, "plugins", "codex", "scripts", "mcp-server.mjs");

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

class McpTestClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.exitPromise = new Promise((resolve) => {
      proc.on("exit", (code, signal) => resolve({ code, signal }));
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    this.rl = readline.createInterface({ input: proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      const message = JSON.parse(trimmed);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const handler = this.pending.get(message.id);
        this.pending.delete(message.id);
        handler.resolve(message);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method} (stderr: ${this.stderr})`));
      }, 15000);
      this.pending.set(id, {
        resolve(message) {
          clearTimeout(timer);
          resolve(message);
        }
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close() {
    this.rl.close();
    this.proc.stdin.end();
    return this.exitPromise;
  }
}

function startMcpServer({ cwd, env }) {
  const proc = spawn(process.execPath, [MCP_SERVER], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"]
  });
  return new McpTestClient(proc);
}

test("MCP server negotiates initialize, lists all 9 Codex tools, and exits cleanly on stdin close", async () => {
  const binDir = makeTempDir();
  const pluginData = makeTempDir();
  installFakeCodex(binDir);

  const client = startMcpServer({
    cwd: ROOT,
    env: {
      ...buildEnv(binDir),
      PLUGIN_DATA: pluginData
    }
  });

  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "codex");
    assert.deepEqual(init.result.capabilities, { tools: {} });

    client.notify("notifications/initialized", {});

    const ping = await client.request("ping");
    assert.deepEqual(ping.result, {});

    const listed = await client.request("tools/list");
    const toolNames = listed.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(toolNames, [
      "codex_adversarial_review",
      "codex_cancel",
      "codex_result",
      "codex_review",
      "codex_setup",
      "codex_status",
      "codex_task",
      "codex_task_resume_candidate",
      "codex_transfer"
    ]);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0, client.stderr);
  }
});

test("MCP server runs setup, review, adversarial review, task, resume candidate, status, result, and Antigravity transfer", async () => {
  const binDir = makeTempDir();
  const pluginData = makeTempDir();
  const repo = createCommittedRepo({
    "src/app.js": "export function load(items) { return items[0]; }\n"
  });
  fs.writeFileSync(path.join(repo, "src/app.js"), "export function load(items) { return items[0].name; }\n", "utf8");

  installFakeCodex(binDir, "review-ok");

  const transcriptPath = path.join(makeTempDir(), "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nInvestigate null crash in src/app.js\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Found missing empty array check in src/app.js.",
        tool_calls: [{ name: "edit_file", args: { Path: path.join(repo, "src/app.js") } }]
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const client = startMcpServer({
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      PLUGIN_DATA: pluginData,
      CODEX_COMPANION_SESSION_ID: "agy-conv-1"
    }
  });

  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    // 1. Setup + enable review gate
    const setupRes = await client.request("tools/call", {
      name: "codex_setup",
      arguments: { cwd: repo, enableReviewGate: true, format: "json" }
    });
    assert.equal(setupRes.result.isError, undefined);
    const setupPayload = JSON.parse(setupRes.result.content[0].text);
    assert.equal(setupPayload.ready, true);
    assert.equal(setupPayload.reviewGateEnabled, true);

    // 2. Native review (foreground)
    const reviewRes = await client.request("tools/call", {
      name: "codex_review",
      arguments: { cwd: repo }
    });
    assert.equal(reviewRes.result.isError, undefined);
    assert.match(reviewRes.result.content[0].text, /# Codex Review/);
    assert.match(reviewRes.result.content[0].text, /Reviewed uncommitted changes/);

    // 3. Adversarial review (foreground with focus)
    const advRes = await client.request("tools/call", {
      name: "codex_adversarial_review",
      arguments: { cwd: repo, focus: "check empty arrays" }
    });
    assert.equal(advRes.result.isError, undefined);
    assert.match(advRes.result.content[0].text, /Missing empty-state guard/);

    // 4. Task (foreground with spark alias)
    const taskRes = await client.request("tools/call", {
      name: "codex_task",
      arguments: { cwd: repo, prompt: "Fix null dereference", write: true, model: "spark", effort: "medium" }
    });
    assert.equal(taskRes.result.isError, undefined);
    assert.ok(taskRes.result.content[0].text.length > 0);

    const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
    assert.equal(fakeState.lastTurnStart.model, "gpt-5.3-codex-spark");
    assert.equal(fakeState.lastTurnStart.effort, "medium");

    // 5. Resume candidate should now be available
    const candRes = await client.request("tools/call", {
      name: "codex_task_resume_candidate",
      arguments: { cwd: repo }
    });
    const candPayload = JSON.parse(candRes.result.content[0].text);
    assert.equal(candPayload.available, true);
    assert.equal(candPayload.candidate.threadId, fakeState.lastTurnStart.threadId);

    // 6. Status & result
    const statusRes = await client.request("tools/call", {
      name: "codex_status",
      arguments: { cwd: repo }
    });
    assert.match(statusRes.result.content[0].text, /# Codex Status/);

    const resultRes = await client.request("tools/call", {
      name: "codex_result",
      arguments: { cwd: repo }
    });
    assert.match(resultRes.result.content[0].text, /codex resume /);

    // 7. Transfer Antigravity transcript into persistent Codex thread
    const transferRes = await client.request("tools/call", {
      name: "codex_transfer",
      arguments: { cwd: repo, source: transcriptPath }
    });
    assert.equal(transferRes.result.isError, undefined);
    assert.match(transferRes.result.content[0].text, /Transferred the Antigravity session into a persistent Codex thread/);
    assert.match(transferRes.result.content[0].text, /codex resume thr_/);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0, client.stderr);
  }
});

test("MCP server supports background review launch and completion tracking via status --wait", async () => {
  const binDir = makeTempDir();
  const pluginData = makeTempDir();
  const repo = createCommittedRepo({ "a.js": "export const a = 1;\n" });
  fs.writeFileSync(path.join(repo, "a.js"), "export const a = 2;\n", "utf8");

  installFakeCodex(binDir, "review-ok");

  const client = startMcpServer({
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      PLUGIN_DATA: pluginData,
      CODEX_COMPANION_SESSION_ID: "agy-conv-bg"
    }
  });

  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const bgReview = await client.request("tools/call", {
      name: "codex_review",
      arguments: { cwd: repo, background: true }
    });
    assert.equal(bgReview.result.isError, undefined);
    const launchText = bgReview.result.content[0].text;
    const match = launchText.match(/started in the background as (review-[a-z0-9-]+)\./);
    assert.ok(match, `Expected background job id in: ${launchText}`);
    const jobId = match[1];

    const waited = await client.request("tools/call", {
      name: "codex_status",
      arguments: { cwd: repo, jobId, wait: true, timeoutMs: 10000, pollIntervalMs: 100, format: "json" }
    });
    const snapshot = JSON.parse(waited.result.content[0].text);
    assert.equal(snapshot.job.status, "completed");

    const finalRes = await client.request("tools/call", {
      name: "codex_result",
      arguments: { cwd: repo, jobId }
    });
    assert.match(finalRes.result.content[0].text, /Reviewed uncommitted changes/);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0, client.stderr);
  }
});
