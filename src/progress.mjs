import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { bashFacts } from "./bash-facts.mjs";
import { insideFolder, isQualifiedPath, pathKey } from "./paths.mjs";
import { plainRead } from "./shell.mjs";
import { ensureDir, jevisHome } from "./state.mjs";

/**
 * Tracks the Markdown progress file a session writes and feeds it back on
 * compaction (`SessionStart` with `source: "compact"`).
 *
 * State lives in per-session files under `~/.jevis/progress/<session>/`:
 * one probe file per in-flight tool call and one `active.json`, so parallel
 * hooks never clobber one another's probes or `sessions/<id>.json`.
 *
 * Everything here fails open: symlinks, FIFOs, devices, directories, binaries,
 * or unreadable files return null without blocking the hook.
 */

/** Total `SessionStart(compact)` UTF-8 byte cap, keeping room under Claude's 10 K cutoff and Codex's ~2.5 K-token preview cap. */
export const SESSION_CONTEXT_BUDGET = 8000;
export const MAX_PROBE_PATHS = 8;
export const MAX_READ_BYTES = 262_144;
export const PROGRESS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const UNRESOLVED_CAP = 3;

const DENIED_STEMS = new Set(["readme", "changelog", "skill", "agents", "claude", "gemini", "contributing", "license", "notice", "security", "wiki"]);
const IGNORED_SEGMENTS = new Set([".git", "node_modules"]);
const UNCHECKED_ITEM = /^\s*[-*+]\s+\[\s\]\s+\S/;

const pathApi = (platform) => (platform === "win32" ? win32 : posix);
const byteLen = (s) => Buffer.byteLength(String(s ?? ""), "utf8");
const safeId = (id) => String(id ?? "").replace(/[^\w.-]/g, "_").slice(0, 120) || "default";
const probeKey = (toolUseId) => (toolUseId ? createHash("sha256").update(String(toolUseId)).digest("hex").slice(0, 24) : "last");

function progressDir(sessionId, { create = false } = {}) {
  const key = safeId(sessionId);
  return create ? ensureDir("progress", key) : join(jevisHome(), "progress", key);
}

function writeJsonAtomic(file, value, { platform = process.platform, rename = renameSync, wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  let tmp;
  try {
    tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        rename(tmp, file);
        return true;
      } catch (e) {
        if (platform !== "win32" || !["EPERM", "EBUSY"].includes(e.code) || attempt === 4) throw e;
        wait(25);
      }
    }
  } catch {
    if (tmp) try { unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

export function loadActiveProgress(sessionId) {
  if (!sessionId) return null;
  try {
    const data = JSON.parse(readFileSync(join(progressDir(sessionId), "active.json"), "utf8"));
    return data && typeof data.path === "string" ? data : null;
  } catch {
    return null;
  }
}

function saveActiveProgress(sessionId, next) {
  if (!sessionId || !next?.path) return false;
  const dir = progressDir(sessionId, { create: true });
  const file = join(dir, "active.json");
  const current = loadActiveProgress(sessionId);
  // Keep the more recent write if two hooks finish slightly out of order; compare writtenAt across different files so `mv`/`cp -p` of an older-mtime file still takes effect.
  if (current) {
    if (current.path === next.path && current.mtimeNs && next.mtimeNs && BigInt(current.mtimeNs) > BigInt(next.mtimeNs)) return true;
    if (current.path !== next.path && (current.writtenAt ?? 0) > (next.writtenAt ?? 0)) return true;
  }
  return writeJsonAtomic(file, next);
}

export function clearProgressState(sessionId) {
  if (!sessionId) return;
  try {
    rmSync(progressDir(sessionId), { recursive: true, force: true });
  } catch { /* fail open */ }
}

/** Drop stale per-session progress directories older than `maxAgeMs`. Fails open. */
export function pruneProgressStates({ maxAgeMs = PROGRESS_MAX_AGE_MS, now = Date.now(), keepSessionId = null } = {}) {
  const root = join(jevisHome(), "progress");
  const keep = keepSessionId ? safeId(keepSessionId) : null;
  let removed = 0;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || (keep && entry.name === keep)) continue;
      const dir = join(root, entry.name);
      try {
        let latest = lstatSync(dir).mtimeMs;
        try {
          const activeStat = lstatSync(join(dir, "active.json"));
          if (activeStat.mtimeMs > latest) latest = activeStat.mtimeMs;
        } catch { /* no active.json */ }
        if (now - latest > maxAgeMs) {
          rmSync(dir, { recursive: true, force: true });
          removed += 1;
        }
      } catch { /* skip unreadable entry */ }
    }
  } catch { /* no progress dir yet or unreadable */ }
  return removed;
}

/** Nearest enclosing git worktree root for `cwd`, or null when `cwd` is outside any repository. */
export function gitWorktreeRoot(cwd, { platform = process.platform, exists = existsSync } = {}) {
  if (!cwd) return null;
  const api = pathApi(platform);
  let dir = api.normalize(cwd);
  for (;;) {
    try {
      if (exists(api.join(dir, ".git"))) return dir;
    } catch {
      return null;
    }
    const parent = api.dirname(dir);
    if (!parent || parent === dir) return null;
    dir = parent;
  }
}

/** Split a filename stem on separators and camelCase boundaries into lowercase tokens. */
function stemTokens(stem) {
  return stem
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[-_.\s]+/)
    .filter(Boolean);
}

/**
 * Whether a file path looks like a session progress or plan Markdown file.
 * In-repo `plan` files are skipped (usually deliverables like `docs/PLAN.md`),
 * while `progress` files and out-of-repo `plan` files are accepted.
 */
export function isProgressPath(filePath, { gitRoot = null, platform = process.platform } = {}) {
  if (!filePath || typeof filePath !== "string") return false;
  const clean = filePath.trim();
  if (!/\.md$/i.test(clean)) return false;
  const segments = clean.split(/[\\/]+/).filter(Boolean);
  if (segments.some((s) => IGNORED_SEGMENTS.has(s.toLowerCase()))) return false;
  const base = segments.at(-1) ?? "";
  const stem = base.slice(0, -3);
  if (!stem || DENIED_STEMS.has(stem.toLowerCase())) return false;
  const tokens = stemTokens(stem);
  const hasProgress = tokens.includes("progress");
  const hasPlan = tokens.includes("plan");
  if (!hasProgress && !hasPlan) return false;
  if (!hasProgress && gitRoot && insideFolder(clean, gitRoot, platform)) return false;
  return true;
}

/** Expand leading `~/` (or `~\` on Windows), Git Bash `/c/...` drive paths, and relative paths against `cwd`. */
export function resolvePath(raw, { cwd = "", home = homedir(), platform = process.platform } = {}) {
  if (!raw || typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  const api = pathApi(platform);
  if (value === "~") value = home;
  else if (/^~[\\/]/.test(value)) value = api.join(home, value.slice(2));
  else if (platform === "win32" && /^\/([a-zA-Z])\/(.*)$/.test(value)) {
    const [, drive, rest] = value.match(/^\/([a-zA-Z])\/(.*)$/);
    value = `${drive.toUpperCase()}:\\${rest.replaceAll("/", "\\")}`;
  }
  if (isQualifiedPath(value, platform)) return api.normalize(value);
  if (!cwd) return null;
  return api.resolve(cwd, value);
}

/** Remove heredoc bodies once while preserving the opening command line; never confuse `<<<` here-strings with `<<`. */
function stripHeredocs(command) {
  const lines = String(command ?? "").split(/\r?\n/);
  const kept = [];
  let closing = null;
  let stripTabs = false;
  for (const line of lines) {
    if (closing !== null) {
      const check = stripTabs ? line.replace(/^\t+/, "") : line;
      if (check.trimEnd() === closing) {
        closing = null;
        stripTabs = false;
      }
      continue;
    }
    kept.push(line);
    // Match `<<` or `<<-` only when not preceded or followed by `<` (so `<<<` here-strings stay untouched).
    const m = line.match(/(?<!<)<<(?!<)(-)?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/);
    if (m) {
      stripTabs = Boolean(m[1]);
      closing = m[2] ?? m[3] ?? m[4];
    }
  }
  return kept.join("\n");
}

/** Split stripped shell text into sequential statements on `;`, `&&`, `||`, `|`, and newlines, respecting quotes. */
function splitStatements(text) {
  const out = [];
  let cur = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && text[i + 1] === "&") || (ch === "|" && text[i + 1] === "|")) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Expand known variables (`$VAR`, `${VAR}`, `$env:VAR`) and `Join-Path $VAR 'file.md'` in one statement. */
function expandStatement(stmt, vars, { platform = process.platform } = {}) {
  const api = pathApi(platform);
  const lookup = (name) => vars.get(name) ?? (platform === "win32" ? [...vars.entries()].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] : undefined);
  let out = stmt.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, envName, plain) => {
    const val = lookup(braced ?? envName ?? plain);
    return val !== undefined ? val : full;
  });
  out = out.replace(/Join-Path\s+(?:'([^']+)'|"([^"]+)"|([^\s;|)]+))\s+(?:'([^']+\.md)'|"([^"]+\.md)"|([^\s;|)]+\.md))/gi, (full, d1, d2, d3, c1, c2, c3) => {
    const base = d1 ?? d2 ?? d3;
    const child = c1 ?? c2 ?? c3;
    if (!base || !child || /[$`]/.test(base)) return full;
    return `"${api.join(base, child)}"`;
  });
  return out;
}

/**
 * Extract candidate progress `.md` paths and sanitized unresolved variable names
 * from a raw Bash/PowerShell command, evaluating assignments and `cd` in order.
 */
export function extractBashCandidates(command, { cwd = "", home = homedir(), gitRoot = null, platform = process.platform } = {}) {
  const stripped = stripHeredocs(command);
  const vars = new Map();
  if (home) {
    vars.set("HOME", home);
    vars.set("USERPROFILE", home);
  }
  let effectiveCwd = cwd;
  let cwdUncertain = false;

  const paths = [];
  const seen = new Set();
  const unresolvedVars = [];
  const seenUnresolved = new Set();

  const recordUnresolvedVars = (token) => {
    if (!isProgressPath(token, { gitRoot: null, platform })) return;
    for (const m of token.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const name = m[1] ?? m[2] ?? m[3];
      if (name && !seenUnresolved.has(name) && unresolvedVars.length < UNRESOLVED_CAP) {
        seenUnresolved.add(name);
        unresolvedVars.push(name);
      }
    }
  };

  const expandAssignValue = (rawVal) => {
    const expanded = expandStatement(rawVal, vars, { platform });
    let out = expanded;
    if (home && /^~[\\/]/.test(out)) out = pathApi(platform).join(home, out.slice(2));
    // Reject values that still contain unexpanded substitutions or command expansions.
    if (/[$`]/.test(out)) return null;
    return out;
  };

  for (const rawStmt of splitStatements(stripped)) {
    // 1. POSIX assignment statement: `R=/abs`, `export R="/abs"`, `R=$(cmd)` (deletes stale binding if dynamic)
    const posixAssign = rawStmt.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"`\\]*)"|'([^']*)'|([^\s;|&`"'\(\)<>]+))$/);
    if (posixAssign) {
      const [, name, dq, sq, bare] = posixAssign;
      const val = expandAssignValue(dq ?? sq ?? bare ?? "");
      if (val) vars.set(name, val);
      else vars.delete(name);
      continue;
    }
    const posixDynamicAssign = rawStmt.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:\$\([^)]*\)|`[^`]*`|"[^"]*"|'[^']*'|\S*)$/);
    if (posixDynamicAssign) {
      vars.delete(posixDynamicAssign[1]);
      continue;
    }
    // 2. PowerShell assignment: `$R = 'C:\...'` or `$R = "..."`
    const psAssign = rawStmt.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'([^']*)'|"([^"`]*)")$/);
    if (psAssign) {
      const [, name, sq, dq] = psAssign;
      const val = expandAssignValue(sq ?? dq ?? "");
      if (val) vars.set(name, val);
      else vars.delete(name);
      continue;
    }
    const psDynamicAssign = rawStmt.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (psDynamicAssign) {
      vars.delete(psDynamicAssign[1]);
      continue;
    }

    const expanded = expandStatement(rawStmt, vars, { platform });

    // 3. Directory change (`cd`, `pushd`, `Set-Location`): update effectiveCwd or mark relative paths uncertain.
    const cdMatch = expanded.match(/^(?:cd|pushd|Set-Location|sl)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))$/i);
    if (cdMatch) {
      const target = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3];
      if (!target || target === "-" || /[$`]/.test(target)) {
        cwdUncertain = true;
      } else {
        const nextDir = resolvePath(target, { cwd: cwdUncertain ? "" : effectiveCwd, home, platform });
        if (nextDir) {
          effectiveCwd = nextDir;
          cwdUncertain = false;
        } else {
          cwdUncertain = true;
        }
      }
      continue;
    }
    if (/^(?:cd|pushd|popd|Set-Location|sl)(?:\s|$)/i.test(expanded)) {
      cwdUncertain = true;
      continue;
    }

    // 4. Skip read-only statements (e.g., `cat other/PROGRESS.md; echo x > run.log`) so concurrent reads never hijack active state
    if (isReadOnlyBash(rawStmt, { platform })) continue;

    // 5. Extract candidate `.md` path tokens from this statement
    const rawTokens = [];
    for (const m of expanded.matchAll(/(?:"([^"\r\n]+\.md)"|'([^'\r\n]+\.md)')/gi)) {
      rawTokens.push(m[1] ?? m[2]);
    }
    for (const m of expanded.matchAll(/(?:^|[\s;|&(<>])(?:[0-9]*>>?|<|[A-Za-z0-9_-]+=)?([^\s"'`<>|;()[\]{}]+\.md)(?=$|[\s;|&),:;\]])/gi)) {
      rawTokens.push(m[1]);
    }

    for (const token of rawTokens) {
      const cleaned = token.trim().replace(/^[<>]+/, "");
      if (!cleaned) continue;
      if (/\$[\{\w]/.test(cleaned)) {
        // Extract only path-like substring around the variable reference so non-path quoted text never triggers false positives.
        const pathTail = cleaned.split(/\s+/).at(-1) ?? "";
        recordUnresolvedVars(pathTail);
        continue;
      }
      // If a quoted string has leading spaces/words before an unrelated path, keep only the token if it doesn't look like prose unless it's a valid path.
      const baseCwd = cwdUncertain ? "" : effectiveCwd;
      const resolved = resolvePath(cleaned, { cwd: baseCwd, home, platform });
      if (!resolved || !isProgressPath(resolved, { gitRoot, platform })) continue;
      const key = pathKey(resolved, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push(resolved);
      if (paths.length >= MAX_PROBE_PATHS) return { paths, unresolvedVars };
    }
  }
  return { paths, unresolvedVars };
}

/** Whether a shell command is provably read-only (cannot write files), so we never probe or hijack active state on reads. */
export function isReadOnlyBash(command, { platform = process.platform } = {}) {
  if (!command || typeof command !== "string") return true;
  try {
    if (plainRead(command)) return true;
    if (bashFacts(command).writes_file === false) return true;
    if (platform === "win32" && /^\s*(?:Get-Content|gc|Select-String|sls)\b[^>|;&\r\n]*$/i.test(command)) return true;
    return false;
  } catch {
    return false;
  }
}

/** Non-symlink regular-file stat snapshot, returning null for missing paths, symlinks, directories, FIFOs, or devices. */
export function statRegularFile(filePath) {
  if (!filePath) return null;
  try {
    const st = lstatSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return { mtimeNs: st.mtimeNs.toString(), size: Number(st.size), dev: st.dev.toString(), ino: st.ino.toString() };
  } catch {
    return null;
  }
}

function saveProbe(sessionId, toolUseId, snapshot) {
  if (!sessionId) return false;
  const dir = progressDir(sessionId, { create: true });
  const file = join(dir, `probe-${probeKey(toolUseId)}.json`);
  const ok = writeJsonAtomic(file, { at: Date.now(), snapshot });
  // Bound probe files per session so crashed calls never accumulate unboundedly.
  try {
    const files = readdirSync(dir).filter((f) => f.startsWith("probe-") && f.endsWith(".json"));
    if (files.length > 24) {
      const oldest = files
        .map((name) => {
          const full = join(dir, name);
          try { return { full, mtime: lstatSync(full).mtimeMs }; } catch { return { full, mtime: 0 }; }
        })
        .sort((a, b) => a.mtime - b.mtime)
        .slice(0, files.length - 16);
      for (const { full } of oldest) try { unlinkSync(full); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return ok;
}

function readAndConsumeProbe(sessionId, toolUseId, { consume = true } = {}) {
  if (!sessionId) return null;
  // When an explicit toolUseId was passed, NEVER fall back to "last" (would consume an unrelated call's probe).
  const key = probeKey(toolUseId);
  const file = join(progressDir(sessionId), `probe-${key}.json`);
  let data = null;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (consume) {
    try { unlinkSync(file); } catch { /* ignore */ }
  }
  return data?.snapshot ?? null;
}

/**
 * Snapshot candidate progress files before a Bash or file-edit tool runs so
 * `onPost` can prove which file this call actually created or modified.
 */
export function probeProgressBeforeTool(sessionId, { tool, rawInput, item, toolUseId, cwd, home = homedir(), platform = process.platform } = {}) {
  if (!sessionId) return { probed: false, unresolvedVars: [] };
  const gitRoot = gitWorktreeRoot(cwd, { platform });

  if (item?.type === "FileChange") {
    const snapshot = {};
    for (const change of item.changes ?? []) {
      const resolved = resolvePath(change.path, { cwd, home, platform });
      if (!resolved || !isProgressPath(resolved, { gitRoot, platform })) continue;
      snapshot[resolved] = statRegularFile(resolved);
    }
    if (!Object.keys(snapshot).length) return { probed: false, unresolvedVars: [] };
    return { probed: saveProbe(sessionId, toolUseId, snapshot), unresolvedVars: [] };
  }

  if (tool === "Bash") {
    const command = typeof rawInput === "string" ? rawInput : typeof rawInput?.command === "string" ? rawInput.command : Array.isArray(rawInput?.command) ? rawInput.command.at(-1) : "";
    if (!command || isReadOnlyBash(command, { platform })) return { probed: false, unresolvedVars: [] };
    const { paths, unresolvedVars } = extractBashCandidates(command, { cwd, home, gitRoot, platform });
    if (!paths.length) return { probed: false, unresolvedVars };
    const snapshot = {};
    for (const p of paths) snapshot[p] = statRegularFile(p);
    return { probed: saveProbe(sessionId, toolUseId, snapshot), unresolvedVars };
  }

  return { probed: false, unresolvedVars: [] };
}

const fileChanged = (before, after) =>
  before === null ||
  BigInt(after.mtimeNs) > BigInt(before.mtimeNs) ||
  after.size !== before.size ||
  (before.ino && after.ino && before.ino !== "0" && after.ino !== before.ino);

/**
 * Record a proven progress-file write in `onPost`.
 * - Pending receipts (`completed === false`) keep their probe intact until completion.
 * - Direct file-edit tools (`FileChange`) require affirmative `success === true`, OR
 *   when `success == null` (ambiguous transport), an actual pre/post probe change.
 * - `Bash` requires a pre-call probe proving creation or modification on disk.
 */
export function recordProgressAfterTool(sessionId, { item, tool, toolUseId, success = null, completed = true, failed = false, turn = 0, cwd, home = homedir(), platform = process.platform, now = Date.now() } = {}) {
  if (!sessionId) return false;
  if (completed === false) return false;
  const gitRoot = gitWorktreeRoot(cwd, { platform });

  if (item?.type === "FileChange") {
    const snapshot = readAndConsumeProbe(sessionId, toolUseId, { consume: true });
    if (failed || success === false) return false;
    let newest = null;
    for (const change of item.changes ?? []) {
      const resolved = resolvePath(change.path, { cwd, home, platform });
      if (!resolved || !isProgressPath(resolved, { gitRoot, platform })) continue;
      const after = statRegularFile(resolved);
      if (!after) continue;
      if (success !== true) {
        if (!snapshot || !Object.hasOwn(snapshot, resolved) || !fileChanged(snapshot[resolved], after)) continue;
      }
      if (!newest || BigInt(after.mtimeNs) >= BigInt(newest.mtimeNs)) newest = { path: resolved, ...after };
    }
    if (!newest) return false;
    return saveActiveProgress(sessionId, { path: newest.path, writtenAt: now, turn, mtimeNs: newest.mtimeNs, dev: newest.dev, ino: newest.ino });
  }

  if (tool === "Bash") {
    const snapshot = readAndConsumeProbe(sessionId, toolUseId, { consume: true });
    if (!snapshot) return false;
    let written = null;
    for (const [p, before] of Object.entries(snapshot)) {
      const after = statRegularFile(p);
      if (!after || !fileChanged(before, after)) continue;
      if (!written || BigInt(after.mtimeNs) >= BigInt(written.mtimeNs)) written = { path: p, ...after };
    }
    if (!written) return false;
    return saveActiveProgress(sessionId, { path: written.path, writtenAt: now, turn, mtimeNs: written.mtimeNs, dev: written.dev, ino: written.ino });
  }

  return false;
}

/**
 * Read a bounded UTF-8 snapshot of a regular, non-symlink file safely:
 * - opens with O_NONBLOCK | O_NOFOLLOW when available so a swapped FIFO or symlink cannot block or escape
 * - validates the opened fd via `fstatSync` (regular file, non-empty, matching identity when recorded)
 * - rejects NUL-containing binary data
 */
export function readBoundedFile(filePath, { maxBytes = MAX_READ_BYTES, expectedIdentity = null } = {}) {
  if (!filePath) return null;
  let fd;
  try {
    // Reject symlinks before open on platforms without O_NOFOLLOW (e.g. Windows).
    const pre = lstatSync(filePath, { bigint: true });
    if (!pre.isFile() || pre.size <= 0n) return null;
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size <= 0n) return null;
    if (expectedIdentity?.dev && expectedIdentity?.ino && expectedIdentity.ino !== "0" && st.ino !== 0n) {
      if (st.dev.toString() !== expectedIdentity.dev || st.ino.toString() !== expectedIdentity.ino) return null;
    }
    const size = Number(st.size);
    const mtimeMs = Number(st.mtimeMs);
    if (size <= maxBytes) {
      const buf = Buffer.alloc(size);
      const n = readSync(fd, buf, 0, size, 0);
      const slice = buf.subarray(0, n);
      if (slice.includes(0)) return null;
      return { text: slice.toString("utf8").replace(/\r\n/g, "\n"), bytes: size, mtimeMs, partial: false };
    }
    const half = Math.floor(maxBytes / 2);
    const headBuf = Buffer.alloc(half);
    const tailBuf = Buffer.alloc(half);
    const hn = readSync(fd, headBuf, 0, half, 0);
    const tn = readSync(fd, tailBuf, 0, half, Math.max(0, size - half));
    const headSlice = headBuf.subarray(0, hn);
    const tailSlice = tailBuf.subarray(0, tn);
    if (headSlice.includes(0) || tailSlice.includes(0)) return null;
    const headText = headSlice.toString("utf8").replace(/\r\n/g, "\n").replace(/\uFFFD+$/, "");
    const tailText = tailSlice.toString("utf8").replace(/\r\n/g, "\n").replace(/^\uFFFD+/, "");
    const headNl = headText.lastIndexOf("\n");
    const cleanHead = headNl > 0 ? headText.slice(0, headNl) : headText;
    const tailNl = tailText.indexOf("\n");
    // Only drop a partial first line in the tail when another newline follows (keeps single-line huge files intact).
    const cleanTail = tailNl >= 0 && tailNl < tailText.length - 1 ? tailText.slice(tailNl + 1) : tailText;
    return { text: `${cleanHead}\n\n${cleanTail}`, bytes: size, mtimeMs, partial: true };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAge(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs} hr ago`;
  return `${Math.floor(hrs / 24)} days ago`;
}

/** Clip prefix cleanly on Unicode code-point boundaries so result <= maxBytes UTF-8 bytes. */
function clipPrefixBytes(str, maxBytes, ellipsis = "…") {
  if (byteLen(str) <= maxBytes) return str;
  const ellBytes = byteLen(ellipsis);
  if (maxBytes <= ellBytes) return "";
  const limit = maxBytes - ellBytes;
  let out = "";
  let used = 0;
  for (const ch of str) {
    const b = byteLen(ch);
    if (used + b > limit) break;
    out += ch;
    used += b;
  }
  return `${out}${ellipsis}`;
}

/** Clip suffix cleanly on Unicode code-point boundaries so result <= maxBytes UTF-8 bytes. */
function clipSuffixBytes(str, maxBytes, ellipsis = "…") {
  if (byteLen(str) <= maxBytes) return str;
  const ellBytes = byteLen(ellipsis);
  if (maxBytes <= ellBytes) return "";
  const limit = maxBytes - ellBytes;
  const chars = [...str];
  const kept = [];
  let used = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const b = byteLen(chars[i]);
    if (used + b > limit) break;
    kept.push(chars[i]);
    used += b;
  }
  kept.reverse();
  return `${ellipsis}${kept.join("")}`;
}

/** Choose a backtick fence strictly longer than any contiguous backtick run in `text`. */
function safeFence(text) {
  let maxRun = 0;
  for (const m of String(text ?? "").matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

/** Sanitize a path for single-line Markdown metadata display. */
function safeInlineCode(value) {
  const clean = String(value ?? "").replace(/[\r\n\u0000-\u001f\u007f]/g, " ");
  let maxRun = 0;
  for (const m of clean.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const delim = "`".repeat(maxRun + 1);
  const pad = clean.startsWith("`") || clean.endsWith("`") ? " " : "";
  return `${delim}${pad}${clean}${pad}${delim}`;
}

/**
 * Truncate Markdown text on line boundaries within `bodyBudget` UTF-8 bytes:
 * - head (~45%): title, state, and request
 * - unchecked `- [ ]` checklist lines from the omitted middle (~20%)
 * - tail (~35%): latest checkpoints (true suffix on oversized single/last lines)
 */
function truncateMarkdown(text, bodyBudget, { partial = false } = {}) {
  const lines = text.split("\n");
  const headBudget = Math.floor(bodyBudget * 0.45);
  const tailBudget = Math.floor(bodyBudget * 0.35);

  // Single-line (or single huge line) file: preserve prefix + marker + true suffix.
  if (lines.length === 1) {
    const marker = partial
      ? "[... middle omitted from large file — read the full file directly ...]"
      : "[... truncated — read the full file if needed ...]";
    const markerBytes = byteLen(marker) + 2;
    const avail = Math.max(0, bodyBudget - markerBytes);
    const h = clipPrefixBytes(lines[0], Math.floor(avail * 0.5));
    const t = clipSuffixBytes(lines[0], avail - byteLen(h));
    const out = [h, marker, t].filter(Boolean).join("\n");
    return byteLen(out) <= bodyBudget ? out : clipPrefixBytes(out, bodyBudget);
  }

  const head = [];
  let headUsed = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const add = head.length ? byteLen(line) + 1 : byteLen(line);
    if (headUsed + add > headBudget) {
      if (head.length === 0) head.push(clipPrefixBytes(line, Math.max(40, headBudget)));
      break;
    }
    head.push(line);
    headUsed += add;
  }

  const tail = [];
  let tailUsed = 0;
  for (let i = lines.length - 1; i >= head.length; i -= 1) {
    const line = lines[i];
    const add = tail.length ? byteLen(line) + 1 : byteLen(line);
    if (tailUsed + add > tailBudget) {
      if (tail.length === 0) tail.push(clipSuffixBytes(line, Math.max(40, tailBudget)));
      break;
    }
    tail.unshift(line);
    tailUsed += add;
  }

  const omittedStart = head.length;
  const omittedEnd = Math.max(omittedStart, lines.length - tail.length);
  const omittedLines = lines.slice(omittedStart, omittedEnd);
  const omittedCount = omittedLines.length;

  const baseMarker = partial
    ? "[... middle omitted from large file — read the full file directly ...]"
    : omittedCount > 0
      ? `[... ${omittedCount} line${omittedCount === 1 ? "" : "s"} omitted — read the full file if needed ...]`
      : "[... truncated — read the full file if needed ...]";

  const assemble = (rescued) => {
    const middle = rescued.length
      ? `${baseMarker}\nUnchecked items from omitted middle:\n${rescued.join("\n")}`
      : baseMarker;
    return [...head, middle, ...tail].join("\n");
  };

  const keptSet = new Set([...head, ...tail].map((l) => l.trim()));
  const unchecked = [];
  for (const line of omittedLines) {
    if (UNCHECKED_ITEM.test(line) && !keptSet.has(line.trim())) {
      keptSet.add(line.trim());
      unchecked.push(line);
    }
  }

  const rescued = [];
  for (const item of unchecked) {
    const next = [...rescued, item];
    if (byteLen(assemble(next)) <= bodyBudget) {
      rescued.push(item);
    } else {
      const remaining = bodyBudget - byteLen(assemble([...rescued, ""]));
      if (remaining >= 40) rescued.push(clipPrefixBytes(item, remaining));
      break;
    }
  }

  let out = assemble(rescued);
  while (byteLen(out) > bodyBudget && tail.length > 1) {
    tail.shift();
    out = assemble(rescued);
  }
  while (byteLen(out) > bodyBudget && head.length > 1) {
    head.pop();
    out = assemble(rescued);
  }
  if (byteLen(out) > bodyBudget) out = clipPrefixBytes(out, bodyBudget);
  return out;
}

/** Build the fenced progress-file block bounded strictly by `budget` UTF-8 bytes. */
export function formatProgressBlock(active, { lead, budget, now = Date.now(), maxReadBytes = MAX_READ_BYTES } = {}) {
  if (!active?.path || !lead || budget <= 0) return null;
  const expectedIdentity = active.dev && active.ino ? { dev: active.dev, ino: active.ino } : null;
  const read = readBoundedFile(active.path, { maxBytes: maxReadBytes, expectedIdentity });
  if (!read) return null;

  const updatedAt = Math.max(active.writtenAt ?? 0, read.mtimeMs ?? 0);
  const meta = `Path: ${safeInlineCode(active.path)} (${formatSize(read.bytes)}, updated ${formatAge(now - updatedAt)})`;
  const trimmed = read.text.trimEnd();
  if (!trimmed) return null;

  const fence = safeFence(trimmed);
  const prefix = `${lead}\n${meta}\n${fence}markdown\n`;
  const suffix = `\n${fence}`;
  const bodyBudget = budget - byteLen(prefix) - byteLen(suffix);

  if (bodyBudget < 160) {
    const pointer = `${lead}\n${meta}\nRead this file directly to restore your working state.`;
    const pointerBytes = byteLen(pointer);
    return pointerBytes <= budget ? { text: pointer, bytes: read.bytes, cut: true, chars: pointer.length, utf8Bytes: pointerBytes } : null;
  }

  const cut = read.partial || byteLen(trimmed) > bodyBudget;
  const body = cut ? truncateMarkdown(trimmed, bodyBudget, { partial: read.partial }) : trimmed;
  const text = `${prefix}${body}${suffix}`;
  return { text, bytes: read.bytes, cut, chars: text.length, utf8Bytes: byteLen(text) };
}
