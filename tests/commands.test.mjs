import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

function readJson(relativePath) {
  return JSON.parse(read(relativePath));
}

test("Antigravity plugin manifest, MCP config, hooks, and rules are properly structured", () => {
  const manifest = readJson("plugin.json");
  assert.equal(manifest.name, "codex");
  assert.equal(typeof manifest.version, "string");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, manifest.logo)), true);

  const mcpConfig = readJson("mcp_config.json");
  assert.equal(mcpConfig.mcpServers.codex.command, "node");
  assert.deepEqual(mcpConfig.mcpServers.codex.args, ["${PLUGIN_ROOT}/scripts/mcp-server.mjs"]);
  assert.equal(mcpConfig.mcpServers.codex.env, undefined);

  const hooks = readJson("hooks.json");
  assert.equal(Array.isArray(hooks["codex-session"].SessionStart), true);
  assert.equal(Array.isArray(hooks["codex-stop-review-gate"].Stop), true);
  assert.match(hooks["codex-session"].SessionStart[0].command, /session-lifecycle-hook\.mjs SessionStart/);
  assert.match(hooks["codex-stop-review-gate"].Stop[0].command, /stop-review-gate-hook\.mjs/);

  const rules = read("rules/AGENTS.md");
  assert.match(rules, /codex-rescue/);
  assert.match(rules, /invoke_subagent/);
  assert.match(rules, /Never automatically edit files/i);
});

test("expected slash-command skills and hidden internal skills are present", () => {
  const skillDirs = fs.readdirSync(path.join(PLUGIN_ROOT, "skills")).sort();
  assert.deepEqual(skillDirs, [
    "codex-adversarial-review",
    "codex-cancel",
    "codex-cli-runtime",
    "codex-rescue",
    "codex-result",
    "codex-result-handling",
    "codex-review",
    "codex-setup",
    "codex-status",
    "codex-transfer",
    "gpt-5-4-prompting"
  ]);

  for (const internalSkill of ["codex-cli-runtime", "codex-result-handling", "gpt-5-4-prompting"]) {
    const content = read(`skills/${internalSkill}/SKILL.md`);
    assert.match(content, /^disable-slash-command:\s*true$/m, `${internalSkill} should hide itself from slash menu`);
  }
});

test("review skill stays strictly review-only and uses codex_review MCP tool", () => {
  const source = read("skills/codex-review/SKILL.md");
  assert.match(source, /ask_question/);
  assert.match(source, /codex_review/);
  assert.match(source, /review-only/i);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /verbatim/i);
  assert.match(source, /\(Recommended\)/);
  assert.match(source, /\/codex-adversarial-review/);
});

test("adversarial review skill stays strictly review-only and uses codex_adversarial_review MCP tool", () => {
  const source = read("skills/codex-adversarial-review/SKILL.md");
  assert.match(source, /ask_question/);
  assert.match(source, /codex_adversarial_review/);
  assert.match(source, /review-only/i);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /focus/i);
  assert.match(source, /\/codex-review/);
});

test("rescue skill routes through the native codex-rescue subagent without recursion", () => {
  const rescue = read("skills/codex-rescue/SKILL.md");
  const agent = read("agents/codex-rescue.md");
  const runtimeSkill = read("skills/codex-cli-runtime/SKILL.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

  assert.match(rescue, /invoke_subagent/);
  assert.match(rescue, /TypeName.*codex-rescue/);
  assert.match(rescue, /codex_task_resume_candidate/);
  assert.match(rescue, /ask_question/);
  assert.match(rescue, /Continue current Codex thread/);
  assert.match(rescue, /Start a new Codex thread/);
  assert.match(rescue, /verbatim/i);
  assert.match(rescue, /Do not re-enter `\/codex-rescue` recursively/i);

  assert.match(agent, /^name:\s*codex-rescue$/m);
  assert.match(agent, /^subagent:\s*true$/m);
  assert.match(agent, /^mainAgent:\s*false$/m);
  assert.match(agent, /thin forwarding wrapper/i);
  assert.match(agent, /codex_task/);
  assert.match(agent, /gpt-5\.3-codex-spark/);
  assert.match(agent, /gpt-5-4-prompting/);
  assert.match(agent, /Do not inspect the repository/i);

  assert.match(runtimeSkill, /codex_task/);
  assert.match(runtimeSkill, /gpt-5\.3-codex-spark/);

  assert.match(readme, /`codex-rescue` subagent/i);
  assert.match(readme, /### `\/codex-setup`/);
  assert.match(readme, /### `\/codex-review`/);
  assert.match(readme, /### `\/codex-adversarial-review`/);
  assert.match(readme, /### `\/codex-rescue`/);
  assert.match(readme, /### `\/codex-transfer`/);
  assert.match(readme, /### `\/codex-status`/);
  assert.match(readme, /### `\/codex-result`/);
  assert.match(readme, /### `\/codex-cancel`/);
});

test("transfer, status, result, cancel, and setup skills map cleanly to MCP tools", () => {
  const setup = read("skills/codex-setup/SKILL.md");
  const transfer = read("skills/codex-transfer/SKILL.md");
  const status = read("skills/codex-status/SKILL.md");
  const result = read("skills/codex-result/SKILL.md");
  const cancel = read("skills/codex-cancel/SKILL.md");
  const resultHandling = read("skills/codex-result-handling/SKILL.md");

  assert.match(setup, /codex_setup/);
  assert.match(setup, /--enable-review-gate/);
  assert.match(setup, /npm install -g @openai\/codex/);
  assert.match(setup, /codex login/);

  assert.match(transfer, /codex_transfer/);
  assert.match(transfer, /codex resume <session-id>/);

  assert.match(status, /codex_status/);
  assert.match(result, /codex_result/);
  assert.match(cancel, /codex_cancel/);

  assert.match(resultHandling, /do not turn a failed or incomplete Codex run into an Antigravity-side implementation attempt/i);
  assert.match(resultHandling, /Auto-applying fixes from a review is strictly forbidden/i);
});
