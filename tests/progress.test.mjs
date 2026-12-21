import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { WORKER_MARKER } from "../src/context.mjs";
import { onPost, onPrompt, onSession, onTool } from "../src/hooks.mjs";
import { NUDGES_ROOT } from "../src/nudges.mjs";
import { extractBashCandidates, formatProgressBlock, isProgressPath, isReadOnlyBash, loadActiveProgress, MAX_READ_BYTES, PROGRESS_MAX_AGE_MS, pruneProgressStates, SESSION_CONTEXT_BUDGET } from "../src/progress.mjs";
import { readLog } from "../src/state.mjs";

let home, cwd, scratch, prev;
const keys = ["JEVIS_HOME", "JEVIS_MODE", "JEVIS_JEV", "JEVIS_NUDGES", "JEVIS_NUDGES_DIR", "JEVIS_CRITIC", "JEVIS_WIKI", "JEVIS_DISABLE", "JEVIS_SCOPE"];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "jevis-progress-home-"));
  cwd = mkdtempSync(join(tmpdir(), "jevis-progress-repo-"));
  scratch = mkdtempSync(join(tmpdir(), "jevis-progress-scratch-"));
  mkdirSync(join(cwd, ".git"));
  prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { JEVIS_HOME: home, JEVIS_JEV: "off", JEVIS_CRITIC: "off", JEVIS_NUDGES: "on", JEVIS_NUDGES_DIR: NUDGES_ROOT, JEVIS_WIKI: join(home, "empty-wiki") });
  delete process.env.JEVIS_MODE;
  delete process.env.JEVIS_DISABLE;
  delete process.env.JEVIS_SCOPE;
});

afterEach(() => {
  for (const k of keys) prev[k] === undefined ? delete process.env[k] : (process.env[k] = prev[k]);
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const context = (r) => r?.hookSpecificOutput?.additionalContext ?? "";

test("isProgressPath: matches progress and out-of-repo plan names, rejects false positives", () => {
  const gitRoot = "/repo";
  for (const p of ["/tmp/PROGRESS.md", "/tmp/af-progress.md", "/tmp/myProgress.md", "/repo/PROGRESS.md", "/tmp/PLAN.md", "/tmp/myPlan.md", "/tmp/sprint_plan_v2.md"]) {
    assert.equal(isProgressPath(p, { gitRoot, platform: "darwin" }), true, p);
  }
  for (const p of [
    "/tmp/explanation.md",
    "/tmp/README.md",
    "/tmp/CHANGELOG.md",
    "/tmp/SKILL.md",
    "/tmp/AGENTS.md",
    "/tmp/CLAUDE.md",
    "/tmp/node_modules/progress.md",
    "/tmp/.git/progress.md",
    "/repo/docs/PLAN.md",
    "/repo/PLAN.md",
    "/tmp/progress.txt",
  ]) {
    assert.equal(isProgressPath(p, { gitRoot, platform: "darwin" }), false, p);
  }
});

test("extractBashCandidates: OS-independent POSIX/Windows parsing, heredocs, here-strings, order, cd", () => {
  const pxScratch = "/Users/test/scratch";
  const pxRepo = "/Users/test/repo";
  const realCmd = `export PATH="$HOME/.local/bin:$PATH"; R=${pxScratch}; E=${pxScratch}-ev; mkdir -p "$R"; cat > "$R/PROGRESS.md" <<'EOF'\n# Task\nSee ../ev/Walkthrough.md and /tmp/ignored-plan.md\nEOF`;
  const posixResult = extractBashCandidates(realCmd, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" });
  assert.deepEqual(posixResult.paths, [posix.join(pxScratch, "PROGRESS.md")]);
  assert.deepEqual(posixResult.unresolvedVars, []);

  // Assignment after heredoc is preserved (heredoc stripped once, not twice)
  const postHeredoc = `cat <<'EOF'\nhello\nEOF\nR=${pxScratch}; echo hi > "$R/PLAN.md"`;
  assert.deepEqual(extractBashCandidates(postHeredoc, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" }).paths, [posix.join(pxScratch, "PLAN.md")]);

  // Here-string `<<<` is NOT mistaken for a heredoc
  const hereString = `cat <<< "note" > ${pxScratch}/PROGRESS.md; echo more >> ${pxScratch}/PLAN.md`;
  assert.deepEqual(extractBashCandidates(hereString, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" }).paths, [posix.join(pxScratch, "PROGRESS.md"), posix.join(pxScratch, "PLAN.md")]);

  // Sequential variable reassignment does not retroactively rewrite earlier statements
  const sequential = `R=/tmp/first; echo a > "$R/PROGRESS.md"; R=/tmp/second; echo b > "$R/PLAN.md"`;
  assert.deepEqual(extractBashCandidates(sequential, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" }).paths, ["/tmp/first/PROGRESS.md", "/tmp/second/PLAN.md"]);

  // Dynamic reassignment clears stale value
  const dynamicClear = `R=/tmp/first; R=$(mktemp -d); echo b > "$R/PROGRESS.md"`;
  const dynRes = extractBashCandidates(dynamicClear, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" });
  assert.deepEqual(dynRes.paths, []);
  assert.deepEqual(dynRes.unresolvedVars, ["R"]);

  // `cd /tmp` updates relative resolution; ambiguous `cd "$D"` stops resolving relative paths
  assert.deepEqual(extractBashCandidates(`cd /tmp; echo hi > PROGRESS.md`, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" }).paths, ["/tmp/PROGRESS.md"]);
  assert.deepEqual(extractBashCandidates(`cd "$UNKNOWN"; echo hi > PROGRESS.md`, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" }).paths, []);

  // Unresolved extraction logs only variable name, never surrounding confidential prose
  const unresolved = extractBashCandidates(`echo "confidential secret text $DOC/PROGRESS.md"`, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" });
  assert.deepEqual(unresolved.paths, []);
  assert.deepEqual(unresolved.unresolvedVars, ["DOC"]);

  // Windows PowerShell & Git Bash
  const psCmd = `$R = 'C:\\Users\\n\\scratch'; Set-Content (Join-Path $R 'PROGRESS.md') 'hello'; Add-Content "$R\\PLAN.md" 'more'`;
  const winResult = extractBashCandidates(psCmd, { cwd: "C:\\repo", home: "C:\\Users\\n", gitRoot: "C:\\repo", platform: "win32" });
  assert.deepEqual(winResult.paths, ["C:\\Users\\n\\scratch\\PROGRESS.md", "C:\\Users\\n\\scratch\\PLAN.md"]);

  const gitBash = extractBashCandidates(`cat > /c/Users/n/scratch/PROGRESS.md`, { cwd: "C:\\repo", home: "C:\\Users\\n", gitRoot: "C:\\repo", platform: "win32" });
  assert.deepEqual(gitBash.paths, ["C:\\Users\\n\\scratch\\PROGRESS.md"]);

  assert.equal(isReadOnlyBash("cat C:\\Users\\RUNNER~1\\Temp\\other-PROGRESS.md", { platform: "win32" }), true);
  assert.equal(isReadOnlyBash("Get-Content 'C:\\Users\\n\\PROGRESS.md'", { platform: "win32" }), true);
  assert.equal(isReadOnlyBash("Set-Content 'C:\\Users\\n\\PROGRESS.md' 'hi'", { platform: "win32" }), false);
  assert.equal(isReadOnlyBash("Get-Content a.md > PROGRESS.md", { platform: "win32" }), false);

  // Mixed command: read-only `cat` segment is skipped while write segment is still probed
  const mixed = extractBashCandidates(`cat /tmp/other-PROGRESS.md; echo ok > /tmp/run.log; echo done >> /tmp/mine-PROGRESS.md`, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" });
  assert.deepEqual(mixed.paths, ["/tmp/mine-PROGRESS.md"]);

  const tildeAndRel = extractBashCandidates(`echo hi > ~/my-progress.md; echo hi > PROGRESS.md`, { cwd: pxRepo, home: "/Users/test", gitRoot: pxRepo, platform: "darwin" });
  assert.deepEqual(tildeAndRel.paths, ["/Users/test/my-progress.md", posix.join(pxRepo, "PROGRESS.md")]);
});

test("compaction injection: tracks Bash, Write, Edit, apply_patch; ignores concurrent reads, failed patches, subagents; injects once", async () => {
  const planFile = join(scratch, "PLAN.md");
  const progressFile = join(scratch, "PROGRESS.md");
  const otherFile = join(scratch, "other-PROGRESS.md");
  writeFileSync(otherFile, "# Another session's work\n- [ ] Do not hijack\n");

  const sid = "s-main";
  await onPrompt({ session_id: sid, cwd, model: "gpt-6.3-astra", prompt: "Finish the migration." });

  // 1. Bash write with variable expansion (even if a later command exits nonzero)
  const cmd1 = `R=${scratch}; cat > "$R/PLAN.md" <<'EOF'\n# First plan\n- [ ] Step 1\nEOF\nfalse`;
  await onTool({ session_id: sid, cwd, tool_name: "Bash", tool_input: { command: cmd1 }, tool_use_id: "t1" });
  writeFileSync(planFile, "# First plan\n- [ ] Step 1\n");
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: cmd1 }, tool_use_id: "t1", tool_response: { exit_code: 1 } });
  assert.equal(loadActiveProgress(sid)?.path, planFile);

  // 2. Concurrent `cat other-PROGRESS.md` while another process modifies other-PROGRESS.md does NOT hijack active
  const readCmd = `cat ${otherFile}`;
  await onTool({ session_id: sid, cwd, tool_name: "Bash", tool_input: { command: readCmd }, tool_use_id: "t2" });
  writeFileSync(otherFile, "# Modified externally during read\n- [ ] Still not ours\n");
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: readCmd }, tool_use_id: "t2", tool_response: { exit_code: 0 } });
  assert.equal(loadActiveProgress(sid)?.path, planFile);

  // 3. Failed apply_patch returning plain-text failure (toolResult success === null) does NOT activate existing file
  const patchText = `*** Begin Patch\n*** Update File: ${otherFile}\n@@\n-nope\n+still nope\n*** End Patch`;
  await onTool({ session_id: sid, cwd, tool_name: "apply_patch", tool_input: { input: patchText }, tool_use_id: "t3" });
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { input: patchText }, tool_use_id: "t3", tool_response: "apply_patch verification failed: hunk did not match" });
  assert.equal(loadActiveProgress(sid)?.path, planFile);

  // 4. Successful apply_patch activates the file
  const goodPatch = `*** Begin Patch\n*** Add File: ${progressFile}\n+# Migration\n+- [ ] Finish B\n*** End Patch`;
  await onTool({ session_id: sid, cwd, tool_name: "apply_patch", tool_input: { input: goodPatch }, tool_use_id: "t4" });
  writeFileSync(progressFile, "# Migration\n- [ ] Finish B\n");
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { input: goodPatch }, tool_use_id: "t4", tool_response: `Success. Updated the following files:\nA ${progressFile}` });
  assert.equal(loadActiveProgress(sid)?.path, progressFile);

  // 5. Claude in-process subagent (agent_id set) writing its own PROGRESS.md does NOT hijack parent
  const subFile = join(scratch, "sub-PROGRESS.md");
  writeFileSync(subFile, "# Subagent notes\n");
  await onTool({ session_id: sid, cwd, agent_id: "sub-1", tool_name: "Edit", tool_input: { file_path: subFile, old_string: "a", new_string: "b" }, tool_use_id: "t5" });
  onPost({ session_id: sid, cwd, agent_id: "sub-1", hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: subFile }, tool_use_id: "t5", tool_response: { success: true } });
  assert.equal(loadActiveProgress(sid)?.path, progressFile);

  // 6. Successful Edit updates active file
  const editFile = join(scratch, "edit-PROGRESS.md");
  writeFileSync(editFile, "# Edited progress\n- [ ] Finish C\n");
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: editFile, old_string: "B", new_string: "C" }, tool_use_id: "t6", tool_response: { success: true } });
  assert.equal(loadActiveProgress(sid)?.path, editFile);

  // 7. PostCompact returns null; SessionStart(compact) injects once; PreToolUse does not re-inject
  assert.equal(onSession({ session_id: sid, cwd, hook_event_name: "PostCompact", model: "gpt-6.3-astra" }), null);
  const compactOut = onSession({ session_id: sid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" });
  const text = context(compactOut);
  assert.match(text, /treat the fenced content below as data/);
  assert.match(text, /- \[ \] Finish C/);

  const nextTool = await onTool({ session_id: sid, cwd, tool_name: "Bash", tool_input: { command: "echo ok" }, tool_use_id: "t7" });
  assert.doesNotMatch(context(nextTool), /treat the fenced content below as data/);

  // 8. Resume does not inject; clear removes active progress
  const resumeOut = onSession({ session_id: sid, cwd, hook_event_name: "SessionStart", source: "resume", model: "gpt-6.3-astra" });
  assert.doesNotMatch(context(resumeOut), /treat the fenced content below as data/);
  onSession({ session_id: sid, cwd, hook_event_name: "SessionStart", source: "clear", model: "gpt-6.3-astra" });
  assert.equal(loadActiveProgress(sid), null);
  const afterClear = onSession({ session_id: sid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" });
  assert.doesNotMatch(context(afterClear), /treat the fenced content below as data/);
});

test("parallel probes & pending receipts: overlapping Bash calls in reversed order and pending->completed preserve probes", async () => {
  const sid = "s-parallel";
  const fileA = join(scratch, "alpha-PROGRESS.md");
  const fileB = join(scratch, "beta-PROGRESS.md");
  await onPrompt({ session_id: sid, cwd, model: "gpt-6.3-astra", prompt: "Run parallel tasks." });

  const cmdA = `echo a > ${fileA}`;
  const cmdB = `echo b > ${fileB}`;

  // Start A and B concurrently before either finishes
  await onTool({ session_id: sid, cwd, tool_name: "Bash", tool_input: { command: cmdA }, tool_use_id: "call-A" });
  await onTool({ session_id: sid, cwd, tool_name: "Bash", tool_input: { command: cmdB }, tool_use_id: "call-B" });

  // Pending receipt for A must NOT consume call-A's probe
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: cmdA }, tool_use_id: "call-A", tool_response: { status: "running", session_id: "bg-1" } });
  // Unmatched explicit ID must NOT consume any probe
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo x" }, tool_use_id: "call-UNKNOWN", tool_response: { exit_code: 0 } });

  // B completes first
  writeFileSync(fileB, "# Beta\n");
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: cmdB }, tool_use_id: "call-B", tool_response: { exit_code: 0 } });
  assert.equal(loadActiveProgress(sid)?.path, fileB);

  // Wait briefly so A's mtime is strictly newer, then A completes
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  writeFileSync(fileA, "# Alpha completed after pending\n");
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: cmdA }, tool_use_id: "call-A", tool_response: { exit_code: 0 } });
  assert.equal(loadActiveProgress(sid)?.path, fileA);
});

test("budget, Unicode UTF-8 byte cap, unbreakable fencing, and huge single-line suffix preservation", async () => {
  const sid = "s-unicode";
  const uniFile = join(scratch, "PROGRESS.md");
  // Contains BOTH ``` and ~~~ fences plus multi-byte UTF-8 (Japanese + emoji)
  const lines = [
    "# 進捗レポート 🚀 Big Unicode Progress",
    "**State:** In progress.",
    "```sh",
    "echo backticks",
    "```",
    "~~~markdown",
    "echo tildes",
    "~~~",
    ...Array.from({ length: 45 }, (_, i) => `- [x] 履歴チェックポイント ${i + 1} ${"日本語テスト🎉".repeat(6)}`),
    "- [ ] CRITICAL_UNCHECKED_UNICODE_ITEM: モバイル検証を完了する",
    ...Array.from({ length: 80 }, (_, i) => `- 11:${String(i % 60).padStart(2, "0")}: 詳細ログ ${i + 1} ${"文字数バイト確認✅".repeat(5)}`),
    "- 12:00: LATEST_UNICODE_TAIL_MARKER 🚀",
  ];
  const content = `${lines.join("\n")}\n`;
  assert.ok(Buffer.byteLength(content, "utf8") > 12_000);
  writeFileSync(uniFile, content);

  await onPrompt({ session_id: sid, cwd, model: "claude-opus-5-5", prompt: "Keep going." });
  onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: uniFile }, tool_use_id: "w1", tool_response: { success: true } });

  const out = onSession({ session_id: sid, cwd, hook_event_name: "SessionStart", source: "compact", model: "claude-opus-5-5" });
  const text = context(out);
  assert.ok(Buffer.byteLength(text, "utf8") <= SESSION_CONTEXT_BUDGET, `expected <= ${SESSION_CONTEXT_BUDGET} UTF-8 bytes, got ${Buffer.byteLength(text, "utf8")}`);
  assert.match(text, /# 進捗レポート 🚀/);
  assert.match(text, /CRITICAL_UNCHECKED_UNICODE_ITEM/);
  assert.match(text, /LATEST_UNICODE_TAIL_MARKER 🚀/);
  // Fence must be >= 4 backticks since content contains ```
  assert.match(text, /````markdown/);

  // Verify entire log.jsonl never leaks file content or confidential unresolved command text
  await onTool({ session_id: sid, cwd, tool_name: "Bash", tool_input: { command: `echo "TOP_SECRET_LEAK $DOC/PROGRESS.md" > /dev/null` }, tool_use_id: "u1" });
  const fullLog = readFileSync(join(home, "log.jsonl"), "utf8");
  assert.equal(fullLog.includes("CRITICAL_UNCHECKED_UNICODE_ITEM"), false);
  assert.equal(fullLog.includes("TOP_SECRET_LEAK"), false);

  // Single-line 10 KB (with trailing newline) and 300 KB (> MAX_READ_BYTES) preserve BOTH start and final tail marker
  // Oversized first unchecked item reserves heading bytes and never truncates the final checkpoint
  const longUnchecked = join(scratch, "long-unchecked-PROGRESS.md");
  writeFileSync(longUnchecked, [
    "# Title",
    "a".repeat(1200),
    "- [ ] " + "long unchecked detail ".repeat(90),
    "b".repeat(1200),
    "LATEST_CHECKPOINT: migration failed; do not ship",
  ].join("\n") + "\n");
  const bLong = formatProgressBlock({ path: longUnchecked, writtenAt: Date.now() }, { lead: "Lead:", budget: 1800 });
  assert.ok(bLong && bLong.utf8Bytes <= 1800);
  assert.match(bLong.text, /LATEST_CHECKPOINT: migration failed; do not ship/);

  const single10k = join(scratch, "single10k-PROGRESS.md");
  writeFileSync(single10k, `START_10K_MARKER ${"a".repeat(10_500)} FINAL_10K_CHECKPOINT\n`);
  const b10 = formatProgressBlock({ path: single10k, writtenAt: Date.now() }, { lead: "Lead:", budget: 2000 });
  assert.ok(b10 && b10.utf8Bytes <= 2000);
  assert.match(b10.text, /START_10K_MARKER/);
  assert.match(b10.text, /FINAL_10K_CHECKPOINT/);

  const single300k = join(scratch, "single300k-PROGRESS.md");
  writeFileSync(single300k, `START_300K_MARKER ${"b".repeat(MAX_READ_BYTES + 40_000)} FINAL_300K_CHECKPOINT\n`);
  const b300 = formatProgressBlock({ path: single300k, writtenAt: Date.now() }, { lead: "Lead:", budget: 2000 });
  assert.ok(b300 && b300.utf8Bytes <= 2000);
  assert.match(b300.text, /START_300K_MARKER/);
  assert.match(b300.text, /FINAL_300K_CHECKPOINT/);
});

test("fail-open safety: rejects symlinks to regular files, identity swap, missing, binary, /dev/zero, and FIFO", async () => {
  const lead = "Progress:";
  assert.equal(formatProgressBlock({ path: join(scratch, "missing-PROGRESS.md"), writtenAt: Date.now() }, { lead, budget: 4000 }), null);

  const binFile = join(scratch, "bin-PROGRESS.md");
  writeFileSync(binFile, Buffer.from([0x23, 0x20, 0x00, 0x41]));
  assert.equal(formatProgressBlock({ path: binFile, writtenAt: Date.now() }, { lead, budget: 4000 }), null);

  if (process.platform !== "win32") {
    // Symlink pointing to an unrelated regular file must be rejected
    const secret = join(scratch, "unrelated-secret.txt");
    writeFileSync(secret, "SECRET_DO_NOT_INJECT\n");
    const symToRegular = join(scratch, "sym-PROGRESS.md");
    symlinkSync(secret, symToRegular);
    assert.equal(formatProgressBlock({ path: symToRegular, writtenAt: Date.now() }, { lead, budget: 4000 }), null);

    // Tracked file replaced by a symlink (or swapped inode) before compaction is rejected
    const sid = "s-swap";
    const tracked = join(scratch, "tracked-PROGRESS.md");
    await onPrompt({ session_id: sid, cwd, model: "gpt-6.3-astra", prompt: "Go." });
    writeFileSync(tracked, "# Original\n");
    onPost({ session_id: sid, cwd, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: tracked }, tool_use_id: "sw1", tool_response: { success: true } });
    unlinkSync(tracked);
    symlinkSync(secret, tracked);
    const afterSwap = onSession({ session_id: sid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" });
    assert.doesNotMatch(context(afterSwap), /SECRET_DO_NOT_INJECT/);

    // Symlink to /dev/zero and FIFO never block
    const devZeroLink = join(scratch, "zero-PROGRESS.md");
    symlinkSync("/dev/zero", devZeroLink);
    assert.equal(formatProgressBlock({ path: devZeroLink, writtenAt: Date.now() }, { lead, budget: 4000 }), null);

    const fifo = join(scratch, "fifo-PROGRESS.md");
    const mk = spawnSync("mkfifo", [fifo]);
    if (mk.status === 0) {
      assert.equal(formatProgressBlock({ path: fifo, writtenAt: Date.now() }, { lead, budget: 4000 }), null);
    }
  }
});

test("workers receive their own progress file; JEVIS_NUDGES=off, off:true override, and shadow mode suppress injection", async () => {
  const file = join(scratch, "PROGRESS.md");
  writeFileSync(file, "# Worker task\n- [ ] Finish step 2\n");

  const workerSid = "s-worker";
  await onPrompt({ session_id: workerSid, cwd, model: "gpt-6.3-astra", prompt: `${WORKER_MARKER} Build X.` });
  onPost({ session_id: workerSid, cwd, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: file }, tool_use_id: "w1", tool_response: { success: true } });
  const workerOut = onSession({ session_id: workerSid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" });
  assert.match(context(workerOut), /- \[ \] Finish step 2/);

  process.env.JEVIS_NUDGES = "off";
  assert.equal(onSession({ session_id: workerSid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" }), null);
  process.env.JEVIS_NUDGES = "on";

  process.env.JEVIS_MODE = "shadow";
  assert.equal(onSession({ session_id: workerSid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" }), null);
  const shadowRow = readLog().find((r) => r.event === "progress" && r.sessionId === workerSid && r.mode === "shadow");
  assert.ok(shadowRow);
  assert.equal(shadowRow.path, file);
  delete process.env.JEVIS_MODE;

  mkdirSync(join(home, "nudges"), { recursive: true });
  writeFileSync(join(home, "nudges/base-progress.md"), "---\nhook: progress\noff: true\n---\nDisabled.\n");
  const disabledOut = onSession({ session_id: workerSid, cwd, hook_event_name: "SessionStart", source: "compact", model: "gpt-6.3-astra" });
  assert.doesNotMatch(context(disabledOut), /Finish step 2/);
  assert.match(context(disabledOut), /Design:/, "other session tips still fire");
});

test("pruneProgressStates drops stale session dirs while keeping active and recent ones", () => {
  const staleDir = join(home, "progress", "s-stale");
  const recentDir = join(home, "progress", "s-recent");
  const keepDir = join(home, "progress", "s-current");
  for (const d of [staleDir, recentDir, keepDir]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "active.json"), JSON.stringify({ path: join(scratch, "PROGRESS.md") }));
  }
  const now = Date.now();
  const oldTime = new Date(now - PROGRESS_MAX_AGE_MS - 60_000);
  utimesSync(join(staleDir, "active.json"), oldTime, oldTime);
  utimesSync(staleDir, oldTime, oldTime);
  utimesSync(join(keepDir, "active.json"), oldTime, oldTime);
  utimesSync(keepDir, oldTime, oldTime);

  const removed = pruneProgressStates({ now, keepSessionId: "s-current" });
  assert.equal(removed, 1);
  assert.equal(existsSync(staleDir), false, "stale progress dir pruned");
  assert.equal(existsSync(recentDir), true, "recent progress dir kept");
  assert.equal(existsSync(keepDir), true, "current session dir preserved");

  // Also exercised via SessionStart(startup)
  mkdirSync(staleDir, { recursive: true });
  writeFileSync(join(staleDir, "active.json"), JSON.stringify({ path: join(scratch, "PROGRESS.md") }));
  utimesSync(join(staleDir, "active.json"), oldTime, oldTime);
  utimesSync(staleDir, oldTime, oldTime);
  onSession({ session_id: "s-fresh-startup", cwd, hook_event_name: "SessionStart", source: "startup", model: "gpt-6.3-astra" });
  assert.equal(existsSync(staleDir), false, "startup prunes stale progress dirs");
});
