import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { plainRead } from "./shell.mjs";
import { BASH_FACTS, bashFacts } from "./bash-facts.mjs";
import { insideFolder, samePath } from "./paths.mjs";
import { commandText, readSession } from "./transcript.mjs";

/**
 * Turns a hook's input into the state Jev reads. Only facts live here:
 * parsing, file listings, and the session log. Every judgement about what a
 * request or a command means is Jev's, except the explicit rules in rules.mjs.
 */

/** Codex puts the model in the hook input; Claude Code only records it in the transcript. */
export function harnessOf(input, { withModel = true } = {}) {
  if (input.model_provider === "gemini-cli" || input.model_provider === "antigravity") return { harness: input.model_provider === "gemini-cli" ? "Gemini CLI" : "Antigravity CLI", model: input.model ? String(input.model) : null };
  if (input.model_provider === "opencode") return { harness: "OpenCode", model: input.model ? String(input.model) : null };
  if (input.model_provider === "meta") return { harness: "Muse Code", model: input.model ? String(input.model) : null };
  const transcript = input.transcript_path ?? "";
  // Claude Code now names the model on some events too, so its transcript path decides first.
  if (/[\\/]\.claude[\\/]projects[\\/]/.test(transcript)) {
    return { harness: "Claude Code", model: input.model ? String(input.model) : withModel ? tailModel(transcript) : null };
  }
  const model = input.model ? String(input.model) : null;
  // Codex also sends `permission_mode` on newer builds; recognize Codex before falling back to `permission_mode`.
  const codex = /[\\/]\.codex[\\/]/.test(transcript) || "turn_id" in input || Boolean(model && !/^claude\b/i.test(model));
  if (codex) return { harness: "Codex", model };
  if ("permission_mode" in input) {
    return { harness: "Claude Code", model: model ?? (withModel ? tailModel(transcript) : null) };
  }
  return { harness: "Codex", model };
}

/** The model from the end of a Claude Code transcript, without reading a long file whole. */
export function tailModel(path, bytes = 262144) {
  if (!path || !existsSync(path)) return null;
  let fd;
  try {
    const size = statSync(path).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fd = openSync(path, "r");
    readSync(fd, buf, 0, len, size - len);
    const found = [...buf.toString("utf8").matchAll(/"model":"(claude-[^"]+)"/g)].map((m) => m[1]).filter((m) => !/synthetic/.test(m));
    return found.at(-1) ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Prompts the harness writes itself (a background agent finishing, a slash command's output): not a person's request. */
const HARNESS_WRAPPER = /^\s*<(task-notification|system-reminder|command-name|command-message|command-args|local-command-[a-z]+|subagent_notification|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)\b/;
export const harnessWritten = (prompt) => HARNESS_WRAPPER.test(String(prompt ?? ""));

/** Started by another agent: a broker job, or a headless CLI call that set AGENT_CALL_DEPTH. */
export function originOf(prompt, env = process.env) {
  if (env.BROKER_JOB_ID !== undefined || env.BROKER_DEPTH !== undefined || Number(env.AGENT_CALL_DEPTH) > 0) return "agent";
  return /^\s*\[[\w-]*(agent|broker)[\w-]*\]/i.test(String(prompt ?? "")) ? "agent" : "person";
}

/** A worker's first prompt identifies the session without a model call. */
export const WORKER_MARKER = "You were called by another agent. Do this task yourself.";
export function isWorkerPrompt(prompt, env = process.env) {
  const normalized = (text) => String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const marker = normalized(env.JEVIS_WORKER_MARKER || WORKER_MARKER);
  return originOf(prompt, env) === "agent" || Boolean(marker && normalized(requestText(prompt)).includes(marker));
}

/** The user's words without the harness's attachment preamble and image tags. */
export function requestText(prompt) {
  const text = String(prompt ?? "");
  const mine = text.match(/## My request:\s*([\s\S]*)$/);
  return (mine ? mine[1] : text).replace(/<image\b[^>]*>(\s*<\/image>)?/g, "").replace(/&#x20;/g, " ").trim();
}

/** Attachment names: Codex's "## name: /path" lines, <image name=…> tags, and Claude Code's [Image #n]. */
export function attachmentNames(prompt) {
  const text = String(prompt ?? "");
  const names = [
    ...[...text.matchAll(/^##\s+([^\n]*?):\s+\/[^\n]*$/gm)].map((m) => m[1]),
    ...[...text.matchAll(/<image name=(?:\[([^\]]+)\]|([^\s>]+))/g)].map((m) => m[1] ?? m[2]),
    ...[...text.matchAll(/\[(Image #\d+)\]/g)].map((m) => m[1]),
  ];
  return [...new Set(names.filter((n) => n && n !== "My request"))];
}

/** The folder the agent works in: is it a repository, and what is at its top level. */
export function workspaceOf(cwd) {
  if (!cwd) return { git: false, files: [], empty: true };
  let git = false;
  for (let d = cwd; d && d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, ".git"))) {
      git = true;
      break;
    }
  }
  let files = [];
  try {
    files = readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") || e.name === ".github")
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
  } catch {
    /* gone or unreadable */
  }
  return { git, files: files.slice(0, 40), empty: files.length === 0 };
}

const clip = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** What a tool call is about to do, short enough for Jev to read in full. */
/**
 * What a tool call does, as Jev reads it. Edits show only what they add: a
 * slop check must judge the new lines, not the ones an edit removes or keeps.
 */
export const EDIT_CLIP = 4000;
export function toolInput(tool, input) {
  if (input == null) return "";
  if (typeof input === "string") return clip(input, 1500);
  if (typeof input.command === "string") return clip(input.command, EDIT_CLIP);
  if (Array.isArray(input.command)) return clip(input.command.at(-1), EDIT_CLIP);
  if (input.file_path || input.notebook_path) {
    const body = input.content ?? input.new_string ?? input.new_source ?? (Array.isArray(input.edits) ? input.edits.map((e) => e.new_string).join("\n…\n") : "");
    return clip(`${tool} ${input.file_path ?? input.notebook_path}\n${body}`, EDIT_CLIP);
  }
  if (typeof input.input === "string") return clip(patchAdditions(input.input), EDIT_CLIP); // apply_patch
  return clip(JSON.stringify(input), 1500);
}

/**
 * Facts code can compute exactly, so no entry has to ask Jev for them:
 * em_dash, the character itself (Jev confuses it with an en dash);
 * ran_before, whether this session already ran this exact command; and
 * plain_read, a shell command that provably only reads (see shell.mjs). An
 * input clipped for display (it ends in the clip mark) is never a plain read:
 * the part that was cut is unseen. Bash effect marks are true/false/null;
 * only a proven false may gate a relevant lesson out (see bash-facts.mjs).
 */
export const inputMarks = (input, { tool = null, ranBefore = false } = {}) => {
  const text = String(input ?? "");
  const facts = tool === "Bash" ? bashFacts(text) : Object.fromEntries(BASH_FACTS.map((key) => [key, key === "writes_file" && ["Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch"].includes(tool) ? true : null]));
  // A Bash script or copy can write unseen/generated characters even when
  // its source has none. Absence in command text is not absence in output.
  const emDash = /\u2014/.test(text) ? true : text.endsWith("…") || tool === "Bash" && facts.writes_file !== false ? null : false;
  return { em_dash: emDash, ran_before: ranBefore,
    plain_read: tool === "Bash" && !text.endsWith("…") && plainRead(text) && BASH_FACTS.every((key) => facts[key] === false), ...facts };
};

/** A command's identity for ran_before: whitespace-insensitive, and short enough to keep a session's worth. */
export const commandKey = (command) => createHash("sha256").update(String(command ?? "").replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);

/** An apply_patch body reduced to its file headers and added lines. */
export function patchAdditions(patch) {
  const out = [];
  for (const line of patch.split(/\r?\n/)) {
    if (/^\*\*\* (Add|Update|Delete) File: /.test(line) || /^\*\*\* Move to: /.test(line)) out.push(line);
    else if (line.startsWith("+")) out.push(line.slice(1));
  }
  return out.join("\n");
}

export const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|html|css|scss)$/;
export const TEST_PATH = /(\.(test|spec|stories)\.[cm]?[jt]sx?$|(^|\/)(__tests__|tests?|__mocks__|e2e)\/)/;

function describe(it, cwd) {
  if (it.type === "CommandExecution") return `${it.attempted ? "attempted, " : it.completed === false ? "running, " : it.success === true && it.exit_code == null ? "succeeded, " : it.success === false ? "failed, " : ""}exit ${it.exit_code ?? "?"}: ${clip(commandText(it).replace(/\s+/g, " "), 180)}`;
  if (it.type === "McpToolCall") {
    const args = it.arguments && typeof it.arguments === "object" ? it.arguments : {};
    const what = [args.title, args.code ?? args.url ?? args.command ?? args.query].filter(Boolean).map(String).join(": ");
    return `tool ${it.server}.${it.tool}${what ? ` ${clip(what.replace(/\s+/g, " "), 180)}` : ""}`;
  }
  if (it.type === "ImageView") return `viewed image ${basename(it.path ?? "")}`;
  if (it.type === "SubAgentActivity" || it.type === "CollabAgentToolCall") return `ran a subagent${it.agent_type ? ` (${it.agent_type})` : ""}`;
  if (it.type === "FileChange") return `${it.success === false ? "failed edit" : it.attempted ? "attempted edit" : "edited"} ${changedPaths(it, cwd).join(", ")}`;
  return null;
}

function changedPaths(it, cwd) {
  const paths = Array.isArray(it.changes) ? it.changes.map((c) => c.path ?? "") : Object.keys(it.changes ?? {});
  return paths.filter(Boolean).map((p) => {
    const nested = cwd && isAbsolute(p) && insideFolder(p, cwd) && (process.platform === "win32" || p !== cwd);
    const file = nested ? relative(cwd, p) : p;
    return process.platform === "win32" ? file.replaceAll("\\", "/") : file;
  });
}

/** Execution time is never the post-handler receipt time. Legacy transcript
 * rows have a completion point but no start; that alone cannot prove a check
 * did not overlap a later edit. Hook attempts provide a start lower bound.
 */
function executionTime(row) {
  const time = (value) => Number.isFinite(value) && value >= 0 ? value : null;
  return {
    start: time(row.execution?.start ?? (row.it.attempted ? row.t : null)),
    end: time(row.execution?.end ?? (!row.it.attempted && row.it.completed !== false && row.receivedAt == null ? row.t : null)),
  };
}

/** What this turn edited and checked, ordered by execution rather than receipt. */
export function turnEvidence(items, { since = 0, cwd = null } = {}) {
  const turn = items.filter((row) => !since || Math.max(row.t ?? 0, row.receivedAt ?? 0, executionTime(row).end ?? 0) >= since);
  const edits = turn.filter(({ it }) => it.type === "FileChange" && it.success !== false && it.completed !== false);
  const editTimes = edits.map((row) => executionTime(row).end);
  const lastEditAt = edits.length && editTimes.every((t) => t !== null) ? Math.max(...editTimes) : null;
  const files = [...new Set(edits.flatMap(({ it }) => changedPaths(it, cwd)))];
  const actions = (list) => list.map(({ it }) => describe(it, cwd)).filter(Boolean);
  const after = lastEditAt === null ? [] : turn.filter((row) => row.it.type !== "FileChange" && (executionTime(row).start ?? executionTime(row).end ?? -1) > lastEditAt);
  return {
    edited: edits.length > 0,
    last_edit_at: lastEditAt,
    files_changed: files.slice(0, 20),
    files_changed_count: files.length,
    ui_files_changed: files.filter((f) => UI_FILE.test(f) && !TEST_PATH.test(f)).slice(0, 10),
    actions_after_last_edit: actions(after).slice(-15),
    recent_actions: actions(turn).slice(-12),
    commands_run: turn.filter(({ it }) => it.type === "CommandExecution").length,
    checks_after_last_edit: !edits.length ? [] : checkEvidence(turn, lastEditAt),
    used_subagents: turn.some(({ it }) => it.type === "SubAgentActivity" || it.type === "CollabAgentToolCall"),
  };
}

function checkEvidence(items, lastEditAt) {
  return items.filter((row) => row.it.type === "CommandExecution" && inputMarks(commandText(row.it), { tool: "Bash" }).runs_tests === true && (lastEditAt === null || executionTime(row).end === null || executionTime(row).end > lastEditAt)).slice(-15).map((row) => {
    const { it } = row;
    const { start, end } = executionTime(row);
    const after = lastEditAt !== null && start !== null && end !== null && start > lastEditAt && end >= start;
    return { command: clip(commandText(it), 180), success: !after || it.attempted || it.completed === false ? null : it.success ?? (Number.isInteger(it.exit_code) ? it.exit_code === 0 : null), exit_code: it.exit_code ?? null };
  });
}

/** Hook completions supplement transcripts and replace matching attempts.
 * Call ids win; otherwise match the latest identical operation, not every
 * earlier invocation of a repeated check. Retain failures and execution time.
 */
export function mergeToolResults(items, results) {
  const merged = [...items];
  for (const row of results) {
    const same = (other) => {
      if (row.it.id && other.it.id) return row.it.id === other.it.id;
      if (row.it.type !== other.it.type) return false;
      if (row.it.type === "CommandExecution") return commandText(row.it) === commandText(other.it);
      if (row.it.type === "FileChange") return JSON.stringify(row.it.changes) === JSON.stringify(other.it.changes);
      return false;
    };
    const index = merged.findLastIndex((other) => same(other) && (row.it.id && row.it.id === other.it.id || other.it.attempted || other.it.exit_code == null || Math.abs((row.receivedAt ?? row.t) - (other.receivedAt ?? other.t)) < 2000));
    if (index >= 0) {
      const prior = merged[index];
      const before = executionTime(prior), after = executionTime(row);
      const execution = { start: before.start ?? after.start, end: before.end ?? after.end };
      merged[index] = { ...prior, ...row, t: execution.end ?? execution.start, execution, it: { ...prior.it, ...row.it, attempted: false } };
    } else merged.push(row);
  }
  return merged.sort((a, b) => (a.t ?? executionTime(a).end ?? executionTime(a).start ?? 0) - (b.t ?? executionTime(b).end ?? executionTime(b).start ?? 0));
}

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "__pycache__"]);

/**
 * Files under `root` modified since `since`: what the turn wrote however it
 * wrote it (a heredoc, a script, a JavaScript exec), which the session log
 * only records for patch and edit tools. Bounded, skips dependency and hidden
 * folders, and never walks the home folder itself.
 */
export function touchedFiles(root, since, { limit = 5000, depth = 5 } = {}) {
  if (!root || !since || samePath(root, homedir()) || !existsSync(root)) return [];
  const out = [];
  let seen = 0;
  const walk = (dir, level) => {
    if (level > depth || seen > limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > limit) return;
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path, level + 1);
      else if (e.isFile()) {
        try {
          if (statSync(path).mtimeMs >= since) out.push(process.platform === "win32" ? relative(root, path).replaceAll("\\", "/") : relative(root, path));
        } catch {
          /* gone since the listing */
        }
      }
    }
  };
  walk(root, 0);
  return out;
}

/** Turn evidence plus files the log missed because a command, not an edit tool, wrote them. */
export function withTouched(evidence, cwd, since, items = []) {
  const touched = touchedFiles(cwd, since);
  const extra = touched.filter((f) => !evidence.files_changed.includes(f));
  let lastEditAt = evidence.last_edit_at ?? 0;
  for (const file of touched) {
    try { lastEditAt = Math.max(lastEditAt, statSync(join(cwd, file)).mtimeMs); } catch { /* gone */ }
  }
  if (!extra.length && lastEditAt === (evidence.last_edit_at ?? 0)) return evidence;
  const ui = extra.filter((f) => UI_FILE.test(f) && !TEST_PATH.test(f));
  const unknownEdit = evidence.edited && evidence.last_edit_at === null;
  const after = unknownEdit ? [] : items.filter((row) => row.it.type !== "FileChange" && (executionTime(row).start ?? executionTime(row).end ?? -1) > lastEditAt);
  return {
    ...evidence,
    edited: true,
    last_edit_at: unknownEdit ? null : lastEditAt,
    actions_after_last_edit: after.map(({ it }) => describe(it, cwd)).filter(Boolean).slice(-15),
    checks_after_last_edit: checkEvidence(items, unknownEdit ? null : lastEditAt),
    files_changed: [...evidence.files_changed, ...extra].slice(0, 20),
    files_changed_count: evidence.files_changed_count + extra.length,
    ui_files_changed: [...evidence.ui_files_changed, ...ui].slice(0, 10),
    files_written_by_commands: extra.slice(0, 20),
  };
}

/** The session's items from byte `from` (where this turn began), subagents since `since`; null when there is no readable log. */
export function sessionItems(path, { from = 0, since = 0 } = {}) {
  try {
    return path ? readSession(path, { from, since }).items : null;
  } catch {
    return null;
  }
}

/** A transcript's current size: the prompt hook records it so the Stop hook reads only this turn. */
export function transcriptSize(path) {
  try {
    return path ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

/** The last thing the agent said, when the harness does not send it. */
export function lastAgentMessage(items) {
  for (let i = (items?.length ?? 0) - 1; i >= 0; i -= 1) {
    const { it } = items[i];
    if (it.type === "AgentMessage") return (it.content ?? []).map((c) => c.text ?? "").join("");
  }
  return "";
}

/** When the current turn began, from the log: the last user message. */
export function lastUserMessageAt(items) {
  for (let i = (items?.length ?? 0) - 1; i >= 0; i -= 1) if (items[i].it.type === "UserMessage") return items[i].t;
  return 0;
}

export { clip };

/** The turn's raw commands and tool arguments, where a reviewer looks for the local URL the agent served or opened. */
export function turnTexts(items, { since = 0 } = {}) {
  const out = [];
  for (const { it, t } of items ?? []) {
    if (since && (t || 0) < since) continue;
    if (it.type === "CommandExecution") out.push(commandText(it), String(it.aggregated_output ?? "").slice(-4000));
    else if (it.type === "McpToolCall" && it.arguments) out.push(JSON.stringify(it.arguments));
  }
  return out.filter(Boolean);
}

/**
 * Muse Code sends Claude-shaped hook payloads with its own tool names and no
 * transcript. Its calls are renamed to the Claude tools the wiki's lessons name.
 */
export function museTool(name, input = {}) {
  if (name === "bash") return { tool: "Bash", input: { command: input.command ?? "" } };
  if (name === "write_file") return { tool: "Write", input: { file_path: input.path, content: input.content } };
  if (name === "edit_file") return { tool: "Edit", input: { file_path: input.path, old_string: input.find, new_string: input.replace } };
  return { tool: name, input };
}

/**
 * One tool call as a session-log item, for harnesses that send no transcript:
 * the Stop hook builds its evidence from these instead.
 */
export function hookItem(tool, input = {}) {
  if (tool === "Bash") return { type: "CommandExecution", command: input.command ?? "" };
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) return input.file_path || input.path || input.notebook_path ? { type: "FileChange", changes: [{ path: input.file_path ?? input.path ?? input.notebook_path }] } : null;
  if (tool === "apply_patch") {
    const paths = [...String(typeof input === "string" ? input : input.input ?? input.patch ?? input.command ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1].trim());
    return paths.length ? { type: "FileChange", changes: paths.map((path) => ({ path })) } : null;
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) return { type: "McpToolCall", server: mcp[1], tool: mcp[2], arguments: input };
  if (tool === "subagent_spawn") return { type: "SubAgentActivity" };
  return null;
}
