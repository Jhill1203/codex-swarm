import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindowsReservedName } from "./board.mjs";

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const DIFF_BASE = ["diff", "--no-ext-diff", "--no-textconv"];
const PATH_DIFF = [...DIFF_BASE, "--no-renames", "--name-only", "-z"];
const APPLY_ARGS = ["apply", "--binary", "--whitespace=nowarn"];
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_GIT_PROBE_TIMEOUT_MS = 15_000;
const WORKTREE_ADD_TIMEOUT_MS = 60_000;
const BRANCH_EXISTS_RE = /already exists|already checked out|already used by worktree/i;
const RETRYABLE_FS = new Set(["EPERM", "EBUSY", "EACCES"]);
const IS_CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function gitProbeTimeoutMs() {
  const raw = process.env.CODEX_SWARM_GIT_PROBE_TIMEOUT_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number.parseInt(String(raw).trim(), 10);
    if (Number.isInteger(n) && n >= 1_000 && n <= 120_000) return n;
  }
  return DEFAULT_GIT_PROBE_TIMEOUT_MS;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function unrefDelay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function canonicalKey(p) {
  let resolved = path.resolve(p);
  if (resolved.length > path.parse(resolved).root.length) resolved = resolved.replace(/[\\/]+$/, "");
  return IS_CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

function sameRealPath(a, b) {
  return canonicalKey(a) === canonicalKey(b);
}

function renameSyncWithRetry(from, to, attempts = 12) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (RETRYABLE_FS.has(err?.code) && i + 1 < attempts) {
        sleepSync(Math.min(40, 5 + i * 5));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

async function renameAsyncWithRetry(from, to, attempts = 12) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (RETRYABLE_FS.has(err?.code) && i + 1 < attempts) {
        await unrefDelay(Math.min(40, 5 + i * 5));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

async function pathExistsAsync(p) {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

export function isWriteSandbox(sandbox) {
  return sandbox === "workspace-write" || sandbox === "danger-full-access";
}

export function resolveCanonicalPath(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

async function resolveCanonicalPathAsync(dir) {
  try { return await fs.promises.realpath(dir); } catch { return path.resolve(dir); }
}

// ---------- git execution helpers (sync & async, always windowsHide: true) ----------

function gitExec(cwd, args, { timeout = Math.max(DEFAULT_GIT_PROBE_TIMEOUT_MS, gitProbeTimeoutMs()), input } = {}) {
  const res = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    shell: false,
    windowsHide: true,
    timeout,
    maxBuffer: MAX_BUFFER,
    input,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout || Buffer.alloc(0),
    stderr: res.error?.message || res.stderr?.toString("utf8") || "",
    status: res.status,
  };
}

function gitExecAsync(cwd, args, { timeout = Math.max(DEFAULT_GIT_PROBE_TIMEOUT_MS, gitProbeTimeoutMs()), input } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", ["--no-optional-locks", ...args], {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, stdout: Buffer.alloc(0), stderr: err?.message || String(err), status: null });
      return;
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let killTimer = null;

    const finish = (ok, status, extraStderr = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const stderrText = extraStderr ?? Buffer.concat(stderrChunks).toString("utf8");
      resolve({
        ok,
        stdout: overflowed ? Buffer.alloc(0) : Buffer.concat(stdoutChunks),
        stderr: stderrText,
        status,
        timedOut,
      });
    };

    const killChild = () => {
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1_500);
      killTimer.unref?.();
    };

    const timer = timeout > 0
      ? setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeout)
      : null;
    timer?.unref?.();

    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) {
        overflowed = true;
        killChild();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBytes < 4 * 1024 * 1024) {
        stderrBytes += chunk.length;
        stderrChunks.push(chunk);
      }
    });
    child.on("error", (err) => finish(false, null, err?.message || String(err)));
    child.on("close", (code) => {
      if (overflowed) return finish(false, code, `git ${args[0]} stdout exceeded maxBuffer (${MAX_BUFFER} bytes)`);
      if (timedOut) return finish(false, code, `git ${args[0]} timed out after ${timeout}ms`);
      finish(code === 0, code);
    });
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      try { child.stdin.end(input); } catch {}
    }
  });
}

function gitMust(cwd, args, opts) {
  const res = gitExec(cwd, args, opts);
  if (!res.ok) throw new Error(`git ${args[0]} failed in ${cwd} (${(res.stderr.trim() || `exit ${res.status}`).slice(0, 400)})`);
  return res.stdout;
}

async function gitMustAsync(cwd, args, opts) {
  const res = await gitExecAsync(cwd, args, opts);
  if (!res.ok) throw new Error(`git ${args[0]} failed in ${cwd} (${(res.stderr.trim() || `exit ${res.status}`).slice(0, 400)})`);
  return res.stdout;
}

const gitText = (cwd, args, opts) => UTF8.decode(gitMust(cwd, args, opts)).replace(/\r?\n$/, "");
const gitTextAsync = async (cwd, args, opts) => UTF8.decode(await gitMustAsync(cwd, args, opts)).replace(/\r?\n$/, "");
const gitOpt = (cwd, args, opts) => { const r = gitExec(cwd, args, opts); return r.ok ? r.stdout.toString("utf8").replace(/\r?\n$/, "") : null; };
const gitOptAsync = async (cwd, args, opts) => { const r = await gitExecAsync(cwd, args, opts); return r.ok ? r.stdout.toString("utf8").replace(/\r?\n$/, "") : null; };
const commonDir = (root) => fs.realpathSync(path.resolve(root, gitText(root, ["rev-parse", "--git-common-dir"])));
const commonDirAsync = async (root) => fs.promises.realpath(path.resolve(root, await gitTextAsync(root, ["rev-parse", "--git-common-dir"])));
const isIgnoreCase = (root) => gitText(root, ["config", "--bool", "--default", "false", "--get", "core.ignorecase"]) === "true";
const isIgnoreCaseAsync = async (root) => (await gitTextAsync(root, ["config", "--bool", "--default", "false", "--get", "core.ignorecase"])) === "true";

function isInsideRealDir(parentReal, targetPath) {
  const rel = path.relative(parentReal, fs.realpathSync(targetPath));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function isInsideRealDirAsync(parentReal, targetPath) {
  const rel = path.relative(parentReal, await fs.promises.realpath(targetPath));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function parseListZ(text) {
  if (!text) return [];
  if (!text.endsWith("\0")) throw new Error("Incomplete Git NUL-delimited path list.");
  return text.slice(0, -1).split("\0");
}

const gitListZ = (cwd, args) => parseListZ(gitText(cwd, args));
const gitListZAsync = async (cwd, args) => parseListZ(await gitTextAsync(cwd, args));

function validateManagedIds(swarmId, name) {
  if (
    typeof swarmId !== "string" || !SWARM_ID_RE.test(swarmId) || /[. ]$/.test(swarmId) || isWindowsReservedName(swarmId) ||
    typeof name !== "string" || !WORKER_NAME_RE.test(name) || isWindowsReservedName(name)
  ) {
    throw new Error("Invalid managed worktree swarmId or worker name.");
  }
}

// ---------- repo identity ----------

export function getGitRepoRoot(cwd) {
  return cwd && fs.existsSync(cwd) ? gitOpt(cwd, ["rev-parse", "--show-toplevel"], { timeout: gitProbeTimeoutMs() }) : null;
}

export async function getGitRepoRootAsync(cwd) {
  return cwd && await pathExistsAsync(cwd) ? gitOptAsync(cwd, ["rev-parse", "--show-toplevel"], { timeout: gitProbeTimeoutMs() }) : null;
}

export function getGitCheckoutIdentity(cwd) {
  const canonicalPath = resolveCanonicalPath(cwd);
  if (!fs.existsSync(canonicalPath)) return { isGit: false, hasHead: false, canonicalPath };
  const probeTimeout = gitProbeTimeoutMs();
  const info = gitExec(canonicalPath, ["rev-parse", "--git-common-dir", "--show-toplevel"], { timeout: probeTimeout });
  const lines = info.ok ? info.stdout.toString("utf8").split(/\r?\n/) : [];
  const [common, root] = lines;
  if (!info.ok || !common || !root) return { isGit: false, hasHead: false, canonicalPath };
  const hasHead = gitExec(canonicalPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeout: probeTimeout }).ok;
  return {
    isGit: true,
    hasHead,
    commonDir: resolveCanonicalPath(path.resolve(canonicalPath, common)),
    topLevel: resolveCanonicalPath(root),
    canonicalPath,
  };
}

export async function getGitCheckoutIdentityAsync(cwd) {
  const canonicalPath = await resolveCanonicalPathAsync(cwd);
  if (!await pathExistsAsync(canonicalPath)) return { isGit: false, hasHead: false, canonicalPath };
  const probeTimeout = gitProbeTimeoutMs();
  const info = await gitExecAsync(canonicalPath, ["rev-parse", "--git-common-dir", "--show-toplevel"], { timeout: probeTimeout });
  const lines = info.ok ? info.stdout.toString("utf8").split(/\r?\n/) : [];
  const [common, root] = lines;
  if (!info.ok || !common || !root) return { isGit: false, hasHead: false, canonicalPath };
  const hasHead = (await gitExecAsync(canonicalPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { timeout: probeTimeout })).ok;
  return {
    isGit: true,
    hasHead,
    commonDir: await resolveCanonicalPathAsync(path.resolve(canonicalPath, common)),
    topLevel: await resolveCanonicalPathAsync(root),
    canonicalPath,
  };
}

// ---------- worktree creation (sync & async) ----------

function cleanupPartialWorktreeSync(repoRoot, worktreeRoot) {
  try {
    if (fs.existsSync(worktreeRoot)) {
      fs.rmSync(worktreeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } catch {}
  try { gitExec(repoRoot, ["worktree", "prune"], { timeout: gitProbeTimeoutMs() }); } catch {}
}

async function cleanupPartialWorktreeAsync(repoRoot, worktreeRoot) {
  try {
    if (await pathExistsAsync(worktreeRoot)) {
      await fs.promises.rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } catch {}
  try { await gitExecAsync(repoRoot, ["worktree", "prune"], { timeout: gitProbeTimeoutMs() }); } catch {}
}

export function createWorktree({ dataDir, swarmId, name, baseCwd }) {
  validateManagedIds(swarmId, name);
  const repoRoot = getGitRepoRoot(baseCwd);
  if (!repoRoot) throw new Error(`Cannot create managed worktree: "${baseCwd}" is not inside a Git repository.`);
  const baseCommit = gitOpt(repoRoot, ["rev-parse", "--verify", "HEAD"])?.trim();
  if (!baseCommit) throw new Error(`Cannot create managed worktree: repository "${repoRoot}" has no HEAD commit.`);
  const realRepo = fs.realpathSync(repoRoot);
  if (!isInsideRealDir(realRepo, baseCwd)) throw new Error(`baseCwd "${baseCwd}" escapes Git repository root "${repoRoot}".`);
  const relSubdir = path.relative(realRepo, fs.realpathSync(baseCwd));
  const worktreesBase = path.resolve(dataDir || os.tmpdir(), "worktrees", swarmId);
  fs.mkdirSync(worktreesBase, { recursive: true });
  const worktreeRoot = path.join(worktreesBase, name);
  let branch = `swarm/${swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-10)}/${name}`;
  let detached = false;

  if (fs.existsSync(worktreeRoot)) {
    const existing = getGitRepoRoot(worktreeRoot);
    const realEx = existing ? fs.realpathSync(existing) : null;
    if (
      !realEx || fs.lstatSync(worktreeRoot).isSymbolicLink() ||
      !sameRealPath(realEx, fs.realpathSync(worktreeRoot)) ||
      sameRealPath(realEx, realRepo) ||
      !sameRealPath(commonDir(existing), commonDir(repoRoot))
    ) {
      throw new Error(`Managed worktree root does not match requested repository: ${worktreeRoot}`);
    }
    branch = gitOpt(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    detached = !branch;
  } else {
    let addRes = gitExec(repoRoot, ["worktree", "add", "-b", branch, worktreeRoot, baseCommit], { timeout: WORKTREE_ADD_TIMEOUT_MS });
    if (!addRes.ok && BRANCH_EXISTS_RE.test(addRes.stderr)) {
      cleanupPartialWorktreeSync(repoRoot, worktreeRoot);
      addRes = gitExec(repoRoot, ["worktree", "add", "--detach", worktreeRoot, baseCommit], { timeout: WORKTREE_ADD_TIMEOUT_MS });
      detached = true;
      branch = null;
    }
    if (!addRes.ok) {
      cleanupPartialWorktreeSync(repoRoot, worktreeRoot);
      throw new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.toString("utf8").trim()}`);
    }
  }
  const candidate = relSubdir ? path.join(worktreeRoot, relSubdir) : worktreeRoot;
  const actualCwd = fs.existsSync(candidate) ? candidate : worktreeRoot;
  if (actualCwd !== worktreeRoot && !isInsideRealDir(fs.realpathSync(worktreeRoot), actualCwd)) {
    throw new Error(`Managed working directory leaves the worktree: ${actualCwd}`);
  }
  return { mode: "worktree", repoRoot, worktreeRoot, requestedCwd: path.resolve(baseCwd), actualCwd, branch, detached, baseCommit };
}

export async function createWorktreeAsync({ dataDir, swarmId, name, baseCwd }) {
  validateManagedIds(swarmId, name);
  const repoRoot = await getGitRepoRootAsync(baseCwd);
  if (!repoRoot) throw new Error(`Cannot create managed worktree: "${baseCwd}" is not inside a Git repository.`);
  const baseCommit = (await gitOptAsync(repoRoot, ["rev-parse", "--verify", "HEAD"]))?.trim();
  if (!baseCommit) throw new Error(`Cannot create managed worktree: repository "${repoRoot}" has no HEAD commit.`);
  const realRepo = await fs.promises.realpath(repoRoot);
  if (!await isInsideRealDirAsync(realRepo, baseCwd)) throw new Error(`baseCwd "${baseCwd}" escapes Git repository root "${repoRoot}".`);
  const relSubdir = path.relative(realRepo, await fs.promises.realpath(baseCwd));
  const worktreesBase = path.resolve(dataDir || os.tmpdir(), "worktrees", swarmId);
  await fs.promises.mkdir(worktreesBase, { recursive: true });
  const worktreeRoot = path.join(worktreesBase, name);
  let branch = `swarm/${swarmId.replace(/[^a-zA-Z0-9_-]/g, "").slice(-10)}/${name}`;
  let detached = false;

  if (await pathExistsAsync(worktreeRoot)) {
    const existing = await getGitRepoRootAsync(worktreeRoot);
    const realEx = existing ? await fs.promises.realpath(existing) : null;
    const lst = await fs.promises.lstat(worktreeRoot);
    if (
      !realEx || lst.isSymbolicLink() ||
      !sameRealPath(realEx, await fs.promises.realpath(worktreeRoot)) ||
      sameRealPath(realEx, realRepo) ||
      !sameRealPath(await commonDirAsync(existing), await commonDirAsync(repoRoot))
    ) {
      throw new Error(`Managed worktree root does not match requested repository: ${worktreeRoot}`);
    }
    branch = await gitOptAsync(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    detached = !branch;
  } else {
    let addRes = await gitExecAsync(repoRoot, ["worktree", "add", "-b", branch, worktreeRoot, baseCommit], { timeout: WORKTREE_ADD_TIMEOUT_MS });
    if (!addRes.ok && BRANCH_EXISTS_RE.test(addRes.stderr)) {
      await cleanupPartialWorktreeAsync(repoRoot, worktreeRoot);
      addRes = await gitExecAsync(repoRoot, ["worktree", "add", "--detach", worktreeRoot, baseCommit], { timeout: WORKTREE_ADD_TIMEOUT_MS });
      detached = true;
      branch = null;
    }
    if (!addRes.ok) {
      await cleanupPartialWorktreeAsync(repoRoot, worktreeRoot);
      throw new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.toString("utf8").trim()}`);
    }
  }
  const candidate = relSubdir ? path.join(worktreeRoot, relSubdir) : worktreeRoot;
  const actualCwd = (await pathExistsAsync(candidate)) ? candidate : worktreeRoot;
  if (actualCwd !== worktreeRoot && !await isInsideRealDirAsync(await fs.promises.realpath(worktreeRoot), actualCwd)) {
    throw new Error(`Managed working directory leaves the worktree: ${actualCwd}`);
  }
  return { mode: "worktree", repoRoot, worktreeRoot, requestedCwd: path.resolve(baseCwd), actualCwd, branch, detached, baseCommit };
}

// ---------- safe worktree retention inspection (sync & async) ----------

function parseRevListCount(res) {
  if (!res?.ok) return null;
  const raw = res.stdout.toString("utf8").trim();
  if (!/^\d+$/.test(raw)) return null;
  return Number.parseInt(raw, 10);
}

function finalizeRetention({ exists, dirty, commitsAhead, statusKnown, unknownReason, worktreeRoot, branch, headCommit }) {
  if (!statusKnown) {
    return {
      safeToRemove: false,
      retained: true,
      reason: unknownReason || "status_unknown",
      exists,
      dirty,
      commitsAhead: Number.isInteger(commitsAhead) ? commitsAhead : 0,
      statusKnown: false,
      worktreeRoot: worktreeRoot || null,
      branch: branch || null,
      headCommit: headCommit || null,
    };
  }
  let reason = "clean";
  if (dirty && commitsAhead > 0) reason = "dirty_and_commits_ahead";
  else if (dirty) reason = "dirty_worktree";
  else if (commitsAhead > 0) reason = exists ? "commits_ahead" : "branch_commits_ahead";
  else if (!exists) reason = "missing_worktree";
  const safeToRemove = !dirty && commitsAhead === 0;
  return {
    safeToRemove,
    retained: !safeToRemove,
    reason,
    exists,
    dirty,
    commitsAhead,
    statusKnown: true,
    worktreeRoot: worktreeRoot || null,
    branch: branch || null,
    headCommit: headCommit || null,
  };
}

/**
 * Inspects a managed worktree to determine whether it can be safely removed without losing work.
 * Fails closed (`safeToRemove: false`, `statusKnown: false`) when status or commit ancestry cannot
 * be verified (e.g., locked/unreadable directory or missing baseCommit).
 */
export function inspectWorktreeRetention(workspace, { fallbackBaseCommit = null } = {}) {
  if (!workspace || workspace.mode !== "worktree") {
    return {
      safeToRemove: true, retained: false, reason: "not_worktree", exists: false,
      dirty: false, commitsAhead: 0, statusKnown: true,
      worktreeRoot: workspace?.worktreeRoot || null, branch: workspace?.branch || null, headCommit: null,
    };
  }
  const { repoRoot, worktreeRoot, branch, baseCommit } = workspace;
  const effectiveBase = (typeof baseCommit === "string" && COMMIT_RE.test(baseCommit))
    ? baseCommit
    : (typeof fallbackBaseCommit === "string" && COMMIT_RE.test(fallbackBaseCommit) ? fallbackBaseCommit : null);

  const probeTimeout = gitProbeTimeoutMs();

  if (!worktreeRoot || !fs.existsSync(worktreeRoot)) {
    if (typeof branch === "string" && branch.startsWith("swarm/") && repoRoot && fs.existsSync(repoRoot)) {
      const refRes = gitExec(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { timeout: probeTimeout });
      if (refRes.ok) {
        if (!effectiveBase) {
          return finalizeRetention({
            exists: false, dirty: false, commitsAhead: 0, statusKnown: false,
            unknownReason: "missing_base_commit", worktreeRoot, branch, headCommit: refRes.stdout.toString("utf8").trim(),
          });
        }
        const ahead = parseRevListCount(gitExec(repoRoot, ["rev-list", "--count", `${effectiveBase}..refs/heads/${branch}`], { timeout: probeTimeout }));
        if (ahead === null) {
          return finalizeRetention({
            exists: false, dirty: false, commitsAhead: 0, statusKnown: false,
            unknownReason: "commits_ahead_unknown", worktreeRoot, branch, headCommit: refRes.stdout.toString("utf8").trim(),
          });
        }
        return finalizeRetention({
          exists: false, dirty: false, commitsAhead: ahead, statusKnown: true,
          worktreeRoot, branch, headCommit: refRes.stdout.toString("utf8").trim(),
        });
      }
    }
    return finalizeRetention({
      exists: false, dirty: false, commitsAhead: 0, statusKnown: true, worktreeRoot, branch, headCommit: null,
    });
  }

  const statusRes = gitExec(worktreeRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { timeout: probeTimeout });
  if (!statusRes.ok) {
    return finalizeRetention({
      exists: true, dirty: true, commitsAhead: 0, statusKnown: false,
      unknownReason: "git_status_unknown", worktreeRoot, branch, headCommit: null,
    });
  }
  const dirty = statusRes.stdout.length > 0;
  const headCommit = gitOpt(worktreeRoot, ["rev-parse", "--verify", "HEAD"], { timeout: probeTimeout });
  const liveBranch = gitOpt(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: probeTimeout }) || branch || null;
  if (!headCommit) {
    return finalizeRetention({
      exists: true, dirty, commitsAhead: 0, statusKnown: false,
      unknownReason: "head_unknown", worktreeRoot, branch: liveBranch, headCommit: null,
    });
  }
  if (!effectiveBase) {
    return finalizeRetention({
      exists: true, dirty, commitsAhead: 0, statusKnown: false,
      unknownReason: "missing_base_commit", worktreeRoot, branch: liveBranch, headCommit,
    });
  }
  let commitsAhead = parseRevListCount(gitExec(worktreeRoot, ["rev-list", "--count", `${effectiveBase}..HEAD`], { timeout: probeTimeout }));
  if (commitsAhead === null) {
    return finalizeRetention({
      exists: true, dirty, commitsAhead: 0, statusKnown: false,
      unknownReason: "commits_ahead_unknown", worktreeRoot, branch: liveBranch, headCommit,
    });
  }
  if (typeof branch === "string" && branch.startsWith("swarm/") && branch !== liveBranch && repoRoot && fs.existsSync(repoRoot)) {
    const refExists = gitExec(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { timeout: probeTimeout }).ok;
    if (refExists) {
      const bAhead = parseRevListCount(gitExec(repoRoot, ["rev-list", "--count", `${effectiveBase}..refs/heads/${branch}`], { timeout: probeTimeout }));
      if (bAhead === null) {
        return finalizeRetention({
          exists: true, dirty, commitsAhead, statusKnown: false,
          unknownReason: "commits_ahead_unknown", worktreeRoot, branch: liveBranch, headCommit,
        });
      }
      commitsAhead = Math.max(commitsAhead, bAhead);
    }
  }
  return finalizeRetention({
    exists: true, dirty, commitsAhead, statusKnown: true, worktreeRoot, branch: liveBranch, headCommit,
  });
}

export async function inspectWorktreeRetentionAsync(workspace, { fallbackBaseCommit = null } = {}) {
  if (!workspace || workspace.mode !== "worktree") {
    return {
      safeToRemove: true, retained: false, reason: "not_worktree", exists: false,
      dirty: false, commitsAhead: 0, statusKnown: true,
      worktreeRoot: workspace?.worktreeRoot || null, branch: workspace?.branch || null, headCommit: null,
    };
  }
  const { repoRoot, worktreeRoot, branch, baseCommit } = workspace;
  const effectiveBase = (typeof baseCommit === "string" && COMMIT_RE.test(baseCommit))
    ? baseCommit
    : (typeof fallbackBaseCommit === "string" && COMMIT_RE.test(fallbackBaseCommit) ? fallbackBaseCommit : null);

  const probeTimeout = gitProbeTimeoutMs();

  if (!worktreeRoot || !await pathExistsAsync(worktreeRoot)) {
    if (typeof branch === "string" && branch.startsWith("swarm/") && repoRoot && await pathExistsAsync(repoRoot)) {
      const refRes = await gitExecAsync(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { timeout: probeTimeout });
      if (refRes.ok) {
        const refSha = refRes.stdout.toString("utf8").trim();
        if (!effectiveBase) {
          return finalizeRetention({
            exists: false, dirty: false, commitsAhead: 0, statusKnown: false,
            unknownReason: "missing_base_commit", worktreeRoot, branch, headCommit: refSha,
          });
        }
        const ahead = parseRevListCount(await gitExecAsync(repoRoot, ["rev-list", "--count", `${effectiveBase}..refs/heads/${branch}`], { timeout: probeTimeout }));
        if (ahead === null) {
          return finalizeRetention({
            exists: false, dirty: false, commitsAhead: 0, statusKnown: false,
            unknownReason: "commits_ahead_unknown", worktreeRoot, branch, headCommit: refSha,
          });
        }
        return finalizeRetention({
          exists: false, dirty: false, commitsAhead: ahead, statusKnown: true,
          worktreeRoot, branch, headCommit: refSha,
        });
      }
    }
    return finalizeRetention({
      exists: false, dirty: false, commitsAhead: 0, statusKnown: true, worktreeRoot, branch, headCommit: null,
    });
  }

  const [statusRes, headCommit, symBranch] = await Promise.all([
    gitExecAsync(worktreeRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { timeout: probeTimeout }),
    gitOptAsync(worktreeRoot, ["rev-parse", "--verify", "HEAD"], { timeout: probeTimeout }),
    gitOptAsync(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: probeTimeout }),
  ]);
  if (!statusRes.ok) {
    return finalizeRetention({
      exists: true, dirty: true, commitsAhead: 0, statusKnown: false,
      unknownReason: "git_status_unknown", worktreeRoot, branch, headCommit: null,
    });
  }
  const dirty = statusRes.stdout.length > 0;
  const liveBranch = symBranch || branch || null;
  if (!headCommit) {
    return finalizeRetention({
      exists: true, dirty, commitsAhead: 0, statusKnown: false,
      unknownReason: "head_unknown", worktreeRoot, branch: liveBranch, headCommit: null,
    });
  }
  if (!effectiveBase) {
    return finalizeRetention({
      exists: true, dirty, commitsAhead: 0, statusKnown: false,
      unknownReason: "missing_base_commit", worktreeRoot, branch: liveBranch, headCommit,
    });
  }
  let commitsAhead = parseRevListCount(await gitExecAsync(worktreeRoot, ["rev-list", "--count", `${effectiveBase}..HEAD`], { timeout: probeTimeout }));
  if (commitsAhead === null) {
    return finalizeRetention({
      exists: true, dirty, commitsAhead: 0, statusKnown: false,
      unknownReason: "commits_ahead_unknown", worktreeRoot, branch: liveBranch, headCommit,
    });
  }
  if (typeof branch === "string" && branch.startsWith("swarm/") && branch !== liveBranch && repoRoot && await pathExistsAsync(repoRoot)) {
    const refExists = (await gitExecAsync(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { timeout: probeTimeout })).ok;
    if (refExists) {
      const bAhead = parseRevListCount(await gitExecAsync(repoRoot, ["rev-list", "--count", `${effectiveBase}..refs/heads/${branch}`], { timeout: probeTimeout }));
      if (bAhead === null) {
        return finalizeRetention({
          exists: true, dirty, commitsAhead, statusKnown: false,
          unknownReason: "commits_ahead_unknown", worktreeRoot, branch: liveBranch, headCommit,
        });
      }
      commitsAhead = Math.max(commitsAhead, bAhead);
    }
  }
  return finalizeRetention({
    exists: true, dirty, commitsAhead, statusKnown: true, worktreeRoot, branch: liveBranch, headCommit,
  });
}

// ---------- instant rename-aside + background async removal (sync & async) ----------

function resolveTrashBaseForWorktree(worktreeRoot) {
  const parent = path.dirname(worktreeRoot);
  const grandparent = path.dirname(parent);
  if (path.basename(grandparent) === "worktrees") {
    return { trashBase: path.join(grandparent, ".trash"), swarmDir: parent };
  }
  return { trashBase: path.join(parent, ".trash"), swarmDir: null };
}

function makeTrashPath(trashBase, worktreeRoot) {
  const parentName = path.basename(path.dirname(worktreeRoot)).replace(/[^a-zA-Z0-9._-]/g, "_").slice(-16);
  const leafName = path.basename(worktreeRoot).replace(/[^a-zA-Z0-9._-]/g, "_").slice(-24);
  const label = `${parentName}-${leafName}`.replace(/^-+|-+$/g, "") || "wt";
  return path.join(trashBase, `${label}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
}

function scheduleBackgroundDelete(targetPath) {
  return fs.promises.rm(targetPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => {});
}

function assertSafeRemoveTarget(repoRoot, worktreeRoot) {
  const realRepo = resolveCanonicalPath(repoRoot);
  const realWt = resolveCanonicalPath(worktreeRoot);
  const repoKey = canonicalKey(realRepo);
  const wtKey = canonicalKey(realWt);
  if (wtKey === repoKey || repoKey.startsWith(wtKey + path.sep)) {
    throw new Error(`Refusing to remove worktree path that equals or contains repoRoot: ${worktreeRoot}`);
  }
}

export function removeWorktree(workspace, { discard = false } = {}) {
  if (!workspace || workspace.mode !== "worktree") {
    return { removed: false, retained: false, reason: "not_worktree", worktreeRoot: null, branch: null, dirty: false, commitsAhead: 0 };
  }
  const { repoRoot, worktreeRoot, branch } = workspace;
  if (!repoRoot || !worktreeRoot) {
    return { removed: false, retained: false, reason: "missing_paths", worktreeRoot: worktreeRoot || null, branch: branch || null, dirty: false, commitsAhead: 0 };
  }
  assertSafeRemoveTarget(repoRoot, worktreeRoot);

  if (!discard) {
    const info = inspectWorktreeRetention(workspace);
    if (!info.safeToRemove) {
      return {
        removed: false,
        retained: true,
        reason: info.reason,
        worktreeRoot,
        branch: info.branch || branch || null,
        dirty: Boolean(info.dirty),
        commitsAhead: Number(info.commitsAhead) || 0,
        statusKnown: Boolean(info.statusKnown),
      };
    }
  }

  let trashedTo = null;
  const { trashBase, swarmDir } = resolveTrashBaseForWorktree(worktreeRoot);
  if (fs.existsSync(worktreeRoot)) {
    let moved = false;
    try {
      fs.mkdirSync(trashBase, { recursive: true });
      const candidate = makeTrashPath(trashBase, worktreeRoot);
      renameSyncWithRetry(worktreeRoot, candidate);
      trashedTo = candidate;
      moved = true;
    } catch {
      // Rename blocked (e.g., open handle on Windows): fall back to git worktree remove + rmSync.
      if (fs.existsSync(repoRoot)) gitExec(repoRoot, ["worktree", "remove", "--force", worktreeRoot], { timeout: 15_000 });
      if (fs.existsSync(worktreeRoot)) {
        try { fs.rmSync(worktreeRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); } catch {}
      }
    }
    if (moved && trashedTo) {
      void scheduleBackgroundDelete(trashedTo);
    } else if (fs.existsSync(worktreeRoot)) {
      return {
        removed: false,
        retained: true,
        reason: "remove_locked",
        worktreeRoot,
        branch: branch || null,
        dirty: false,
        commitsAhead: 0,
        statusKnown: true,
      };
    }
  }

  // Prune BEFORE branch deletion so Git clears the worktree ref lock and `branch -D` succeeds.
  if (fs.existsSync(repoRoot)) {
    const probeTimeout = gitProbeTimeoutMs();
    gitExec(repoRoot, ["worktree", "prune"], { timeout: probeTimeout });
    if (typeof branch === "string" && branch.startsWith("swarm/")) {
      gitExec(repoRoot, ["branch", "-D", branch], { timeout: probeTimeout });
    }
  }
  if (swarmDir) {
    try { fs.rmdirSync(swarmDir); } catch {}
  }
  return {
    removed: true,
    retained: false,
    worktreeRoot,
    branch: branch || null,
    trashedTo,
    discarded: Boolean(discard),
  };
}

export async function removeWorktreeAsync(workspace, { discard = false } = {}) {
  if (!workspace || workspace.mode !== "worktree") {
    return { removed: false, retained: false, reason: "not_worktree", worktreeRoot: null, branch: null, dirty: false, commitsAhead: 0 };
  }
  const { repoRoot, worktreeRoot, branch } = workspace;
  if (!repoRoot || !worktreeRoot) {
    return { removed: false, retained: false, reason: "missing_paths", worktreeRoot: worktreeRoot || null, branch: branch || null, dirty: false, commitsAhead: 0 };
  }
  assertSafeRemoveTarget(repoRoot, worktreeRoot);

  if (!discard) {
    const info = await inspectWorktreeRetentionAsync(workspace);
    if (!info.safeToRemove) {
      return {
        removed: false,
        retained: true,
        reason: info.reason,
        worktreeRoot,
        branch: info.branch || branch || null,
        dirty: Boolean(info.dirty),
        commitsAhead: Number(info.commitsAhead) || 0,
        statusKnown: Boolean(info.statusKnown),
      };
    }
  }

  let trashedTo = null;
  let bgRmPromise = null;
  const { trashBase, swarmDir } = resolveTrashBaseForWorktree(worktreeRoot);
  if (await pathExistsAsync(worktreeRoot)) {
    let moved = false;
    try {
      await fs.promises.mkdir(trashBase, { recursive: true });
      const candidate = makeTrashPath(trashBase, worktreeRoot);
      await renameAsyncWithRetry(worktreeRoot, candidate);
      trashedTo = candidate;
      moved = true;
    } catch {
      if (await pathExistsAsync(repoRoot)) {
        await gitExecAsync(repoRoot, ["worktree", "remove", "--force", worktreeRoot], { timeout: 15_000 });
      }
      if (await pathExistsAsync(worktreeRoot)) {
        try { await fs.promises.rm(worktreeRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); } catch {}
      }
    }
    if (moved && trashedTo) {
      bgRmPromise = scheduleBackgroundDelete(trashedTo);
    } else if (await pathExistsAsync(worktreeRoot)) {
      return {
        removed: false,
        retained: true,
        reason: "remove_locked",
        worktreeRoot,
        branch: branch || null,
        dirty: false,
        commitsAhead: 0,
        statusKnown: true,
      };
    }
  }

  if (await pathExistsAsync(repoRoot)) {
    const probeTimeout = gitProbeTimeoutMs();
    await gitExecAsync(repoRoot, ["worktree", "prune"], { timeout: probeTimeout });
    if (typeof branch === "string" && branch.startsWith("swarm/")) {
      await gitExecAsync(repoRoot, ["branch", "-D", branch], { timeout: probeTimeout });
    }
  }
  if (swarmDir) {
    try { await fs.promises.rmdir(swarmDir); } catch {}
  }
  // Allow tiny worktrees to finish deleting before returning while keeping large deletes < 50ms.
  if (bgRmPromise) {
    await Promise.race([bgRmPromise, unrefDelay(25)]);
  }
  return {
    removed: true,
    retained: false,
    worktreeRoot,
    branch: branch || null,
    trashedTo,
    discarded: Boolean(discard),
  };
}

// ---------- trash & retained worktree pruning ----------

export async function pruneWorktreeTrash(dataDir) {
  const trashDir = path.join(path.resolve(dataDir), "worktrees", ".trash");
  const removed = [];
  const failed = [];
  let entries = [];
  try {
    entries = await fs.promises.readdir(trashDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return { removed, failed, trashDir };
    failed.push({ path: trashDir, error: err?.message || String(err) });
    return { removed, failed, trashDir };
  }
  for (const ent of entries) {
    const full = path.join(trashDir, ent.name);
    try {
      await fs.promises.rm(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      removed.push(full);
    } catch (err) {
      failed.push({ path: full, error: err?.message || String(err) });
    }
  }
  try { await fs.promises.rmdir(trashDir); } catch {}
  return { removed, failed, trashDir };
}

async function inferRepoRootForWorktreeAsync(worktreeRoot, fallbackRepoRoot = null) {
  const probeTimeout = gitProbeTimeoutMs();
  const wtList = await gitExecAsync(worktreeRoot, ["worktree", "list", "--porcelain"], { timeout: probeTimeout });
  if (wtList.ok) {
    for (const line of wtList.stdout.toString("utf8").split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const candidate = line.slice("worktree ".length).trim();
        if (candidate && await pathExistsAsync(candidate)) return candidate;
        break;
      }
    }
  }
  const common = await gitOptAsync(worktreeRoot, ["rev-parse", "--git-common-dir"], { timeout: probeTimeout });
  if (common) {
    const absCommon = path.resolve(worktreeRoot, common);
    if (path.basename(absCommon) === ".git") {
      const parent = path.dirname(absCommon);
      if (await pathExistsAsync(parent)) return parent;
    }
  }
  return fallbackRepoRoot;
}

/**
 * Cleans `.trash` and retained worktree directories under `<dataDir>/worktrees`.
 * With `force: false` (default), dirty or commits-ahead worktrees are safely retained.
 * With `force: true`, non-active worktrees are discarded via instant rename-aside + prune.
 */
export async function pruneWorktrees({ dataDir, swarmId = null, baseCwd = null, force = false, activeWorktreeRoots = null } = {}) {
  const removed = [];
  const retained = [];
  const errors = [];
  const trash = dataDir ? await pruneWorktreeTrash(dataDir) : { removed: [], failed: [], trashDir: null };
  const touchedRepos = new Set();

  const fallbackRepoRoot = baseCwd ? await getGitRepoRootAsync(baseCwd) : null;
  if (fallbackRepoRoot) touchedRepos.add(fallbackRepoRoot);

  const activeSet = new Set();
  if (activeWorktreeRoots) {
    for (const r of activeWorktreeRoots) {
      if (typeof r === "string" && r.trim()) activeSet.add(canonicalKey(await resolveCanonicalPathAsync(r)));
    }
  }

  if (dataDir) {
    const worktreesRoot = path.join(path.resolve(dataDir), "worktrees");
    let swarmDirs = [];
    if (swarmId !== null && swarmId !== undefined) {
      if (typeof swarmId !== "string" || !SWARM_ID_RE.test(swarmId) || /[. ]$/.test(swarmId) || isWindowsReservedName(swarmId)) {
        throw new Error(`Invalid swarmId "${swarmId}" for pruneWorktrees.`);
      }
      const single = path.join(worktreesRoot, swarmId);
      if (await pathExistsAsync(single)) swarmDirs = [{ sid: swarmId, dir: single }];
    } else {
      try {
        const entries = await fs.promises.readdir(worktreesRoot, { withFileTypes: true });
        swarmDirs = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith("."))
          .map((e) => ({ sid: e.name, dir: path.join(worktreesRoot, e.name) }));
      } catch (err) {
        if (err?.code !== "ENOENT") errors.push({ swarmId: null, name: null, worktreeRoot: worktreesRoot, error: err?.message || String(err) });
      }
    }

    const repoHeadCache = new Map();
    const probeTimeout = gitProbeTimeoutMs();
    const getRepoHead = async (rRoot) => {
      if (!rRoot) return null;
      const key = canonicalKey(rRoot);
      if (!repoHeadCache.has(key)) {
        repoHeadCache.set(key, await gitOptAsync(rRoot, ["rev-parse", "--verify", "HEAD"], { timeout: probeTimeout }));
      }
      return repoHeadCache.get(key);
    };

    for (const { sid, dir } of swarmDirs) {
      let children = [];
      try {
        children = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err?.code !== "ENOENT") errors.push({ swarmId: sid, name: null, worktreeRoot: dir, error: err?.message || String(err) });
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory() || child.name.startsWith(".")) continue;
        const wtRoot = path.join(dir, child.name);
        if (activeSet.has(canonicalKey(await resolveCanonicalPathAsync(wtRoot)))) continue;

        try {
          const inferredRepo = await inferRepoRootForWorktreeAsync(wtRoot, fallbackRepoRoot);
          if (inferredRepo) touchedRepos.add(inferredRepo);
          const branch = await gitOptAsync(wtRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: probeTimeout });
          const repoHead = await getRepoHead(inferredRepo);

          if (!inferredRepo) {
            if (!force) {
              retained.push({
                swarmId: sid, name: child.name, worktreeRoot: wtRoot, branch: branch || null,
                reason: "unknown_repo", dirty: true, commitsAhead: 0,
              });
              continue;
            }
            const { trashBase } = resolveTrashBaseForWorktree(wtRoot);
            await fs.promises.mkdir(trashBase, { recursive: true });
            const trashPath = makeTrashPath(trashBase, wtRoot);
            try {
              await renameAsyncWithRetry(wtRoot, trashPath);
              await Promise.race([scheduleBackgroundDelete(trashPath), unrefDelay(25)]);
            } catch {
              await fs.promises.rm(wtRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
            }
            removed.push({ swarmId: sid, name: child.name, worktreeRoot: wtRoot, branch: branch || null, discarded: true });
            continue;
          }

          const ws = { mode: "worktree", repoRoot: inferredRepo, worktreeRoot: wtRoot, branch: branch || null, baseCommit: null };
          if (!force) {
            const info = await inspectWorktreeRetentionAsync(ws, { fallbackBaseCommit: repoHead });
            if (!info.safeToRemove) {
              retained.push({
                swarmId: sid, name: child.name, worktreeRoot: wtRoot, branch: info.branch || branch || null,
                reason: info.reason, dirty: Boolean(info.dirty), commitsAhead: Number(info.commitsAhead) || 0,
              });
              continue;
            }
          }
          const res = await removeWorktreeAsync(ws, { discard: true });
          if (res.removed) {
            removed.push({ swarmId: sid, name: child.name, worktreeRoot: wtRoot, branch: res.branch || branch || null, discarded: Boolean(force) });
          } else {
            retained.push({
              swarmId: sid, name: child.name, worktreeRoot: wtRoot, branch: res.branch || branch || null,
              reason: res.reason || "remove_failed", dirty: Boolean(res.dirty), commitsAhead: Number(res.commitsAhead) || 0,
            });
          }
        } catch (err) {
          errors.push({ swarmId: sid, name: child.name, worktreeRoot: wtRoot, error: err?.message || String(err) });
        }
      }
      try { await fs.promises.rmdir(dir); } catch {}
    }
  }

  for (const rRoot of touchedRepos) {
    if (await pathExistsAsync(rRoot)) {
      await gitExecAsync(rRoot, ["worktree", "prune"], { timeout: gitProbeTimeoutMs() });
    }
  }

  return {
    ok: errors.length === 0 && trash.failed.length === 0,
    force: Boolean(force),
    swarmId: swarmId || null,
    removed,
    retained,
    trashRemoved: trash.removed,
    trashFailed: trash.failed,
    errors,
  };
}

export const pruneRetainedWorktrees = pruneWorktrees;

// ---------- git snapshot (sync & async) ----------

function makeEmptySnapshot(repoRoot, actualCwd, baseCommit) {
  return {
    isGit: Boolean(repoRoot),
    repoRoot,
    actualCwd,
    branch: null,
    detached: false,
    baseCommit,
    headCommit: null,
    commitsAhead: false,
    dirty: false,
    statusKnown: false,
    counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0, totalFiles: 0 },
    files: [],
    filesTruncated: false,
  };
}

function applySnapshotData(snap, { headCommit, branch, baseCommit, statusRes, diffOutputs }) {
  Object.assign(snap, {
    headCommit,
    branch,
    detached: !branch && Boolean(headCommit),
    baseCommit: baseCommit || headCommit,
    commitsAhead: Boolean(baseCommit && headCommit && baseCommit !== headCommit),
    statusKnown: statusRes.ok,
  });
  const paths = new Set();
  const record = (status, filePath, oldPath = null) => {
    if (!filePath) { snap.statusKnown = false; return; }
    if (!paths.has(filePath) && snap.files.length < 100) {
      snap.files.push(oldPath ? { status, path: filePath, oldPath } : { status, path: filePath });
    }
    paths.add(filePath);
    if (oldPath) record("source", oldPath);
  };
  if (statusRes.ok && statusRes.stdout.length) {
    const entries = statusRes.stdout.toString("utf8").split("\0");
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.startsWith("1 ") || e.startsWith("2 ")) {
        const renamed = e[0] === "2";
        const parts = e.split(" ");
        const xy = parts[1] || "..";
        snap.counts.staged += xy[0] !== "." ? 1 : 0;
        snap.counts.unstaged += xy[1] !== "." ? 1 : 0;
        record(xy, parts.slice(renamed ? 9 : 8).join(" "), renamed ? entries[++i] : null);
      } else if (e.startsWith("u ")) {
        snap.counts.conflicted++;
        record("UU", e.split(" ").slice(10).join(" "));
      } else if (e.startsWith("? ")) {
        snap.counts.untracked++;
        record("??", e.slice(2));
      }
    }
  }
  for (const { res: diff, committed, markUnknown } of diffOutputs) {
    if (markUnknown) { snap.statusKnown = false; continue; }
    if (!diff.ok) { snap.statusKnown = false; continue; }
    const entries = diff.stdout.toString("utf8").split("\0");
    for (let i = 0; i < entries.length - 1; i++) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entries[i]);
      if (!m) { snap.statusKnown = false; break; }
      snap.counts.insertions += Number(m[1]) || 0;
      snap.counts.deletions += Number(m[2]) || 0;
      const oldPath = m[3] ? null : entries[++i];
      if (committed) record("committed", m[3] || entries[++i], oldPath);
      else if (!m[3]) i++;
    }
  }
  snap.counts.totalFiles = paths.size;
  snap.dirty = snap.counts.staged + snap.counts.unstaged + snap.counts.untracked + snap.counts.conflicted > 0;
  snap.filesTruncated = paths.size > snap.files.length;
  return snap;
}

export function captureGitSnapshot(workspace) {
  const ws = typeof workspace === "string" ? { actualCwd: workspace } : (workspace || {});
  const actualCwd = ws.actualCwd || ws.worktreeRoot || ws.repoRoot || null;
  const baseCommit = ws.baseCommit || null;
  const repoRoot = actualCwd ? getGitRepoRoot(actualCwd) : null;
  const snap = makeEmptySnapshot(repoRoot, actualCwd, baseCommit);
  if (!repoRoot) return snap;

  const probeTimeout = gitProbeTimeoutMs();
  const headCommit = gitOpt(actualCwd, ["rev-parse", "HEAD"], { timeout: probeTimeout });
  const branch = gitOpt(actualCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: probeTimeout });
  const statusRes = gitExec(repoRoot, ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { timeout: probeTimeout });
  const commitsAhead = Boolean(baseCommit && headCommit && baseCommit !== headCommit);
  const diffOutputs = [];
  if (commitsAhead) {
    if (COMMIT_RE.test(baseCommit)) {
      diffOutputs.push({ res: gitExec(repoRoot, [...DIFF_BASE, "--numstat", "-z", baseCommit, headCommit, "--"], { timeout: probeTimeout }), committed: true });
    } else {
      diffOutputs.push({ markUnknown: true });
    }
  }
  if (headCommit) {
    diffOutputs.push({ res: gitExec(repoRoot, [...DIFF_BASE, "--numstat", "-z", headCommit, "--"], { timeout: probeTimeout }), committed: false });
  } else {
    diffOutputs.push({ res: gitExec(repoRoot, [...DIFF_BASE, "--numstat", "-z", "--cached", "--"], { timeout: probeTimeout }), committed: false });
    diffOutputs.push({ res: gitExec(repoRoot, [...DIFF_BASE, "--numstat", "-z", "--"], { timeout: probeTimeout }), committed: false });
    if (baseCommit || !branch) diffOutputs.push({ markUnknown: true });
  }
  return applySnapshotData(snap, { headCommit, branch, baseCommit, statusRes, diffOutputs });
}

export async function captureGitSnapshotAsync(workspace) {
  const ws = typeof workspace === "string" ? { actualCwd: workspace } : (workspace || {});
  const actualCwd = ws.actualCwd || ws.worktreeRoot || ws.repoRoot || null;
  const baseCommit = ws.baseCommit || null;
  const repoRoot = actualCwd ? await getGitRepoRootAsync(actualCwd) : null;
  const snap = makeEmptySnapshot(repoRoot, actualCwd, baseCommit);
  if (!repoRoot) return snap;

  const probeTimeout = gitProbeTimeoutMs();
  const [headCommit, branch, statusRes] = await Promise.all([
    gitOptAsync(actualCwd, ["rev-parse", "HEAD"], { timeout: probeTimeout }),
    gitOptAsync(actualCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: probeTimeout }),
    gitExecAsync(repoRoot, ["status", "--porcelain=v2", "-z", "--untracked-files=all"], { timeout: probeTimeout }),
  ]);
  const commitsAhead = Boolean(baseCommit && headCommit && baseCommit !== headCommit);
  const diffJobs = [];
  if (commitsAhead) {
    if (COMMIT_RE.test(baseCommit)) {
      diffJobs.push(gitExecAsync(repoRoot, [...DIFF_BASE, "--numstat", "-z", baseCommit, headCommit, "--"], { timeout: probeTimeout }).then((res) => ({ res, committed: true })));
    } else {
      diffJobs.push(Promise.resolve({ markUnknown: true }));
    }
  }
  if (headCommit) {
    diffJobs.push(gitExecAsync(repoRoot, [...DIFF_BASE, "--numstat", "-z", headCommit, "--"], { timeout: probeTimeout }).then((res) => ({ res, committed: false })));
  } else {
    diffJobs.push(gitExecAsync(repoRoot, [...DIFF_BASE, "--numstat", "-z", "--cached", "--"], { timeout: probeTimeout }).then((res) => ({ res, committed: false })));
    diffJobs.push(gitExecAsync(repoRoot, [...DIFF_BASE, "--numstat", "-z", "--"], { timeout: probeTimeout }).then((res) => ({ res, committed: false })));
    if (baseCommit || !branch) diffJobs.push(Promise.resolve({ markUnknown: true }));
  }
  const diffOutputs = await Promise.all(diffJobs);
  return applySnapshotData(snap, { headCommit, branch, baseCommit, statusRes, diffOutputs });
}

// ---------- merge_check (sync & async) ----------

function checkoutIdentity(workspace) {
  const { worktreeRoot, actualCwd, repoRoot, baseCommit } = workspace;
  const root = fs.realpathSync(worktreeRoot || actualCwd);
  const top = (p) => fs.realpathSync(gitText(p, ["rev-parse", "--show-toplevel"]));
  if (!sameRealPath(top(root), root) || (actualCwd && !sameRealPath(fs.realpathSync(actualCwd), root) && !sameRealPath(top(actualCwd), root))) {
    throw new Error("Registered worker checkout is not the actual Git worktree root.");
  }
  const common = commonDir(root);
  if (repoRoot && (sameRealPath(fs.realpathSync(repoRoot), root) || !sameRealPath(commonDir(repoRoot), common))) {
    throw new Error("Worker checkout does not belong to the registered Git repository.");
  }
  if (typeof baseCommit !== "string" || !COMMIT_RE.test(baseCommit) || gitText(root, ["rev-parse", "--verify", `${baseCommit}^{commit}`]) !== baseCommit) {
    throw new Error("Missing or invalid baseCommit.");
  }
  const headCommit = gitText(root, ["rev-parse", "--verify", "HEAD"]);
  if (headCommit !== baseCommit) gitMust(root, ["merge-base", "--is-ancestor", baseCommit, headCommit]);
  return { root, common, headCommit };
}

async function checkoutIdentityAsync(workspace) {
  const { worktreeRoot, actualCwd, repoRoot, baseCommit } = workspace;
  const root = await fs.promises.realpath(worktreeRoot || actualCwd);
  const top = async (p) => fs.promises.realpath(await gitTextAsync(p, ["rev-parse", "--show-toplevel"]));
  if (!sameRealPath(await top(root), root) || (actualCwd && !sameRealPath(await fs.promises.realpath(actualCwd), root) && !sameRealPath(await top(actualCwd), root))) {
    throw new Error("Registered worker checkout is not the actual Git worktree root.");
  }
  const common = await commonDirAsync(root);
  if (repoRoot && (sameRealPath(await fs.promises.realpath(repoRoot), root) || !sameRealPath(await commonDirAsync(repoRoot), common))) {
    throw new Error("Worker checkout does not belong to the registered Git repository.");
  }
  if (typeof baseCommit !== "string" || !COMMIT_RE.test(baseCommit) || (await gitTextAsync(root, ["rev-parse", "--verify", `${baseCommit}^{commit}`])) !== baseCommit) {
    throw new Error("Missing or invalid baseCommit.");
  }
  const headCommit = await gitTextAsync(root, ["rev-parse", "--verify", "HEAD"]);
  if (headCommit !== baseCommit) await gitMustAsync(root, ["merge-base", "--is-ancestor", baseCommit, headCommit]);
  return { root, common, headCommit };
}

function summarizeCollectedPaths(committedPaths, stagedPaths, unstagedPaths, untrackedPaths, rawUnmerged) {
  const unmergedPaths = [...new Set(rawUnmerged.map((e) => {
    const tab = e.indexOf("\t");
    if (tab < 0) throw new Error("Invalid unmerged Git entry.");
    return e.slice(tab + 1);
  }))];
  const paths = [...new Set([...committedPaths, ...stagedPaths, ...unstagedPaths, ...untrackedPaths, ...unmergedPaths])].sort();
  return { committedPaths, stagedPaths, unstagedPaths, untrackedPaths, unmergedPaths, paths, fileCount: paths.length };
}

function collectPaths(root, baseCommit) {
  const z = (args) => gitListZ(root, args);
  return summarizeCollectedPaths(
    z([...PATH_DIFF, baseCommit, "HEAD", "--"]),
    z([...PATH_DIFF, "--cached", "HEAD", "--"]),
    z([...PATH_DIFF, "--"]),
    z(["ls-files", "--others", "--exclude-standard", "-z"]),
    z(["ls-files", "--unmerged", "-z"]),
  );
}

async function collectPathsAsync(root, baseCommit) {
  const [committedPaths, stagedPaths, unstagedPaths, untrackedPaths, rawUnmerged] = await Promise.all([
    gitListZAsync(root, [...PATH_DIFF, baseCommit, "HEAD", "--"]),
    gitListZAsync(root, [...PATH_DIFF, "--cached", "HEAD", "--"]),
    gitListZAsync(root, [...PATH_DIFF, "--"]),
    gitListZAsync(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
    gitListZAsync(root, ["ls-files", "--unmerged", "-z"]),
  ]);
  return summarizeCollectedPaths(committedPaths, stagedPaths, unstagedPaths, untrackedPaths, rawUnmerged);
}

function findOverlaps(workers, ignoreCase) {
  const norm = ignoreCase ? (p) => p.toLowerCase() : (p) => p;
  const idx = workers.map((w) => new Map(w.paths.map((p) => [norm(p), p])));
  const scan = (keys, other, found, exact) => {
    for (const f of keys) {
      if (exact && other.has(f)) found.add(other.get(f));
      for (let s = f.indexOf("/"); s > 0; s = f.indexOf("/", s + 1)) {
        if (other.has(f.slice(0, s))) found.add(other.get(f.slice(0, s)));
      }
    }
  };
  const overlaps = [];
  for (let i = 0; i < workers.length; i++) {
    for (let j = i + 1; j < workers.length; j++) {
      const found = new Set();
      scan(idx[j].keys(), idx[i], found, true);
      scan(idx[i].keys(), idx[j], found, false);
      if (found.size) overlaps.push({ a: workers[i].name, b: workers[j].name, paths: [...found].sort(), count: found.size });
    }
  }
  return overlaps;
}

function validateMemberList(members, minCount, opName) {
  if (!Array.isArray(members)) throw new Error(`${opName} requires an array of members.`);
  const seen = new Set();
  for (const m of members) {
    if (!m?.name || seen.has(m.name)) throw new Error(`${opName} requires distinct worker members.`);
    seen.add(m.name);
    if (m.state === "working") throw new Error(`Cannot run ${opName} while @${m.name} is working.`);
    if (m.workspace?.mode !== "worktree") throw new Error(`Worker @${m.name} does not have a managed worktree.`);
  }
  if (members.length < minCount) throw new Error(`${opName} requires at least ${minCount} managed worktree worker(s).`);
}

function inspectMembers(members, minCount, opName) {
  validateMemberList(members, minCount, opName);
  const bases = new Set(members.map((m) => m.workspace.baseCommit));
  let common = null, incomparable = bases.size !== 1, ignoreCase = false;
  const roots = new Set();
  const entries = members.map((m) => {
    const entry = { name: m.name, baseCommit: m.workspace.baseCommit ?? null, complete: false };
    try {
      const id = checkoutIdentity(m.workspace);
      common ??= id.common;
      if (!sameRealPath(common, id.common)) throw new Error("Workers have different Git common directories.");
      const rootKey = canonicalKey(id.root);
      if (roots.has(rootKey)) throw new Error("Workers share the same checkout.");
      roots.add(rootKey);
      ignoreCase ||= isIgnoreCase(id.root);
      Object.assign(entry, { worktreeRoot: id.root, headCommit: id.headCommit, common: id.common }, collectPaths(id.root, entry.baseCommit));
      entry.complete = true;
    } catch (err) {
      entry.error = err.message;
      if (!entry.worktreeRoot) incomparable = true;
    }
    return entry;
  });
  for (const e of entries) {
    if (e.complete && gitOpt(e.worktreeRoot, ["rev-parse", "--verify", "HEAD"]) !== e.headCommit) {
      Object.assign(e, { complete: false, error: "HEAD changed during check." });
    }
  }
  return { entries, bases, incomparable, ignoreCase };
}

async function inspectMembersAsync(members, minCount, opName) {
  validateMemberList(members, minCount, opName);
  const bases = new Set(members.map((m) => m.workspace.baseCommit));
  let incomparable = bases.size !== 1;
  const rawResults = await Promise.all(members.map(async (m) => {
    const entry = { name: m.name, baseCommit: m.workspace.baseCommit ?? null, complete: false };
    try {
      const id = await checkoutIdentityAsync(m.workspace);
      const [ic, collected] = await Promise.all([
        isIgnoreCaseAsync(id.root),
        collectPathsAsync(id.root, entry.baseCommit),
      ]);
      Object.assign(entry, { worktreeRoot: id.root, headCommit: id.headCommit, common: id.common }, collected);
      entry.complete = true;
      return { entry, ic };
    } catch (err) {
      entry.error = err.message;
      return { entry, ic: false };
    }
  }));

  let common = null;
  let ignoreCase = false;
  const roots = new Set();
  const entries = [];
  for (const { entry, ic } of rawResults) {
    ignoreCase ||= ic;
    if (entry.complete) {
      common ??= entry.common;
      const rootKey = canonicalKey(entry.worktreeRoot);
      if (!sameRealPath(common, entry.common)) {
        entry.complete = false;
        entry.error = "Workers have different Git common directories.";
        incomparable = true;
      } else if (roots.has(rootKey)) {
        entry.complete = false;
        entry.error = "Workers share the same checkout.";
        incomparable = true;
      } else {
        roots.add(rootKey);
      }
    } else if (!entry.worktreeRoot) {
      incomparable = true;
    }
    entries.push(entry);
  }
  await Promise.all(entries.map(async (e) => {
    if (e.complete && (await gitOptAsync(e.worktreeRoot, ["rev-parse", "--verify", "HEAD"])) !== e.headCommit) {
      Object.assign(e, { complete: false, error: "HEAD changed during check." });
    }
  }));
  return { entries, bases, incomparable, ignoreCase };
}

function buildMergeCheckResult({ entries, bases, incomparable, ignoreCase }) {
  const collected = !incomparable && entries.every((w) => w.complete);
  const complete = collected && entries.every((w) => !w.unmergedPaths.length);
  const overlaps = collected ? findOverlaps(entries, ignoreCase) : [];
  const manual = new Set(overlaps.flatMap(({ a, b }) => [a, b]));
  for (const e of entries) if (!collected || e.unmergedPaths?.length) manual.add(e.name);
  const independent = entries.filter((w) => !manual.has(w.name)).map((w) => w.name);
  const status = incomparable ? "incomparable" : !complete ? "incomplete" : overlaps.length ? "overlap" : "clean";
  return {
    status,
    baseCommit: bases.size === 1 ? entries[0].baseCommit : null,
    workers: entries,
    overlaps,
    independentGroups: independent.length ? [independent] : [],
    manualReviewRequired: [...manual],
  };
}

export function mergeCheck(members) {
  return buildMergeCheckResult(inspectMembers(members, 2, "merge_check"));
}

export { mergeCheck as checkMergeOverlaps };

export async function mergeCheckAsync(members) {
  return buildMergeCheckResult(await inspectMembersAsync(members, 2, "merge_check"));
}

// ---------- integrateWorktrees (sync & async, pinned SHAs, HEAD stability, clean rollback) ----------

function validateUntrackedFile(realRepoRoot, worktreeRoot, relPath) {
  const src = path.join(worktreeRoot, relPath);
  try {
    const srcSt = fs.statSync(src);
    if (!isInsideRealDir(worktreeRoot, src)) return "Untracked symlink escapes worktree root.";
    if (!srcSt.isFile()) return "Untracked entry is not a regular file and cannot be copied.";
  } catch {
    return "Untracked file is unreadable or dangling symlink.";
  }
  return validateUntrackedTarget(realRepoRoot, relPath, src);
}

function validateUntrackedTarget(realRepoRoot, relPath, src) {
  const parts = relPath.split("/");
  if (!relPath || parts.some((p) => !p || p === "." || p === "..")) return "Invalid relative path.";
  for (let i = 0, cur = realRepoRoot; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) { if (err?.code === "ENOENT") break; return "Cannot inspect target repository directory."; }
    if (st.isSymbolicLink() || !st.isDirectory() || !isInsideRealDir(realRepoRoot, cur)) {
      return "Path collides with existing file/symlink or escapes target repository.";
    }
  }
  const dst = path.join(realRepoRoot, relPath);
  let dstSt = null;
  try { dstSt = fs.lstatSync(dst); } catch (err) { if (err?.code !== "ENOENT") return "Cannot inspect destination path in target repository."; }
  if (dstSt && (!dstSt.isFile() || !fs.readFileSync(dst).equals(fs.readFileSync(src)))) {
    return "Untracked file collides with existing file in target repository.";
  }
  return null;
}

function makeRetainedList(plansOrMembers) {
  return (plansOrMembers || []).map((p) => ({
    name: p.name,
    worktreeRoot: p.root || p.workspace?.worktreeRoot || null,
    branch: p.member?.workspace?.branch || p.workspace?.branch || null,
    headCommit: p.headCommit || null,
  }));
}

function mergeCheckConflicts(check) {
  const conflicts = [
    ...check.overlaps.flatMap((o) => o.paths.map((p) => ({ worker: `${o.a},${o.b}`, path: p, reason: `Overlapping path between @${o.a} and @${o.b}.` }))),
    ...check.workers.filter((w) => w.error || w.unmergedPaths?.length).map((w) => ({ worker: w.name, path: w.unmergedPaths?.[0], reason: w.error || "Worktree has unmerged paths." })),
  ];
  return conflicts.length ? conflicts : [{ worker: "all", reason: `merge_check status is "${check.status}".` }];
}

function integrationTarget(baseCwd, strategy) {
  if (strategy !== "patch" && strategy !== "merge") throw new Error(`Unsupported integrate strategy "${strategy}".`);
  const repoRoot = getGitRepoRoot(baseCwd);
  if (!repoRoot) throw new Error(`Target "${baseCwd}" is not inside a Git repository.`);
  const realRepoRoot = fs.realpathSync(repoRoot);
  const targetCommon = commonDir(repoRoot);
  const unmerged = gitListZ(repoRoot, ["ls-files", "--unmerged", "-z"]).length > 0;
  const targetHead = gitOpt(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  return { repoRoot, realRepoRoot, targetCommon, unmerged, targetHead };
}

function integrationPlans(members, workers, targetCommon) {
  return workers.map((w, i) => {
    if (!sameRealPath(w.common, targetCommon)) throw new Error(`Worker @${w.name} belongs to a different Git repository.`);
    return { member: members[i], name: w.name, root: w.worktreeRoot, headCommit: w.headCommit, baseCommit: w.baseCommit, collected: w };
  });
}

function hasUncommittedChanges(w) {
  return Boolean(w.stagedPaths.length || w.unstagedPaths.length || w.untrackedPaths.length);
}

// Populate each plan with the exact bytes checked by Git. Both preflight
// and synchronous integration consume these plans without a second diff.
// Existing overlaps still allow individual checks, but block a combined apply.
function checkPlanConflicts({ repoRoot, realRepoRoot, targetHead }, plans, strategy, includeUntracked, conflicts = []) {
  const norm = isIgnoreCase(repoRoot) ? (p) => p.toLowerCase() : (p) => p;
  const baseDirty = new Set([
    ...gitListZ(repoRoot, [...PATH_DIFF, "--cached", "HEAD", "--"]),
    ...gitListZ(repoRoot, [...PATH_DIFF, "--"]),
  ].map(norm));

  if (strategy === "merge") {
    if (!targetHead) throw new Error("Target repository has no HEAD commit for merge strategy.");
    const dirty = plans.find((p) => hasUncommittedChanges(p.collected));
    if (dirty) throw new Error(`Worker @${dirty.name} has uncommitted or untracked changes; commit them first or use strategy: "patch".`);
  }

  for (const p of plans) {
    p.trackedFiles = strategy === "merge" ? p.collected.committedPaths : gitListZ(p.root, [...PATH_DIFF, p.baseCommit, "--"]);
    p.untrackedFiles = strategy === "patch" && includeUntracked ? p.collected.untrackedPaths : [];
    for (const rel of p.trackedFiles) {
      if (baseDirty.has(norm(rel))) conflicts.push({ worker: p.name, path: rel, reason: "Target repository has uncommitted edits on this file." });
    }
    if (strategy === "merge") {
      if (p.headCommit !== targetHead) {
        const mt = gitExec(repoRoot, ["merge-tree", "--write-tree", targetHead, p.headCommit]);
        if (!mt.ok) conflicts.push({ worker: p.name, reason: (mt.stderr || mt.stdout.toString("utf8")).trim() || "Merge conflict detected." });
      }
    } else {
      p.patch = p.trackedFiles.length ? gitMust(p.root, [...DIFF_BASE, "--binary", "--full-index", p.baseCommit, "--"]) : Buffer.alloc(0);
      for (const rel of p.untrackedFiles) {
        const r = validateUntrackedFile(realRepoRoot, p.root, rel);
        if (r) conflicts.push({ worker: p.name, path: rel, reason: r });
      }
      if (p.patch.length) {
        const res = gitExec(repoRoot, ["apply", "--check", ...APPLY_ARGS.slice(1)], { input: p.patch });
        if (!res.ok) conflicts.push({ worker: p.name, reason: res.stderr.trim() || "git apply --check failed." });
      }
    }
  }
  if (!conflicts.length && strategy === "patch") {
    const nonEmptyPatches = plans.filter((p) => p.patch.length > 0).map((p) => p.patch);
    if (nonEmptyPatches.length > 1) {
      const combinedRes = gitExec(repoRoot, ["apply", "--check", ...APPLY_ARGS.slice(1)], { input: Buffer.concat(nonEmptyPatches) });
      if (!combinedRes.ok) {
        conflicts.push({ worker: "all", reason: combinedRes.stderr.trim() || "Combined patch check failed." });
      }
    }
  }
  return conflicts;
}

// ---------- Compact integration preview and stateless revalidation ----------

function authorIsBusy(member) {
  return (member.state != null && !["waiting", "stopped", "idle", "done", "killed"].includes(member.state))
    || member.live || member.active || member.working || member.writing || member.retrying || member.loop || member.wakeups?.size;
}

// At apply time spool exactly the chunks we hash. Large assets stay out of
// memory and the preview cache, and apply never reopens a worker's file.
function untrackedFingerprint(root, rel, snapshotPath) {
  const source = path.join(root, rel);
  const src = fs.realpathSync(source);
  if (!isInsideRealDir(root, src) || !fs.statSync(src).isFile()) {
    throw new Error("Untracked file is not a regular file inside the worktree.");
  }
  const fd = fs.openSync(src, "r");
  let snapshotFd;
  try {
    const before = fs.fstatSync(fd);
    if (snapshotPath) snapshotFd = fs.openSync(snapshotPath, "wx", 0o600);
    const digest = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(before.size, 64 * 1024));
    let bytes = 0;
    while (bytes < before.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, before.size - bytes));
      if (!n) break;
      const chunk = buf.subarray(0, n);
      digest.update(chunk);
      if (snapshotFd !== undefined) fs.writeFileSync(snapshotFd, chunk);
      bytes += n;
    }
    // Re-stat the pathname as well, so a rename over the open file is stale.
    const after = fs.statSync(source);
    if (bytes !== before.size || before.size !== after.size || before.dev !== after.dev || before.ino !== after.ino
      || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs || before.mode !== after.mode) {
      throw new Error("Untracked file changed while computing its fingerprint.");
    }
    return [rel, before.mode & 0o777, digest.digest("hex")];
  } finally {
    try { fs.closeSync(fd); }
    finally { if (snapshotFd !== undefined) fs.closeSync(snapshotFd); }
  }
}

const contentHash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const previewHash = (value) => contentHash(JSON.stringify(value));
const previewIdFor = (hash) => Buffer.from(hash, "hex").subarray(0, 16).toString("base64url");

function workerFingerprint(plan, includeUntracked, snapshotFile) {
  const { root, name, baseCommit, headCommit, collected, patch } = plan;
  // A partially staged file can change in the index while the final diff
  // stays identical. Bind the staged blob IDs and modes in that case.
  const index = collected.stagedPaths.length && collected.unstagedPaths.length
    ? contentHash(gitMust(root, [...DIFF_BASE, "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", "HEAD", "--"]))
    : null;
  const untracked = includeUntracked ? collected.untrackedPaths.map((rel) => {
    const file = snapshotFile?.();
    const fingerprint = untrackedFingerprint(root, rel, file);
    if (file) {
      plan.snapshots ??= new Map();
      plan.snapshots.set(rel, { file, mode: fingerprint[1] });
    }
    return fingerprint;
  }) : [];
  return previewHash([
    name, canonicalKey(root), baseCommit, headCommit,
    collected.stagedPaths, collected.unstagedPaths, index, patch && contentHash(patch), untracked,
  ]);
}

/**
 * Computes a fail-closed content fingerprint for one worker worktree matching
 * the exact tracked/index/HEAD/untracked inputs validated during integration.
 */
export function captureWorktreeStateFingerprint(member, { strategy = "patch", includeUntracked = true } = {}) {
  if (!member || member.workspace?.mode !== "worktree") return null;
  try {
    const inspected = inspectMembers([member], 1, "worktree_fingerprint");
    const entry = inspected.entries?.[0];
    if (!entry || entry.error || entry.unmergedPaths?.length || !entry.complete || !entry.worktreeRoot) return null;
    const plan = {
      member,
      name: entry.name,
      root: entry.worktreeRoot,
      headCommit: entry.headCommit,
      baseCommit: entry.baseCommit,
      collected: entry,
    };
    if (strategy === "patch") {
      const trackedFiles = gitListZ(entry.worktreeRoot, [...PATH_DIFF, entry.baseCommit, "--"]);
      plan.patch = trackedFiles.length ? gitMust(entry.worktreeRoot, [...DIFF_BASE, "--binary", "--full-index", entry.baseCommit, "--"]) : Buffer.alloc(0);
    }
    return {
      fingerprint: workerFingerprint(plan, includeUntracked),
      strategy,
      includeUntracked: Boolean(includeUntracked),
    };
  } catch {
    return null;
  }
}

function verifyPostApplyFingerprints(plans, appliedFingerprints, strategy) {
  const integratedFingerprints = {};
  const staleAfterApply = [];
  for (const p of plans) {
    const applied = appliedFingerprints?.[p.name] || null;
    const live = applied
      ? captureWorktreeStateFingerprint(p.member, { strategy, includeUntracked: true })?.fingerprint ?? null
      : null;
    if (applied && live && live === applied) {
      integratedFingerprints[p.name] = { fingerprint: applied, strategy };
    } else {
      staleAfterApply.push(p.name);
    }
  }
  return { integratedFingerprints, staleAfterApply };
}

/**
 * One inspection per worker, followed by the same dry-run checks as integrate.
 * Overlaps count worker pairs. Dirty and manual-review counts refer to workers.
 * Only successful previews issue a token. Pass the returned object to verify.
 */
export function createMergePreflight(repoRoot, workers, options = {}) {
  return prepareMergePreflight(repoRoot, workers, options).preview;
}

function prepareMergePreflight(repoRoot, workers, {
  strategy = "patch", includeUntracked = true, baseHead = null,
} = {}, snapshotFile) {
  if (!Array.isArray(workers) || !workers.length) throw new Error("Merge preflight requires at least one worker.");
  if (typeof includeUntracked !== "boolean") throw new TypeError("includeUntracked must be a boolean.");
  const target = integrationTarget(repoRoot, strategy);
  const { targetHead, realRepoRoot, targetCommon } = target;
  let conflicts = workers.filter(authorIsBusy).map(({ name }) => ({ worker: name, reason: "Worker is still active or writing." }));
  if (!targetHead || (baseHead !== null && baseHead !== targetHead)) {
    conflicts.push({ worker: "target", reason: "Target HEAD is missing or changed from the expected baseHead." });
  }
  if (target.unmerged) conflicts.push({ worker: "target", reason: "Target repository has unresolved merge conflicts." });

  const check = conflicts.length ? null : buildMergeCheckResult(inspectMembers(workers, 1, "merge_preflight"));
  const dirty = check?.workers.filter((w) => w.complete && hasUncommittedChanges(w)) ?? [];
  if (check && check.status !== "clean") conflicts = mergeCheckConflicts(check);
  if (strategy === "merge") {
    for (const w of dirty) conflicts.push({ worker: w.name, reason: "Commit changes first or use the patch strategy." });
  }

  const hashes = [];
  let plans = [];
  if (check?.status === "clean" || check?.status === "overlap") {
    const invalid = check.workers.filter((w) => !sameRealPath(w.common, targetCommon) || sameRealPath(w.worktreeRoot, realRepoRoot));
    for (const w of invalid) conflicts.push({ worker: w.name, reason: "Expected a separate worktree of the target repository." });
    if (!invalid.length) plans = integrationPlans(workers, check.workers, targetCommon);
    if (plans.length && (strategy === "patch" || !dirty.length)) {
      checkPlanConflicts(target, plans, strategy, includeUntracked, conflicts);
    }
    for (const plan of plans) {
      try {
        hashes.push([plan.name, workerFingerprint(plan, includeUntracked, snapshotFile)]);
      } catch (err) {
        conflicts.push({ worker: plan.name, reason: err.message });
      }
    }
    // The initial inspection pinned these SHAs before the expensive checks.
    for (const plan of plans) {
      if (authorIsBusy(plan.member) || gitOpt(plan.root, ["rev-parse", "--verify", "HEAD"]) !== plan.headCommit) {
        conflicts.push({ worker: plan.name, reason: "Worker became active or HEAD moved during preflight." });
      }
    }
    if (gitOpt(realRepoRoot, ["rev-parse", "--verify", "HEAD"]) !== targetHead) {
      conflicts.push({ worker: "target", reason: "Target HEAD moved during preflight." });
    }
  }

  const manual = new Set(check?.manualReviewRequired);
  const names = new Set(workers.map((w) => w.name));
  for (const { worker } of conflicts) {
    if (names.has(worker)) manual.add(worker);
    else if (worker === "all" || worker === "target") {
      for (const name of names) manual.add(name);
    }
  }
  const ok = conflicts.length === 0;
  const fingerprint = ok ? previewHash([
    "merge-preflight-v1", canonicalKey(realRepoRoot), canonicalKey(targetCommon), targetHead, strategy, includeUntracked, hashes,
  ]) : null;
  const preview = {
    ok, dryRun: true, strategy, includeUntracked, targetHead,
    status: check && check.status !== "clean" ? check.status : ok ? "clean" : "conflict",
    workerCount: workers.length, overlapCount: check?.overlaps.length ?? 0, conflictCount: conflicts.length,
    dirtyCount: dirty.length, retainedCount: ok ? 0 : workers.length, manualReviewCount: manual.size,
    exceptions: conflicts.slice(0, 8).map(({ worker, path: file, reason }) => ({
      worker, ...(file ? { path: file.slice(0, 200) } : {}), reason: reason.replace(/\s+/g, " ").slice(0, 200),
    })),
    workerFingerprints: Object.fromEntries(hashes),
    previewId: ok ? previewIdFor(fingerprint) : null,
    fingerprint,
  };
  return { preview, target, plans };
}

/**
 * Pass fresh member records in the original order and the full preview.
 * Keep the workers idle between a successful verification and the separate
 * apply. The token identifies the checked inputs and holds no checkout lock.
 */
export function verifyMergePreflight(repoRoot, workers, previewMeta, { includeUntracked = true } = {}) {
  const { target, plans, ...result } = verifyMergePlan(repoRoot, workers, {
    previewMeta, previewId: previewMeta?.previewId, strategy: previewMeta?.strategy, includeUntracked,
  });
  return result;
}

function verifyMergePlan(repoRoot, workers, { previewMeta, previewId, strategy, includeUntracked, snapshotFile }) {
  const stale = (reason) => ({ ok: false, valid: false, reason });
  if (typeof previewId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(previewId)) return stale("A successful merge preflight is required.");
  if (previewMeta != null) {
    if (previewMeta.ok !== true || !COMMIT_RE.test(previewMeta.targetHead) || !previewMeta.workerFingerprints
      || !["patch", "merge"].includes(previewMeta.strategy) || !/^[0-9a-f]{64}$/.test(previewMeta.fingerprint)
      || previewIdFor(previewMeta.fingerprint) !== previewId || previewMeta.previewId !== previewId) {
      return stale("A successful merge preflight is required.");
    }
    if (previewMeta.strategy !== strategy) return stale("Integration strategy changed.");
    if (previewMeta.includeUntracked !== includeUntracked) return stale("includeUntracked changed since preflight.");
    if (!Array.isArray(workers) || workers.length !== previewMeta.workerCount
      || Object.keys(previewMeta.workerFingerprints).length !== workers.length
      || workers.some((w) => !Object.hasOwn(previewMeta.workerFingerprints, w?.name))) {
      return stale("Worker selection changed since preflight.");
    }
  }
  try {
    const { preview: current, target, plans } = prepareMergePreflight(repoRoot, workers, {
      strategy, includeUntracked, baseHead: previewMeta?.targetHead,
    }, snapshotFile);
    if (!current.ok) return stale(current.exceptions[0].reason);
    const { fingerprint, targetHead, workerFingerprints } = current;
    if (previewMeta) {
      for (const { name } of workers) {
        if (workerFingerprints[name] !== previewMeta.workerFingerprints[name]) return stale(`Worker @${name} fingerprint changed.`);
      }
    }
    if (current.previewId !== previewId || (previewMeta && fingerprint !== previewMeta.fingerprint)) return stale("Merge preflight fingerprint changed.");
    return { ok: true, valid: true, previewId, fingerprint, targetHead, workerFingerprints, target, plans };
  } catch (err) {
    return stale(err.message);
  }
}

export function staleMergePreview(reason) {
  return Object.assign(new Error(`Stale merge preview: ${reason} Run preflight_integrate again.`), { code: "STALE_MERGE_PREVIEW" });
}

function integratePreview({ baseCwd, members, dryRun, strategy, includeUntracked, previewId, previewMeta, assertIdle }) {
  let dir, next = 0;
  const snapshotFile = () => {
    dir ??= fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-merge-"));
    return path.join(dir, String(next++));
  };
  try {
    const verified = verifyMergePlan(baseCwd, members, {
      previewId, previewMeta, strategy, includeUntracked, snapshotFile: dryRun || strategy !== "patch" ? null : snapshotFile,
    });
    if (!verified.ok) throw staleMergePreview(verified.reason);
    const { target, plans } = verified;
    assertIdle?.(target.realRepoRoot);
    const result = applyIntegrationPlans(target, plans, { dryRun, strategy, includeUntracked, verified: true });
    if (result.ok && !dryRun && includeUntracked) {
      const { integratedFingerprints, staleAfterApply } = verifyPostApplyFingerprints(plans, verified.workerFingerprints, strategy);
      return {
        ...result,
        integratedFingerprints,
        ...(staleAfterApply.length ? { staleAfterApply } : {}),
      };
    }
    return result;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export function integrateWorktrees(options) {
  const { baseCwd, members, dryRun = false, includeUntracked = true, strategy = "patch", previewId } = options;
  if (previewId != null) return integratePreview({ ...options, dryRun, includeUntracked, strategy });
  const target = integrationTarget(baseCwd, strategy);
  const { targetCommon, targetHead } = target;
  if (target.unmerged) throw new Error("Target repository has unresolved merge conflicts.");
  const check = Array.isArray(members) && members.length >= 2 ? mergeCheck(members) : null;
  if (check && check.status !== "clean") {
    const conflicts = mergeCheckConflicts(check);
    return {
      ok: false, dryRun, strategy, targetHead,
      integrated: [], retained: makeRetainedList(members), conflicts, mergeCheck: check,
      recoveryHint: `Pre-flight merge_check returned "${check.status}". All worker worktrees were retained intact; resolve overlapping files or integrate workers individually.`,
    };
  }
  const workers = check ? check.workers : inspectMembers(members, 1, "integrate").entries;
  if (!check && (workers[0].error || workers[0].unmergedPaths.length)) {
    throw new Error(workers[0].error || `Worker @${workers[0].name} has unresolved merge conflicts.`);
  }
  const plans = integrationPlans(members, workers, targetCommon);
  const conflicts = checkPlanConflicts(target, plans, strategy, includeUntracked);
  return applyIntegrationPlans(target, plans, { dryRun, strategy, includeUntracked, conflicts });
}

function applyIntegrationPlans(target, plans, { dryRun, strategy, includeUntracked = true, conflicts = [], verified = false }) {
  const { repoRoot, realRepoRoot, targetHead } = target;
  const pinnedCommits = Object.fromEntries(plans.map((p) => [p.name, p.headCommit]));
  const allRetained = makeRetainedList(plans);
  const integrated = plans.map((p) => p.name);
  if (conflicts.length) {
    return {
      ok: false, dryRun, strategy, targetHead, pinnedCommits,
      integrated: [], retained: allRetained, conflicts,
      recoveryHint: "Pre-flight conflict check failed with no target changes applied. All worker worktrees were retained intact; resolve conflicts in the target repo or worktrees and retry.",
    };
  }

  const trackedFiles = [...new Set(plans.flatMap((p) => p.trackedFiles))].sort();
  const untrackedFiles = [...new Set(plans.flatMap((p) => p.untrackedFiles))].sort();
  if (dryRun) {
    return {
      ok: true, dryRun: true, strategy, targetHead, pinnedCommits,
      integrated, retained: [], trackedFiles, untrackedFiles, conflicts: [], recoveryHint: null,
    };
  }

  // Re-validate target HEAD and pinned source SHAs immediately before mutating the target repo.
  const currentTargetHead = gitOpt(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (currentTargetHead !== targetHead) {
    if (verified) throw staleMergePreview("Target HEAD moved before apply.");
    return {
      ok: false, dryRun: false, strategy, targetHead, pinnedCommits,
      integrated: [], retained: allRetained,
      conflicts: [{ worker: "target", reason: `Target HEAD moved from ${targetHead || "(none)"} to ${currentTargetHead || "(none)"} during pre-flight.` }],
      recoveryHint: "Target repository HEAD changed before integration started; no changes were applied and all worktrees were retained. Re-run merge_check and integrate.",
    };
  }
  for (const p of plans) {
    const liveHead = gitOpt(p.root, ["rev-parse", "--verify", "HEAD"]);
    if (verified && (authorIsBusy(p.member) || liveHead !== p.headCommit)) {
      throw staleMergePreview(`Worker @${p.name} became active or HEAD moved before apply.`);
    }
    if (liveHead !== p.headCommit) {
      return {
        ok: false, dryRun: false, strategy, targetHead, pinnedCommits,
        integrated: [], retained: allRetained,
        conflicts: [{ worker: p.name, reason: `Worker HEAD moved from pinned ${p.headCommit} to ${liveHead || "(unknown)"} before apply.` }],
        recoveryHint: `Worker @${p.name} changed HEAD after pre-flight; no target changes were applied and all worktrees were retained. Re-run merge_check and integrate.`,
      };
    }
  }

  const appliedFingerprints = {};
  if (!verified && includeUntracked) {
    for (const p of plans) {
      try { appliedFingerprints[p.name] = workerFingerprint(p, true); } catch {}
    }
  }

  const untrackedCopied = [];
  const createdUntracked = [];
  const changedModes = [];
  const appliedPatches = [];
  const done = [];

  if (strategy === "merge") {
    for (const p of plans) {
      // Merge the pinned commit SHA directly (never a mutable branch name).
      const res = gitExec(repoRoot, ["merge", "--no-ff", "--no-edit", p.headCommit]);
      if (!res.ok) {
        gitExec(repoRoot, ["merge", "--abort"]);
        const reason = res.stderr.trim() || "git merge failed.";
        let rolledBack = true;
        if (done.length > 0 && targetHead) {
          const resetRes = gitExec(repoRoot, ["reset", "--merge", targetHead]);
          rolledBack = resetRes.ok && gitOpt(repoRoot, ["rev-parse", "--verify", "HEAD"]) === targetHead;
        }
        const shortHead = targetHead ? targetHead.slice(0, 12) : "HEAD";
        const doneSet = new Set(done);
        return {
          ok: false, dryRun: false, strategy, targetHead, pinnedCommits, rolledBack,
          integrated: rolledBack ? [] : done,
          retained: rolledBack ? allRetained : makeRetainedList(plans.filter((x) => !doneSet.has(x.name))),
          conflicts: [{ worker: p.name, reason }],
          recoveryHint: rolledBack
            ? `Merge failed on @${p.name}; rolled back cleanly to target HEAD ${shortHead} and retained all worker worktrees intact. Inspect conflicts and re-run integrate.`
            : `Merge failed on @${p.name} and automatic rollback did not complete. Run \`git reset --merge ${targetHead}\` in "${repoRoot}" to restore prior HEAD; worker worktrees remain intact.`,
        };
      }
      done.push(p.name);
    }
    const newHead = gitOpt(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    const postFp = !verified && includeUntracked ? verifyPostApplyFingerprints(plans, appliedFingerprints, strategy) : null;
    return {
      ok: true, dryRun: false, strategy, targetHead, newHead, pinnedCommits,
      integrated: done, retained: [], trackedFiles, untrackedCopied: [], conflicts: [], recoveryHint: null,
      diffStat: gitOpt(repoRoot, ["diff", "--stat", targetHead, "HEAD"]) || "",
      ...(postFp ? { integratedFingerprints: postFp.integratedFingerprints, ...(postFp.staleAfterApply.length ? { staleAfterApply: postFp.staleAfterApply } : {}) } : {}),
    };
  }

  for (const p of plans) {
    try {
      if (p.patch.length) {
        try { gitMust(repoRoot, APPLY_ARGS, { input: p.patch }); }
        catch (error) {
          if (verified) throw staleMergePreview(error.message);
          throw error;
        }
        appliedPatches.push(p.patch);
      }
      for (const rel of p.untrackedFiles) {
        const snapshot = verified ? p.snapshots.get(rel) : null;
        const src = verified ? snapshot.file : path.join(p.root, rel);
        const dst = path.join(realRepoRoot, rel);
        const existed = fs.existsSync(dst);
        if (verified) {
          const reason = validateUntrackedTarget(realRepoRoot, rel, src);
          if (reason) throw staleMergePreview(reason);
        }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (verified && existed) {
          // Identical content is already present. Preserve its mode on rollback.
          changedModes.push([dst, fs.statSync(dst).mode & 0o777]);
        } else {
          fs.copyFileSync(src, dst, verified ? fs.constants.COPYFILE_EXCL : 0);
          if (!existed) createdUntracked.push(dst);
        }
        fs.chmodSync(dst, verified ? snapshot.mode : fs.statSync(src).mode & 0o777);
        untrackedCopied.push(rel);
      }
      done.push(p.name);
    } catch (err) {
      let rolledBack = true;
      for (const file of createdUntracked) {
        try { fs.rmSync(file, { force: true }); } catch { rolledBack = false; }
      }
      for (const [file, mode] of changedModes) {
        try { fs.chmodSync(file, mode); } catch { rolledBack = false; }
      }
      for (let i = appliedPatches.length - 1; i >= 0; i--) {
        const rev = gitExec(repoRoot, ["apply", "--reverse", ...APPLY_ARGS.slice(1)], { input: appliedPatches[i] });
        if (!rev.ok) rolledBack = false;
      }
      if (verified && (err.code === "STALE_MERGE_PREVIEW" || err.code === "EEXIST")) {
        const stale = err.code === "EEXIST" ? staleMergePreview("An untracked destination appeared during apply.") : err;
        if (!rolledBack) stale.message += " Rollback was incomplete. Inspect the target checkout before retrying.";
        throw Object.assign(stale, { rolledBack });
      }
      const doneSet = new Set(done);
      return {
        ok: false, dryRun: false, strategy, targetHead, pinnedCommits, rolledBack,
        integrated: rolledBack ? [] : done,
        retained: rolledBack ? allRetained : makeRetainedList(plans.filter((x) => !doneSet.has(x.name))),
        conflicts: [{ worker: p.name, reason: err?.message || String(err) }],
        recoveryHint: rolledBack
          ? `Patch application failed on @${p.name}; rolled back applied changes cleanly and retained all worker worktrees intact.`
          : `Patch application failed on @${p.name} and partial rollback was incomplete. Inspect \`git status\` / \`git diff\` in "${repoRoot}"; all worker worktrees remain intact.`,
      };
    }
  }
  const postFp = !verified && includeUntracked ? verifyPostApplyFingerprints(plans, appliedFingerprints, strategy) : null;
  return {
    ok: true, dryRun: false, strategy, targetHead, pinnedCommits,
    integrated: done, retained: [], trackedFiles, untrackedCopied, conflicts: [], recoveryHint: null,
    diffStat: gitOpt(repoRoot, ["diff", "--stat"]) || "",
    ...(postFp ? { integratedFingerprints: postFp.integratedFingerprints, ...(postFp.staleAfterApply.length ? { staleAfterApply: postFp.staleAfterApply } : {}) } : {}),
  };
}

export async function integrateWorktreesAsync(options) {
  if (options.previewId != null) return integrateWorktrees(options);
  const { baseCwd, members, dryRun = false, includeUntracked = true, strategy = "patch" } = options;
  if (strategy !== "patch" && strategy !== "merge") throw new Error(`Unsupported integrate strategy "${strategy}".`);
  const repoRoot = await getGitRepoRootAsync(baseCwd);
  if (!repoRoot) throw new Error(`Target "${baseCwd}" is not inside a Git repository.`);
  const [realRepoRoot, targetCommon, unmerged, targetHead] = await Promise.all([
    fs.promises.realpath(repoRoot),
    commonDirAsync(repoRoot),
    gitListZAsync(repoRoot, ["ls-files", "--unmerged", "-z"]),
    gitOptAsync(repoRoot, ["rev-parse", "--verify", "HEAD"]),
  ]);
  if (unmerged.length) throw new Error("Target repository has unresolved merge conflicts.");

  const check = Array.isArray(members) && members.length >= 2 ? await mergeCheckAsync(members) : null;
  if (check && check.status !== "clean") {
    const conflicts = mergeCheckConflicts(check);
    return {
      ok: false, dryRun, strategy, targetHead,
      integrated: [], retained: makeRetainedList(members), conflicts, mergeCheck: check,
      recoveryHint: `Pre-flight merge_check returned "${check.status}". All worker worktrees were retained intact; resolve overlapping files or integrate workers individually.`,
    };
  }
  const workers = check ? check.workers : (await inspectMembersAsync(members, 1, "integrate")).entries;
  if (!check && (workers[0].error || workers[0].unmergedPaths.length)) {
    throw new Error(workers[0].error || `Worker @${workers[0].name} has unresolved merge conflicts.`);
  }
  const plans = workers.map((w, i) => {
    if (!sameRealPath(w.common, targetCommon)) throw new Error(`Worker @${w.name} belongs to a different Git repository.`);
    return { member: members[i], name: w.name, root: w.worktreeRoot, headCommit: w.headCommit, baseCommit: w.baseCommit, collected: w };
  });
  const pinnedCommits = Object.fromEntries(plans.map((p) => [p.name, p.headCommit]));
  const allRetained = makeRetainedList(plans);

  const [ignoreCase, cachedDirty, unstagedDirty] = await Promise.all([
    isIgnoreCaseAsync(repoRoot),
    gitListZAsync(repoRoot, [...PATH_DIFF, "--cached", "HEAD", "--"]),
    gitListZAsync(repoRoot, [...PATH_DIFF, "--"]),
  ]);
  const norm = ignoreCase ? (p) => p.toLowerCase() : (p) => p;
  const baseDirty = new Set([...cachedDirty, ...unstagedDirty].map(norm));

  const conflicts = [];
  const integrated = plans.map((p) => p.name);
  if (strategy === "merge") {
    if (!targetHead) throw new Error("Target repository has no HEAD commit for merge strategy.");
    const dirty = plans.find((p) => p.collected.stagedPaths.length || p.collected.unstagedPaths.length || p.collected.untrackedPaths.length);
    if (dirty) throw new Error(`Worker @${dirty.name} has uncommitted or untracked changes; commit them first or use strategy: "patch".`);
  }

  for (const p of plans) {
    p.trackedFiles = strategy === "merge" ? p.collected.committedPaths : await gitListZAsync(p.root, [...PATH_DIFF, p.baseCommit, "--"]);
    p.untrackedFiles = strategy === "patch" && includeUntracked ? p.collected.untrackedPaths : [];
    for (const rel of p.trackedFiles) {
      if (baseDirty.has(norm(rel))) conflicts.push({ worker: p.name, path: rel, reason: "Target repository has uncommitted edits on this file." });
    }
    if (strategy === "merge") {
      if (p.headCommit !== targetHead) {
        const mt = await gitExecAsync(repoRoot, ["merge-tree", "--write-tree", targetHead, p.headCommit]);
        if (!mt.ok) conflicts.push({ worker: p.name, reason: (mt.stderr || mt.stdout.toString("utf8")).trim() || "Merge conflict detected." });
      }
    } else {
      p.patch = p.trackedFiles.length ? await gitMustAsync(p.root, [...DIFF_BASE, "--binary", "--full-index", p.baseCommit, "--"]) : Buffer.alloc(0);
      for (const rel of p.untrackedFiles) {
        const r = validateUntrackedFile(realRepoRoot, p.root, rel);
        if (r) conflicts.push({ worker: p.name, path: rel, reason: r });
      }
      if (p.patch.length) {
        const res = await gitExecAsync(repoRoot, ["apply", "--check", ...APPLY_ARGS.slice(1)], { input: p.patch });
        if (!res.ok) conflicts.push({ worker: p.name, reason: res.stderr.trim() || "git apply --check failed." });
      }
    }
  }
  if (!conflicts.length && strategy === "patch") {
    const nonEmptyPatches = plans.filter((p) => p.patch.length > 0).map((p) => p.patch);
    if (nonEmptyPatches.length > 1) {
      const combinedRes = await gitExecAsync(repoRoot, ["apply", "--check", ...APPLY_ARGS.slice(1)], { input: Buffer.concat(nonEmptyPatches) });
      if (!combinedRes.ok) {
        conflicts.push({ worker: "all", reason: combinedRes.stderr.trim() || "Combined patch check failed." });
      }
    }
  }
  if (conflicts.length) {
    return {
      ok: false, dryRun, strategy, targetHead, pinnedCommits,
      integrated: [], retained: allRetained, conflicts,
      recoveryHint: "Pre-flight conflict check failed with no target changes applied. All worker worktrees were retained intact; resolve conflicts in the target repo or worktrees and retry.",
    };
  }

  const trackedFiles = [...new Set(plans.flatMap((p) => p.trackedFiles))].sort();
  const untrackedFiles = [...new Set(plans.flatMap((p) => p.untrackedFiles))].sort();
  if (dryRun) {
    return {
      ok: true, dryRun: true, strategy, targetHead, pinnedCommits,
      integrated, retained: [], trackedFiles, untrackedFiles, conflicts: [], recoveryHint: null,
    };
  }

  const currentTargetHead = await gitOptAsync(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (currentTargetHead !== targetHead) {
    return {
      ok: false, dryRun: false, strategy, targetHead, pinnedCommits,
      integrated: [], retained: allRetained,
      conflicts: [{ worker: "target", reason: `Target HEAD moved from ${targetHead || "(none)"} to ${currentTargetHead || "(none)"} during pre-flight.` }],
      recoveryHint: "Target repository HEAD changed before integration started; no changes were applied and all worktrees were retained. Re-run merge_check and integrate.",
    };
  }
  for (const p of plans) {
    const liveHead = await gitOptAsync(p.root, ["rev-parse", "--verify", "HEAD"]);
    if (liveHead !== p.headCommit) {
      return {
        ok: false, dryRun: false, strategy, targetHead, pinnedCommits,
        integrated: [], retained: allRetained,
        conflicts: [{ worker: p.name, reason: `Worker HEAD moved from pinned ${p.headCommit} to ${liveHead || "(unknown)"} before apply.` }],
        recoveryHint: `Worker @${p.name} changed HEAD after pre-flight; no target changes were applied and all worktrees were retained. Re-run merge_check and integrate.`,
      };
    }
  }

  const appliedFingerprints = {};
  if (includeUntracked) {
    for (const p of plans) {
      try { appliedFingerprints[p.name] = workerFingerprint(p, true); } catch {}
    }
  }

  const untrackedCopied = [];
  const createdUntracked = [];
  const appliedPatches = [];
  const done = [];

  if (strategy === "merge") {
    for (const p of plans) {
      const res = await gitExecAsync(repoRoot, ["merge", "--no-ff", "--no-edit", p.headCommit]);
      if (!res.ok) {
        await gitExecAsync(repoRoot, ["merge", "--abort"]);
        const reason = res.stderr.trim() || "git merge failed.";
        let rolledBack = true;
        if (done.length > 0 && targetHead) {
          const resetRes = await gitExecAsync(repoRoot, ["reset", "--merge", targetHead]);
          rolledBack = resetRes.ok && (await gitOptAsync(repoRoot, ["rev-parse", "--verify", "HEAD"])) === targetHead;
        }
        const shortHead = targetHead ? targetHead.slice(0, 12) : "HEAD";
        const doneSet = new Set(done);
        return {
          ok: false, dryRun: false, strategy, targetHead, pinnedCommits, rolledBack,
          integrated: rolledBack ? [] : done,
          retained: rolledBack ? allRetained : makeRetainedList(plans.filter((x) => !doneSet.has(x.name))),
          conflicts: [{ worker: p.name, reason }],
          recoveryHint: rolledBack
            ? `Merge failed on @${p.name}; rolled back cleanly to target HEAD ${shortHead} and retained all worker worktrees intact. Inspect conflicts and re-run integrate.`
            : `Merge failed on @${p.name} and automatic rollback did not complete. Run \`git reset --merge ${targetHead}\` in "${repoRoot}" to restore prior HEAD; worker worktrees remain intact.`,
        };
      }
      done.push(p.name);
    }
    const [newHead, diffStat] = await Promise.all([
      gitOptAsync(repoRoot, ["rev-parse", "--verify", "HEAD"]),
      gitOptAsync(repoRoot, ["diff", "--stat", targetHead, "HEAD"]),
    ]);
    const postFp = includeUntracked ? verifyPostApplyFingerprints(plans, appliedFingerprints, strategy) : null;
    return {
      ok: true, dryRun: false, strategy, targetHead, newHead, pinnedCommits,
      integrated: done, retained: [], trackedFiles, untrackedCopied: [], conflicts: [], recoveryHint: null,
      diffStat: diffStat || "",
      ...(postFp ? { integratedFingerprints: postFp.integratedFingerprints, ...(postFp.staleAfterApply.length ? { staleAfterApply: postFp.staleAfterApply } : {}) } : {}),
    };
  }

  for (const p of plans) {
    try {
      if (p.patch.length) {
        await gitMustAsync(repoRoot, APPLY_ARGS, { input: p.patch });
        appliedPatches.push(p.patch);
      }
      for (const rel of p.untrackedFiles) {
        const src = path.join(p.root, rel);
        const dst = path.join(realRepoRoot, rel);
        const existed = await pathExistsAsync(dst);
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.copyFile(src, dst);
        const st = await fs.promises.stat(src);
        await fs.promises.chmod(dst, st.mode & 0o777);
        if (!existed) createdUntracked.push(dst);
        untrackedCopied.push(rel);
      }
      done.push(p.name);
    } catch (err) {
      let rolledBack = true;
      for (const file of createdUntracked) {
        try { await fs.promises.rm(file, { force: true }); } catch { rolledBack = false; }
      }
      for (let i = appliedPatches.length - 1; i >= 0; i--) {
        const rev = await gitExecAsync(repoRoot, ["apply", "--reverse", ...APPLY_ARGS.slice(1)], { input: appliedPatches[i] });
        if (!rev.ok) rolledBack = false;
      }
      const doneSet = new Set(done);
      return {
        ok: false, dryRun: false, strategy, targetHead, pinnedCommits, rolledBack,
        integrated: rolledBack ? [] : done,
        retained: rolledBack ? allRetained : makeRetainedList(plans.filter((x) => !doneSet.has(x.name))),
        conflicts: [{ worker: p.name, reason: err?.message || String(err) }],
        recoveryHint: rolledBack
          ? `Patch application failed on @${p.name}; rolled back applied changes cleanly and retained all worker worktrees intact.`
          : `Patch application failed on @${p.name} and partial rollback was incomplete. Inspect \`git status\` / \`git diff\` in "${repoRoot}"; all worker worktrees remain intact.`,
      };
    }
  }
  const postFp = includeUntracked ? verifyPostApplyFingerprints(plans, appliedFingerprints, strategy) : null;
  return {
    ok: true, dryRun: false, strategy, targetHead, pinnedCommits,
    integrated: done, retained: [], trackedFiles, untrackedCopied, conflicts: [], recoveryHint: null,
    diffStat: (await gitOptAsync(repoRoot, ["diff", "--stat"])) || "",
    ...(postFp ? { integratedFingerprints: postFp.integratedFingerprints, ...(postFp.staleAfterApply.length ? { staleAfterApply: postFp.staleAfterApply } : {}) } : {}),
  };
}
