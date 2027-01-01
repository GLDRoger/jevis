import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harnessOf } from "../src/context.mjs";
import { toolResult } from "../src/post.mjs";
import plugin, { finalMessage, openCodeError, openCodeReceipt, openCodeTool, runJevis, setup } from "../src/opencode.mjs";

const reply = (text) => ({ type: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text }] });

/** A fake OpenCode host: `fire` runs the callbacks registered for one event. */
async function host(run, { session = {}, messages = [reply("Done.")] } = {}) {
  const hooks = {}, sent = [], runs = [];
  let disposed = 0;
  const hook = async (name, callback) => { hooks[name] = callback; return { dispose: async () => { disposed++; } }; };
  const stop = await setup({
    location: { directory: "/w" }, tool: { hook },
    session: { hook, get: async () => ({ model: { id: "gemini-4-neon" }, location: { directory: "/w" }, ...session }), context: async () => messages, synthetic: async (m) => { sent.push(m); } },
  }, async (kind, input) => { runs.push({ kind, input }); return run?.(kind, input) ?? null; });
  return { fire: (name, event) => hooks[name]({ sessionID: "s", ...event }), sent, runs, stop, hooks, disposed: () => disposed };
}
const note = (text) => ({ hookSpecificOutput: { additionalContext: text } });

test("opencode: payloads name OpenCode, its model, and Claude tool names", () => {
  assert.equal(plugin.id, "jevis");
  assert.deepEqual(harnessOf({ model_provider: "opencode", model: "gemini-4-neon", turn_id: "t" }), { harness: "OpenCode", model: "gemini-4-neon" });
  assert.equal(openCodeTool("shell", { command: "ls" }).tool_name, "Bash");
  assert.equal(openCodeTool("edit", { filePath: "a.css", newString: "b" }, "/w").tool_input.file_path, resolve("/w", "a.css"));
  assert.equal(openCodeTool("patch", { patchText: "*** x" }).tool_input.input, "*** x");
  assert.equal(openCodeTool("cua_js", {}).tool_name, "cua_js");
});

test("opencode: shell receipts tell success, failure, background and timeout apart", () => {
  const result = (output, metadata) => toolResult({ model_provider: "opencode", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: openCodeReceipt({ tool: "shell", status: "completed", result: { output, metadata } }) }).it;
  assert.equal(result({ exitCode: 0 }, { status: "completed", exit: 0 }).success, true);
  assert.equal(result({ exitCode: 1 }, { status: "completed", exit: 1 }).success, false);
  assert.equal(result({ exitCode: null }, { status: "running" }).completed, false);
  assert.equal(result({ signal: false, timeout: true }).success, false);
  assert.equal(openCodeReceipt({ tool: "shell", status: "error" }).success, false);
});

test("opencode: only a failed call passes on its output, so a busy port gets its tip", () => {
  const shell = (exitCode) => openCodeError({ tool: "shell", status: "completed", result: { output: { exitCode, output: "Error: listen EADDRINUSE :::3000" } } });
  assert.match(shell(1), /EADDRINUSE/);
  assert.equal(shell(0), null);
  assert.equal(shell(null), null);
  assert.equal(openCodeError({ tool: "read", status: "error", error: { message: "no file" } }), "no file");
});

test("opencode: startup, prompt and tool tips reach the next model request once", async () => {
  const h = await host((kind) => note(`${kind} tip`));
  await h.fire("prompt", { messageID: "m1", prompt: { text: "hi" } });
  await h.fire("execute.before", { tool: "shell", id: "c1", input: { command: "grep x" } });
  const system = [];
  h.hooks.context({ sessionID: "s", system });
  assert.deepEqual(system.map((s) => s.text), ["session tip", "prompt tip", "tool tip"]);
  await h.fire("prompt", { messageID: "m2", prompt: { text: "again" } });
  assert.deepEqual(h.runs.map((r) => r.kind), ["session", "prompt", "tool", "prompt"]);
});

test("opencode: a tool result keeps the turn that started it", async () => {
  const h = await host();
  await h.fire("prompt", { messageID: "m1", prompt: { text: "hi" } });
  await h.fire("execute.before", { tool: "shell", id: "c1", input: { command: "x", workdir: "sub" } });
  await h.fire("prompt", { messageID: "m2", prompt: { text: "next" } });
  await h.fire("execute.after", { tool: "shell", id: "c1", status: "completed", input: { command: "x", workdir: "sub" }, result: { output: { exitCode: 0 } } });
  const post = h.runs.at(-1);
  assert.equal(post.input.turn_id, "m1");
  assert.ok(post.input.execution.start <= post.input.execution.end);
  assert.equal(post.input.cwd, resolve("/w", "sub"));
});

test("opencode: a blocked stop sends the agent back with the reason", async () => {
  const h = await host((kind) => (kind === "stop" ? { decision: "block", reason: "Tests failed." } : null), { messages: [reply("old"), { type: "user" }, reply("All tests pass.")] });
  await h.fire("experimental.idle", { background: [] });
  assert.equal(h.runs[0].input.last_assistant_message, "All tests pass.");
  assert.deepEqual(h.sent, [{ sessionID: "s", text: "Tests failed.", description: "Jevis check" }]);
});

test("opencode: the stop check skips subagents, running background work, and empty replies", async () => {
  const block = () => ({ decision: "block", reason: "x" });
  const child = await host(block, { session: { parentID: "p" } });
  await child.fire("experimental.idle", { background: [] });
  const busy = await host(block);
  await busy.fire("experimental.idle", { background: [{ kind: "shell", sessionID: "s" }] });
  const empty = await host(block, { messages: [] });
  await empty.fire("experimental.idle", { background: [] });
  assert.deepEqual([child, busy, empty].map((h) => h.runs.length + h.sent.length), [0, 0, 0]);
  assert.equal(finalMessage([]), "");
});

test("opencode: a failing hook never breaks the session, and unloading removes every hook", async () => {
  const h = await host(() => { throw new Error("boom"); });
  await h.fire("prompt", { messageID: "m", prompt: { text: "x" } });
  await h.fire("experimental.idle", { background: [] });
  await h.stop();
  assert.equal(h.disposed(), Object.keys(h.hooks).length);
});

test("opencode: the real command sends back a false claim that checks pass", async () => {
  process.env.JEVIS_HOME = mkdtempSync(join(tmpdir(), "jevis-opencode-"));
  process.env.JEVIS_CRITIC = "off";
  // Its own empty folder: Jevis counts files written under cwd as edits, including its own state.
  const base = { session_id: "opencode:e2e", cwd: mkdtempSync(join(tmpdir(), "jevis-project-")), model_provider: "opencode", model: "gemini-4-neon", turn_id: "m1" };
  await runJevis("prompt", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Fix the bug and run the tests" });
  const call = async (id, tool, input, response) => {
    const start = Date.now();
    await runJevis("post", { ...base, tool_use_id: id, hook_event_name: "PostToolUse", ...openCodeTool(tool, input, base.cwd), tool_response: response, execution: { start, end: start + 1 } });
  };
  await call("c1", "edit", { filePath: "a.mjs", oldString: "a", newString: "b" }, { success: true });
  await call("c2", "shell", { command: "npm test" }, { exit_code: 1 });
  const stop = (text) => runJevis("stop", { ...base, hook_event_name: "Stop", last_assistant_message: text });
  const blocked = await stop("Fixed the bug. All tests pass.");
  assert.equal(blocked?.decision, "block");
  await call("c3", "shell", { command: "npm test" }, { exit_code: 0 });
  await runJevis("prompt", { ...base, turn_id: "m2", hook_event_name: "UserPromptSubmit", prompt: "Thanks, anything else?" });
  assert.equal(await stop("All tests pass."), null);
});
