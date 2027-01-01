import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * OpenCode plugin. OpenCode has no command hooks, so this runs the same
 * `jevis hook <kind>` command from its plugin events. Every failure is
 * swallowed: a broken hook must never break the session.
 */
const CLI = fileURLToPath(new URL("../bin/jevis.mjs", import.meta.url));
const TIMEOUT_MS = { stop: 420_000 };
const MAX_OUTPUT = 65_536;
const ERROR_TAIL = 16_384;

// OpenCode may itself run on a bundled runtime, so process.execPath is not always Node.
const nodePath = () => [join(homedir(), ".local/bin/node")].find(existsSync) ?? "node";

export function runJevis(kind, input) {
  return new Promise((done) => {
    const child = spawn(nodePath(), [CLI, "hook", kind], { stdio: ["pipe", "pipe", "ignore"], cwd: input.cwd });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS[kind] ?? 10_000);
    child.stdout.on("data", (data) => {
      output += data;
      if (output.length > MAX_OUTPUT) child.kill("SIGKILL");
    });
    child.stdin.on("error", () => {});
    child.on("error", () => { clearTimeout(timer); done(null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      try { done(code === 0 && output ? JSON.parse(output) : null); } catch { done(null); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

/** OpenCode's tools under the Claude names that lessons and tips use. */
export function openCodeTool(name, input = {}, cwd = "") {
  if (name === "shell" || name === "bash") return { tool_name: "Bash", tool_input: input };
  if (name === "write" || name === "edit") {
    const path = input.file_path ?? input.filePath ?? input.path;
    return { tool_name: name === "write" ? "Write" : "Edit", tool_input: { ...input, file_path: path && resolve(cwd, path), old_string: input.old_string ?? input.oldString, new_string: input.new_string ?? input.newString } };
  }
  if (name === "patch" || name === "apply_patch") return { tool_name: "apply_patch", tool_input: { input: input.input ?? input.patch ?? input.patchText ?? "" } };
  return { tool_name: name, tool_input: input };
}

/** Status only, from structured fields. Output text never counts as a result. */
export function openCodeReceipt(event) {
  if (event.status === "error") return { success: false, is_error: true };
  if (event.tool === "shell" || event.tool === "bash") {
    const output = event.result?.output && typeof event.result.output === "object" ? event.result.output : {};
    const metadata = event.result?.metadata ?? {};
    return { exit_code: output.exitCode ?? metadata.exit, status: metadata.status, interrupted: Boolean(output.signal || metadata.signal || output.timeout || metadata.timeout) };
  }
  return ["edit", "write", "patch", "apply_patch"].includes(event.tool) ? { success: true } : {};
}

/** Why a call failed, which Jevis scans for a busy port. Null unless it failed by status or exit code. */
export function openCodeError(event) {
  if (event.status === "error") return event.error?.message ?? null;
  const text = event.result?.output?.output;
  return openCodeReceipt(event).exit_code && typeof text === "string" ? text.slice(-ERROR_TAIL) : null;
}

/** The text of the newest assistant message, which is what the user reads. */
export function finalMessage(messages) {
  const last = messages.findLast((m) => m.type === "assistant");
  return (last?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
}

export async function setup(ctx, run = runJevis) {
  const states = new Map();
  const calls = new Map(); // running tool call -> the user turn and time it started
  const stateFor = (id) => {
    if (!states.has(id)) {
      if (states.size >= 256) states.delete(states.keys().next().value);
      states.set(id, { notes: [], started: false });
    }
    return states.get(id);
  };
  const sessionOf = async (event) => {
    const response = await ctx.session.get({ sessionID: event.sessionID });
    return response.data ?? response;
  };
  const payload = (event, hook, session) => {
    const directory = session.location?.directory ?? ctx.location.directory;
    const workdir = ["shell", "bash"].includes(event.tool) && event.input?.workdir;
    return {
      session_id: `opencode:${event.sessionID}`, hook_event_name: hook, model_provider: "opencode",
      cwd: workdir ? resolve(directory, workdir) : directory,
      model: session.model?.id, turn_id: states.get(event.sessionID)?.turn, tool_use_id: event.id,
    };
  };
  const addNotes = (state, result) => {
    const note = result?.hookSpecificOutput?.additionalContext;
    if (note && !state.notes.includes(note)) state.notes = [...state.notes, note].slice(-4);
  };
  const safe = (callback) => async (event) => { try { await callback(event); } catch { /* fail open */ } };

  const registrations = [
    await ctx.session.hook("prompt", safe(async (event) => {
      const state = stateFor(event.sessionID);
      state.notes = [];
      state.turn = event.messageID;
      const input = payload(event, "UserPromptSubmit", await sessionOf(event));
      if (!state.started) {
        state.started = true;
        addNotes(state, await run("session", { ...input, hook_event_name: "SessionStart" }));
      }
      addNotes(state, await run("prompt", { ...input, prompt: event.prompt.text ?? "" }));
    })),
    await ctx.session.hook("context", (event) => {
      for (const text of states.get(event.sessionID)?.notes ?? []) event.system.push({ type: "text", text });
    }),
    // OpenCode reports compaction before it happens, so tips are allowed again from here on.
    await ctx.session.hook("compaction", safe(async (event) => {
      const state = stateFor(event.sessionID);
      state.notes = [];
      addNotes(state, await run("session", { ...payload(event, "SessionStart", await sessionOf(event)), source: "compact" }));
    })),
    await ctx.tool.hook("execute.before", safe(async (event) => {
      const input = payload(event, "PreToolUse", await sessionOf(event));
      if (calls.size >= 1000) calls.delete(calls.keys().next().value);
      const call = { turn: input.turn_id };
      calls.set(`${event.sessionID}:${event.id}`, call);
      addNotes(stateFor(event.sessionID), await run("tool", { ...input, ...openCodeTool(event.tool, event.input, input.cwd) }));
      call.start = Date.now(); // the tool runs once this hook returns
    })),
    await ctx.tool.hook("execute.after", safe(async (event) => {
      const end = Date.now();
      const failed = event.status === "error";
      const input = payload(event, failed ? "PostToolUseFailure" : "PostToolUse", await sessionOf(event));
      const key = `${event.sessionID}:${event.id}`;
      const call = calls.get(key);
      calls.delete(key);
      input.turn_id = call?.turn;
      await run("post", { ...input, execution: { start: call?.start ?? null, end }, ...openCodeTool(event.tool, event.input, input.cwd), tool_response: openCodeReceipt(event), error: openCodeError(event) ?? undefined });
    })),
    // A message added here runs in the same turn instead of the session going idle.
    await ctx.session.hook("experimental.idle", safe(async (event) => {
      // Its own background work wakes the session and this hook again.
      if (event.background?.some((job) => job.sessionID === event.sessionID)) return;
      const session = await sessionOf(event);
      if (session.parentID) return; // a subagent answers to its parent, not the user
      const response = await ctx.session.context({ sessionID: event.sessionID });
      const last = finalMessage(response.data ?? response);
      if (!last) return;
      const result = await run("stop", { ...payload(event, "Stop", session), last_assistant_message: last });
      if (result?.decision === "block") await ctx.session.synthetic({ sessionID: event.sessionID, text: result.reason, description: "Jevis check" });
    })),
  ];
  return async () => {
    await Promise.all(registrations.map((registration) => registration.dispose()));
    states.clear();
    calls.clear();
  };
}

export default { id: "jevis", setup };
