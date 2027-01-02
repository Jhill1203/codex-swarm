import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { AppServerClient, getCodexAuthFingerprint } from "../server/app-server.mjs";
import { BoardStore } from "../server/board.mjs";
import { buildDashboardState, executeTool, TOOLS } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import {
  checkDriveSelectionRequired, detectStorageDrives, isPathOnSystemDrive, readStorageConfig,
  resolveEffectiveDataDir, resolveEffectiveWorktreesDir, writeStorageConfig,
} from "../server/storage-config.mjs";
import { createWorktree } from "../server/worktree.mjs";

const mockCodex = { kind: "node-script", path: fileURLToPath(new URL("./mock-app-server.mjs", import.meta.url)) };
const mcpServer = new URL("../server/mcp-server.mjs", import.meta.url);
const read = (file) => fs.readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

// Keep the host's board, configuration, credentials, Git settings and drive choices
// out of the tests. Close clients and release writer leases before Windows cleanup.
function fixture(t, envOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cs84-"));
  const cwd = path.join(root, "test repo");
  const configPath = path.join(root, "storage-config.json");
  const home = path.join(root, "codex");
  const dataDir = path.join(root, ".data");
  const resources = [];
  const env = {
    CODEX_HOME: home, CODEX_SWARM_STORAGE_CONFIG: configPath, CODEX_SWARM_DATA_DIR: null,
    CODEX_SWARM_GIT_PROBE_TIMEOUT_MS: "30000", CODEX_SWARM_STALL_INTERVAL_MS: "90000",
    CODEX_SWARM_MAX_RETRIES: "0", CODEX_SWARM_PURE: "0",
    CODEX_SWARM_WORKTREES_DIR: null, CODEX_SWARM_ALLOW_SYSTEM_DRIVE: null,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: null, GIT_CONFIG_PARAMETERS: null,
    GIT_DIR: null, GIT_WORK_TREE: null, GIT_INDEX_FILE: null, GIT_COMMON_DIR: null,
    GIT_OBJECT_DIRECTORY: null, GIT_ALTERNATE_OBJECT_DIRECTORIES: null, GIT_TEMPLATE_DIR: null,
    ...Object.fromEntries(Object.keys(process.env).filter((k) => /^MOCK_/i.test(k)).map((k) => [k, null])),
    ...envOverrides,
  };
  const original = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const assign = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(async () => {
    try {
      for (const resource of resources.reverse()) await resource.close();
    } finally {
      assign(original);
      assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
      assert.match(path.basename(root), /^cs84-[\w-]+$/);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  assign(env);
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  const track = (resource) => { resources.push(resource); return resource; };
  const runtime = ({ dispatch = false, ...opts } = {}) => {
    const rt = track(new SwarmRuntime(undefined, {
      pluginRoot: root, storageConfigPath: configPath, cliDataDir: dataDir,
      codexBin: mockCodex, codexHome: home, rulesFile: path.join(root, "test-rules.md"), ...opts,
    }));
    // Exercise planning, persistence and prompt creation without dispatching a worker.
    if (!dispatch) rt._scheduleWorker = () => {};
    return rt;
  };
  const board = () => track(new BoardStore(dataDir, { normalizeOnLoad: false }));
  const client = () => track(new AppServerClient({ codexHome: home, codexBin: mockCodex }));
  return { root, cwd, home, dataDir, configPath, runtime, board, client };
}

function swarm(t) {
  const f = fixture(t);
  const rt = f.runtime();
  const { swarmId } = rt.setTitle({ title: "QA", cwd: f.cwd, newSwarm: true });
  return { ...f, rt, swarmId, session: rt.board.resolveSwarm(swarmId) };
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();
}

function initRepo(cwd) {
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "Swarm Test");
  git(cwd, "config", "user.email", "qa@example.invalid");
  git(cwd, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(cwd, "base.txt"), "original\n");
  git(cwd, "add", "base.txt");
  git(cwd, "commit", "-q", "-m", "base");
}

// Storage --------------------------------------------------------------------

const GB = 1024 ** 3;
function testDrives() {
  const free = { C: 950, D: 20, E: 0, F: 432, G: -1, H: null, I: NaN };
  return detectStorageDrives({
    platform: "win32", systemDrive: "C:",
    exists: (root) => Object.hasOwn(free, root[0]),
    statfs(root) {
      const size = free[root[0]];
      if (size === null) throw new Error("removable drive disconnected");
      return { bsize: GB, blocks: 1000, bavail: size, bfree: 999 };
    },
  });
}

test("drive detection recommends the largest usable non-system volume and ignores failed probes", () => {
  const drives = testDrives();
  assert.deepEqual(drives.map((d) => [d.drive, d.freeGB, d.isSystemDrive, d.recommended]), [
    ["F:", 432, false, true], ["D:", 20, false, false], ["E:", 0, false, false],
    ["G:", 0, false, false], ["C:", 950, true, false],
  ]);
  assert.equal(drives[0].freeBytes, 432 * GB);
  assert.equal(drives[0].totalBytes, 1000 * GB);
  assert.equal(drives[0].suggestedDataDir, "F:\\codex-swarm-data");
  assert.equal(drives[0].suggestedWorktreesDir, "F:\\codex-swarm-data\\worktrees");
  assert.equal(isPathOnSystemDrive("\\\\?\\c:\\Users\\worker", "C:"), true);
  assert.equal(isPathOnSystemDrive("F:\\worktrees", "C:"), false);
});

test("data selection honors --data-dir > environment > saved settings > default and independent worktree overrides", (t) => {
  const { root, configPath, dataDir } = fixture(t);
  const resolve = (cliDataDir) => resolveEffectiveDataDir({ pluginRoot: root, cliDataDir });
  const check = (selected, source, dir) => {
    assert.equal(selected.source, source);
    assert.equal(selected.dataDir, dir);
    assert.equal(selected.configured, source !== "default");
  };
  check(resolve(), "default", dataDir);
  assert.equal(resolve().worktreesDir, path.join(dataDir, "worktrees"));
  const saved = path.join(root, "saved");
  const worktreesDir = path.join(root, "separate trees");
  writeStorageConfig({ dataDir: saved, worktreesDir }, { configPath });
  check(resolve(), "storage-config", saved);
  process.env.CODEX_SWARM_DATA_DIR = path.join(root, "env");
  check(resolve(), "env", process.env.CODEX_SWARM_DATA_DIR);
  const cli = path.join(root, "explicit");
  check(resolve(cli), "cli", cli);
  assert.equal(resolve(cli).worktreesDir, worktreesDir);
  const override = path.join(root, "env-worktrees");
  process.env.CODEX_SWARM_WORKTREES_DIR = override;
  assert.equal(resolve(cli).worktreesDir, override);
  assert.equal(resolveEffectiveWorktreesDir({ dataDir: cli, configPath }), override);
});

test("config publication uses a sibling temporary file and preserves the previous settings on rename failure", (t) => {
  const { root, configPath, dataDir } = fixture(t);
  const first = writeStorageConfig({ dataDir }, { configPath });
  assert.deepEqual(readStorageConfig({ configPath }), first);
  assert.ok(fs.statSync(first.worktreesDir).isDirectory());
  const before = read(configPath);
  const worktreesDir = path.join(root, "new trees");
  let temporary;
  const rename = t.mock.method(fs, "renameSync", (src, dest) => {
    temporary = src;
    assert.equal(dest, configPath);
    assert.equal(path.dirname(src), path.dirname(dest));
    assert.match(src, /\.tmp$/);
    assert.equal(read(dest), before);
    assert.equal(json(src).worktreesDir, worktreesDir);
    throw Object.assign(new Error("file locked"), { code: "EBUSY" });
  });
  assert.throws(() => writeStorageConfig({ worktreesDir }, { configPath }), { code: "EBUSY" });
  rename.mock.restore();
  assert.ok(temporary && !fs.existsSync(temporary));
  assert.equal(read(configPath), before);
  const next = writeStorageConfig({ worktreesDir }, { configPath });
  assert.equal(next.configuredAt, first.configuredAt);
  assert.equal(next.dataDir, null);
  assert.deepEqual(json(configPath), next);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith(".tmp")), []);
});

test("invalid, disconnected and traversal drive selections fail before creating directories or replacing config", (t) => {
  const { configPath } = fixture(t);
  const options = { platform: "win32", configPath };
  writeStorageConfig({ allowSystemDrive: true }, options);
  const before = read(configPath);
  const exists = t.mock.method(fs, "existsSync", (p) => p === "F:\\");
  const mkdir = t.mock.method(fs, "mkdirSync", () => assert.fail("unexpected directory creation"));
  for (const drive of ["", "CD:", "F:\\outside", "../C", 42]) {
    assert.throws(() => writeStorageConfig({ drive }, options), /Invalid drive/);
  }
  assert.throws(() => writeStorageConfig({ drive: "Z:" }, options), /Drive root .* does not exist/);
  assert.throws(() => writeStorageConfig({ drive: "F:", worktreesDir: "Z:\\offline" }, options), /Drive root/);
  assert.throws(() => writeStorageConfig({ dataDir: "F:\\a\\..\\b" }, options), /traversal/);
  assert.throws(() => writeStorageConfig({ worktreesDir: "\\relative" }, options), /absolute/);
  assert.throws(() => writeStorageConfig({ allowSystemDrive: "yes" }, options), /boolean/);
  assert.equal(mkdir.mock.callCount(), 0);
  mkdir.mock.restore();
  exists.mock.restore();
  assert.equal(read(configPath), before);
});

test("the storage gate applies only to unconfigured Windows creation with usable alternatives", (t) => {
  const { configPath } = fixture(t, { SystemDrive: "C:" });
  const drives = testDrives();
  const gate = (opts) => checkDriveSelectionRequired({
    platform: "win32", pluginRoot: "C:\\swarm", configPath, drives, ...opts,
  });
  const blocked = gate();
  assert.equal(blocked.required, true);
  assert.equal(blocked.code, "STORAGE_DRIVE_SELECTION_REQUIRED");
  assert.equal(blocked.recommendedDrive, "F:");
  assert.equal(blocked.currentDataDir, "C:\\swarm\\.data");
  assert.match(blocked.message, /allowSystemDrive:true/);
  for (const opts of [
    { isExistingSwarm: true }, { cliDataDir: "C:\\explicit" }, { envDataDir: "C:\\env" },
    { envAllowSystemDrive: "1" }, { platform: "linux" }, { pluginRoot: "D:\\plugin" },
    { drives: drives.filter((d) => d.isSystemDrive || !d.freeBytes) },
  ]) assert.equal(gate(opts).required, false, JSON.stringify(opts));
  fs.writeFileSync(configPath, "{broken");
  assert.equal(gate().required, true);
  writeStorageConfig({ allowSystemDrive: true }, { configPath });
  assert.equal(gate().required, false);
});

test("runtime blocks a new title, implicit add or wave before side effects but permits existing boards and explicit choices", (t) => {
  const { cwd, configPath, dataDir, runtime } = fixture(t, { SystemDrive: "C:" });
  const rt = runtime({ cliDataDir: null });
  // Inject only the gate's platform and probe inputs. All board writes remain in the fixture.
  const disk = { platform: "win32", pluginRoot: "C:\\swarm", drives: testDrives() };
  Object.assign(rt.board.storage, disk);
  const opts = { title: "Test", cwd };
  for (const create of [
    () => rt.setTitle(opts),
    () => rt.addWorkers(null, "coordinator", { cwd, name: "one", brief: "run" }),
    () => rt.launchWave({ cwd, brief: "run", workers: ["one"] }),
  ]) {
    assert.throws(create, { code: "STORAGE_DRIVE_SELECTION_REQUIRED" });
    assert.equal(rt.board.sessions.size, 0);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "swarms")), []);
  }
  writeStorageConfig({ allowSystemDrive: true }, { configPath });
  const { swarmId } = rt.setTitle(opts);
  fs.unlinkSync(configPath);
  assert.equal(rt.setTitle({ title: "Rename", swarmId }).swarmId, swarmId);
  assert.equal(rt.setTitle({ title: "Reuse" }).swarmId, swarmId);
  assert.equal(rt.addWorkers(swarmId, "coordinator", { name: "one", brief: "run" }).swarmId, swarmId);
  assert.throws(() => rt.setTitle({ ...opts, newSwarm: true }), { code: "STORAGE_DRIVE_SELECTION_REQUIRED" });
  const restarted = runtime({ cliDataDir: null });
  Object.assign(restarted.board.storage, disk);
  assert.equal(restarted.setTitle({ title: "Reopened" }).swarmId, swarmId);
  const explicit = runtime({ cliDataDir: path.join(cwd, "explicit") });
  Object.assign(explicit.board.storage, disk);
  assert.ok(explicit.setTitle(opts).swarmId);
});

test("MCP returns actionable drive choices before creating the first swarm on an unconfigured C: drive", (t) => {
  const { cwd, dataDir } = fixture(t, { SystemDrive: "C:" });
  // The stdio layer formats thrown tool errors. Pin the real board to the fixture
  // and simulate only the creation gate's view of the Windows installation.
  const disk = { cliDataDir: null, platform: "win32", pluginRoot: "C:\\swarm", drives: testDrives() };
  const script = `
    import { startMcpServer } from ${JSON.stringify(mcpServer.href)};
    const rt = startMcpServer(${JSON.stringify(dataDir)});
    Object.assign(rt.board.storage, ${JSON.stringify(disk)});
  `;
  const request = {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "codex_swarm", arguments: { action: "title", title: "First swarm", newSwarm: true, cwd } },
  };
  const reply = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
    input: JSON.stringify(request) + "\n", encoding: "utf8", windowsHide: true, timeout: 30_000,
  }));
  assert.equal(reply.id, request.id);
  assert.equal(reply.result.isError, true);
  const { code, gate } = reply.result.structuredContent;
  assert.equal(code, "STORAGE_DRIVE_SELECTION_REQUIRED");
  assert.equal(gate.currentDataDir, "C:\\swarm\\.data");
  assert.equal(gate.recommendedDrive, "F:");
  const [{ text }] = reply.result.content;
  assert.match(text, /STORAGE_DRIVE_SELECTION_REQUIRED/);
  assert.match(text, /F: 432 GB free \(recommended\)/);
  assert.match(text, /codex_swarm\{action:"set_storage", drive:"F:"\}/);
  assert.match(text, /allowSystemDrive:true/);
  assert.match(text, /Storage Drive in the Dashboard/);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "swarms")), []);
});

test("a Windows app drive choice redirects runtime worktrees off C: without touching a real drive root", async (t) => {
  const { runtime, configPath } = fixture(t);
  const rt = runtime({ cliDataDir: null });
  const original = rt.dataDir;
  const { existsSync, mkdirSync } = fs;
  const created = [];
  const volumes = testDrives();
  t.mock.method(fs, "existsSync", (file) => /^[A-Z]:\\$/i.test(file)
    ? volumes.some((d) => d.root === file) : existsSync(file));
  t.mock.method(fs, "statfsSync", () => ({ bsize: GB, blocks: 1000, bavail: 200 }));
  t.mock.method(fs, "mkdirSync", (dir, opts) => {
    if (dir === path.dirname(configPath)) return mkdirSync(dir, opts);
    created.push(dir);
  });
  // POSIX can exercise the Windows writer with its explicit platform parameter.
  const choice = { drive: "f:\\" };
  if (process.platform === "win32") {
    await assert.rejects(executeTool(rt, "app_set_storage_config", {}), /drive is required/);
    const { structuredContent: result, text } = await executeTool(rt, "app_set_storage_config", choice);
    assert.equal(result.restartRequired, true);
    assert.equal(result.nextDataDir, "F:\\codex-swarm-data");
    assert.match(text, /Restart required/);
    const { structuredContent: status } = await executeTool(rt, "app_get_storage_config");
    assert.deepEqual(status.config, result.config);
    assert.equal(status.activeDataDir, original);
    assert.equal(status.nextDataDir, result.nextDataDir);
    assert.equal(rt.worktreesDir, "F:\\codex-swarm-data\\worktrees");
    assert.equal(isPathOnSystemDrive(rt.worktreesDir, "C:"), false);
  } else {
    writeStorageConfig(choice, { platform: "win32", configPath });
  }
  assert.equal(rt.dataDir, original);
  assert.equal(json(configPath).drive, "F:");
  assert.deepEqual(created, ["F:\\codex-swarm-data", "F:\\codex-swarm-data\\worktrees"]);
});

test("a running board keeps its data directory and creates the next Git worktree under the updated root", (t) => {
  const { rt, cwd, root, dataDir, swarmId } = swarm(t);
  initRepo(cwd);
  const worktreesDir = path.join(root, "secondary", "worktrees");
  const { existsSync } = fs;
  // Avoid probing any real network or removable drives on the host.
  t.mock.method(fs, "existsSync", (p) => /^[A-Z]:\\$/i.test(p) ? p === path.parse(root).root : existsSync(p));
  t.mock.method(fs, "statfsSync", () => ({ bsize: GB, blocks: 500, bavail: 100 }));
  const result = rt.setStorageConfig({ worktreesDir });
  assert.equal(result.restartRequired, false);
  assert.equal(result.activeDataDir, dataDir);
  assert.equal(result.config.dataDir, null);
  assert.equal(rt.worktreesDir, worktreesDir);
  const { members: [member] } = rt.addWorkers(swarmId, "coordinator", {
    name: "editor", brief: "Edit", sandbox: "workspace-write", workspace: "worktree",
  });
  const expected = path.join(worktreesDir, swarmId, member.name);
  assert.equal(member.workspace.worktreeRoot, expected);
  assert.ok(fs.existsSync(path.join(expected, ".git")));
  assert.equal(fs.existsSync(path.join(dataDir, "worktrees")), false);
  const next = path.join(root, "another", "worktrees");
  writeStorageConfig({ worktreesDir: next });
  assert.equal(rt.worktreesDir, next);
  assert.equal(rt.board.dataDir, dataDir);
});

// Codex account changes ------------------------------------------------------

test("auth fingerprint uses stat metadata only, including missing, same-size and resized files", (t) => {
  const { home } = fixture(t);
  const file = path.join(home, "auth.json");
  assert.equal(getCodexAuthFingerprint(home), null);
  fs.writeFileSync(file, "test-data");
  const { mtimeMs, size } = fs.statSync(file);
  const stat = t.mock.method(fs, "statSync");
  const reads = ["readFileSync", "openSync", "createReadStream"].map((name) =>
    t.mock.method(fs, name, () => assert.fail("auth contents must never be opened")));
  const first = getCodexAuthFingerprint(home);
  assert.equal(first, `${mtimeMs}:${size}`);
  assert.equal(stat.mock.calls[0].arguments[0], file);
  assert.equal(getCodexAuthFingerprint(home), first);
  const modified = new Date("2001-01-01T00:00:00Z");
  fs.utimesSync(file, modified, modified);
  assert.notEqual(getCodexAuthFingerprint(home), first);
  for (const spy of reads) {
    assert.equal(spy.mock.callCount(), 0);
    spy.mock.restore();
  }
  const changed = getCodexAuthFingerprint(home);
  fs.appendFileSync(file, "-new");
  assert.notEqual(getCodexAuthFingerprint(home), changed);
});

test("simultaneous idle refreshes recycle one child and discard its model, quota and thread caches", async (t) => {
  const { client, home, cwd } = fixture(t);
  const app = client();
  const file = path.join(home, "auth.json");
  fs.writeFileSync(file, "first");
  const { threadId } = await app.startThread({ cwd });
  await app.listModels({ includePresets: false });
  assert.ok(app.loadedThreads.has(threadId));
  assert.ok(app._threadOwnership.has(threadId));
  assert.ok(app._modelCache.size);
  assert.equal(await app.refreshIfAuthChanged(), false);
  const previous = app.proc, generation = app.procGeneration;
  const exited = once(previous, "exit", { signal: AbortSignal.timeout(30_000) });
  app._rateLimitCache = Promise.resolve({ stale: true });
  fs.writeFileSync(file, "second-account");
  assert.deepEqual(await Promise.all([app.refreshIfAuthChanged(), app.refreshIfAuthChanged()]), [true, true]);
  await exited;
  assert.notEqual(app.proc, previous);
  assert.equal(app.procGeneration, generation + 1);
  assert.equal(app.ready, true);
  assert.equal(app.loadedThreads.size, 0);
  assert.equal(app._threadOwnership.size, 0);
  assert.equal(app._modelCache.size, 0);
  assert.equal(app._rateLimitCache, null);
  assert.equal(await app.refreshIfAuthChanged(), false);
  assert.equal((await app.readRateLimits()).primary.usedPercent, 12);
});

test("one board post waking two parked Codex workers shares a single auth refresh before both resume", async (t) => {
  const { runtime, cwd, home, root } = fixture(t, { MOCK_STATE_FILE: null, CODEX_SWARM_MAX_CONCURRENT: "2" });
  // Preserve the mock server's threads across a real child process replacement.
  process.env.MOCK_STATE_FILE = path.join(root, "threads.json");
  const auth = path.join(home, "auth.json");
  fs.writeFileSync(auth, "{}");
  const rt = runtime({ dispatch: true });
  const app = rt.appServer;
  const workers = ["alpha", "beta"];
  const { swarmId } = rt.launchWave({ cwd, brief: "Check in", workers, defaults: { pure: false, sandbox: "read-only" } });
  const finishTurns = () => Promise.all(workers.map((name) => rt._ws(swarmId, name).loop));
  await finishTurns();
  const { members } = rt.board.resolveSwarm(swarmId);
  const threads = workers.map((name) => members[name].threadId);
  assert.equal(new Set(threads).size, 2);
  for (const name of workers) {
    assert.equal(members[name].state, "waiting");
    assert.equal(members[name].parked_on.mode, "mentions");
    assert.ok(app.loadedThreads.has(members[name].threadId));
  }

  const generation = app.procGeneration;
  const refresh = t.mock.method(app, "refreshIfAuthChanged");
  const resume = t.mock.method(app, "resumeThread");
  fs.writeFileSync(auth, '{"account":"changed"}');
  const { woken, post } = rt.postMessage(swarmId, { text: "@alpha @beta Check in again" });
  assert.deepEqual(woken.sort(), workers);
  await finishTurns();
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(await refresh.mock.calls[0].result, true);
  assert.equal(app.procGeneration, generation + 1);
  const resumed = await Promise.all(resume.mock.calls.map((call) => call.result));
  assert.deepEqual(resumed.map((r) => r.threadId).sort(), threads.sort());
  for (const name of workers) {
    assert.equal(members[name].turns, 2);
    assert.equal(members[name].deliveredSeq, post.seq);
    assert.equal(members[name].lastError, null);
  }
});

const RATE = "account/rateLimits/read";
const MODELS = "model/list";
const unauthorized = { code: -32000, message: "401 Unauthorized" };

// Inject selected replies at the transport boundary. Initialization, actual
// child retirement, RPC error parsing, pagination and retries run unchanged.
function interceptReads(t, app, respond) {
  const send = app._send.bind(app);
  const calls = [];
  t.mock.method(app, "_send", (msg) => {
    if (msg.method === RATE || msg.method === MODELS) {
      calls.push([msg.method, msg.params.cursor ?? null, app.procGeneration]);
      const response = respond(msg, calls.length);
      if (response) {
        queueMicrotask(() => app._handleMessage({ id: msg.id, ...response }));
        return true;
      }
    }
    return send(msg);
  });
  return calls;
}

test("readRateLimits retries a shared 401 exactly once with a new child and surfaces a second 401", async (t) => {
  const { client } = fixture(t);
  const app = client();
  await app.ensureReady();
  const gen = app.procGeneration;
  const calls = interceptReads(t, app, (_, n) => n === 2 ? null : { error: unauthorized });
  const results = await Promise.all([app.readRateLimits(), app.readRateLimits()]);
  assert.deepEqual(results.map((r) => r.primary.usedPercent), [12, 12]);
  assert.deepEqual(calls, [[RATE, null, gen], [RATE, null, gen + 1]]);
  await assert.rejects(app.readRateLimits(), /401 Unauthorized/);
  assert.deepEqual(calls.slice(2), [[RATE, null, gen + 1], [RATE, null, gen + 2]]);
  assert.equal(app.procGeneration, gen + 2);
});

test("listModels restarts pagination after a nested 401 and never mixes accounts in the catalog", async (t) => {
  const { client } = fixture(t);
  const app = client();
  await app.ensureReady();
  const gen = app.procGeneration;
  const calls = interceptReads(t, app, ({ method, params }) => {
    if (method !== MODELS) return;
    if (params.cursor) return { error: {
      code: -32000, message: "account changed", data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } },
    } };
    return app.procGeneration === gen
      ? { result: { data: [{ model: "old-catalog" }], nextCursor: "second" } }
      : { result: { data: [{ model: "new-catalog" }] } };
  });
  const result = await app.listModels({ includePresets: false });
  assert.deepEqual(result.models.map((row) => row.slug), ["new-catalog"]);
  assert.equal(result.rateLimits.primary.usedPercent, 12);
  assert.deepEqual(calls, [[MODELS, null, gen], [MODELS, "second", gen], [MODELS, null, gen + 1], [RATE, null, gen + 1]]);
});

test("listModels retries the whole catalog once for a quota 401 and falls back gracefully on persistent authorization failure", async (t) => {
  const { client } = fixture(t);
  const app = client();
  await app.ensureReady();
  const gen = app.procGeneration;
  const calls = interceptReads(t, app, ({ method }) => method === RATE
    ? { error: unauthorized } : { result: { data: [{ model: "catalog-" + app.procGeneration }] } });
  const result = await app.listModels({ includePresets: false });
  assert.deepEqual(calls, [[MODELS, null, gen], [RATE, null, gen], [MODELS, null, gen + 1], [RATE, null, gen + 1]]);
  assert.deepEqual(result.models.map((m) => m.slug), ["catalog-" + (gen + 1)]);
  assert.equal(result.rateLimits, null);
  assert.match(result.quotaNote, /401 Unauthorized/);
  assert.equal(app.procGeneration, gen + 1);
});

test("unrelated RPC errors do not recycle the Codex child or retry", async (t) => {
  const app = fixture(t).client();
  const calls = interceptReads(t, app, () => ({ error: { code: 503, message: "service unavailable" } }));
  await assert.rejects(app.readRateLimits(), /service unavailable/);
  assert.equal(calls.length, 1);
  assert.equal(app.procGeneration, 1);
});

test("a starting or active turn survives a changed account, forced refresh, stale completion and 401s until interruption", async (t) => {
  const { client, cwd, home } = fixture(t);
  const app = client();
  const { threadId } = await app.startThread({ cwd });
  const previous = app.proc, gen = app.procGeneration;
  const starting = app.startTurn({ threadId, text: "[[DELAY:120000]]" });
  fs.writeFileSync(path.join(home, "auth.json"), "new-account");
  assert.equal(await app.refreshIfAuthChanged(), false);
  const { turnId } = await starting;
  app.emit("turn/completed", { threadId, turnId }, { procGeneration: gen - 1 });
  assert.equal(app.hasActiveTurns(), true);
  assert.equal(await app.refreshIfAuthChanged({ force: true }), false);
  const calls = interceptReads(t, app, () => ({ error: unauthorized }));
  await assert.rejects(app.readRateLimits(), /401 Unauthorized/);
  const models = await app.listModels({ includePresets: false });
  assert.match(models.quotaNote, /401 Unauthorized/);
  assert.deepEqual(calls, [[RATE, null, gen], [MODELS, null, gen], [RATE, null, gen]]);
  assert.equal(app.proc, previous);
  assert.equal(previous.exitCode, null);
  const completed = once(app, "turn/completed", { signal: AbortSignal.timeout(15_000) });
  await app.interruptTurn({ threadId, turnId });
  assert.equal((await completed)[0].turn.status, "interrupted");
  assert.equal(app.hasActiveTurns(), false);
  assert.equal(await app.refreshIfAuthChanged(), true);
  assert.equal(app.procGeneration, gen + 1);
  assert.notEqual(app.proc, previous);
});

// Wave registry and launch ----------------------------------------------------

test("registerWave deduplicates requestId across writers and waves.json persists one monotonic receipt per worker and task", (t) => {
  const { board, cwd } = fixture(t);
  const store = board();
  const { swarmId, dir } = store.createOrRenameSwarm({ title: "Wave", cwd });
  const earlyReader = board();
  const requestId = "launch-42", waveId = "wave-original";
  const opts = { requestId, waveId, title: "Run", taskIds: [42], workers: [{ name: "qa", taskId: 42 }] };
  const { wave, deduplicated } = store.registerWave(swarmId, opts);
  assert.equal(deduplicated, false);
  assert.deepEqual(store.registerWave(swarmId, { ...opts, waveId: "wave-retry" }), { wave, deduplicated: true });
  assert.throws(() => store.registerWave(swarmId, { ...opts, requestId: "other" }), { code: "WAVE_EXISTS" });
  const save = (patch) => store.recordWaveReceipt(swarmId, { waveId, workerName: "qa", taskId: 42, ...patch });
  save({ status: "working", seq: 1 });
  const receipt = save({ status: "done", seq: 3, verdict: "approved", summary: "ready" });
  const rev = store.getStateRev(swarmId);
  assert.deepEqual(save(receipt), receipt);
  assert.deepEqual(save({ status: "failed", seq: 2 }), receipt);
  assert.equal(store.getStateRev(swarmId), rev);
  assert.throws(() => save({ status: "done", workerName: "outside" }), /not in wave/);
  assert.throws(() => save({ status: "done", taskId: 43 }), /Invalid taskId/);
  assert.throws(() => save({ status: "unknown" }), /Invalid wave receipt status/);
  const expected = { ...wave, receipts: [receipt] };
  assert.deepEqual(json(path.join(dir, "waves.json")), { [waveId]: expected });
  store.close();
  earlyReader.getOwnerInfo(swarmId);
  assert.deepEqual(earlyReader.registerWave(swarmId, { requestId, waveId: "duplicate" }), {
    wave: expected, deduplicated: true,
  });
  const reloaded = board();
  assert.deepEqual(reloaded.listWaves(swarmId), [expected]);
  assert.throws(() => { reloaded.getWave(swarmId, waveId).receipts[0].status = "failed"; }, TypeError);
  assert.equal(reloaded.getWave(swarmId, "missing"), null);
});

test("wave digest is deterministic across insertion order and reload, bounded by actual escaped UTF-8 JSON bytes", (t) => {
  const { board, cwd } = fixture(t);
  const store = board();
  const { swarmId } = store.createOrRenameSwarm({ title: "Digest", cwd });
  const workers = Array.from({ length: 26 }, (_, i) => "worker-" + String(i).padStart(2, "0"));
  const waveId = "wave-digest";
  store.registerWave(swarmId, { waveId, workers, title: "Plan 🧪" });
  for (const [i, workerName] of [...workers.entries()].reverse()) {
    if (i === 0) continue;
    const status = ({ 1: "blocked", 2: "failed", 3: "working" })[i] || "passed";
    store.recordWaveReceipt(swarmId, { waveId, workerName, status, seq: i, summary: '🧪测试"\\\n'.repeat(400) });
  }
  const digest = store.buildWaveDigest(swarmId, waveId);
  assert.ok(bytes(digest) <= 1500);
  assert.deepEqual([digest.total, digest.settled, digest.passed, digest.blocked, digest.failed, digest.pending],
    [26, 24, 22, 1, 1, 2]);
  assert.equal(digest.status, "failed");
  assert.match(digest.digestLine, /blocked @worker-01 #1.*failed @worker-02 #2.*next #26/);
  assert.ok(digest.receipts.length > 0 && digest.receipts.length < 25);
  assert.deepEqual(digest.receipts.map((r) => r.workerName), workers.slice(1, 1 + digest.receipts.length));
  assert.equal(JSON.stringify(store.buildWaveDigest(swarmId, waveId)), JSON.stringify(digest));
  assert.deepEqual(board().buildWaveDigest(swarmId, waveId), digest);
  const other = store.createOrRenameSwarm({ title: "Opposite order", cwd, newSwarm: true });
  store.registerWave(other.swarmId, { waveId, workers, title: "Plan 🧪" });
  for (const r of [...store.getWave(swarmId, waveId).receipts].reverse()) {
    store.recordWaveReceipt(other.swarmId, { waveId, ...r });
  }
  assert.equal(JSON.stringify(store.buildWaveDigest(other.swarmId, waveId)), JSON.stringify(digest));

  const large = "wave-unicode";
  store.registerWave(swarmId, { waveId: large, title: '🧪测试"\\\n'.repeat(512), workers });
  for (const maxBytes of [2, 32, 192, 512, 1499, 1500]) {
    const result = store.buildWaveDigest(swarmId, large, { maxBytes });
    assert.ok(bytes(result) <= maxBytes);
    assert.doesNotMatch(JSON.stringify(result), /\\u[dD][89a-fA-F][a-fA-F0-9]{2}/);
  }
  assert.ok(bytes(store.buildWaveDigest(swarmId, large)) <= 1500);
  assert.throws(() => store.buildWaveDigest(swarmId, waveId, { maxBytes: 1 }), RangeError);
});

test("launchWave resolves a workspace brief once, assigns disjoint files and survives a retry after the source disappears", (t) => {
  const { rt, runtime, cwd, swarmId, session } = swarm(t);
  fs.mkdirSync(path.join(cwd, "specs"));
  const briefRef = "specs/brief.md";
  const file = path.join(cwd, briefRef);
  const secretText = "Private assignment text";
  fs.writeFileSync(file, secretText);
  const opts = {
    swarmId, requestId: "run-once", briefRef, title: "Two tasks", brief: "Shared instructions",
    workers: [
      { name: "build", role: "engineer", taskId: "a", task: "Build it", files: ["src/a.js"] },
      { name: "review", role: "qa", taskId: "b", brief: "Review it", files: ["tests/b.js"] },
    ],
    requiredRoles: ["qa"], defaults: { sandbox: "read-only" },
  };
  const scheduled = t.mock.method(rt, "_scheduleWorker");
  const launch = rt.launchWave(opts);
  assert.equal(launch.deduplicated, false);
  assert.equal(launch.digest.pending, 2);
  assert.equal(launch.cursor, 0);
  const saved = rt.board.getWave(swarmId, launch.waveId);
  assert.deepEqual(saved.requiredRoles, ["qa"]);
  assert.deepEqual(saved.taskIds, ["a", "b"]);
  assert.equal(saved.briefRef, briefRef);
  assert.deepEqual(saved.workers, launch.workers);
  assert.deepEqual(session.posts.map((p) => p.kind), ["brief", "brief"]);
  for (const [i, worker] of opts.workers.entries()) {
    const prompt = rt._ws(swarmId, worker.name).initialPrompt;
    assert.ok(prompt.includes([secretText, opts.brief, worker.task || worker.brief,
      "Assigned files: " + worker.files[0]].join("\n\n")));
    assert.ok(!prompt.includes(opts.workers[1 - i].files[0]));
    assert.ok(session.posts[i].text.includes(launch.waveId));
    assert.ok(session.posts[i].text.includes(briefRef));
  }
  assert.ok(!JSON.stringify([session.posts, saved]).includes(secretText));
  fs.unlinkSync(file);
  assert.deepEqual(rt.launchWave(opts), { ...launch, deduplicated: true });
  assert.equal(scheduled.mock.callCount(), 2);
  assert.equal(session.head, 2);
  assert.equal(rt.board.listWaves(swarmId).length, 1);
  const reloaded = runtime();
  assert.deepEqual(reloaded.launchWave(opts), { ...launch, deduplicated: true });
  assert.equal(reloaded.workers.size, 0);
});

test("launchWave honors sandbox and allowFileAccess overrides of a full fileAccess default", (t) => {
  const { rt, swarmId, session } = swarm(t);
  rt.launchWave({
    swarmId, brief: "Inspect the change", defaults: { fileAccess: "full" },
    workers: [{ name: "reader", sandbox: "read-only" }, { name: "reviewer", allowFileAccess: false }, "writer"],
  });
  const access = (name) => [session.members[name].fileAccess, session.members[name].sandbox];
  assert.deepEqual(access("reader"), ["read-only", "read-only"]);
  assert.deepEqual(access("reviewer"), ["read-only", "read-only"]);
  assert.deepEqual(access("writer"), ["full", "danger-full-access"]);
});

test("launchWave accepts #seq and an exact 64 KiB UTF-8 file without duplicating the body on the board", (t) => {
  const { rt, cwd, swarmId, session } = swarm(t);
  const { post } = rt.postMessage(swarmId, { text: "Prior board brief" });
  const first = rt.launchWave({ swarmId, briefRef: "#" + post.seq, workers: ["alpha"] });
  assert.equal(first.cursor, post.seq);
  assert.match(rt._ws(swarmId, "alpha").initialPrompt, /Prior board brief/);
  assert.equal(session.posts.filter((p) => p.text.includes(post.text)).length, 1);
  const text = "🚀".repeat(16_384);
  assert.equal(Buffer.byteLength(text), 65_536);
  fs.writeFileSync(path.join(cwd, "limit.md"), text);
  const second = rt.launchWave({ swarmId, briefRef: "limit.md", workers: ["bravo"] });
  assert.notEqual(first.waveId, second.waveId);
  assert.ok(rt._ws(swarmId, "bravo").initialPrompt.endsWith(text));
  assert.ok(!session.posts.at(-1).text.includes("🚀"));
});

test("launchWave rejects unsafe or oversized references, invalid rosters and overlapping ownership before any assignment", (t) => {
  const { rt, cwd, root, swarmId, session } = swarm(t);
  fs.writeFileSync(path.join(root, "outside.md"), "outside");
  fs.writeFileSync(path.join(cwd, "large.md"), "é".repeat(32_768) + "x");
  const base = { swarmId, requestId: "no-partial", workers: ["alpha"], brief: "run" };
  for (const [patch, reason] of [
    [{ briefRef: "../outside.md" }, /traversal/],
    [{ briefRef: "..\\outside.md" }, /traversal/],
    [{ briefRef: "C:\\outside.md" }, /workspace-relative/],
    [{ briefRef: "large.md" }, /64 KB/],
    [{ briefRef: "#0" }, /Invalid briefRef/],
    [{ briefRef: "#9999" }, /not found/],
    [{ workers: ["alpha", "alpha"] }, /Duplicate wave worker/],
    [{ requiredRoles: ["nonexistent"] }, /required role/],
    [{ workers: ["alpha", { name: "bravo", workspace: "invalid" }] }, /Invalid workspace/],
    [{ workers: [{ name: "alpha", files: ["src\\a.js"] }, { name: "bravo", files: ["./src/nested/../a.js"] }] }, /Overlapping file/],
  ]) {
    assert.throws(() => rt.launchWave({ ...base, ...patch }), reason);
    assert.deepEqual(rt.board.listWaves(swarmId), []);
    assert.deepEqual(Object.keys(session.members), ["coordinator"]);
    assert.equal(session.head, 0);
    assert.equal(rt.workers.size, 0);
  }
});

test("a partial worker launch records failures for unstarted tasks and retries cannot duplicate the first worker", async (t) => {
  const { rt, swarmId } = swarm(t);
  const add = rt.addWorkers.bind(rt);
  const calls = t.mock.method(rt, "addWorkers", (id, caller, args) => {
    if (args.name === "beta") throw new Error("workspace unavailable");
    return add(id, caller, args);
  });
  const opts = { swarmId, requestId: "partial", brief: "work", workers: ["alpha", "beta", "gamma"] };
  assert.throws(() => rt.launchWave(opts), /workspace unavailable/);
  const retry = rt.launchWave(opts);
  assert.equal(retry.deduplicated, true);
  assert.equal(calls.mock.callCount(), 2);
  const wave = rt.board.getWave(swarmId, retry.waveId);
  assert.deepEqual(wave.receipts.map((r) => [r.workerName, r.status, r.errorCode]), [
    ["beta", "failed", "WAVE_LAUNCH_FAILED"], ["gamma", "failed", "WAVE_LAUNCH_FAILED"],
  ]);
  assert.equal((await rt.waitForBoard(swarmId, { waveId: wave.waveId, timeoutSec: 1 })).reason, "failed");
});

test("MCP launch_wave resolves briefRef once and persists one terminal receipt across requestId retries", async (t) => {
  const { runtime, cwd, board } = fixture(t);
  const rt = runtime({ dispatch: true });
  const briefRef = "QA brief.md";
  fs.writeFileSync(path.join(cwd, briefRef), "[[REPLY:@coordinator [done] verified]]");
  const request = {
    action: "launch_wave", requestId: "full-launch", title: "Fresh board", cwd, briefRef,
    workers: [{ name: "tester", role: "qa", taskId: 7, task: "Verify the build" }],
    requiredRoles: ["qa"], defaults: { pure: false, sandbox: "read-only" },
  };
  const launch = await executeTool(rt, "codex_swarm_ops", { ...request, workers: JSON.stringify(request.workers) });
  const { swarmId, waveId, cursor } = launch.structuredContent;
  assert.ok(swarmId && waveId);
  assert.equal(launch.structuredContent.deduplicated, false);
  assert.match(launch.text, /launch_wave .*deduplicated=false/);
  assert.ok(launch.text.includes(waveId));
  const wait = await executeTool(rt, "codex_swarm_wait", {
    swarmId, waveId, since: cursor, until: "settled", timeoutSec: 30,
  });
  assert.equal(wait.structuredContent.reason, "settled", wait.text);
  assert.equal(wait.structuredContent.barrierMet, true);
  assert.equal(wait.structuredContent.digest.waveId, waveId);
  assert.equal(wait.structuredContent.digest.passed, 1);
  assert.ok(bytes(wait.structuredContent.digest) <= 1500);
  assert.ok(Buffer.byteLength(wait.text) <= 1500);
  const session = rt.board.resolveSwarm(swarmId);
  const saved = board().getWave(swarmId, waveId);
  assert.equal(saved.briefRef, briefRef);
  assert.equal(saved.receipts.length, 1);
  const [receipt] = saved.receipts;
  assert.deepEqual([receipt.workerName, receipt.taskId, receipt.status, receipt.seq], ["tester", 7, "done", session.head]);
  assert.match(session.posts.at(-1).text, /\[done\] verified/);
  fs.unlinkSync(path.join(cwd, briefRef));
  const retry = await executeTool(rt, "codex_swarm_ops", request);
  assert.equal(retry.structuredContent.waveId, waveId);
  assert.equal(retry.structuredContent.deduplicated, true);
  assert.match(retry.text, /deduplicated=true/);
  assert.equal(retry.structuredContent.digest.passed, 1);
  assert.equal(session.members.tester.turns, 1);
  assert.equal(session.posts.filter((p) => p.kind === "brief").length, 1);
});

// Wave barriers --------------------------------------------------------------

// The runtime deliberately coalesces same-turn notifications in a microtask.
// A single event-loop turn distinguishes a prompt wake from a polling timeout,
// without depending on wall-clock speed or timer granularity.
const waiting = Symbol("still waiting");
const afterEvent = (promise) => Promise.race([promise, nextTurn(waiting)]);

test("interrupting a queued pure worker settles its wave with one durable cancellation receipt", async (t) => {
  const { runtime, cwd, board } = fixture(t, { CODEX_SWARM_MAX_CONCURRENT: "1" });
  const rt = runtime({ dispatch: true });
  await rt.slots.acquire("occupied");
  const { swarmId, waveId, digest } = rt.launchWave({
    cwd, brief: "Inspect", workers: [{ name: "queued", pure: true, taskId: 17 }],
  });
  const member = rt.board.resolveSwarm(swarmId).members.queued;
  assert.equal(member.pure, true);
  assert.equal(digest.pending, 1);
  assert.equal(rt.isWorkerQueued(swarmId, "queued"), true);
  assert.equal(rt.slots.stats().queued, 1);
  const pending = rt.waitForBoard(swarmId, { waveId, until: "settled", timeoutSec: 30 });
  assert.equal(await afterEvent(pending), waiting);
  const loop = rt._ws(swarmId, "queued").loop;
  await rt.interruptWorker(swarmId, "coordinator", { name: "queued" });
  await loop;
  rt.slots.release("occupied");
  assert.equal(member.turns, 0);
  assert.equal(rt.isWorkerQueued(swarmId, "queued"), false);
  const result = await afterEvent(pending);
  assert.equal(result.reason, "failed");
  assert.equal(result.timedOut, false);
  assert.equal(result.digest.pending, 0);
  assert.equal(result.digest.failed, 1);
  const { receipts } = board().getWave(swarmId, waveId);
  assert.deepEqual(receipts.map((r) => [r.workerName, r.taskId, r.status, r.errorCode]), [
    ["queued", 17, "failed", "interrupted"],
  ]);
});

test("startup reconciles orphaned wave assignments without changing a live queue or a completed receipt", async (t) => {
  const { rt, swarmId, runtime, board } = swarm(t);
  const { waveId } = rt.launchWave({
    swarmId, brief: "Check", defaults: { pure: true },
    workers: [{ name: "queued", taskId: 1 }, { name: "pending", taskId: 2 }, { name: "finished", taskId: 3 }],
  });
  rt.board.recordWaveReceipt(swarmId, { waveId, workerName: "pending", taskId: 2, status: "pending" });
  const done = rt.board.recordWaveReceipt(swarmId, {
    waveId, workerName: "finished", taskId: 3, status: "done", summary: "verified",
  });
  const digest = (instance) => instance.board.buildWaveDigest(swarmId, waveId);
  assert.equal(digest(runtime()).pending, 2);
  await rt.close();
  assert.equal(digest(runtime({ cliMode: true })).pending, 2);
  const recovered = runtime();
  const result = await afterEvent(recovered.waitForBoard(swarmId, { waveId, until: "settled" }));
  assert.equal(result.reason, "failed");
  assert.equal(result.digest.pending, 0);
  assert.equal(result.digest.failed, 2);
  assert.equal(result.digest.passed, 1);
  const { receipts } = board().getWave(swarmId, waveId);
  assert.equal(receipts.length, 3);
  assert.deepEqual(receipts.find((r) => r.workerName === "finished"), done);
  for (const [name, taskId] of [["queued", 1], ["pending", 2]]) {
    const r = receipts.find((entry) => entry.workerName === name);
    assert.deepEqual([r.taskId, r.status, r.errorCode], [taskId, "failed", "interrupted"]);
  }
});

test("MCP wave waits retain quorum and decision results when the UTF-8 digest must be clipped", async (t) => {
  const { rt, swarmId } = swarm(t);
  const title = '🌐"\n'.repeat(500);
  const { structuredContent: { waveId, cursor } } = await executeTool(rt, "codex_swarm_ops", {
    action: "launch_wave", swarmId, title, brief: "Check the build",
    workers: ["alpha", { name: "beta", role: "qa" }, "gamma", "delta", "epsilon"],
  });
  const wait = (until, options) => executeTool(rt, "codex_swarm_wait", {
    swarmId, waveId, since: cursor, until, timeoutSec: 5, ...options,
  });
  rt.board.recordWaveReceipt(swarmId, { waveId, workerName: "alpha", status: "passed" });
  const quorum = wait("quorum", { quorumCount: 1, requiredRoles: ["qa"] });
  assert.equal(await afterEvent(quorum), waiting);
  rt.board.recordWaveReceipt(swarmId, { waveId, workerName: "beta", status: "passed", verdict: "accept" });
  for (const [until, reply] of [["quorum", await quorum], ["decision", await wait("decision")]]) {
    const { text, structuredContent: result } = reply;
    assert.equal(result.barrierMet, true, text);
    assert.equal(result.reason, until);
    assert.equal(result.timedOut, false);
    assert.equal(result.digest.waveId, waveId);
    assert.equal(result.digest.pending, 3);
    assert.equal(result.digest.passed, 2);
    assert.ok(result.digest.title.length < title.length);
    assert.ok(bytes(result.digest) <= 1500);
    assert.ok(Buffer.byteLength(text) <= 1500);
    assert.ok(text.includes("barrierMet=true reason=" + until));
    assert.ok(text.includes(waveId + " 2/5 settled"));
  }
});

function barrier(t, requiredRoles = []) {
  const f = swarm(t);
  const { rt, swarmId } = f;
  const workers = [{ name: "alpha", role: "build" }, { name: "beta", role: "qa" }, { name: "gamma", role: "docs" }];
  for (const { name } of workers) rt.board.addMemberRecord(swarmId, { name });
  const post = (agent, text) => rt.postMessage(swarmId, { agent, text }).post;
  post("alpha", "@coordinator [blocked] from a previous assignment");
  const waveId = "wave-barrier";
  rt.board.registerWave(swarmId, { waveId, workers, requiredRoles });
  const wait = (until, opts) => rt.waitForBoard(swarmId, { waveId, until, timeoutSec: 30, ...opts });
  const receipt = (workerName, status, extra) => rt.board.recordWaveReceipt(swarmId, { waveId, workerName, status, ...extra });
  return { ...f, post, waveId, wait, receipt };
}

test("codex_swarm_wait caps both wire text and wave messages at 500 bytes without losing digest or pagination", (t) => {
  const { rt, swarmId, waveId, dataDir, post, receipt } = barrier(t);
  const large = post("alpha", '@coordinator ' + '🧪"\\\n'.repeat(400));
  const tail = post("beta", "@coordinator final note");
  for (const name of ["alpha", "beta", "gamma"]) receipt(name, "done");
  const digest = rt.board.buildWaveDigest(swarmId, waveId);
  const maxTotalBytes = 500;
  const page = (since) => {
    const request = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "codex_swarm_wait", arguments: { swarmId, waveId, since, until: "settled", timeoutSec: 5, maxTotalBytes } },
    };
    const { result } = JSON.parse(execFileSync(process.execPath, [fileURLToPath(mcpServer), "--data-dir", dataDir], {
      input: JSON.stringify(request) + "\n", encoding: "utf8", windowsHide: true, timeout: 60_000,
    }));
    const { content, structuredContent: body } = result;
    const text = content[0].text;
    assert.equal(result.isError, false, text);
    assert.ok(Buffer.byteLength(text, "utf8") <= maxTotalBytes);
    assert.ok(bytes(text) <= maxTotalBytes);
    assert.ok(bytes(body.messages) <= maxTotalBytes);
    assert.match(text, /barrierMet=true reason=settled/);
    assert.ok(text.includes(digest.digestLine));
    assert.equal(body.barrierMet, true);
    assert.deepEqual(body.digest, digest);
    return { text, body };
  };
  const { text, body } = page(0);
  assert.deepEqual(body.messages.map((m) => m.seq), [large.seq]);
  const [preview] = body.messages;
  assert.equal(preview.truncated, true);
  assert.equal(preview.totalBytes, Buffer.byteLength(large.text));
  assert.ok(preview.nextOffsetBytes > 0 && preview.nextOffsetBytes < preview.totalBytes);
  assert.equal(body.truncatedCount, 1);
  assert.equal(body.droppedCount, 1);
  assert.equal(body.hasMore, true);
  assert.equal(body.nextSince, large.seq);
  assert.ok(text.includes("nextSince=#" + large.seq));
  assert.doesNotMatch(text, /final note/);
  const next = page(body.nextSince);
  assert.deepEqual(next.body.messages.map((m) => [m.seq, m.text]), [[tail.seq, tail.text]]);
  assert.ok(next.text.includes(tail.text));
  assert.equal(next.body.nextSince, tail.seq);
  assert.equal(next.body.hasMore, false);
  assert.equal(next.body.droppedCount, 0);
});

test("settled waits for every terminal receipt, ignores unrelated events and releases board listeners", async (t) => {
  const { rt, swarmId, session, wait, post, receipt, waveId } = barrier(t);
  const listenerCounts = () => ["post", "member", "wave"].map((name) => rt.board.listenerCount(name));
  const before = listenerCounts();
  const pending = wait("settled", { since: 0 });
  assert.equal(session.members.coordinator.parked_on.waveId, waveId);
  post("outsider", "@coordinator [failed] different wave");
  const progress = post("alpha", "@coordinator Progress, see `[blocked]` for an example.");
  receipt("beta", "working");
  receipt("alpha", "done");
  receipt("gamma", "passed");
  assert.equal(await afterEvent(pending), waiting);
  receipt("beta", "done");
  const result = await afterEvent(pending);
  assert.equal(result.reason, "settled");
  assert.equal(result.barrierMet, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.digest.pending, 0);
  assert.equal(result.digest.passed, 3);
  assert.deepEqual(result.messages.map((p) => p.seq), [progress.seq]);
  assert.equal(session.members.coordinator.read_seq, progress.seq);
  assert.equal(rt.coordWaiters.has(swarmId), false);
  assert.deepEqual(listenerCounts(), before);
});

test("quorum counts distinct passing workers and honors required roles even when digest receipts are clipped", async (t) => {
  const { rt, swarmId, waveId, wait, receipt } = barrier(t, ["docs"]);
  const majority = wait("quorum", { requiredRoles: [] });
  const withRole = wait("quorum", { quorumCount: 2 });
  receipt("alpha", "passed", { summary: "x".repeat(1050) });
  receipt("alpha", "done", { summary: "x".repeat(1050) });
  assert.equal(await afterEvent(majority), waiting);
  receipt("beta", "done");
  const result = await afterEvent(majority);
  assert.equal(result.reason, "quorum");
  assert.equal(result.barrierMet, true);
  assert.equal(result.digest.pending, 1);
  assert.equal(await afterEvent(withRole), waiting);
  receipt("gamma", "passed");
  const covered = await afterEvent(withRole);
  assert.equal(covered.reason, "quorum");
  assert.equal(covered.digest.passed, 3);
  assert.ok(!covered.digest.receipts.some((r) => r.workerName === "gamma"));
  assert.equal(rt.board.getWave(swarmId, waveId).receipts.length, 3);
});

test("decision wakes on an explicit decision signal or a verdict, with independent cursor control", async (t) => {
  const { wait, post, receipt, session } = barrier(t);
  const cursor = session.members.coordinator.read_seq;
  const byPost = wait("decision", { updateCursor: false });
  post("alpha", "@coordinator ordinary update");
  assert.equal(await afterEvent(byPost), waiting);
  const decision = post("beta", "@coordinator [decision] choose the smaller patch");
  const result = await afterEvent(byPost);
  assert.equal(result.reason, "decision");
  assert.equal(result.barrierMet, true);
  assert.equal(result.messages.at(-1).seq, decision.seq);
  assert.equal(session.members.coordinator.read_seq, cursor);
  const byVerdict = wait("decision", { since: decision.seq });
  assert.equal(await afterEvent(byVerdict), waiting);
  receipt("beta", "passed", { verdict: "accept" });
  assert.equal((await afterEvent(byVerdict)).reason, "decision");
});

for (const until of ["settled", "quorum", "decision"]) {
  test(`${until} wakes immediately for a blocker post or failure receipt while work remains`, async (t) => {
    const { wait, post, receipt } = barrier(t);
    const blocked = wait(until);
    assert.equal(await afterEvent(blocked), waiting);
    const message = post("gamma", "@coordinator [blocked] missing input");
    const result = await afterEvent(blocked);
    assert.equal(result.reason, "blocked");
    assert.equal(result.barrierMet, false);
    assert.equal(result.timedOut, false);
    assert.equal(result.messages.at(-1).seq, message.seq);
    const failed = wait(until, { since: message.seq });
    assert.equal(await afterEvent(failed), waiting);
    receipt("alpha", "failed", { errorCode: "TEST_FAILED" });
    const failure = await afterEvent(failed);
    assert.equal(failure.reason, "failed");
    assert.equal(failure.barrierMet, false);
    assert.equal(failure.timedOut, false);
    assert.equal(failure.digest.failed, 1);
    assert.equal(failure.digest.pending, 2);
  });
}

test("wave barriers reject invalid input and wake for required-role failure without an extra board post", async (t) => {
  const { rt, swarmId, wait } = barrier(t, ["qa"]);
  assert.throws(() => wait("other"), /until must be/);
  for (const quorumCount of [0, 4, 1.5]) assert.throws(() => wait("quorum", { quorumCount }), /quorumCount/);
  assert.throws(() => wait("decision", { waveId: "absent" }), { code: "WAVE_NOT_FOUND" });
  const pending = wait("quorum", { quorumCount: 1 });
  rt.board.updateMember(swarmId, "beta", { state: "working", retrying: true });
  assert.equal(await afterEvent(pending), waiting);
  rt.board.updateMember(swarmId, "beta", { state: "stopped", retrying: false, lastError: { kind: "hard_quota" } });
  const result = await afterEvent(pending);
  assert.equal(result.reason, "required_role_failed");
  assert.equal(result.barrierMet, false);
  assert.deepEqual(result.messages, []);
});

test("a receipt-only disk sync wakes a parked wave without a new post", async (t) => {
  const { rt, swarmId, board, waveId, wait, session } = barrier(t);
  const pending = wait("decision");
  const head = session.head;
  rt.board.releaseOwnership(swarmId);
  const writer = board();
  writer.recordWaveReceipt(swarmId, { waveId, workerName: "beta", status: "passed", verdict: "go" });
  writer.close();
  assert.deepEqual(rt.board.syncSwarmFromDisk(swarmId), []);
  const result = await afterEvent(pending);
  assert.equal(result.reason, "decision");
  assert.equal(result.head, head);
  assert.deepEqual(result.messages, []);
});

test("legacy waitForBoard still uses since, mentions_only and status without a waveId", async (t) => {
  const { rt, swarmId, post, session } = barrier(t);
  const since = session.head;
  assert.throws(() => rt.waitForBoard(swarmId), /since/);
  const forMention = rt.waitForBoard(swarmId, { since, timeoutSec: 30 });
  const ordinary = post("alpha", "routine progress");
  assert.equal(await afterEvent(forMention), waiting);
  const mention = post("beta", "@coordinator ready");
  const result = await afterEvent(forMention);
  assert.deepEqual(result.messages.map((p) => p.seq), [mention.seq]);
  assert.equal(result.timedOut, false);
  assert.equal(result.head, mention.seq);
  assert.equal(session.members.coordinator.read_seq, mention.seq);
  assert.ok(result.status);
  assert.ok(!("waveId" in result) && !("barrierMet" in result));
  const all = await rt.waitForBoard(swarmId, { since, mentions_only: false, updateCursor: false });
  assert.deepEqual(all.messages.map((p) => p.seq), [ordinary.seq, mention.seq]);
});

// Verified integration --------------------------------------------------------

function checkout(t, names = ["alpha"]) {
  const f = swarm(t);
  const { rt, cwd, dataDir, swarmId } = f;
  initRepo(cwd);
  const trees = {};
  for (const name of names) {
    const workspace = createWorktree({ dataDir, swarmId, name, baseCwd: cwd });
    rt.board.addMemberRecord(swarmId, { name, workspace, sandbox: "workspace-write" });
    trees[name] = workspace.worktreeRoot;
  }
  const tracked = path.join(trees.alpha, "base.txt");
  const target = path.join(cwd, "base.txt");
  fs.writeFileSync(tracked, "edit one\n");
  const preview = (options) => {
    const result = rt.preflightIntegrate(swarmId, options);
    assert.ok(result.ok && result.previewId, JSON.stringify(result.exceptions));
    assert.equal(result.dryRun, true);
    assert.ok(!("fingerprint" in result) && !("workerFingerprints" in result));
    return result;
  };
  const stale = (previewId, message, opts) => {
    assert.throws(() => rt.integrateWorktrees(swarmId, { previewId, ...opts }), {
      code: "STALE_MERGE_PREVIEW", message,
    });
    assert.equal(read(target), "original\n");
    assert.equal(git(cwd, "status", "--porcelain"), "");
    assert.ok(!f.session.members.alpha.worktreeIntegratedAt);
  };
  return { ...f, trees, tracked, target, preview, stale };
}

test("MCP preflight_integrate supplies a verified apply and the CLI prints structured preview and dry-run JSON", async (t) => {
  const { rt, dataDir, swarmId, trees, cwd, target } = checkout(t);
  fs.writeFileSync(path.join(trees.alpha, "private.txt"), "leave in the worktree\n");
  const call = (args) => executeTool(rt, "codex_swarm_ops", { swarmId, ...args });
  const cli = (args) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(mcpServer), "--data-dir", dataDir, "--cli", "codex_swarm_ops", JSON.stringify({ swarmId, ...args }),
  ], { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 }));

  const options = { workers: "alpha", includeUntracked: false };
  const preflight = { action: "preflight_integrate", ...options };
  const { text, structuredContent: preview } = await call(preflight);
  assert.equal(preview.ok, true, text);
  assert.ok(preview.previewId && text.includes("previewId=" + preview.previewId));
  assert.equal(preview.includeUntracked, false);
  assert.equal(preview.dirtyCount, 1);
  assert.deepEqual(cli(preflight), preview);
  // Preview tokens belong to the issuing runtime. Check separate CLI calls
  // with a non-mutating dry run and redeem the token on the original server.
  const dry = cli({ action: "integrate", ...options, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.targetHead, preview.targetHead);
  assert.deepEqual(dry.trackedFiles, ["base.txt"]);
  assert.deepEqual(dry.untrackedFiles, []);
  const apply = (previewId) => call({ action: "integrate", previewId });
  for (const invalid of [null, "", "unrecognized"]) {
    await assert.rejects(apply(invalid), { code: "STALE_MERGE_PREVIEW" });
  }
  assert.equal(read(target), "original\n");
  const applied = await apply(preview.previewId);
  assert.equal(applied.structuredContent.ok, true, applied.text);
  assert.deepEqual(applied.structuredContent.integrated, ["alpha"]);
  assert.match(applied.text, /integrated=1 \[alpha\]/);
  assert.equal(read(target), "edit one\n");
  assert.equal(fs.existsSync(path.join(cwd, "private.txt")), false);
});

test("combined preflight withholds tokens on overlap, then verified integration applies disjoint tracked and untracked edits", (t) => {
  const { rt, cwd, swarmId, trees, target, session, preview, stale } = checkout(t, ["alpha", "beta"]);
  const shared = path.join(trees.beta, "base.txt");
  fs.writeFileSync(shared, "competing edit\n");
  const conflict = rt.preflightIntegrate(swarmId);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, "overlap");
  assert.equal(conflict.previewId, null);
  assert.equal(conflict.overlapCount, 1);
  assert.equal(conflict.manualReviewCount, 2);
  assert.equal(rt._mergePreviews.size, 0);
  fs.writeFileSync(shared, "original\n");
  fs.writeFileSync(path.join(trees.beta, "new.txt"), "from beta\n");
  const workers = ["alpha", "beta"];
  const result = preview({ workers });
  assert.equal(result.targetHead, git(cwd, "rev-parse", "HEAD"));
  assert.equal(result.workerCount, 2);
  assert.equal(result.dirtyCount, 2);
  assert.equal(result.conflictCount, 0);
  assert.equal(read(target), "original\n");
  assert.ok(!fs.existsSync(path.join(cwd, "new.txt")));
  const { previewId } = result;
  stale(previewId, /selection or order/i, { workers: ["beta", "alpha"] });
  stale(previewId, /strategy/i, { strategy: "merge" });
  stale(previewId, /includeUntracked/, { includeUntracked: false });
  stale("unrecognized", /unknown or expired/i);
  const applied = rt.integrateWorktrees(swarmId, { previewId });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.integrated, workers);
  assert.equal(read(target), "edit one\n");
  assert.equal(read(path.join(cwd, "new.txt")), "from beta\n");
  for (const name of workers) assert.ok(session.members[name].worktreeIntegratedAt);
});

test("preview verification detects same-length tracked or untracked edits and stale worker or target HEAD before writing", (t) => {
  const { trees, cwd, tracked, preview, stale } = checkout(t);
  const extra = path.join(trees.alpha, "item.txt");
  fs.writeFileSync(extra, "value-1");
  const { previewId } = preview();
  fs.writeFileSync(tracked, "edit two\n");
  stale(previewId, /fingerprint changed/i);
  fs.writeFileSync(tracked, "edit one\n");
  fs.writeFileSync(extra, "value-2");
  stale(previewId, /fingerprint changed/i);
  fs.writeFileSync(extra, "value-1");
  git(trees.alpha, "commit", "--allow-empty", "-q", "-m", "worker moved");
  stale(previewId, /fingerprint changed/i);
  git(cwd, "commit", "--allow-empty", "-q", "-m", "target moved");
  stale(previewId, /target HEAD/i);
});

// The final writer check runs after verification and before the first target
// write. Interleave a real edit there without racing a timer against Git.
function duringVerifiedApply(t, rt, change) {
  const check = rt._hasActiveWriterConflict.bind(rt);
  t.mock.method(rt, "_hasActiveWriterConflict", (...args) => {
    const busy = check(...args);
    change();
    return busy;
  }, { times: 1 });
}

test("integrateWorktrees applies the verified patch, binary snapshot and pinned HEADs despite later source edits", (t) => {
  const { rt, swarmId, cwd, trees, tracked, target, preview } = checkout(t);
  git(trees.alpha, "commit", "--allow-empty", "-q", "-m", "distinct worker HEAD");
  const workerHead = git(trees.alpha, "rev-parse", "HEAD");
  const extra = path.join(trees.alpha, "new.bin");
  const verified = Buffer.from([0, 255, 13, 10, 1]);
  const changed = Buffer.from([0, 255, 13, 10, 2]);
  fs.writeFileSync(extra, verified);
  const { previewId, targetHead } = preview();
  assert.notEqual(workerHead, targetHead);
  duringVerifiedApply(t, rt, () => {
    fs.writeFileSync(tracked, "edit two\n");
    fs.writeFileSync(extra, changed);
  });
  const report = rt.integrateWorktrees(swarmId, { previewId });
  assert.equal(report.ok, true);
  assert.equal(report.targetHead, targetHead);
  assert.deepEqual(report.pinnedCommits, { alpha: workerHead });
  assert.equal(read(tracked), "edit two\n");
  assert.deepEqual(fs.readFileSync(extra), changed);
  assert.equal(read(target), "edit one\n");
  assert.deepEqual(fs.readFileSync(path.join(cwd, "new.bin")), verified);
  assert.deepEqual(report.staleAfterApply, ["alpha"]);
  assert.ok(!rt.board.resolveSwarm(swarmId).members.alpha.worktreeIntegratedAt);
});

test("ordinary kill retains worktrees with newer edits during or after verified integration, and cleans unchanged integrated worktrees", async (t) => {
  // Case 1: newer edits arrive during verified apply -> not marked integrated -> ordinary kill retains worktree
  const f1 = checkout(t);
  const extra1 = path.join(f1.trees.alpha, "extra.bin");
  fs.writeFileSync(extra1, Buffer.from([1, 2, 3]));
  const p1 = f1.preview();
  duringVerifiedApply(t, f1.rt, () => {
    fs.writeFileSync(f1.tracked, "newer during apply\n");
    fs.writeFileSync(extra1, Buffer.from([4, 5, 6]));
  });
  const r1 = f1.rt.integrateWorktrees(f1.swarmId, { previewId: p1.previewId });
  assert.equal(r1.ok, true);
  assert.ok(!f1.session.members.alpha.worktreeIntegratedAt);
  const k1 = await f1.rt.killWorkers(f1.swarmId, "coordinator", { name: "alpha" });
  assert.equal(k1.retainedWorktrees.length, 1);
  assert.equal(k1.retainedWorktrees[0].name, "alpha");
  assert.equal(fs.existsSync(f1.trees.alpha), true);
  assert.equal(read(f1.tracked), "newer during apply\n");
  assert.deepEqual(fs.readFileSync(extra1), Buffer.from([4, 5, 6]));

  // Case 2: clean verified apply, then edit occurs AFTER integrate -> fingerprint mismatch -> ordinary kill retains worktree
  const f2 = checkout(t);
  const p2 = f2.preview();
  const r2 = f2.rt.integrateWorktrees(f2.swarmId, { previewId: p2.previewId });
  assert.equal(r2.ok, true);
  assert.ok(f2.session.members.alpha.worktreeIntegratedAt);
  assert.ok(f2.session.members.alpha.worktreeIntegratedFingerprint);
  fs.writeFileSync(f2.tracked, "post-integrate edit\n");
  const k2 = await f2.rt.killWorkers(f2.swarmId, "coordinator", { name: "alpha" });
  assert.equal(k2.retainedWorktrees.length, 1);
  assert.equal(fs.existsSync(f2.trees.alpha), true);
  assert.equal(read(f2.tracked), "post-integrate edit\n");

  // Case 3: clean verified apply with NO subsequent edits -> fingerprint matches -> ordinary kill removes worktree
  const f3 = checkout(t);
  const p3 = f3.preview();
  const r3 = f3.rt.integrateWorktrees(f3.swarmId, { previewId: p3.previewId });
  assert.equal(r3.ok, true);
  assert.ok(f3.session.members.alpha.worktreeIntegratedAt);
  const k3 = await f3.rt.killWorkers(f3.swarmId, "coordinator", { name: "alpha" });
  assert.equal(k3.retainedWorktrees.length, 0);
  assert.equal(fs.existsSync(f3.trees.alpha), false);
});

test("same-PID second SwarmRuntime fences off a live owner without normalizing working members or failing wave barriers", async (t) => {
  const { rt, swarmId, runtime } = swarm(t);
  const { waveId, cursor } = rt.launchWave({
    swarmId, brief: "Live work", defaults: { pure: true },
    workers: [{ name: "alpha", taskId: 1 }],
  });
  rt.board.updateMember(swarmId, "alpha", { state: "working" });
  rt.board.flushAll();

  const peer = runtime();
  assert.equal(peer.board.isOwnedByOtherLiveProcess(swarmId), true);
  assert.equal(peer.board.resolveSwarm(swarmId).members.alpha.state, "working");
  const diskMembers = json(path.join(rt.board.resolveSwarm(swarmId).dir, "members.json"));
  assert.equal(diskMembers.alpha.state, "working");

  const peerWait = peer.waitForBoard(swarmId, { waveId, since: cursor, until: "settled", timeoutSec: 30 });
  assert.equal(await afterEvent(peerWait), waiting);

  // Original live owner finishes the worker cleanly
  rt.board.updateMember(swarmId, "alpha", { state: "waiting" });
  rt.board.recordWaveReceipt(swarmId, { waveId, workerName: "alpha", taskId: 1, status: "done" });
  rt.board.flushAll();
  peer.board.syncSwarmFromDisk(swarmId);
  const settled = await afterEvent(peerWait);
  assert.equal(settled.barrierMet, true);
  assert.equal(settled.reason, "settled");
  assert.equal(settled.digest.passed, 1);
  assert.equal(settled.digest.failed, 0);
});

test("integrateWorktrees rejects worker or target HEAD moves between verification and apply", (t) => {
  const { rt, cwd, trees, preview, stale } = checkout(t);
  for (const [repo, reason] of [[trees.alpha, /worker .*HEAD moved/i], [cwd, /target HEAD moved/i]]) {
    const { previewId } = preview();
    duringVerifiedApply(t, rt, () => git(repo, "commit", "--allow-empty", "-q", "-m", "concurrent HEAD change"));
    stale(previewId, reason);
  }
});

test("integrateWorktrees rolls back a verified patch if a concurrent writer creates the untracked destination", (t) => {
  const { rt, swarmId, session, cwd, trees, target, preview } = checkout(t);
  const destination = path.join(cwd, "new.txt");
  fs.writeFileSync(path.join(trees.alpha, "new.txt"), "worker\n");
  const { previewId } = preview();
  duringVerifiedApply(t, rt, () => fs.writeFileSync(destination, "concurrent\n"));
  assert.throws(() => rt.integrateWorktrees(swarmId, { previewId }), {
    code: "STALE_MERGE_PREVIEW", rolledBack: true,
  });
  assert.equal(read(target), "original\n");
  assert.equal(read(destination), "concurrent\n");
  assert.ok(!session.members.alpha.worktreeIntegratedAt);
});

test("a busy worktree author or a new target writer from a different swarm invalidates a verified apply", async (t) => {
  const { rt, cwd, swarmId, preview, stale } = checkout(t);
  const { previewId } = preview();
  rt.board.updateMember(swarmId, "alpha", { state: "working" });
  stale(previewId, /working or queued/);
  const busy = rt.preflightIntegrate(swarmId);
  assert.equal(busy.previewId, null);
  assert.equal(busy.ok, false);
  assert.match(busy.exceptions[0].reason, /active|writing/);
  rt.board.updateMember(swarmId, "alpha", { state: "waiting" });
  const other = rt.setTitle({ title: "Another swarm", cwd, newSwarm: true });
  rt.board.addMemberRecord(other.swarmId, {
    name: "writer", state: "working", sandbox: "workspace-write", workspace: { mode: "inherit", actualCwd: cwd },
  });
  assert.throws(() => rt.integrateWorktrees(other.swarmId, { previewId }), { code: "STALE_MERGE_PREVIEW" });
  stale(previewId, /target checkout has a live writer/i);
  await assert.rejects(rt.runIntegrateAsync(swarmId, { previewId }), { code: "STALE_MERGE_PREVIEW" });
});

test("preview cache is bounded at 50 and evicts the oldest token on successful preflight", (t) => {
  const { rt, preview, tracked, stale } = checkout(t);
  const first = preview();
  // Fill unused slots directly to avoid fifty additional Windows Git inspections.
  for (let i = 1; i < 50; i++) rt._mergePreviews.set("older-" + i, {});
  fs.writeFileSync(tracked, "different input\n");
  const next = preview();
  assert.notEqual(next.previewId, first.previewId);
  assert.equal(rt._mergePreviews.size, 50);
  assert.ok(rt._mergePreviews.has(next.previewId));
  assert.ok(rt._mergePreviews.has("older-1"));
  stale(first.previewId, /unknown or expired/i);
});

// Federation and active selection -------------------------------------------

function outbox(t, bodies) {
  const f = swarm(t);
  const { rt, session, swarmId } = f;
  const queued = bodies.map((text, i) => {
    const result = rt.crossSwarm.enqueueOutbound(session.dir, {
      codexSeq: i + 1, fromAgent: "worker", text: "@agy:review " + text,
    });
    assert.equal(result.queued, true);
    return result.entries[0];
  });
  const batch = (opts) => rt.batchPullNativeOutbox(swarmId, opts);
  const ack = (ids) => rt.ackNativeOutboxSparse(swarmId, { ids });
  return { ...f, queued, batch, ack };
}

test("MCP batch_pull_outbox renders only complete relays and sparse ack_native_outbox preserves the gap", async (t) => {
  const { rt, swarmId, queued } = outbox(t, ["first", "omitted".repeat(80), "last"]);
  const call = (action, options) => executeTool(rt, "codex_swarm_ops", { action, swarmId, ...options });
  const { text, structuredContent: page } = await call("batch_pull_outbox", { maxPostChars: 128 });
  assert.deepEqual(page.confirmAckIds, [1, 3]);
  assert.deepEqual(page.refetchIds, [2]);
  assert.equal(page.nextAfterId, 1);
  assert.match(text, /nextAfterId=1 confirmAckIds=\[1,3\] refetchIds=\[2\]/);
  for (const i of [0, 2]) assert.ok(text.includes("#" + queued[i].id + " " + queued[i].relayText));
  assert.doesNotMatch(text, /omitted|#2 /);
  await assert.rejects(call("ack_native_outbox", { ids: [1, 0] }), { code: "INVALID_ACK_ID" });
  const ack = await call("ack_native_outbox", { ids: page.confirmAckIds });
  assert.deepEqual(ack.structuredContent.ackedIds, [1, 3]);
  assert.equal(ack.structuredContent.pendingOutboxCount, 1);
  assert.match(ack.text, /ids=\[1,3\].*pending=1/);
  const retry = await call("batch_pull_outbox", { afterId: page.nextAfterId });
  assert.deepEqual(retry.structuredContent.confirmAckIds, [2]);
  assert.equal(retry.structuredContent.entries[0].relayText, queued[1].relayText);
  const complete = await call("ack_native_outbox", { ids: [2] });
  assert.equal(complete.structuredContent.pendingOutboxCount, 0);
});

test("sparse ACK of #4 at head #3 writes nothing and cannot hide the next relay", (t) => {
  const { rt, swarmId, session, ack, batch } = outbox(t, ["first", "second", "third"]);
  const log = path.join(session.dir, "native-outbox.jsonl");
  const before = read(log);
  assert.deepEqual(batch().confirmAckIds, [1, 2, 3]);
  for (const ids of [[4], [1, 4]]) {
    assert.throws(() => ack(ids), { code: "INVALID_ACK_ID" });
    assert.equal(read(log), before);
  }
  const { entries } = rt.crossSwarm.enqueueOutbound(session.dir, {
    codexSeq: 4, fromAgent: "worker", text: "@agy:review fourth",
  });
  assert.equal(entries[0].id, 4);
  assert.deepEqual(batch().confirmAckIds, [1, 2, 3, 4]);
  const pending = rt.pullNativeOutbox(swarmId, { afterId: 3 });
  assert.deepEqual(pending.entries.map((e) => [e.id, e.acked]), [[4, false]]);
});

test("batch pulls leave stubs pending and sparse acknowledgments survive reload without replaying later relays", (t) => {
  const { rt, runtime, swarmId, session, queued, batch, ack } = outbox(t, ["short", "长".repeat(4096), "after gap"]);
  const log = path.join(session.dir, "native-outbox.jsonl");
  const before = read(log);
  const page = batch({ maxPostChars: 128 });
  assert.deepEqual(page.confirmAckIds, [1, 3]);
  assert.deepEqual(page.refetchIds, [2]);
  assert.equal(page.nextAfterId, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.totalPending, 3);
  assert.equal(page.truncatedCount, 1);
  assert.equal(page.renderedBytes, bytes(page.entries));
  assert.deepEqual(page.entries[1], { id: 2, truncated: true, refetchId: 2, totalBytes: Buffer.byteLength(queued[1].relayText) });
  assert.deepEqual(page.entries.filter((e) => !e.truncated).map((e) => e.relayText), [queued[0].relayText, queued[2].relayText]);
  assert.match(page.digest, /pending=3.*hasMore=true/);
  assert.doesNotMatch(page.digest, /after gap|长/);
  assert.deepEqual(batch({ maxPostChars: 128 }), page);
  assert.equal(read(log), before);
  const confirmed = ack(page.confirmAckIds);
  assert.deepEqual(confirmed.ackedIds, [1, 3]);
  assert.equal(confirmed.ackedOutboxUpToId, 0);
  assert.equal(confirmed.pendingOutboxCount, 1);
  assert.match(confirmed.digest, /pending=1/);
  const fresh = runtime();
  const remaining = fresh.batchPullNativeOutbox(swarmId, { afterId: page.nextAfterId, maxPostChars: 128 });
  assert.deepEqual(remaining.refetchIds, [2]);
  assert.deepEqual(remaining.confirmAckIds, []);
  assert.equal(remaining.nextAfterId, 1);
  assert.throws(() => ack(remaining.confirmAckIds), { code: "INVALID_ACK_ID" });
  const full = fresh.pullNativeOutbox(swarmId, { ids: remaining.refetchIds, full: true });
  assert.equal(full.entries.length, 1);
  assert.equal(full.entries[0].relayText, queued[1].relayText);
  assert.equal(full.entries[0].acked, false);
  const done = fresh.ackNativeOutboxSparse(swarmId, { ids: [2] });
  assert.equal(done.pendingOutboxCount, 0);
  assert.deepEqual(rt.batchPullNativeOutbox(swarmId).entries, []);
  assert.equal(batch().hasMore, false);
});

test("batch JSON budgets count UTF-8 and escapes, defer intact rows and never confirm byte-truncated stubs", (t) => {
  const { batch, ack } = outbox(t, ['🧪"\\\n'.repeat(70), "tiny"]);
  const full = batch();
  const limit = bytes([full.entries[0]]);
  const first = batch({ maxTotalBytes: limit });
  assert.equal(first.renderedBytes, limit);
  assert.deepEqual(first.entries, [full.entries[0]]);
  assert.deepEqual(first.confirmAckIds, [1]);
  assert.deepEqual(first.refetchIds, []);
  assert.equal(first.hasMore, true);
  assert.equal(first.droppedCount, 1);
  assert.deepEqual(batch({ afterId: first.nextAfterId }).confirmAckIds, [2]);
  const capped = batch({ maxTotalBytes: limit - 1 });
  assert.ok(capped.renderedBytes <= limit - 1);
  assert.equal(capped.renderedBytes, bytes(capped.entries));
  assert.deepEqual(capped.refetchIds, [1]);
  assert.deepEqual(capped.confirmAckIds, [2]);
  assert.equal(capped.nextAfterId, 0);
  assert.throws(() => batch({ maxTotalBytes: 2 }), RangeError);
  assert.throws(() => ack([1, 0]), { code: "INVALID_ACK_ID" });
  assert.equal(batch().totalPending, 2);
  assert.deepEqual(ack([2, 2]).ackedIds, [2]);
  assert.deepEqual(batch().confirmAckIds, [1]);
});

test("setActiveSwarm and switchSwarm update the global selection and both legacy keys while keeping chat bindings", (t) => {
  const { rt, cwd, swarmId, board } = swarm(t);
  const { swarmId: other } = rt.setTitle({ title: "Other", cwd, contextId: "chat-b", newSwarm: true });
  const store = rt.board;
  const rev = store.getStateRev();
  const selected = store.setActiveSwarm(swarmId);
  assert.equal(selected.active, true);
  assert.equal(selected.swarmId, swarmId);
  assert.ok(store.getStateRev() > rev);
  assert.equal(store.getActiveSwarmId(), swarmId);
  assert.equal(store.getActiveSwarmId("chat-b"), other);
  assert.equal(board().getActiveSwarmId(), swarmId);
  const switched = rt.switchSwarm(other);
  assert.equal(switched.swarmId, other);
  assert.equal(switched.active, true);
  assert.deepEqual(store.listSwarms().filter((s) => s.active).map((s) => s.swarmId), [other]);
  const global = json(store.globalFile);
  const legacy = json(store.activeFile);
  assert.equal(global.activeSwarmId, other);
  assert.equal(legacy.swarmId, other);
  assert.equal(legacy.latestSwarmId, other);
  assert.equal(legacy.updatedAt, global.updatedAt);
  assert.throws(() => rt.switchSwarm("missing"), { code: "SWARM_NOT_FOUND" });
  assert.deepEqual(json(store.globalFile), global);
  assert.deepEqual(json(store.activeFile), legacy);
  assert.equal(board().getActiveSwarmId(), other);
  fs.writeFileSync(store.activeFile, JSON.stringify({ latestSwarmId: swarmId, updatedAt: "9999-01-01T00:00:00.000Z" }));
  assert.equal(board().getActiveSwarmId(), swarmId);
  fs.unlinkSync(store.globalFile);
  fs.writeFileSync(store.activeFile, JSON.stringify({ swarmId: other }));
  assert.equal(board().getActiveSwarmId(), other);
});

// MCP discovery and dashboard state ------------------------------------------

test("MCP advertises the new coordinator actions, barrier inputs and app-only storage controls", () => {
  const tool = (name) => TOOLS.find((entry) => entry.name === name);
  const props = (name) => tool(name).inputSchema.properties;
  const actions = (name, expected) => {
    for (const action of expected) assert.ok(props(name).action.enum.includes(action), name + " " + action);
  };
  actions("codex_swarm", ["storage", "set_storage", "switch"]);
  actions("codex_swarm_ops", ["launch_wave", "preflight_integrate", "integrate", "batch_pull_outbox", "ack_native_outbox"]);
  const swarm = props("codex_swarm");
  for (const key of ["drive", "dataDir", "worktreesDir"]) assert.equal(swarm[key].type, "string");
  assert.equal(swarm.allowSystemDrive.type, "boolean");
  const ops = props("codex_swarm_ops");
  for (const key of ["requestId", "briefRef", "previewId"]) assert.equal(ops[key].type, "string");
  assert.equal(ops.ids.items.type, "integer");
  const wait = props("codex_swarm_wait");
  assert.equal(wait.waveId.type, "string");
  assert.deepEqual(wait.until.enum, ["settled", "quorum", "decision"]);
  assert.equal(wait.quorumCount.minimum, 1);
  assert.equal(wait.requiredRoles.items.type, "string");
  for (const name of ["app_get_storage_config", "app_set_storage_config", "app_get_state"]) {
    assert.deepEqual(tool(name)._meta.ui.visibility, ["app"]);
  }
  for (const key of ["limit", "swarmLimit"]) {
    const field = props("app_get_state")[key];
    assert.equal(field.type, "integer");
    assert.ok((field.maximum ?? Infinity) >= 300);
  }
});

function isolateDashboard(t, rt) {
  // Keep provider discovery and removable media out of local dashboard polls.
  for (const [method, value] of Object.entries({
    getProviders: [], getHarnesses: {}, getCachedModels: [], getModelsByHarness: {},
  })) t.mock.method(rt, method, () => value);
  const { existsSync } = fs;
  const stats = { bsize: GB, blocks: 500, bavail: 125 };
  t.mock.method(fs, "existsSync", (p) => /^[A-Z]:\\$/i.test(p) ? p === path.parse(rt.dataDir).root : existsSync(p));
  t.mock.method(fs, "statfsSync", () => stats);
  return stats;
}

test("MCP storage changes invalidate dashboard revisions independently of board activity", async (t) => {
  const { root, runtime, configPath, dataDir } = fixture(t);
  const rt = runtime({ cliDataDir: null });
  const stats = isolateDashboard(t, rt);
  const poll = async (ifNoneMatchRev) => (await executeTool(rt, "app_get_state", { ifNoneMatchRev })).structuredContent;
  const initial = buildDashboardState(rt);
  assert.equal(initial.capabilities.storage, true);
  assert.equal(initial.storage.effective.source, "default");
  const before = await executeTool(rt, "codex_swarm", { action: "storage" });
  assert.deepEqual(before.structuredContent, initial.storage);
  assert.ok(before.text.includes("dataDir=" + dataDir));
  stats.bavail += 0.25;
  assert.equal((await poll(initial.stateRev)).unchanged, true);
  stats.bavail += 1;
  const refreshed = await poll(initial.stateRev);
  assert.notEqual(refreshed.stateRev, initial.stateRev);
  assert.equal(refreshed.storage.drives[0].freeGB, 126.25);

  const next = path.join(root, "new data");
  const worktreesDir = path.join(root, "new trees");
  const save = await executeTool(rt, "codex_swarm", {
    action: "set_storage", dataDir: next, worktreesDir, allowSystemDrive: true,
  });
  assert.match(save.text, /Restart required/);
  assert.equal(save.structuredContent.activeDataDir, dataDir);
  assert.equal(save.structuredContent.nextDataDir, next);
  assert.equal(save.structuredContent.config.allowSystemDrive, true);
  assert.deepEqual(json(configPath), save.structuredContent.config);
  const updated = await poll(refreshed.stateRev);
  assert.notEqual(updated.stateRev, refreshed.stateRev);
  assert.ok(!updated.stateRev.includes(root));
  assert.equal(updated.storage.restartRequired, true);
  assert.equal(updated.storage.effective.source, "storage-config");
  assert.equal(updated.storage.worktreesDir, worktreesDir);
  assert.equal(updated.storage.activeDataDir, dataDir);
  assert.equal(updated.storage.nextDataDir, next);
  assert.deepEqual((await executeTool(rt, "app_get_storage_config")).structuredContent, updated.storage);
  assert.deepEqual((await executeTool(rt, "codex_swarm", { action: "storage" })).structuredContent, updated.storage);
  assert.equal((await poll(updated.stateRev)).unchanged, true);
});

test("MCP switch changes the active swarm without rebinding a chat and rejects missing targets", async (t) => {
  const { rt, swarmId, cwd } = swarm(t);
  isolateDashboard(t, rt);
  const contextId = "pinned";
  const other = rt.setTitle({ title: "Other", cwd, contextId, newSwarm: true });
  const select = (id) => executeTool(rt, "codex_swarm", { action: "switch", swarmId: id });
  assert.equal(rt.board.getActiveSwarmId(), other.swarmId);
  const { text, structuredContent: selected } = await select(swarmId);
  assert.equal(selected.active, true);
  assert.equal(selected.swarmId, swarmId);
  assert.ok(text.includes(`Active swarm "QA" (${swarmId})`));
  await assert.rejects(select(), /swarmId is required/);
  await assert.rejects(select("missing"), { code: "SWARM_NOT_FOUND" });
  const { structuredContent: state } = await executeTool(rt, "app_get_state", { contextId });
  assert.equal(state.activeSwarmId, swarmId);
  assert.equal(state.selectedSwarmId, other.swarmId);
});

test("app_get_state accepts limit and swarmLimit above 200 and refreshes truncated lists", async (t) => {
  const { rt, swarmId } = swarm(t);
  isolateDashboard(t, rt);
  const [active] = rt.board.listSwarms();
  // Exercise pagination without writing hundreds of Windows board directories.
  const rows = Array.from({ length: 325 }, (_, i) => i ? { ...active, swarmId: "other-" + i, active: false } : active);
  t.mock.method(rt.board, "listSwarms", () => rows);
  const get = async (opts) => (await executeTool(rt, "app_get_state", { swarmId, ...opts })).structuredContent;
  const first = await get();
  assert.equal(first.swarms.length, 60);
  assert.equal(first.totalSwarms, rows.length);
  assert.equal(first.swarmsTruncated, true);
  const larger = await get({ limit: 275, swarmLimit: 200, ifNoneMatchRev: first.stateRev });
  assert.equal(larger.swarms.length, 275);
  assert.equal(larger.swarmsTruncated, true);
  const expanded = await get({ swarmLimit: 300, ifNoneMatchRev: larger.stateRev });
  assert.equal(expanded.swarms.length, 300);
  assert.equal((await get({ limit: 300, ifNoneMatchRev: expanded.stateRev })).unchanged, true);
  const all = await get({ limit: 300, showAllSwarms: true, ifNoneMatchRev: expanded.stateRev });
  assert.equal(all.swarmsTruncated, false);
  assert.deepEqual(all.swarms, rows);
});

// Dashboard ------------------------------------------------------------------

// Run the source's render path and delegated handlers with small DOM slots.
// Only the host SDK and its boot handshake are replaced. Clicks use attributes
// from the actual buttons so missing controls and broken bindings fail together.
const appSource = new URL("../ui/src/app.js", import.meta.url);
const dashboardScript = new vm.Script(read(appSource)
  .replace(/^import .*? from "@modelcontextprotocol\/ext-apps";\r?$/m, "")
  .replace(/^void boot\(\);\r?$/m, "") + `
    app = { callServerTool };
    Object.assign(state, { connected: true, autoRefresh: false });
    ({ state, ingestState, render, refreshState, actionSwarmId, APP_VERSION });
  `, { filename: fileURLToPath(appSource) });

function dashboard(payload, tools = {}) {
  const events = {}, calls = [], errors = [];
  const slots = Object.fromEntries(["topbar-slot", "tabs-slot", "main-slot", "swarm-menu-list"].map((id) =>
    [id, { innerHTML: "", querySelector: () => null }]));
  slots["app-shell"] = { addEventListener: (type, handler) => { events[type] = handler; } };
  const document = {
    hidden: true, getElementById: (id) => slots[id] || null,
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
  };
  const callServerTool = async ({ name, arguments: raw }) => {
    const args = structuredClone(raw);
    calls.push([name, args]);
    try {
      if (!Object.hasOwn(tools, name)) throw new Error("Unexpected dashboard call to " + name);
      return { structuredContent: structuredClone(await tools[name](args)) };
    } catch (err) {
      errors.push(err);
      throw err;
    }
  };
  const api = dashboardScript.runInNewContext({ document, callServerTool, TextEncoder, clearTimeout, clearInterval }, { timeout: 5000 });
  const top = () => slots["topbar-slot"].innerHTML;
  const main = () => slots["main-slot"].innerHTML;
  const ingest = (data) => { api.ingestState(structuredClone(data)); api.render(); };
  const click = (attr) => {
    const html = [top(), slots["tabs-slot"].innerHTML, main(), slots["swarm-menu-list"].innerHTML].join("");
    const button = html.match(/<button\b[^>]*>/g)?.find((tag) => tag.includes(attr));
    assert.ok(button, "missing button " + attr);
    assert.doesNotMatch(button, /\sdisabled\b/);
    const attrs = Object.fromEntries([...button.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    const dataset = {};
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith("data-")) dataset[key.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
    }
    const element = { id: attrs.id, dataset, getAttribute: (key) => attrs[key] };
    events.click({ target: { closest: () => element } });
  };
  const search = (value) => {
    events.input({ target: { id: "swarm-search-input", value, removeAttribute() {} } });
    return slots["swarm-menu-list"].innerHTML;
  };
  const change = (id, value) => {
    assert.ok(main().includes(`id="${id}"`), "missing control " + id);
    events.change({ target: { id, value, checked: value === true } });
  };
  const view = (topView, activeTab = "overview") => {
    Object.assign(api.state, { topView, activeTab });
    api.render();
    return main();
  };
  ingest(payload);
  return { ...api, top, main, ingest, view, click, change, search, calls, errors };
}

function snapshot(id = "run", overrides = {}) {
  const swarms = [
    { swarmId: "run", title: "Build & Ship", cwd: "D:\\work\\engine", head: 15, liveCount: 3, workingCount: 2 },
    { swarmId: "idle", title: "Review queues", cwd: "F:\\users\\reports", head: 34, liveCount: 1, workingCount: 0 },
    { swarmId: "old", title: "Archived", cwd: "D:\\history", head: 98, liveCount: 0, doneAt: "2026-01-01T00:00:00Z" },
  ];
  const meta = swarms.find((s) => s.swarmId === id);
  return {
    serverVersion: "0.8.4", generatedAt: "2026-01-01T00:00:00Z", slots: { active: 0, max: 8 },
    capabilities: { telemetry: true, showAllSwarms: true }, swarms, totalSwarms: swarms.length,
    currentSwarm: meta ? { meta, members: [], board: [] } : null, ...overrides,
  };
}

test("the shipped dashboard is a self-contained v0.8.4 build with zero forms and all switcher, worker and storage controls", () => {
  const html = read(new URL("../ui/dist/dashboard.html", import.meta.url));
  assert.equal((html.match(/<form\b/gi) || []).length, 0);
  assert.doesNotMatch(html, /<!--__APP_SCRIPT__-->|<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:/i);
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new vm.Script(script, { filename: "dashboard.html" }));
  assert.equal(dashboard(snapshot()).APP_VERSION, "0.8.4");
  for (const marker of [
    '"0.8.4"', "swarm-search-input", "btn-swarm-prev", "btn-swarm-next", "data-swarm-chip",
    "Load all swarms", "swarmLimit", "Show killed", "btn-toggle-killed", "worker-sort",
    "Errors First", "Recent Activity", "Name A-Z", "app_get_storage_config", "app_set_storage_config",
    "allowSystemDrive", "storage-worktrees-only",
  ]) assert.ok(script.includes(marker), "missing from built script: " + marker);
});

test("searchable swarm picker, Prev/Next and active chips stay visible on Swarm, Fleet, Rules and Telemetry", () => {
  const ui = dashboard(snapshot());
  for (const view of ["swarm", "fleet", "rules", "telemetry"]) {
    ui.view(view);
    const html = ui.top();
    assert.ok(html.includes(`data-top-view="${view}"`));
    assert.match(html, /data-dd-toggle="swarm"[^>]*aria-label="Select swarm"/);
    assert.match(html, /id="btn-swarm-prev"[^>]*data-select-swarm="old"/);
    assert.match(html, /id="btn-swarm-next"[^>]*data-select-swarm="idle"/);
    assert.match(html, /aria-label="Active swarms"/);
    assert.match(html, /data-swarm-chip="run" aria-current="true"/);
    assert.match(html, /data-swarm-chip="idle"/);
    assert.doesNotMatch(html, /data-swarm-chip="old"/);
    assert.match(html, /Build &amp; Ship/);
    ui.click('data-dd-toggle="swarm"');
    assert.match(ui.top(), /id="swarm-search-input"[^>]*type="search"/);
    assert.match(ui.top(), /role="listbox"[\s\S]*Running \(1\)[\s\S]*Idle \(1\)[\s\S]*Done \(1\)/);
    for (const [query, expected] of [[" ReVieW ", "idle"], ["OLD", "old"], ["REPORTS", "idle"], ["#98", "old"]]) {
      const matches = [...ui.search(query).matchAll(/data-dd-val="([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(matches, [expected], view + " query " + query);
    }
    assert.match(ui.search("not-present"), /No matching swarms/);
    ui.click('data-dd-toggle="swarm"');
  }
  ui.click('data-swarm-filter="all"');
  assert.match(ui.top(), /data-swarm-chip="old"/);
  ui.click('data-swarm-filter="active"');
  assert.doesNotMatch(ui.top(), /data-swarm-chip="old"/);
  const only = snapshot();
  only.swarms = only.swarms.slice(0, 1);
  ui.ingest(only);
  assert.match(ui.top(), /id="btn-swarm-prev"[^>]* disabled/);
  assert.match(ui.top(), /id="btn-swarm-next"[^>]* disabled/);
  assert.match(ui.top(), /data-dd-toggle="swarm"/);
});

test("Prev/Next wrap, chips and menu picks pin the requested swarm and a stale response cannot replace a newer pin", async () => {
  let resolveOld;
  const pending = new Promise((resolve) => { resolveOld = resolve; });
  const ui = dashboard(snapshot(), {
    app_get_state: ({ swarmId }) => swarmId === "old" ? pending : snapshot(swarmId),
  });
  ui.view("rules");
  ui.click('id="btn-swarm-prev"');
  assert.equal(ui.actionSwarmId(), null);
  assert.match(ui.main(), /Switching swarm/);
  assert.match(ui.top(), /id="btn-swarm-next"[^>]*data-select-swarm="run"/);
  ui.click('id="btn-swarm-next"');
  await nextTurn();
  assert.equal(ui.actionSwarmId(), "run");
  resolveOld(snapshot("old"));
  await nextTurn();
  assert.equal(ui.state.pinnedSwarmId, "run");
  ui.click('data-swarm-chip="idle"');
  await nextTurn();
  assert.equal(ui.state.topView, "swarm");
  assert.equal(ui.actionSwarmId(), "idle");
  ui.click('data-dd-toggle="swarm"');
  ui.click('data-dd-val="run"');
  await nextTurn();
  assert.equal(ui.state.selectionMode, "pinned");
  assert.equal(ui.actionSwarmId(), "run");
  assert.deepEqual(ui.calls.map(([name, args]) => [name, args.swarmId]), [
    ["app_get_state", "old"], ["app_get_state", "run"], ["app_get_state", "idle"], ["app_get_state", "run"],
  ]);
  assert.deepEqual(ui.errors, []);
});

test("Load all swarms requests expanded app_get_state, accepts limit and swarmLimit, and keeps the larger list on refresh", async (t) => {
  const { rt, cwd } = swarm(t);
  for (const title of ["Second", "Third", "Fourth"]) rt.setTitle({ title, cwd, newSwarm: true });
  isolateDashboard(t, rt);
  const getState = async (args) => (await executeTool(rt, "app_get_state", args)).structuredContent;
  const { swarmId } = rt.board.listSwarms()[0];
  const initial = await getState({ swarmId, limit: 1 });
  assert.equal(initial.swarms.length, 1);
  assert.equal(initial.swarmsTruncated, true);
  assert.equal(initial.totalSwarms, 4);
  assert.equal((await getState({ swarmId, swarmLimit: 2 })).swarms.length, 2);
  const ui = dashboard(initial, { app_get_state: getState });
  assert.match(ui.top(), /Load all swarms/);
  ui.click('id="btn-load-all-swarms"');
  await nextTurn();
  assert.deepEqual(ui.calls[0], ["app_get_state", { limit: 100, showAllSwarms: true }]);
  assert.deepEqual(ui.errors, []);
  assert.equal(ui.state.data.swarms.length, 4);
  assert.equal(ui.state.swarmFilter, "all");
  assert.doesNotMatch(ui.top(), /Load all swarms/);
  assert.equal((ui.top().match(/data-swarm-chip=/g) || []).length, 4);
  await ui.refreshState({ forceFull: true });
  assert.deepEqual(ui.calls[1], ui.calls[0]);
});

test("older servers get the capped swarmLimit in addition to limit when expanding a long list", async () => {
  for (const serverVersion of ["0.8.2", "0.8.3"]) {
    const data = snapshot("run", { serverVersion, capabilities: {}, swarmsTruncated: true, totalSwarms: 240 });
    data.swarms = data.swarms.slice(0, 1);
    const ui = dashboard(data, { app_get_state: () => snapshot("run", { serverVersion, capabilities: {} }) });
    ui.click('id="btn-load-all-swarms"');
    await nextTurn();
    assert.deepEqual(ui.calls, [["app_get_state", { limit: 240, swarmLimit: 200 }]]);
    assert.equal(ui.state.showAllSwarms, true);
  }
});

test("Global Fleet toggles the separate killed history from buildDashboardState across swarms", (t) => {
  const { rt, swarmId, cwd } = swarm(t);
  const other = rt.setTitle({ title: "Other", cwd, newSwarm: true }).swarmId;
  rt.board.addMemberRecord(swarmId, { name: "live", state: "working" });
  rt.board.addMemberRecord(swarmId, { name: "former", killed: true, lastError: { message: "old issue" } });
  rt.board.addMemberRecord(other, { name: "retired", state: "killed" });
  isolateDashboard(t, rt);
  const data = buildDashboardState(rt, { swarmId });
  assert.deepEqual(data.fleet.map((m) => [m.swarmId, m.name]), [[swarmId, "live"]]);
  assert.equal(data.fleetKilledCount, 2);
  assert.deepEqual(data.fleetKilled.map((m) => [m.swarmId, m.name]).sort(), [
    [swarmId, "former"], [other, "retired"],
  ].sort());
  assert.deepEqual(data.recentAlerts, []);

  const ui = dashboard(data);
  const names = () => [...ui.main().matchAll(/data-jump-worker="([^"]+)"/g)].map((m) => m[1]).sort();
  ui.view("fleet");
  assert.deepEqual(names(), ["live"]);
  assert.match(ui.main(), /Show killed \(2\)/);
  assert.doesNotMatch(ui.main(), /old issue/);
  ui.click('id="btn-toggle-killed"');
  assert.match(ui.main(), /Hide killed \(2\)/);
  assert.match(ui.main(), /\(1 live\)/);
  assert.deepEqual(names(), ["former", "live", "retired"]);
  assert.ok(ui.main().includes('data-jump-swarm="' + other + '" data-jump-worker="retired"'));
  assert.match(ui.main(), /old issue/);
  ui.click('id="btn-toggle-killed"');
  assert.deepEqual(names(), ["live"]);
  assert.match(ui.main(), /Show killed \(2\)/);
  assert.doesNotMatch(ui.main(), /old issue/);

  // Capped history: 100 entries in fleetKilled out of 101 total -> toggle displays "100 of 101"
  const capped = {
    ...data,
    fleetKilledCount: 101,
    fleetKilled: Array.from({ length: 100 }, (_, i) => ({
      swarmId, swarmTitle: "QA", name: `k-${i}`, state: "killed", killed: true,
    })),
  };
  const cappedUi = dashboard(capped);
  cappedUi.view("fleet");
  assert.match(cappedUi.main(), /Show killed \(100 of 101\)/);
  cappedUi.click('id="btn-toggle-killed"');
  assert.match(cappedUi.main(), /Hide killed \(100 of 101\)/);
});

function workerSnapshot() {
  const data = snapshot();
  const workers = [
    { name: "retired", state: "waiting", killed: true, lastError: { message: "retired error" } },
    { name: "delta", state: "waiting", lastError: { message: "oops" }, lastProgressAt: "2025-01-01T00:00:00Z" },
    { name: "alpha", state: "waiting", last_post_time: "2024-01-01T00:00:00Z" },
    { name: "ghost", state: "killed" },
    { name: "bravo", state: "stopped", updatedAt: "2026-01-01T00:00:00Z" },
    { name: "charlie", state: "working", lastPostTime: 1672531200, lastActivity: "running tests" },
  ];
  data.currentSwarm.members = [{ name: "coordinator", role: "coordinator" }, ...workers];
  data.fleet = workers.map((w) => ({ ...w, swarmId: "run" }));
  data.recentAlerts = [{ name: "retired", swarmId: "run", message: "retired alert" }];
  return data;
}

const orders = {
  status: ["charlie", "alpha", "delta", "bravo"],
  errors: ["delta", "charlie", "alpha", "bravo"],
  recent: ["bravo", "delta", "alpha", "charlie"],
  name: ["alpha", "bravo", "charlie", "delta"],
};

for (const [title, topView, tab] of [
  ["Workers", "swarm", "agents"], ["Overview", "swarm", "overview"], ["Fleet", "fleet"],
]) {
  test(`${title} hides both killed representations by default, expands and collapses history and renders all four sort orders`, () => {
    const ui = dashboard(workerSnapshot());
    const list = () => ui.main().split('id="worker-list"')[1].split('id="btn-toggle-killed"')[0];
    const names = () => [...list().matchAll(/data-(?:inspect|jump-worker)="([^"]+)"/g)].map((m) => m[1]);
    ui.view(topView, tab);
    assert.deepEqual(names(), orders.status);
    assert.match(ui.main(), /id="btn-toggle-killed"[^>]*aria-expanded="false"[^>]*>[\s\S]*?Show killed \(2\)/);
    assert.match(ui.main(), /\(4 live\)/);
    assert.doesNotMatch(ui.main(), /data-(?:inspect|jump-worker)="(?:retired|ghost)"|retired (?:alert|error)/);
    const select = ui.main().match(/<select[^>]*id="worker-sort"[^>]*>(.*?)<\/select>/s)?.[1];
    assert.ok(select);
    assert.deepEqual([...select.matchAll(/value="(\w+)"/g)].map((m) => m[1]), Object.keys(orders));
    for (const [mode, order] of Object.entries(orders)) {
      ui.change("worker-sort", mode);
      assert.deepEqual(names(), order, title + " " + mode);
      assert.ok(ui.main().includes(`<option value="${mode}" selected>`));
    }
    ui.click('id="btn-toggle-killed"');
    assert.match(ui.main(), /aria-expanded="true"[^>]*>[\s\S]*?Hide killed \(2\)/);
    assert.deepEqual(names(), ["alpha", "bravo", "charlie", "delta", "ghost", "retired"]);
    if (topView === "fleet") assert.match(ui.main(), /retired alert/);
    ui.click('id="btn-toggle-killed"');
    assert.deepEqual(names(), orders.name);
    assert.doesNotMatch(ui.main(), /retired alert/);
  });
}

test("killing the inspected worker selects the first sorted live worker and discards late detail, drafts and confirmations", async () => {
  let reply;
  const delayed = new Promise((resolve) => { reply = resolve; });
  const data = workerSnapshot();
  const ui = dashboard(data, { app_read_worker: () => delayed });
  ui.view("swarm", "agents");
  ui.click('data-inspect="alpha"');
  assert.equal(ui.state.inspector.worker, "alpha");
  assert.equal(ui.state.inspector.loading, true);
  ui.state.accessDraft = { name: "alpha" };
  ui.state.confirmKill = ui.state.confirmReset = { name: "alpha", swarmId: "run" };
  ui.change("worker-sort", "errors");
  data.currentSwarm.members.find((m) => m.name === "alpha").killed = true;
  ui.ingest(data);
  assert.equal(ui.state.inspector.worker, "delta");
  assert.equal(ui.state.confirmKill, null);
  assert.equal(ui.state.confirmReset, null);
  assert.equal(ui.state.accessDraft, null);
  reply({ member: { name: "alpha" }, swarmId: "run", liveText: "stale transcript" });
  await nextTurn();
  assert.equal(ui.state.inspector.detail, null);
  assert.doesNotMatch(ui.main(), /stale transcript|data-inspect="alpha"/);
  assert.match(ui.main(), /aria-current="true" data-inspect="delta"/);
  for (const m of data.currentSwarm.members) if (m.role !== "coordinator") m.state = "killed";
  ui.ingest(data);
  assert.equal(ui.state.inspector.worker, null);
  assert.match(ui.main(), /No live workers/);
  assert.match(ui.main(), /Show killed \(6\)/);
});

test("storage picker resolves drives before the first swarm, marks the recommendation and sends explicit system-drive consent", async () => {
  const drives = testDrives();
  const activeDataDir = "C:\\swarm\\.data", nextDataDir = "C:\\codex-swarm-data";
  const data = snapshot(null, {
    swarms: [], totalSwarms: 0, storage: { driveSelectionRequired: true, systemDrive: "C:" },
  });
  const ui = dashboard(data, {
    app_get_storage_config: () => ({ drives, effective: { dataDir: activeDataDir, onSystemDrive: true } }),
    app_set_storage_config: () => ({ restartRequired: true, activeDataDir, nextDataDir }),
    app_get_state: () => ({ ...data, storage: { drives, configured: true, activeDataDir, dataDir: nextDataDir } }),
  });
  await nextTurn();
  assert.deepEqual(ui.calls, [["app_get_storage_config", {}]]);
  assert.match(ui.main(), /No Bound Swarm/);
  assert.match(ui.main(), /System drive in use/);
  assert.match(ui.main(), /class="storage-drive recommended"[^>]+data-storage-drive="F:"/);
  assert.match(ui.main(), /432 GB free of 1000 GB/);
  assert.match(ui.main(), /Use C:<\/strong>.*System/);
  ui.click('data-storage-drive="C:"');
  await nextTurn();
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(ui.calls.slice(1), [
    ["app_set_storage_config", { drive: "C:", allowSystemDrive: true }], ["app_get_state", {}],
  ]);
  assert.match(ui.main(), /Restart required/);
  assert.ok(ui.main().includes("Active data · " + activeDataDir));
  assert.ok(ui.main().includes("Data after restart · " + nextDataDir));
  ui.click('id="btn-storage-close"');
  assert.doesNotMatch(ui.main(), /id="storage-card"/);
  ui.view("telemetry");
  ui.click('id="btn-storage"');
  assert.equal(ui.state.topView, "swarm");
  assert.equal(ui.state.activeTab, "overview");
  assert.match(ui.main(), /id="storage-card"/);
  ui.state.canCallServer = false;
  ui.render();
  assert.match(ui.main(), /data-storage-drive="C:"[^>]* disabled/);
  assert.match(ui.main(), /This host cannot change storage settings/);
});

test("worktrees-only picker uses the app storage tools and redirects new worktrees without replacing the saved board path", async (t) => {
  const { root, configPath, runtime } = fixture(t);
  const saved = path.join(root, "saved board");
  writeStorageConfig({ dataDir: saved }, { configPath });
  const rt = runtime({ cliDataDir: null });
  const worktreesDir = path.join(root, "new worktree root");
  const drives = [{ ...testDrives()[0], suggestedWorktreesDir: worktreesDir }];
  // Map the advertised destination into this temporary directory on every OS.
  t.mock.method(rt, "getStorageStatus", () => {
    const effective = resolveEffectiveDataDir({ pluginRoot: root, configPath });
    return { drives, effective, config: effective.config, worktreesDir: effective.worktreesDir, driveSelectionRequired: false };
  });
  const storageTool = (name) => async (args) => (await executeTool(rt, name, args)).structuredContent;
  const ui = dashboard(snapshot("run", { storage: { configured: true } }), {
    app_get_storage_config: storageTool("app_get_storage_config"),
    app_set_storage_config: storageTool("app_set_storage_config"),
    app_get_state: () => snapshot("run", { storage: rt.getStorageStatus() }),
  });
  await nextTurn();
  ui.click('id="btn-storage"');
  ui.change("storage-worktrees-only", true);
  assert.match(ui.main(), /id="storage-worktrees-only" checked/);
  assert.ok(ui.main().includes(`data-storage-drive="F:" title="${worktreesDir}"`));
  ui.click('data-storage-drive="F:"');
  await nextTurn();
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(ui.calls, [
    ["app_get_storage_config", {}], ["app_set_storage_config", { drive: "F:", worktreesOnly: true }],
    ["app_get_state", {}],
  ]);
  assert.equal(rt.worktreesDir, worktreesDir);
  assert.equal(rt.dataDir, saved);
  const config = readStorageConfig({ configPath });
  assert.equal(config.dataDir, saved);
  assert.equal(config.worktreesDir, worktreesDir);
  assert.equal(config.allowSystemDrive, false);
  assert.equal(ui.state.storagePanel.restart, null);
});

test("storage picker ignores a stale drive query and reports save failures without granting system-drive consent", async () => {
  let resolveQuery;
  const query = new Promise((resolve) => { resolveQuery = resolve; });
  const ui = dashboard(snapshot("run", { storage: { driveSelectionRequired: true } }), {
    app_get_storage_config: () => query,
    app_set_storage_config: () => ({ ok: false, message: "Volume unavailable" }),
  });
  assert.match(ui.main(), /Loading drives/);
  ui.ingest(snapshot("run", { storage: { driveSelectionRequired: true, drives: [testDrives()[0]] } }));
  resolveQuery({ drives: testDrives() });
  await nextTurn();
  assert.doesNotMatch(ui.main(), /data-storage-drive="C:"/);
  ui.click('data-storage-drive="F:"');
  await nextTurn();
  assert.deepEqual(ui.calls, [["app_get_storage_config", {}], ["app_set_storage_config", { drive: "F:" }]]);
  assert.match(ui.main(), /role="alert">Volume unavailable/);
  assert.equal(ui.state.busyAction, false);
});
