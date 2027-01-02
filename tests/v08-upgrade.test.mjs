import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AppServerClient,
  buildPureExecArgs,
  classifyTurnError,
  runPureExecTurn,
} from "../server/app-server.mjs";
import { BoardBridge } from "../server/board-bridge.mjs";
import {
  BoardStore,
  isWindowsReservedName,
  validateName,
  validateSwarmId,
} from "../server/board.mjs";
import { BRIDGE_FILENAME, OUTBOX_FILENAME } from "../server/cross-swarm.mjs";
import { ClaudeDriver } from "../server/drivers/claude-driver.mjs";
import { DshDriver, readHeadlessProfileInfo, splitProviderModel } from "../server/drivers/dsh-driver.mjs";
import {
  describeLaunch,
  killProcessTree,
  normalizeEffortForHarness,
  resolveBinaryPlan,
  resolveNpmShimEntry,
  spawnResolved,
  spawnWillUseShell,
} from "../server/drivers/index.mjs";
import { buildDashboardState, executeTool } from "../server/mcp-server.mjs";
import { setMaxConcurrent } from "../server/quota-tiers.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { CrossProcessSlotPool } from "../server/slot-lock.mjs";
import { PLUGIN_VERSION } from "../server/version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_APP_SERVER = path.join(__dirname, "mock-app-server.mjs");
const MOCK_CLAUDE = path.join(__dirname, "mock-claude.mjs");
const MOCK_PI_RPC = path.join(__dirname, "mock-pi-rpc.mjs");
const MOCK_DSH = path.join(__dirname, "mock-dsh.mjs");
const BRIDGE_MCP = path.join(REPO_ROOT, "server", "bridge-mcp.mjs");
const UI_DIR = path.join(REPO_ROOT, "ui");

const cleanupsByTest = new WeakMap();
function onCleanup(t, fn) {
  let stack = cleanupsByTest.get(t);
  if (!stack) {
    stack = [];
    cleanupsByTest.set(t, stack);
    t.after(async () => {
      let firstErr = null;
      for (let i = stack.length - 1; i >= 0; i--) {
        try { await stack[i](); } catch (err) { if (!firstErr) firstErr = err; }
      }
      if (firstErr) throw firstErr;
    });
  }
  stack.push(fn);
}

function mkTmp(t, prefix = "cs-v08-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onCleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeExecutableWrapper(dir, name, scriptPath) {
  if (process.platform === "win32") {
    const wrapper = path.join(dir, name.endsWith(".cmd") ? name : `${name}.cmd`);
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(dir, name);
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return wrapper;
}

function initGitRepo(dir) {
  const git = (...args) => execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  fs.writeFileSync(path.join(dir, "README.md"), "# v0.8 Test Repo\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");
  return git;
}

async function waitFor(fn, timeoutMs = 25_000, stepMs = 30) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeRuntime(t, dataDir, binDir, extraOpts = {}) {
  const rt = new SwarmRuntime(dataDir, {
    codexBin: makeExecutableWrapper(binDir, "codex-mock", MOCK_APP_SERVER),
    claudeBin: makeExecutableWrapper(binDir, "claude-mock", MOCK_CLAUDE),
    piBin: makeExecutableWrapper(binDir, "pi-mock", MOCK_PI_RPC),
    ompBin: makeExecutableWrapper(binDir, "omp-mock", MOCK_PI_RPC),
    dshBin: makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH),
    ...extraOpts,
  });
  onCleanup(t, async () => { await rt.close(); });
  return rt;
}

// ---------------------------------------------------------------------------
// 1. Explicit delete swarmId, CONTEXT_MISMATCH guard, coordWaiters settlement
// ---------------------------------------------------------------------------

test("1. delete requires explicit swarmId, enforces CONTEXT_MISMATCH, and settles coordWaiters before deletion", async (t) => {
  const dir = mkTmp(t, "cs-v08-del-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Delete Guard Swarm", cwd: workDir, contextId: "ctx-owner-A" });

  // Missing or blank swarmId rejected on both MCP tool and runtime
  await assert.rejects(
    () => executeTool(rt, "codex_swarm", { action: "delete" }),
    /swarmId is required/
  );
  await assert.rejects(
    () => executeTool(rt, "codex_swarm", { action: "delete", swarmId: "   " }),
    /swarmId is required/
  );
  await assert.rejects(
    () => rt.deleteSwarm(""),
    /swarmId is required/
  );

  // Different contextId rejected with CONTEXT_MISMATCH without mutating session
  await assert.rejects(
    () => rt.deleteSwarm(meta.swarmId, { contextId: "ctx-owner-B" }),
    (err) => err?.code === "CONTEXT_MISMATCH"
  );
  await assert.rejects(
    () => executeTool(rt, "codex_swarm", { action: "delete", swarmId: meta.swarmId, contextId: "ctx-owner-B" }),
    (err) => err?.code === "CONTEXT_MISMATCH"
  );
  assert.ok(rt.board.sessions.has(meta.swarmId), "swarm must survive rejected delete");

  // Parked waitForBoard MUST settle promptly before session disappears
  const waitPromise = rt.waitForBoard(meta.swarmId, { since: 0, timeoutSec: 30 });
  assert.equal(rt.coordWaiters.get(meta.swarmId)?.size, 1);

  const delRes = await rt.deleteSwarm(meta.swarmId, { contextId: "ctx-owner-A" });
  assert.equal(delRes.deleted, meta.swarmId);
  assert.equal(delRes.removed, true);

  const settled = await Promise.race([
    waitPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("coordWaiter hung after deleteSwarm")), 2000)),
  ]);
  assert.equal(settled.timedOut, true);
  assert.deepEqual(settled.messages, []);
  assert.equal(rt.board.sessions.has(meta.swarmId), false);
  assert.equal(rt.board.getContextSwarmId("ctx-owner-A"), null);
});

// ---------------------------------------------------------------------------
// 2. Safe worktree retention on kill, discard:true rename-aside, prune_worktrees
// ---------------------------------------------------------------------------

test("2. safe worktree retention on kill (dirty & commitsAhead retained; clean & discard:true removed; prune_worktrees)", async (t) => {
  const dir = mkTmp(t, "cs-v08-wtret-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(binDir);
  fs.mkdirSync(repoDir);
  initGitRepo(repoDir);

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Worktree Retention", cwd: repoDir, contextId: "ctx-wtret" });
  const swarmId = meta.swarmId;

  for (const name of ["w-dirty", "w-ahead", "w-clean", "w-discard"]) {
    rt.addWorkers(swarmId, "coordinator", {
      name,
      workspace: "worktree",
      sandbox: "workspace-write",
      brief: `[[REPLY:@coordinator [done] ${name} ready]]`,
    });
  }
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return ["w-dirty", "w-ahead", "w-clean", "w-discard"].every((n) => s.members[n].state === "waiting" && s.members[n].turns >= 1);
  }, 25_000);

  const s = rt.board.sessions.get(swarmId);
  const dirtyRoot = s.members["w-dirty"].workspace.worktreeRoot;
  const aheadRoot = s.members["w-ahead"].workspace.worktreeRoot;
  const cleanRoot = s.members["w-clean"].workspace.worktreeRoot;
  const discardRoot = s.members["w-discard"].workspace.worktreeRoot;

  // Create dirty uncommitted file in w-dirty and w-discard
  fs.writeFileSync(path.join(dirtyRoot, "wip.txt"), "precious uncommitted edit\n", "utf8");
  fs.writeFileSync(path.join(discardRoot, "throwaway.txt"), "discard me\n", "utf8");

  // Create a committed change (clean tree, 1 commit ahead) in w-ahead
  fs.writeFileSync(path.join(aheadRoot, "feature.txt"), "committed work\n", "utf8");
  execFileSync("git", ["add", "feature.txt"], { cwd: aheadRoot, windowsHide: true });
  execFileSync("git", ["commit", "-m", "worker ahead commit"], { cwd: aheadRoot, windowsHide: true });

  // 1) Default kill retains dirty worktree
  const kDirty = await rt.killWorkers(swarmId, "coordinator", { name: "w-dirty" });
  assert.equal(kDirty.retainedWorktrees.length, 1);
  assert.equal(kDirty.retainedWorktrees[0].name, "w-dirty");
  assert.equal(kDirty.retainedWorktrees[0].dirty, true);
  assert.equal(kDirty.retainedWorktrees[0].reason, "dirty_worktree");
  assert.equal(fs.existsSync(path.join(dirtyRoot, "wip.txt")), true, "dirty worktree file must survive default kill");

  // 2) Default kill retains commits-ahead worktree
  const kAhead = await rt.killWorkers(swarmId, "coordinator", { name: "w-ahead" });
  assert.equal(kAhead.retainedWorktrees.length, 1);
  assert.equal(kAhead.retainedWorktrees[0].name, "w-ahead");
  assert.equal(kAhead.retainedWorktrees[0].commitsAhead, 1);
  assert.equal(kAhead.retainedWorktrees[0].reason, "commits_ahead");
  assert.equal(fs.existsSync(path.join(aheadRoot, "feature.txt")), true, "commits-ahead worktree must survive default kill");

  // 3) Clean worktree removed immediately via rename-aside
  const kClean = await rt.killWorkers(swarmId, "coordinator", { name: "w-clean" });
  assert.deepEqual(kClean.retainedWorktrees, []);
  assert.equal(fs.existsSync(cleanRoot), false, "clean worktree must be removed");

  // 4) discard: true force-removes dirty worktree via rename-aside
  const kDiscard = await rt.killWorkers(swarmId, "coordinator", { name: "w-discard", discard: true });
  assert.deepEqual(kDiscard.retainedWorktrees, []);
  assert.equal(fs.existsSync(discardRoot), false, "discard:true must remove dirty worktree");

  // 5) prune_worktrees(force: false) preserves dirty & ahead worktrees
  const pruneSafe = await executeTool(rt, "codex_swarm_ops", { action: "prune_worktrees", swarmId, force: false });
  assert.equal(pruneSafe.structuredContent.ok, true);
  assert.equal(pruneSafe.structuredContent.retained.length, 2);
  assert.equal(fs.existsSync(dirtyRoot), true);
  assert.equal(fs.existsSync(aheadRoot), true);

  // 6) prune_worktrees(force: true) removes retained worktrees & cleans .trash
  const pruneForce = await executeTool(rt, "codex_swarm_ops", { action: "prune_worktrees", swarmId, force: true });
  assert.equal(pruneForce.structuredContent.ok, true);
  assert.equal(pruneForce.structuredContent.removed.length, 2);
  assert.equal(fs.existsSync(dirtyRoot), false);
  assert.equal(fs.existsSync(aheadRoot), false);
});

// ---------------------------------------------------------------------------
// 3. Live-owner PID fencing, fail-closed atomic JSON, Windows reserved names & case-alias
// ---------------------------------------------------------------------------

test("3. live-owner PID fencing (owner.json), fail-closed atomic JSON + .bak recovery, Windows reserved names & case-alias", async (t) => {
  const dir = mkTmp(t, "cs-v08-owner-");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);

  // Windows reserved device name & trailing dot/space rejection
  for (const bad of ["CON", "con", "NUL", "nul", "PRN", "AUX", "COM1", "LPT9", "con.txt", "nul.json"]) {
    assert.equal(isWindowsReservedName(bad), true, `expected reserved: ${bad}`);
    assert.throws(() => validateSwarmId(bad), /reserved Windows device name|Invalid swarmId/);
  }
  assert.throws(() => validateSwarmId("sw-dot."), /trailing dots or spaces/);
  assert.throws(() => validateSwarmId("sw-space "), /Invalid swarmId|trailing dots/);
  for (const badMember of ["con", "nul", "prn", "aux", "com1", "lpt1"]) {
    assert.throws(() => validateName(badMember), /reserved Windows device name/);
  }
  assert.equal(isWindowsReservedName("worker-1"), false);

  const store1 = new BoardStore(dataDir);
  onCleanup(t, () => store1.close());
  const session = store1.createOrRenameSwarm({ swarmId: "Sw-CaseCheck", title: "Owner Test", cwd: workDir, newSwarm: true });
  store1.addMemberRecord(session.swarmId, { name: "w1", sandbox: "read-only", state: "working" });
  store1.flushAll();

  // Case-insensitive directory alias collision on Windows / macOS
  if (process.platform === "win32" || process.platform === "darwin") {
    assert.throws(
      () => store1.createOrRenameSwarm({ swarmId: "sw-casecheck", title: "Collision", cwd: workDir, newSwarm: true }),
      /collides case-insensitively/
    );
  }

  // Spawn a genuine live child OS process to represent another live MCP server owning owner.json
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], {
    stdio: "ignore",
    windowsHide: true,
  });
  onCleanup(t, async () => { await killProcessTree(sleeper, { graceMs: 0 }); });
  assert.ok(sleeper.pid > 0);

  const ownerPath = path.join(session.dir, "owner.json");
  fs.writeFileSync(ownerPath, JSON.stringify({
    pid: sleeper.pid,
    instanceId: "other-live-instance",
    startedAt: new Date().toISOString(),
  }), "utf8");

  // Secondary BoardStore MUST fence off and NOT normalize working -> stopped while owner PID is live
  const store2 = new BoardStore(dataDir, { normalizeOnLoad: true });
  onCleanup(t, () => store2.close());
  assert.equal(store2.isOwnedByOtherLiveProcess(session.swarmId), true);
  assert.equal(store2.sessions.get(session.swarmId).members.w1.state, "working");
  const diskWhileAlive = JSON.parse(fs.readFileSync(path.join(session.dir, "members.json"), "utf8"));
  assert.equal(diskWhileAlive.w1.state, "working");

  // Kill the owning process -> new BoardStore sees dead owner and normalizes working -> stopped
  await killProcessTree(sleeper, { graceMs: 0 });
  const store3 = new BoardStore(dataDir, { normalizeOnLoad: true });
  onCleanup(t, () => store3.close());
  assert.equal(store3.isOwnedByOtherLiveProcess(session.swarmId), false);
  assert.equal(store3.sessions.get(session.swarmId).members.w1.state, "stopped");

  // Fail-closed atomic JSON: corrupt members.json with .bak recovers cleanly
  store3.updateMember(session.swarmId, "w1", { lastActivity: "snapshot-1" });
  store3.updateMember(session.swarmId, "w1", { lastActivity: "snapshot-2" });
  store3.close();
  const membersFile = path.join(session.dir, "members.json");
  assert.ok(fs.existsSync(`${membersFile}.bak`), ".bak must be maintained on updates");
  fs.writeFileSync(membersFile, "{corrupt json!!!", "utf8");

  const store4 = new BoardStore(dataDir, { normalizeOnLoad: true });
  onCleanup(t, () => store4.close());
  assert.ok(store4.sessions.get(session.swarmId).members.w1, "must recover members.json from .bak");
  assert.ok(fs.readdirSync(session.dir).some((f) => f.startsWith("members.json.corrupt-")), "forensic corrupt copy preserved");
  store4.close();

  // Fail-closed when BOTH primary and .bak are missing/corrupt: refuses to overwrite corrupt file
  fs.writeFileSync(membersFile, "{completely broken", "utf8");
  fs.rmSync(`${membersFile}.bak`, { force: true });
  const store5 = new BoardStore(dataDir, { normalizeOnLoad: true });
  onCleanup(t, () => store5.close());
  assert.ok(store5.sessions.get(session.swarmId).corruptFiles.has("members.json"));
  assert.throws(
    () => store5.updateMember(session.swarmId, "coordinator", { lastActivity: "nope" }),
    (err) => err?.code === "SWARM_STATE_CORRUPT"
  );
  assert.equal(fs.readFileSync(membersFile, "utf8"), "{completely broken", "corrupt primary must not be overwritten");
});

// ---------------------------------------------------------------------------
// 4. CrossProcessSlotPool: batched drain (24 workers), checkout writer exclusion, lock-free stats()
// ---------------------------------------------------------------------------

test("4. CrossProcessSlotPool batched drain (24 workers, bounded locks), atomic writer checkout exclusion, lock-free stats()", async (t) => {
  const dir = mkTmp(t, "cs-v08-slots-");
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir);
  setMaxConcurrent(dataDir, 4);

  const pool = new CrossProcessSlotPool(dataDir);
  onCleanup(t, () => pool.releaseAllLocal());

  // 1) Batched drain across 24 workers: O(1) lock per drain, short-circuits at first global_capacity
  let drainLockCalls = 0;
  let evalCalls = 0;
  const origDrainLocked = pool._drainLocked.bind(pool);
  const origEval = pool._evaluateClaim.bind(pool);
  pool._drainLocked = (waiters) => { drainLockCalls++; return origDrainLocked(waiters); };
  pool._evaluateClaim = (slots, entry, cap) => { evalCalls++; return origEval(slots, entry, cap); };

  const activeKeys = [];
  for (let i = 1; i <= 4; i++) {
    const k = `sw:w${i}`;
    await pool.acquire(k, null, { swarmId: "sw", name: `w${i}` });
    activeKeys.push(k);
  }
  const waiterPromises = [];
  for (let i = 5; i <= 24; i++) {
    const k = `sw:w${i}`;
    waiterPromises.push(pool.acquire(k, null, { swarmId: "sw", name: `w${i}` }).then(() => k));
  }
  assert.equal(pool.stats().active, 4);
  assert.equal(pool.stats().queued, 20);

  // Explicit drain while full MUST take 1 lock and evaluate only 1 waiter before short-circuiting!
  drainLockCalls = 0;
  evalCalls = 0;
  pool.drain();
  assert.equal(drainLockCalls, 1, "single batched lock acquisition per drain");
  assert.equal(evalCalls, 1, "must short-circuit at first global_capacity refusal (zero O(N^2) scan)");

  // Drain all 24 workers in waves of 4 and verify bounded lock claims
  let batch = activeKeys;
  let nextIdx = 0;
  while (batch.length) {
    for (const k of batch) pool.release(k);
    const wave = waiterPromises.slice(nextIdx, nextIdx + 4);
    nextIdx += 4;
    batch = wave.length ? await Promise.all(wave) : [];
  }
  assert.equal(pool.stats().active, 0);
  assert.equal(pool.stats().queued, 0);
  assert.ok(drainLockCalls <= 30, `expected bounded drain lock claims (<=30), got ${drainLockCalls}`);

  // 2) Atomic canonical checkout writer exclusion on re-wake (even with case/trailing slash variation on Windows)
  await pool.acquire("sw:writer-a", null, {
    swarmId: "sw", name: "writer-a", isWriter: true, allowSharedCheckout: false, checkoutRoot: repoDir,
  });
  const altCheckoutPath = process.platform === "win32"
    ? `${repoDir.toUpperCase()}\\`
    : `${repoDir}/`;
  let writerBAcquired = false;
  const writerBPromise = pool.acquire("sw:writer-b", null, {
    swarmId: "sw", name: "writer-b", isWriter: true, allowSharedCheckout: false, checkoutRoot: altCheckoutPath,
  }).then(() => { writerBAcquired = true; });

  assert.equal(writerBAcquired, false);
  assert.equal(pool.queueReasonFor("sw:writer-b"), "writer_checkout_conflict");

  // Independent reader MUST NOT be blocked behind writer-b!
  await pool.acquire("sw:reader-1", null, { swarmId: "sw", name: "reader-1", isWriter: false, checkoutRoot: repoDir });
  assert.equal(pool.stats().active, 2);
  assert.equal(writerBAcquired, false);

  pool.release("sw:writer-a");
  await writerBPromise;
  assert.equal(writerBAcquired, true);
  pool.release("sw:reader-1");

  // 3) Lock-free stats() and listGlobalSlots() never block even if .budget.lock is held!
  fs.mkdirSync(pool.lockPath, { recursive: true });
  fs.writeFileSync(path.join(pool.lockPath, "owner.json"), JSON.stringify({ pid: process.pid, token: "held", ts: Date.now() }));
  try {
    const t0 = Date.now();
    const st = pool.stats();
    const listed = pool.listGlobalSlots();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `lock-free stats() took too long (${elapsed}ms)`);
    assert.equal(st.active, 1);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "writer-b");
  } finally {
    fs.rmSync(pool.lockPath, { recursive: true, force: true });
  }
  pool.release("sw:writer-b");

  // 4) Corrupt .slots.json fails closed without overwriting
  fs.rmSync(`${pool.slotsFile}.bak`, { force: true });
  fs.writeFileSync(pool.slotsFile, "{corrupt", "utf8");
  assert.throws(
    () => pool._tryClaim({ key: "sw:bad", swarmId: "sw", name: "bad" }),
    (err) => err?.code === "SLOTS_CORRUPT"
  );
  assert.equal(fs.readFileSync(pool.slotsFile, "utf8"), "{corrupt");
});

// ---------------------------------------------------------------------------
// 5. cyberPolicy refusal suppression, reset_thread preserving worktree edits,
//    peer circuit-breaker non-recursion & configurable maxPeerWakes
// ---------------------------------------------------------------------------

test("5. cyberPolicy (policy_blocked) suppression, reset_thread preserves worktree edits, peer breaker non-recursion & maxPeerWakes", async (t) => {
  const dir = mkTmp(t, "cs-v08-pol-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(binDir);
  fs.mkdirSync(repoDir);
  initGitRepo(repoDir);

  assert.equal(classifyTurnError({ message: "refused", codexErrorInfo: "cyberPolicy" }).kind, "policy_blocked");
  assert.equal(classifyTurnError({ message: "refused", codexErrorInfo: "cyberPolicy" }).retryable, false);

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Policy & Breaker", cwd: repoDir, contextId: "ctx-pol", maxPeerWakes: 2 });
  const swarmId = meta.swarmId;
  assert.equal(meta.maxPeerWakes, 2);

  rt.addWorkers(swarmId, "coordinator", {
    name: "w-pol",
    workspace: "worktree",
    sandbox: "workspace-write",
    brief: "[[FAIL:cyberPolicy]]",
  });

  await waitFor(() => {
    const m = rt.board.sessions.get(swarmId).members["w-pol"];
    return m.policyBlocked === true && m.state === "waiting";
  }, 25_000);

  const s = rt.board.sessions.get(swarmId);
  const mPol = s.members["w-pol"];
  const oldThreadId = mPol.threadId;
  assert.equal(mPol.policyBlocked, true);
  assert.equal(mPol.lastError.kind, "policy_blocked");
  assert.equal(mPol.lastError.retryable, false);
  assert.equal(mPol.retryCount, 0);
  const policyPosts = s.posts.filter((p) => p.agent === "monitor" && p.text.includes("[policy]"));
  assert.equal(policyPosts.length, 1);

  // Uncommitted edit in existing worktree MUST survive reset_thread
  const wtFile = path.join(mPol.workspace.worktreeRoot, "unsaved-work.txt");
  fs.writeFileSync(wtFile, "keep me across reset_thread\n", "utf8");

  // Peer post to policy-blocked worker is suppressed (skippedPolicy)
  rt.board.addMemberRecord(swarmId, { name: "w-peer", sandbox: "read-only" });
  const peerPing = rt.postMessage(swarmId, { agent: "w-peer", text: "@w-pol please continue" });
  assert.deepEqual(peerPing.skippedPolicy, ["w-pol"]);
  assert.deepEqual(peerPing.woken, []);

  // Stall monitor MUST NOT auto-reping a policy-blocked worker
  const stall = rt.checkStall(swarmId, { ignoreGrace: true });
  assert.ok(!stall || stall.caseId !== "reping" || !stall.post.text.includes("@w-pol"), "stall monitor must not auto-reping policyBlocked worker");

  // reset_thread clears policyBlocked & threadId while keeping uncommitted worktree edits intact
  const resetOut = await executeTool(rt, "codex_worker_control", {
    action: "reset_thread",
    swarmId,
    name: "w-pol",
    reason: "recover from cyberPolicy",
  });
  assert.deepEqual(resetOut.structuredContent.reset, ["w-pol"]);
  assert.equal(s.members["w-pol"].policyBlocked, false);
  assert.equal(s.members["w-pol"].lastError, null);
  assert.equal(s.members["w-pol"].threadId, null);
  assert.equal(fs.readFileSync(wtFile, "utf8"), "keep me across reset_thread\n");

  // Re-assigning after reset_thread succeeds on a brand-new thread
  rt.postMessage(swarmId, { agent: "coordinator", text: "@w-pol [[REPLY:@coordinator [done] recovered-ok]]" });
  await waitFor(() => s.posts.some((p) => p.agent === "w-pol" && p.text.includes("recovered-ok")), 25_000);
  await waitFor(() => s.members["w-pol"].state === "waiting", 25_000);
  assert.ok(s.members["w-pol"].threadId && s.members["w-pol"].threadId !== oldThreadId);

  // Configurable maxPeerWakes=2 + non-recursive breaker post (never @mentions peers)
  rt.board.addMemberRecord(swarmId, { name: "p1", sandbox: "read-only" });
  rt.board.addMemberRecord(swarmId, { name: "p2", sandbox: "read-only" });
  rt.postMessage(swarmId, { agent: "p1", text: "@p2 ping 1" });
  rt.postMessage(swarmId, { agent: "p1", text: "@p2 ping 2" });
  const r3 = rt.postMessage(swarmId, { agent: "p1", text: "@p2 ping 3" });
  assert.deepEqual(r3.circuitBroken, ["p2"]);
  const r4 = rt.postMessage(swarmId, { agent: "p1", text: "@p2 ping 4" });
  assert.deepEqual(r4.circuitBroken, ["p2"]);

  const breakerPosts = s.posts.filter((p) => p.agent === "monitor" && p.text.includes("peer ping-pong circuit breaker"));
  assert.equal(breakerPosts.length, 1, "breaker alert must fire once and never recurse");
  assert.ok(!/@p1\b|@p2\b/.test(breakerPosts[0].text), "breaker post must not @mention peer workers");

  // Coordinator post resets peerWakeStreak
  rt.postMessage(swarmId, { agent: "coordinator", text: "@p2 coordinator override" });
  assert.equal(s.members.p2.peerWakeStreak, 0);
});

// ---------------------------------------------------------------------------
// 6. (procGeneration, threadId, turnId) correlation, appServer exit isolation,
//    live hung-command watchdog
// ---------------------------------------------------------------------------

test("6. (procGeneration, threadId, turnId) correlation, appServer exit isolation, and live hung-command watchdog", async (t) => {
  const dir = mkTmp(t, "cs-v08-corr-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  const rt = makeRuntime(t, dataDir, binDir);
  // An automatic retry can restart the mock before w-crash is killed.
  // Keep its thread available to resume and delete across that restart.
  await rt.appServer.ensureEnv({ MOCK_STATE_FILE: path.join(dir, "mock-state.json") });
  const meta = rt.setTitle({ title: "Correlation & Watchdog", cwd: workDir, contextId: "ctx-corr" });
  const swarmId = meta.swarmId;

  // 1) Stale procGeneration and stale turnId notifications are ignored
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-corr",
    brief: "[[DELAY:500]] [[REPLY:@coordinator [done] real-turn-finished]]",
  });
  await waitFor(() => {
    const a = rt.workers.get(`${swarmId}:w-corr`)?.active;
    return a && a.turnId && a.procGeneration != null;
  }, 25_000);

  const active = rt.workers.get(`${swarmId}:w-corr`).active;
  // Wrong procGeneration -> ignored
  rt.appServer.emit("turn/completed", { threadId: active.threadId, turn: { id: active.turnId, status: "failed", error: { message: "stale gen" } } }, { procGeneration: active.procGeneration - 1 });
  // Wrong turnId -> ignored
  rt.appServer.emit("turn/completed", { threadId: active.threadId, turn: { id: "stale-turn-id", status: "failed", error: { message: "stale turn" } } }, { procGeneration: active.procGeneration });
  assert.equal(active.finished, undefined, "stale procGeneration/turnId must not settle active turn");

  await waitFor(() => rt.board.sessions.get(swarmId).posts.some((p) => p.agent === "w-corr" && p.text.includes("real-turn-finished")), 25_000);
  await waitFor(() => rt.board.sessions.get(swarmId).members["w-corr"].state === "waiting", 25_000);

  // 2) Live hung-command watchdog emits @coordinator [warn] once for unclosed interactive command
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-hung",
    brief: "[[HUNG_CMD:python3 -i]] [[DELAY:8000]] [[REPLY:@coordinator done]]",
  });
  await waitFor(() => {
    const a = rt.workers.get(`${swarmId}:w-hung`)?.active;
    return a && a.activeCommands?.size >= 1;
  }, 25_000);

  const warn1 = rt.checkStall(swarmId, { now: Date.now() + 120_000, ignoreGrace: false });
  assert.ok(warn1);
  assert.equal(warn1.caseId, "hung_interactive");
  assert.match(warn1.post.text, /@coordinator \[warn\]/);
  assert.match(warn1.post.text, /python3 -i/);

  const warn2 = rt.checkStall(swarmId, { now: Date.now() + 130_000, ignoreGrace: false });
  assert.equal(warn2, null, "watchdog must not spam duplicate warnings for the same command");
  await rt.interruptWorker(swarmId, "coordinator", { name: "w-hung" });
  await waitFor(() => rt.board.sessions.get(swarmId).members["w-hung"].state === "waiting", 25_000);

  // 3) appServer crash isolates external harness workers (Claude keeps running & finishes cleanly)
  const prevGen = rt.appServer.procGeneration;
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-ext-claude",
    harness: "claude",
    brief: "[[SLOW:1500]] [[REPLY:@coordinator [done] claude-survived-appserver-crash]]",
  });
  await waitFor(() => rt.board.sessions.get(swarmId).members["w-ext-claude"].state === "working", 25_000);

  rt.addWorkers(swarmId, "coordinator", {
    name: "w-crash",
    harness: "codex",
    brief: "[[CRASH_SERVER]]",
  });

  await waitFor(() => rt.board.sessions.get(swarmId).posts.some((p) => p.agent === "w-ext-claude" && p.text.includes("claude-survived-appserver-crash")), 25_000);
  assert.equal(rt.board.sessions.get(swarmId).members["w-ext-claude"].lastError, null);

  // Next Codex worker spawns a fresh app-server with incremented procGeneration
  await rt.killWorkers(swarmId, "coordinator", { name: "w-crash" });
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-after-crash",
    brief: "[[REPLY:@coordinator [done] respawned-ok]]",
  });
  await waitFor(() => rt.board.sessions.get(swarmId).posts.some((p) => p.agent === "w-after-crash" && p.text.includes("respawned-ok")), 25_000);
  assert.ok(rt.appServer.procGeneration > prevGen, "procGeneration must increment on respawn");
});

// ---------------------------------------------------------------------------
// 7. Windows binary resolver preference, npm .cmd direct node launch, killProcessTree
// ---------------------------------------------------------------------------

test("7. Windows binary resolver (.exe > .cmd, rejects extensionless), npm .cmd JS direct launch, and killProcessTree safety", async (t) => {
  const dir = mkTmp(t, "cs-v08-binres-");

  // npm .cmd shim resolution works cross-platform (resolveNpmShimEntry parses the .cmd text directly)
  const echoScript = path.join(dir, "echo-argv.mjs");
  fs.writeFileSync(echoScript, "console.log(JSON.stringify(process.argv.slice(2)));\n", { mode: 0o755 });
  const npmShim = path.join(dir, "my-tool.cmd");
  fs.writeFileSync(
    npmShim,
    `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nSET "_prog=node"\r\n"%_prog%" "%dp0%\\echo-argv.mjs" %*\r\n`,
    "utf8"
  );
  assert.equal(resolveNpmShimEntry(npmShim), path.resolve(echoScript));

  // Shim with custom NODE_OPTIONS must NOT bypass cmd.exe
  const customEnvShim = path.join(dir, "env-tool.cmd");
  fs.writeFileSync(customEnvShim, `@echo off\r\nSET "NODE_OPTIONS=--max-old-space-size=4096"\r\nnode "%~dp0\\echo-argv.mjs" %*\r\n`, "utf8");
  assert.equal(resolveNpmShimEntry(customEnvShim), null);

  if (process.platform === "win32") {
    // Extensionless file rejected on Windows
    const extless = path.join(dir, "only-extless");
    fs.writeFileSync(extless, "#!/bin/sh\necho nope\n", "utf8");
    const extlessPlan = resolveBinaryPlan("only-extless", { explicit: extless });
    assert.equal(extlessPlan.available, false);
    assert.match(extlessPlan.reason, /extensionless/i);

    // .exe preferred over .cmd in the same PATH directory
    const binDir = path.join(dir, "pathdir");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "prefcli"), "#!/bin/sh\n", "utf8");
    fs.writeFileSync(path.join(binDir, "prefcli.cmd"), "@echo cmd\r\n", "utf8");
    fs.writeFileSync(path.join(binDir, "prefcli.exe"), "MZ", "utf8");
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath || ""}`;
    try {
      const prefPlan = resolveBinaryPlan("prefcli");
      assert.equal(prefPlan.available, true);
      assert.equal(prefPlan.kind, "exe");
      assert.equal(path.basename(prefPlan.path).toLowerCase(), "prefcli.exe");

      // Invalid explicit override is NEVER masked by PATH fallback
      const badExplicit = resolveBinaryPlan("prefcli", { explicit: path.join(dir, "nonexistent.exe") });
      assert.equal(badExplicit.available, false);
    } finally {
      process.env.PATH = prevPath;
    }

    // npm .cmd shim launches directly via node (zero cmd.exe!) preserving quotes, %, and newlines
    assert.equal(describeLaunch(npmShim), "node");
    assert.equal(spawnWillUseShell(npmShim), false);
    const trickyArg = 'hello "world" & %PATH%\nline2';
    const child = spawnResolved(npmShim, [trickyArg], { stdio: ["ignore", "pipe", "pipe"] });
    const out = await new Promise((resolve, reject) => {
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => { buf += c; });
      child.on("error", reject);
      child.on("close", () => resolve(buf.trim()));
    });
    assert.deepEqual(JSON.parse(out), [trickyArg]);

    // Non-node .cmd shim routes through cmd.exe and rejects unsafe args with CMD_UNSAFE_ARGS
    assert.equal(describeLaunch(customEnvShim), "cmd.exe");
    assert.equal(spawnWillUseShell(customEnvShim), true);
    assert.throws(
      () => spawnResolved(customEnvShim, ['unsafe "quote" %VAR%']),
      (err) => err?.code === "CMD_UNSAFE_ARGS"
    );
  }

  // killProcessTree safety: null, already-exited child, and live parent+grandchild tree
  assert.equal(await killProcessTree(null), true);

  const fastChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true });
  await new Promise((resolve) => fastChild.once("exit", resolve));
  assert.equal(await killProcessTree(fastChild), true);

  const liveTree = spawn(
    process.execPath,
    ["-e", "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setInterval(()=>{}, 60000)'], { stdio: 'ignore', windowsHide: true }); setInterval(()=>{}, 60000);"],
    { stdio: ["pipe", "ignore", "ignore"], windowsHide: true }
  );
  await new Promise((r) => setTimeout(r, 150));
  const killed = await killProcessTree(liveTree, { graceMs: 100 });
  assert.equal(killed, true);
  assert.ok(liveTree.exitCode !== null || liveTree.signalCode !== null);
});

// ---------------------------------------------------------------------------
// 8. Claude claude-opus-5-6, EOF tail-flush, prompt-file argv safety, persistent->max
// ---------------------------------------------------------------------------

test("8. Claude claude-opus-5-6 catalog, EOF tail-flush, prompt-file argv safety + cleanup, persistent->max & secret stripping", async (t) => {
  const dir = mkTmp(t, "cs-v08-claude-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  assert.equal(normalizeEffortForHarness("claude", "persistent"), "max");
  assert.equal(normalizeEffortForHarness("claude", "ultra"), "max");
  assert.equal(normalizeEffortForHarness("pi", "persistent"), "max");
  assert.equal(normalizeEffortForHarness("omp", "persistent"), "max");
  assert.equal(normalizeEffortForHarness("dsh", "persistent"), "max");

  const claudeBin = makeExecutableWrapper(binDir, "claude-mock", MOCK_CLAUDE);
  const driver = new ClaudeDriver({ claudeBin });
  const catalog = driver.listModels();
  const opus56 = catalog.models.find((m) => m.slug === "claude-opus-5-6");
  assert.ok(opus56, "claude-opus-5-6 must be in Claude model catalog");
  assert.deepEqual(opus56.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
  assert.ok(catalog.defaultLabel);

  const logFile = path.join(dir, "claude.log");
  const prevLog = process.env.MOCK_CLAUDE_LOG;
  const prevPromptFile = process.env.CLAUDE_USE_PROMPT_FILE;
  const prevHf = process.env.HF_TOKEN;
  const prevHfHub = process.env.HUGGINGFACE_HUB_TOKEN;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.MOCK_CLAUDE_LOG = logFile;
  process.env.CLAUDE_USE_PROMPT_FILE = "1";
  process.env.HF_TOKEN = "hf_secretShouldNotReachClaude123456";
  process.env.HUGGINGFACE_HUB_TOKEN = "hf_hubSecretShouldNotReachClaude123";
  process.env.OPENAI_API_KEY = "sk-secretShouldNotReachClaude123456";
  onCleanup(t, () => {
    if (prevLog === undefined) delete process.env.MOCK_CLAUDE_LOG; else process.env.MOCK_CLAUDE_LOG = prevLog;
    if (prevPromptFile === undefined) delete process.env.CLAUDE_USE_PROMPT_FILE; else process.env.CLAUDE_USE_PROMPT_FILE = prevPromptFile;
    if (prevHf === undefined) delete process.env.HF_TOKEN; else process.env.HF_TOKEN = prevHf;
    if (prevHfHub === undefined) delete process.env.HUGGINGFACE_HUB_TOKEN; else process.env.HUGGINGFACE_HUB_TOKEN = prevHfHub;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenAi;
  });

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Claude v0.8", cwd: workDir, contextId: "ctx-claude" });
  rt.addWorkers(meta.swarmId, "coordinator", {
    name: "w-claude56",
    harness: "claude",
    model: "claude-opus-5-6",
    effort: "persistent",
    brief: "[[NO_TRAILING_NEWLINE]] [[LIVE_MODEL:claude-opus-5-6]] [[REPLY:@coordinator [done] claude-v08-tail-ok]]",
  });

  await waitFor(() => {
    const s = rt.board.sessions.get(meta.swarmId);
    return s.members["w-claude56"].state === "waiting" && s.members["w-claude56"].turns >= 1;
  }, 25_000);

  const s = rt.board.sessions.get(meta.swarmId);
  const m = s.members["w-claude56"];
  assert.equal(m.lastError, null);
  assert.equal(m.resolvedModel, "claude-opus-5-6");
  assert.ok(m.threadId?.startsWith("claude-sess-"));
  assert.ok(s.posts.some((p) => p.agent === "w-claude56" && p.text.includes("claude-v08-tail-ok")));

  const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].model, "claude-opus-5-6");
  assert.equal(logs[0].effort, "max");
  assert.ok(logs[0].argv.includes("--append-system-prompt-file"), "instructions must pass via --append-system-prompt-file");
  assert.ok(!logs[0].argv.includes("--append-system-prompt"));
  assert.ok(logs[0].promptFile && logs[0].promptFileLength > 20);
  assert.equal(fs.existsSync(logs[0].promptFile), false, "temp prompt file must be cleaned up in finally");
  assert.equal(logs[0].hasForeignHfToken, false, "foreign HF_TOKEN must be stripped from Claude child env");
  assert.equal(logs[0].hasForeignHfHubToken, false, "foreign HUGGINGFACE_HUB_TOKEN must be stripped from Claude child env");
  assert.equal(logs[0].hasForeignOpenAiKey, false, "foreign OPENAI_API_KEY must be stripped from Claude child env");
});

// ---------------------------------------------------------------------------
// 9. Pi/OMP RPC single-settlement, read-only Pi board tools, OMP distinct forked header
// ---------------------------------------------------------------------------

test("9. Pi/OMP single-settlement (prompt_result + sessionSettled + legacy fallback), read-only Pi board tools, OMP distinct fork header", async (t) => {
  const dir = mkTmp(t, "cs-v08-pi-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  const piLog = path.join(dir, "pi-rpc.log");
  const prevPiLog = process.env.MOCK_PI_RPC_LOG;
  process.env.MOCK_PI_RPC_LOG = piLog;
  onCleanup(t, () => {
    if (prevPiLog === undefined) delete process.env.MOCK_PI_RPC_LOG; else process.env.MOCK_PI_RPC_LOG = prevPiLog;
  });

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Pi/OMP RPC v0.8", cwd: workDir, contextId: "ctx-pi" });
  const swarmId = meta.swarmId;

  // 1) Read-only Pi worker receives board tools (post_message,read_board,swarm) and posts cleanly
  rt.addWorkers(swarmId, "coordinator", {
    name: "pi-ro",
    harness: "pi",
    sandbox: "read-only",
    brief: "[[POST:@coordinator [done] pi-ro-board-ok]] [[REPLY:done]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["pi-ro"].state === "waiting" && s.posts.some((p) => p.agent === "pi-ro" && p.text.includes("pi-ro-board-ok"));
  }, 25_000);

  // 2) OMP deferred settlement (prompt_result{sessionSettled:false} -> session_settled) + duplicate settle + handled prompt
  rt.addWorkers(swarmId, "coordinator", {
    name: "omp-parent",
    harness: "omp",
    brief: "[[DEFER_SETTLE:120]] [[REPLY:@coordinator [done] omp-deferred-ok]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["omp-parent"].state === "waiting" && s.posts.some((p) => p.agent === "omp-parent" && p.text.includes("omp-deferred-ok"));
  }, 25_000);
  assert.equal(rt.board.sessions.get(swarmId).members["omp-parent"].turns, 1);

  // Duplicate settle events settle exactly once
  rt.postMessage(swarmId, { agent: "coordinator", text: "@omp-parent [[DUP_SETTLE]] [[REPLY:@coordinator [done] omp-dup-ok]]" });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["omp-parent"].turns === 2 && s.members["omp-parent"].state === "waiting"
      && s.posts.some((p) => p.agent === "omp-parent" && p.text.includes("omp-dup-ok"));
  }, 25_000);

  // Legacy fallback (agent_end without explicit settle event) settles via grace timer
  rt.addWorkers(swarmId, "coordinator", {
    name: "pi-legacy",
    harness: "pi",
    brief: "[[LEGACY_NO_SETTLE]] [[REPLY:@coordinator [done] legacy-settle-ok]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["pi-legacy"].state === "waiting" && s.posts.some((p) => p.agent === "pi-legacy" && p.text.includes("legacy-settle-ok"));
  }, 25_000);

  // Handled prompt (agentInvoked:false, disposition:"handled") settles immediately
  rt.addWorkers(swarmId, "coordinator", {
    name: "omp-handled",
    harness: "omp",
    brief: "[[HANDLED_PROMPT]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["omp-handled"].state === "waiting" && s.members["omp-handled"].turns === 1;
  }, 25_000);
  assert.equal(rt.board.sessions.get(swarmId).members["omp-handled"].lastError, null);

  // 3) OMP fork produces a distinct session file AND rewrites first-line session header id + parentSession
  const parentFile = rt.board.sessions.get(swarmId).members["omp-parent"].threadId;
  assert.ok(parentFile && fs.existsSync(parentFile));
  const parentHeaderBefore = JSON.parse(fs.readFileSync(parentFile, "utf8").split(/\r?\n/)[0]);

  rt.addWorkers(swarmId, "coordinator", {
    name: "omp-forked",
    harness: "omp",
    fork: "omp-parent",
    brief: "[[REPLY:@coordinator [done] omp-fork-ok]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["omp-forked"].state === "waiting" && s.members["omp-forked"].turns === 1;
  }, 25_000);

  const forkedFile = rt.board.sessions.get(swarmId).members["omp-forked"].threadId;
  assert.ok(forkedFile && fs.existsSync(forkedFile));
  assert.notEqual(path.resolve(forkedFile), path.resolve(parentFile));
  const forkedHeader = JSON.parse(fs.readFileSync(forkedFile, "utf8").split(/\r?\n/)[0]);
  assert.notEqual(forkedHeader.sessionId, parentHeaderBefore.sessionId, "OMP forked session header must have a distinct sessionId");
  assert.equal(path.resolve(forkedHeader.parentSession), path.resolve(parentFile));

  // Verify read-only Pi args included board tools
  const logs = fs.readFileSync(piLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const piRoLog = logs.find((l) => !l.isOmp && l.argv.includes("--tools"));
  assert.ok(piRoLog);
  const toolsVal = piRoLog.argv[piRoLog.argv.indexOf("--tools") + 1];
  for (const tool of ["read", "grep", "find", "ls", "post_message", "read_board", "swarm"]) {
    assert.ok(toolsVal.split(",").includes(tool), `expected read-only Pi --tools to include ${tool}, got ${toolsVal}`);
  }
});

// ---------------------------------------------------------------------------
// 10. DSH splitProviderModel & nested map reasoningEfforts
// ---------------------------------------------------------------------------

test("10. DSH splitProviderModel (hf + openai/gpt-oss-120b:cerebras, hf/..., openai/gpt-5) and nested map reasoningEfforts", (t) => {
  const dir = mkTmp(t, "cs-v08-dsh-");
  const dshHome = path.join(dir, "dsh-home");
  const patchDir = path.join(dshHome, "profiles", "headless");
  fs.mkdirSync(patchDir, { recursive: true });
  fs.writeFileSync(
    path.join(patchDir, "cordis.patch.yml"),
    [
      "- id: agent-default-model",
      "  config:",
      "    provider: hf",
      "    model: openai/gpt-oss-120b:cerebras",
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      hf:",
      "        models:",
      "          - id: openai/gpt-oss-120b:cerebras",
      "            name: GPT OSS 120B Cerebras",
      "            reasoningEfforts:",
      "              low:",
      "                thinkingBudget: 1024",
      "              medium: true",
      "              high:",
      "                thinkingBudget: 8192",
      "              max: false",
      "          - id: inline-map-model",
      "            name: Inline Map Model",
      "            reasoningEfforts: { low: true, high: { budget: 4000 }, max: false }",
      "          - id: bool-true-model",
      "            name: Bool True Model",
      "            reasoningEfforts: true",
      "",
    ].join("\n"),
    "utf8"
  );

  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  onCleanup(t, () => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome;
  });

  const emptyInfo = { default: null, customModels: [] };
  assert.deepEqual(
    splitProviderModel("openai/gpt-oss-120b:cerebras", emptyInfo, "hf"),
    { provider: "hf", model: "openai/gpt-oss-120b:cerebras" }
  );
  assert.deepEqual(
    splitProviderModel("hf/openai/gpt-oss-120b:cerebras", emptyInfo, "hf"),
    { provider: "hf", model: "openai/gpt-oss-120b:cerebras" }
  );
  assert.deepEqual(
    splitProviderModel("hf/openai/gpt-oss-120b", emptyInfo),
    { provider: "hf", model: "openai/gpt-oss-120b" }
  );
  assert.deepEqual(
    splitProviderModel("huggingface:openai/gpt-oss-20b", emptyInfo),
    { provider: "hf", model: "openai/gpt-oss-20b" }
  );
  assert.deepEqual(
    splitProviderModel("openai/gpt-5", emptyInfo),
    { provider: "openai", model: "gpt-5" }
  );

  const info = readHeadlessProfileInfo();
  const cerebras = info.customModels.find((m) => m.id === "openai/gpt-oss-120b:cerebras");
  assert.deepEqual(cerebras.reasoningEfforts, ["low", "medium", "high"]);
  const inlineMap = info.customModels.find((m) => m.id === "inline-map-model");
  assert.deepEqual(inlineMap.reasoningEfforts, ["low", "high"]);
  const boolTrue = info.customModels.find((m) => m.id === "bool-true-model");
  assert.equal(boolTrue.reasoningAny, true);

  const driver = new DshDriver({ dshBin: MOCK_DSH });
  const listed = driver.listModels();
  assert.equal(listed.defaultModel, "openai/gpt-oss-120b:cerebras");
  assert.deepEqual(listed.models.find((m) => m.slug === "openai/gpt-oss-120b:cerebras").reasoningLevels, ["low", "medium", "high"]);
  assert.deepEqual(listed.models.find((m) => m.slug === "inline-map-model").reasoningLevels, ["low", "high"]);
  assert.deepEqual(listed.models.find((m) => m.slug === "bool-true-model").reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
});

// ---------------------------------------------------------------------------
// 11. bridge-mcp.mjs protocol negotiation & in-flight EOF drain
// ---------------------------------------------------------------------------

test("11. bridge-mcp.mjs protocol negotiation and bounded in-flight EOF drain", async () => {
  const bridge = new BoardBridge({
    onToolCall: async (req) => {
      // Simulate async board call still in flight when stdin hits EOF
      await new Promise((r) => setTimeout(r, 250));
      return { success: true, text: JSON.stringify({ drained: true, tool: req.tool, by: req.workerName }) };
    },
  });
  try {
    const sock = await bridge.ensureStarted();
    const tok = bridge.issueToken("sw-bridge", "w-drain");

    // 1) Supported protocolVersion echoed; unsupported version negotiated to newest supported
    const runBridge = (initVersion, sendCallBeforeEof = false) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BRIDGE_MCP], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, SWARM_BRIDGE_SOCK: sock, SWARM_BRIDGE_TOKEN: tok },
      });
      const responses = new Map();
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id != null) responses.set(msg.id, msg);
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, responses }));

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: initVersion } }) + "\n");
      if (sendCallBeforeEof) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "post_message", arguments: { text: "eof-drain-test" } } }) + "\n");
      }
      // Immediately close stdin while tools/call (250ms) is in flight!
      child.stdin.end();
    });

    const r1 = await runBridge("2025-11-25", true);
    assert.equal(r1.code, 0);
    assert.equal(r1.responses.get(1).result.protocolVersion, "2025-11-25");
    assert.equal(r1.responses.get(1).result.serverInfo.version, PLUGIN_VERSION);
    const swarmTool = r1.responses.get(2).result.tools.find((t) => t.name === "swarm");
    assert.ok(swarmTool.inputSchema.properties.action.enum.includes("reset_thread"));
    assert.ok(swarmTool.inputSchema.properties.modelProvider);
    assert.ok(swarmTool.inputSchema.properties.discard);
    assert.ok(swarmTool.inputSchema.properties.resetThread);
    assert.ok(r1.responses.has(3), "bridge-mcp must drain in-flight tools/call before exiting on stdin EOF");
    assert.equal(JSON.parse(r1.responses.get(3).result.content[0].text).drained, true);

    const r2 = await runBridge("2099-01-01", false);
    assert.equal(r2.code, 0);
    assert.equal(r2.responses.get(1).result.protocolVersion, "2025-11-25");
  } finally {
    await bridge.close();
  }
});

// ---------------------------------------------------------------------------
// 12. Codex persistent (modelProvider + config + nextCursor) & pure (-c TOML) HF/local plumbing
// ---------------------------------------------------------------------------

test("12. Codex persistent (modelProvider + config + nextCursor pagination) & pure (-c TOML) HF/local plumbing", async (t) => {
  const dir = mkTmp(t, "cs-v08-codex-prov-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  const rpcLog = path.join(dir, "rpc.log");
  const fakeSecret = "hf_SuperSecretTestToken9876543210";
  const prevRpcLog = process.env.MOCK_RPC_LOG;
  const prevPaginated = process.env.MOCK_PAGINATED_MODELS;
  const prevHf = process.env.HF_TOKEN;
  const prevHfHome = process.env.HF_HOME;
  process.env.MOCK_RPC_LOG = rpcLog;
  process.env.MOCK_PAGINATED_MODELS = "1";
  process.env.HF_TOKEN = fakeSecret;
  process.env.HF_HOME = path.join(dir, "hf-home");
  onCleanup(t, () => {
    if (prevRpcLog === undefined) delete process.env.MOCK_RPC_LOG; else process.env.MOCK_RPC_LOG = prevRpcLog;
    if (prevPaginated === undefined) delete process.env.MOCK_PAGINATED_MODELS; else process.env.MOCK_PAGINATED_MODELS = prevPaginated;
    if (prevHf === undefined) delete process.env.HF_TOKEN; else process.env.HF_TOKEN = prevHf;
    if (prevHfHome === undefined) delete process.env.HF_HOME; else process.env.HF_HOME = prevHfHome;
  });

  const rt = makeRuntime(t, dataDir, binDir);

  // 1) nextCursor pagination on model/list
  const listed = await rt.appServer.listModels({ fresh: true });
  assert.ok(listed.models.some((m) => m.slug === "gpt-6.4-paginated"), "listModels must follow nextCursor pagination");
  assert.ok(listed.models.some((m) => m.slug === "hf/openai/gpt-oss-120b"), "HF presets included when HF_TOKEN present");

  // 2) Persistent Codex worker with HF provider plumbing (modelProvider + config, secret only in env)
  const meta = rt.setTitle({ title: "Codex HF Plumbing", cwd: workDir, contextId: "ctx-hf" });
  rt.addWorkers(meta.swarmId, "coordinator", {
    name: "w-hf",
    model: "hf/openai/gpt-oss-120b:cerebras",
    effort: "xhigh",
    brief: "[[REPLY:@coordinator [done] hf-persistent-ok]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(meta.swarmId);
    return s.members["w-hf"].state === "waiting" && s.posts.some((p) => p.agent === "w-hf" && p.text.includes("hf-persistent-ok"));
  }, 25_000);

  const mHf = rt.board.sessions.get(meta.swarmId).members["w-hf"];
  assert.equal(mHf.modelProvider, "hf");
  assert.equal(mHf.model, "openai/gpt-oss-120b:cerebras");

  const rpcRaw = fs.readFileSync(rpcLog, "utf8");
  assert.equal(rpcRaw.includes(fakeSecret), false, "HF_TOKEN must NEVER appear in RPC params/logs");
  const rpcCalls = rpcRaw.trim().split("\n").map((l) => JSON.parse(l));
  const startCall = rpcCalls.find((c) => c.method === "thread/start");
  assert.ok(startCall);
  assert.equal(startCall.params.modelProvider, "hf");
  assert.equal(startCall.params.model, "openai/gpt-oss-120b:cerebras");
  assert.equal(startCall.params.config.model_providers.hf.base_url, "https://router.huggingface.co/v1");
  assert.equal(startCall.params.config.model_providers.hf.env_key, "HF_TOKEN");
  assert.equal(startCall.hfTokenPresent, true);

  // Cross-provider switchModel blocked without resetThread:true, succeeds with resetThread:true
  assert.throws(
    () => rt.switchModel(meta.swarmId, "coordinator", { name: "w-hf", model: "ollama/llama3" }),
    /resetThread=true|reset_thread/
  );
  const swapped = rt.switchModel(meta.swarmId, "coordinator", { name: "w-hf", model: "ollama/llama3", resetThread: true });
  assert.deepEqual(swapped.threadReset, ["w-hf"]);
  assert.equal(rt.board.sessions.get(meta.swarmId).members["w-hf"].modelProvider, "ollama");

  // 3) Pure Codex exec (-c TOML flags) for HF & local providers; secret ONLY in env, never argv
  const pureCallsLog = path.join(dir, "pure-calls.jsonl");
  const mockPureScript = path.join(dir, "mock-pure.mjs");
  fs.writeFileSync(
    mockPureScript,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
fs.appendFileSync(${JSON.stringify(pureCallsLog)}, JSON.stringify({
  args,
  hfTokenPresent: Boolean(process.env.HF_TOKEN),
}) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "pure-hf-1" }));
if (outFile) fs.writeFileSync(outFile, "PURE_HF_OK");
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "PURE_HF_OK", phase: "final_answer" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } }));
`,
    { mode: 0o755 }
  );
  const mockPureBin = makeExecutableWrapper(binDir, "pure-codex", mockPureScript);

  const hfArgs = buildPureExecArgs({ cwd: workDir, model: "openai/gpt-oss-20b", modelProvider: "hf", lastMessageFile: path.join(dir, "o.md") });
  assert.ok(hfArgs.includes('model_provider="hf"'));
  assert.ok(hfArgs.includes('model_providers.hf.env_key="HF_TOKEN"'));
  assert.equal(hfArgs.join(" ").includes(fakeSecret), false);

  const pureRes = await runPureExecTurn({
    codexBin: mockPureBin,
    cwd: workDir,
    model: "openai/gpt-oss-20b",
    modelProvider: "hf",
    effort: "medium",
    prompt: "Check pure provider",
    lastMessageFile: path.join(dir, "pure-out.md"),
    skipGitRepoCheck: true,
  });
  assert.equal(pureRes.status, "completed");
  assert.equal(pureRes.finalAnswer, "PURE_HF_OK");

  const pureLogged = JSON.parse(fs.readFileSync(pureCallsLog, "utf8").trim());
  assert.equal(pureLogged.hfTokenPresent, true);
  assert.equal(JSON.stringify(pureLogged.args).includes(fakeSecret), false);
  assert.ok(pureLogged.args.includes('model_provider="hf"'));
  assert.ok(pureLogged.args.includes('model_providers.hf.wire_api="responses"'));
});

// ---------------------------------------------------------------------------
// 13. Dashboard buildDashboardState schema-v7, ifNoneMatchRev, app_get_telemetry, atomic ui/build.mjs
// ---------------------------------------------------------------------------

test("13. Dashboard buildDashboardState schema-v7 compat, ifNoneMatchRev fast path, app_get_telemetry, and atomic ui/build.mjs (0 .tmp)", async (t) => {
  const dir = mkTmp(t, "cs-v08-dash-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Dashboard v0.8", cwd: workDir, contextId: "ctx-dash" });

  // Schema-v7 compatibility + v0.8 capabilities & stateRev
  const s1 = buildDashboardState(rt, { swarmId: meta.swarmId });
  assert.equal(s1.schemaVersion, 7);
  assert.equal(s1.serverVersion, PLUGIN_VERSION);
  assert.equal(typeof s1.stateRev, "string");
  assert.equal(s1.capabilities.resetThread, true);
  assert.equal(s1.capabilities.discardWorktree, true);
  assert.equal(s1.capabilities.ifNoneMatchRev, true);
  assert.equal(s1.capabilities.telemetry, true);
  assert.equal(s1.capabilities.crossSwarm, true);
  assert.ok(Array.isArray(s1.providers) && s1.providers.length >= 4);
  assert.ok(s1.modelsByHarness && Array.isArray(s1.modelsByHarness.codex));

  // ifNoneMatchRev unchanged fast path
  const unchanged = await executeTool(rt, "app_get_state", { swarmId: meta.swarmId, ifNoneMatchRev: s1.stateRev });
  assert.equal(unchanged.structuredContent.unchanged, true);
  assert.equal(unchanged.structuredContent.stateRev, s1.stateRev);
  assert.equal(unchanged.structuredContent.schemaVersion, 7);
  assert.equal("currentSwarm" in unchanged.structuredContent, false);

  // Mutating board changes stateRev -> returns full state again
  rt.postMessage(meta.swarmId, { agent: "coordinator", text: "bump revision" });
  const updated = await executeTool(rt, "app_get_state", { swarmId: meta.swarmId, ifNoneMatchRev: s1.stateRev });
  assert.notEqual(updated.structuredContent.unchanged, true);
  assert.notEqual(updated.structuredContent.stateRev, s1.stateRev);
  assert.equal(updated.structuredContent.currentSwarm.meta.swarmId, meta.swarmId);

  // app_get_telemetry summary & compact
  const telSum = await executeTool(rt, "app_get_telemetry", { action: "summary", days: 7 });
  assert.match(telSum.text, /Codex Swarm Telemetry Summary/);
  assert.equal(typeof telSum.structuredContent.counts.turns, "number");
  const telCompact = await executeTool(rt, "app_get_telemetry", { action: "compact", dryRun: true });
  assert.equal(telCompact.structuredContent.dryRun, true);

  // Real repo ui/dist has dashboard.html and 0 leftover .tmp files
  const repoDistFiles = fs.readdirSync(path.join(UI_DIR, "dist"));
  assert.ok(repoDistFiles.includes("dashboard.html"));
  assert.deepEqual(repoDistFiles.filter((f) => f.endsWith(".tmp")), []);

  // Execute real ui/build.mjs in an isolated temp workspace (read-only junction to ui/node_modules)
  const buildSandbox = path.join(dir, "build-sandbox");
  const tmpUi = path.join(buildSandbox, "ui");
  const tmpSrc = path.join(tmpUi, "src");
  const tmpDist = path.join(tmpUi, "dist");
  const tmpNodeModules = path.join(tmpUi, "node_modules");
  fs.mkdirSync(tmpSrc, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, "plugin.json"), path.join(buildSandbox, "plugin.json"));
  fs.copyFileSync(path.join(UI_DIR, "build.mjs"), path.join(tmpUi, "build.mjs"));
  fs.copyFileSync(path.join(UI_DIR, "package.json"), path.join(tmpUi, "package.json"));
  for (const f of fs.readdirSync(path.join(UI_DIR, "src"))) {
    fs.copyFileSync(path.join(UI_DIR, "src", f), path.join(tmpSrc, f));
  }
  fs.symlinkSync(path.join(UI_DIR, "node_modules"), tmpNodeModules, process.platform === "win32" ? "junction" : "dir");
  try {
    const buildRes = spawnSync(process.execPath, [path.join(tmpUi, "build.mjs")], {
      cwd: tmpUi,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);
    const outFiles = fs.readdirSync(tmpDist);
    assert.deepEqual(outFiles, ["dashboard.html"], "atomic ui/build.mjs must leave 0 .tmp files");
    const html = fs.readFileSync(path.join(tmpDist, "dashboard.html"), "utf8");
    assert.equal((html.match(/<!doctype html>/gi) || []).length, 1);
    assert.ok(!/<form\b/i.test(html));
    assert.ok(html.includes(PLUGIN_VERSION));
  } finally {
    // Unlink junction/symlink explicitly before t.after rmSync so real ui/node_modules is never touched
    try { fs.unlinkSync(tmpNodeModules); } catch {}
  }
});

// ---------------------------------------------------------------------------
// 14. End-to-end Antigravity Cross-Swarm Federation
// ---------------------------------------------------------------------------

test("14. End-to-end Antigravity Cross-Swarm Federation (link, sync, @codex:->@w, @agy: wakes waitForBoard, outbox pull/ack, fromAgent/originSystem, anti-loop, unlink, read-only native dir)", async (t) => {
  const dir = mkTmp(t, "cs-v08-fed-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  const appDataDir = path.join(dir, "agy-appdata");
  const conversationId = "conv-fed-e2e-001";
  const nativeDir = path.join(appDataDir, "brain", conversationId, ".system_generated", "swarm");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);
  fs.mkdirSync(nativeDir, { recursive: true });

  // Populate native Antigravity fixture
  fs.writeFileSync(path.join(nativeDir, "swarm.json"), JSON.stringify({
    title: "Antigravity Native Swarm",
    head: 1,
    updatedAt: new Date().toISOString(),
  }, null, 2));
  fs.writeFileSync(path.join(nativeDir, "members.json"), JSON.stringify({
    coordinator: { role: "coordinator", model: "gemini-3-pro", modelDisplayName: "Neon", state: "waiting", killed: false },
    "native-ui": { role: "worker", model: "gemini-3-pro", modelDisplayName: "Neon", state: "working", killed: false },
  }, null, 2));
  fs.writeFileSync(path.join(nativeDir, "plan.json"), JSON.stringify({
    goal: { title: "Federate v0.8", line: "Cross-swarm E2E" },
    tasks: { t1: "Link & sync" },
    threads: [{ id: "th-1", title: "Federation", goal: "Verify bridge", tasks: ["t1"] }],
  }, null, 2));
  fs.writeFileSync(
    path.join(nativeDir, "board.jsonl"),
    JSON.stringify({ seq: 1, agent: "coordinator", text: "@codex:w-fed historical post before link", time: "2026-12-30 18:00:00" }) + "\n",
    "utf8"
  );
  const expectedNativeFiles = fs.readdirSync(nativeDir).sort();

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Codex Federated Swarm", cwd: workDir, contextId: "ctx-fed" });
  const swarmId = meta.swarmId;

  // Add a Codex worker that starts idle after its initial turn
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-fed",
    brief: "[[REPLY:@coordinator [done] w-fed ready]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["w-fed"].state === "waiting" && s.members["w-fed"].turns === 1;
  }, 25_000);

  // 1) link_native initializes cursor to head=1 (no historical replay)
  const linked = await executeTool(rt, "codex_swarm_ops", {
    action: "link_native",
    swarmId,
    conversationId,
    appDataDir,
  });
  assert.equal(linked.structuredContent.link.linked, true);
  assert.equal(linked.structuredContent.link.inboundCursorSeq, 1);

  // Dashboard exposes compact nativeSwarm summary + falls back to native plan.json
  const dash = buildDashboardState(rt, { swarmId });
  assert.equal(dash.currentSwarm.nativeSwarm.linked, true);
  assert.equal(dash.currentSwarm.nativeSwarm.title, "Antigravity Native Swarm");
  assert.equal(dash.currentSwarm.plan.goal.title, "Federate v0.8");

  // 2) Append native post targeting @codex:w-fed; worker replies to @agy:native-ui (no @coordinator!)
  //    Park waitForBoard BEFORE sync_native to verify @agy:<w> wakes waitForBoard!
  const beforeSeq = rt.board.sessions.get(swarmId).head;
  const waitPromise = rt.waitForBoard(swarmId, { since: beforeSeq, mentions_only: true, timeoutSec: 25 });

  fs.appendFileSync(
    path.join(nativeDir, "board.jsonl"),
    JSON.stringify({
      seq: 2,
      agent: "native-ui",
      text: '@codex:w-fed please inspect [[TOOL:post_message:{"text":"@agy:native-ui [done] cross-swarm-reply-ok"}]] [[REPLY:finished]]',
      time: "2026-12-30 18:10:00",
    }) + "\n",
    "utf8"
  );

  const synced = await executeTool(rt, "codex_swarm_ops", { action: "sync_native", swarmId });
  assert.equal(synced.structuredContent.syncedCount, 1);
  assert.equal(synced.structuredContent.inboundCursorSeq, 2);

  // waitForBoard wakes on w-fed's @agy:native-ui post!
  const woken = await waitPromise;
  assert.equal(woken.timedOut, false);
  assert.ok(woken.messages.some((m) => m.agent === "w-fed" && m.text.includes("@agy:native-ui [done] cross-swarm-reply-ok")));

  // 3) Durable pull_native_outbox returns the formatted relay entry
  const pulled = await executeTool(rt, "codex_swarm_ops", { action: "pull_native_outbox", swarmId });
  assert.equal(pulled.structuredContent.totalPending, 1);
  const entry = pulled.structuredContent.entries[0];
  assert.match(entry.relayText, /^@native-ui \[codex-relay:#\d+ from @w-fed\] \[done\] cross-swarm-reply-ok$/);

  // 4) Anti-loop: relaying that entry back onto native board.jsonl MUST NOT echo back on sync_native
  fs.appendFileSync(
    path.join(nativeDir, "board.jsonl"),
    JSON.stringify({ seq: 3, agent: "coordinator", text: entry.relayText, time: "2026-12-30 18:11:00" }) + "\n",
    "utf8"
  );
  const antiLoopSync = await executeTool(rt, "codex_swarm_ops", { action: "sync_native", swarmId, mirrorAll: true });
  assert.equal(antiLoopSync.structuredContent.syncedCount, 0);
  assert.equal(antiLoopSync.structuredContent.skippedCount, 1);

  // 5) ack_native_outbox clears pending outbox count
  const acked = await executeTool(rt, "codex_swarm_ops", { action: "ack_native_outbox", swarmId, upToId: entry.id });
  assert.equal(acked.structuredContent.pendingOutboxCount, 0);

  // 6) codex_post_message with fromAgent + originSystem records federated post without re-queueing outbox (anti-loop)
  const fedPostText = await executeTool(rt, "codex_post_message", {
    swarmId,
    fromAgent: "native-ui",
    originSystem: "antigravity",
    text: "Direct federated note mentioning @agy:coordinator",
  });
  assert.match(fedPostText, /Posted #/);
  const lastPost = rt.board.sessions.get(swarmId).posts.at(-1);
  assert.equal(lastPost.agent, "agy:native-ui");
  assert.equal(lastPost.kind, "federated");
  assert.equal(lastPost.origin.system, "antigravity");
  const outboxAfterFed = await executeTool(rt, "codex_swarm_ops", { action: "pull_native_outbox", swarmId });
  assert.equal(outboxAfterFed.structuredContent.totalPending, 0, "federated post must not bounce into outbox");

  // 7) native_status + unlink_native (preserves outbox audit log in Codex session dir)
  const statusBeforeUnlink = await executeTool(rt, "codex_swarm_ops", { action: "native_status", swarmId });
  assert.equal(statusBeforeUnlink.structuredContent.linked, true);

  const unlinked = await executeTool(rt, "codex_swarm_ops", { action: "unlink_native", swarmId });
  assert.equal(unlinked.structuredContent.unlinked, true);
  assert.equal(unlinked.structuredContent.outboxPreserved, true);
  const sessionDir = rt.board.sessions.get(swarmId).dir;
  assert.equal(fs.existsSync(path.join(sessionDir, BRIDGE_FILENAME)), false);
  assert.equal(fs.existsSync(path.join(sessionDir, OUTBOX_FILENAME)), true);

  // Outbox ack durability across unlink -> re-link (zero duplicate pending relays)
  const outboxWhileUnlinked = await executeTool(rt, "codex_swarm_ops", { action: "pull_native_outbox", swarmId });
  assert.equal(outboxWhileUnlinked.structuredContent.totalPending, 0);
  await executeTool(rt, "codex_swarm_ops", { action: "link_native", swarmId, conversationId, appDataDir });
  const outboxAfterRelink = await executeTool(rt, "codex_swarm_ops", { action: "pull_native_outbox", swarmId });
  assert.equal(outboxAfterRelink.structuredContent.totalPending, 0);
  await executeTool(rt, "codex_swarm_ops", { action: "unlink_native", swarmId });

  // 8) Verify Antigravity native swarm dir remained strictly READ-ONLY (zero files created by Codex Swarm)
  assert.deepEqual(fs.readdirSync(nativeDir).sort(), expectedNativeFiles);
});
