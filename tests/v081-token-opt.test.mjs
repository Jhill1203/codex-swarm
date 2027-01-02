import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AppServerClient,
  buildPureExecArgs,
  resolveCodexEffort,
} from "../server/app-server.mjs";
import { BoardBridge } from "../server/board-bridge.mjs";
import {
  BoardStore,
  isCloseoutPost,
  isCloseoutText,
  maskMarkdownCodeSpans,
  parseMentions,
  renderPostPreview,
  selectByteBudgetedPosts,
  sliceUtf8Bytes,
  utf8ByteLength,
} from "../server/board.mjs";
import { ClaudeDriver } from "../server/drivers/claude-driver.mjs";
import { detectHarnesses, HARNESS_META } from "../server/drivers/index.mjs";
import piBoardExt from "../server/drivers/pi-board-ext.mjs";
import { executeTool, TOOLS } from "../server/mcp-server.mjs";
import { clampProviderEffort, PROVIDER_SUPPORTED_EFFORTS } from "../server/providers.mjs";
import { addCustomRule, formatRulesSummary, getCustomRules } from "../server/rules.mjs";
import { SwarmRuntime, WORKER_DYNAMIC_TOOLS } from "../server/runtime.mjs";
import {
  formatTelemetrySummary,
  recordOp,
  recordTurn,
  summarizeTelemetry,
  telemetryDir,
} from "../server/telemetry.mjs";
import {
  getBridgeMcpTools,
  getCodexDynamicTools,
  getPiExtensionTools,
  WORKER_TOOL_SPECS,
} from "../server/worker-tools-manifest.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MOCK_APP_SERVER = path.join(__dirname, "mock-app-server.mjs");
const MOCK_CLAUDE = path.join(__dirname, "mock-claude.mjs");
const MOCK_PI_RPC = path.join(__dirname, "mock-pi-rpc.mjs");
const MOCK_DSH = path.join(__dirname, "mock-dsh.mjs");
const BRIDGE_MCP = path.join(REPO_ROOT, "server", "bridge-mcp.mjs");
const MCP_SERVER = path.join(REPO_ROOT, "server", "mcp-server.mjs");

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

function mkTmp(t, prefix = "cs-v081-") {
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
  fs.writeFileSync(path.join(dir, "README.md"), "# v0.8.1 Token Opt Test\n", "utf8");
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

function fixture(t, runtimeOpts = {}, metaOpts = {}) {
  const dir = mkTmp(t);
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const cwd = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(cwd);
  const rt = makeRuntime(t, dataDir, binDir, runtimeOpts);
  const { swarmId } = rt.setTitle({ title: t.name, cwd, ...metaOpts });
  const session = rt.board.sessions.get(swarmId);
  return { rt, swarmId, session, dir, cwd, binDir, dataDir };
}

function withEnv(t, changes) {
  for (const [key, value] of Object.entries(changes)) {
    const prev = process.env[key];
    process.env[key] = value;
    onCleanup(t, () => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    });
  }
}

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const readRows = (file) => fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const toolText = (result) => typeof result === "string" ? result : result.text;

function turnRecords(dataDir, workerName) {
  const dir = telemetryDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^turns-\d.*\.jsonl$/.test(f))
    .flatMap((f) => readRows(path.join(dir, f))).filter((r) => r.workerName === workerName);
}

function terminalRecord(dataDir, name, outcome) {
  const records = turnRecords(dataDir, name);
  assert.equal(records.length, 1, `@${name} should have exactly one terminal record`);
  const [rec] = records;
  assert.match(rec.dispatchId, /^dsp-/);
  assert.ok(rec.terminalReason);
  assert.equal(rec.outcome, outcome);
  return rec;
}

// A transient waiting state between retries (or before the first slot grant)
// is not evidence that the dispatch and its telemetry are complete.
async function waitUntilIdle(rt, swarmId, name) {
  await waitFor(() => {
    const m = rt.board.sessions.get(swarmId)?.members[name];
    const ws = rt.workers.get(`${swarmId}:${name}`);
    return m?.state === "waiting" && !m.retrying && ws && !ws.loop && !ws.active && !ws.wakeups.size;
  });
  return rt.board.sessions.get(swarmId).members[name];
}

function cli(dataDir, tool, args) {
  const result = spawnSync(process.execPath, [MCP_SERVER, "--data-dir", dataDir, "--cli", tool, JSON.stringify(args)], {
    encoding: "utf8", windowsHide: true, timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function stubAppServer(overrides = {}) {
  return Object.assign(new AppServerClient({ codexBin: MOCK_APP_SERVER }), {
    procGeneration: 1, ready: true, loadedThreads: new Set(),
    async startThread() {
      this.loadedThreads.add("th-test");
      return { threadId: "th-test", procGeneration: 1 };
    },
    async deleteThread() {},
    async close() {},
    ...overrides,
  });
}

function emitCompletion(server, threadId, id, extra = {}) {
  server.emit("turn/completed", { threadId, turn: { id, status: "completed", ...extra } }, { procGeneration: 1 });
}

const fencedMentions = (mentions) => [
  "Examples:",
  "~~~text", mentions, "~~~",
  "  ```md", mentions, "  ```",
  "inline `" + mentions + "` and ``literal ` " + mentions + "``",
].join("\r\n");

// ---------------------------------------------------------------------------
// 1. Unified routing envelopes & backtick/fenced mention masking
// ---------------------------------------------------------------------------

test("1. unified routing envelopes ([done] closeout, suppressProseMentions) and backtick/fence mention masking", async (t) => {
  const dir = mkTmp(t, "cs-v081-route-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  // Code-span & fenced-block mention masking: quoted `@#main` / `@worker` ignored; unquoted `@#main` still throws
  const inlineMasked = parseMentions("Inspect `@#main` and ``@alice`` and ```@all```; ping @bob");
  assert.equal(inlineMasked.all, false);
  assert.deepEqual(inlineMasked.members, ["bob"]);
  assert.deepEqual(inlineMasked.channels, []);

  const fenceMasked = parseMentions([
    "Example snippet:",
    "```md",
    "@#main @all @ghost",
    "```",
    "~~~text",
    "@#main @shadow",
    "~~~",
    "Real mention: @carol",
  ].join("\n"));
  assert.equal(fenceMasked.all, false);
  assert.deepEqual(fenceMasked.members, ["carol"]);
  assert.deepEqual(fenceMasked.channels, []);

  assert.throws(() => parseMentions("Unquoted @#main must still throw"), /Cannot mention @#main/);
  const crlf = fencedMentions("@all @#main @#private @ghost 🚀") + "\r\n@carol @#backend";
  const masked = maskMarkdownCodeSpans(crlf);
  assert.equal(masked.length, crlf.length);
  assert.deepEqual(masked.match(/\r\n/g), crlf.match(/\r\n/g));
  assert.equal(masked.indexOf("@carol"), crlf.indexOf("@carol"));
  assert.deepEqual(parseMentions(crlf), { all: false, members: ["carol"], channels: ["backend"] });

  // Explicit routing envelope with suppressProseMentions ignores prose @mentions and unquoted @#main
  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Routing Envelopes", cwd: workDir, contextId: "ctx-route" });
  const swarmId = meta.swarmId;

  rt.addWorkers(swarmId, "coordinator", {
    name: "w-parked",
    brief: "[[REPLY:@coordinator [done] initial-ready]]",
  });
  await waitFor(() => {
    const m = rt.board.sessions.get(swarmId).members["w-parked"];
    return m.state === "waiting" && m.turns === 1;
  });

  // Auto-posted finalAnswer quoting unquoted @#main and prose @w-parked must NOT throw, rewrite @#main->@all, or wake @w-parked
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-auto",
    brief: "[[REPLY:@coordinator Done: note that @#main is disallowed and prose @w-parked is only a citation]]",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["w-auto"].state === "waiting" && s.posts.some((p) => p.agent === "w-auto" && p.autoPosted);
  });
  const s = rt.board.sessions.get(swarmId);
  const autoPost = s.posts.find((p) => p.agent === "w-auto" && p.autoPosted);
  assert.ok(autoPost.text.includes("@#main"), "autoPosted prose @#main must not be silently rewritten to @all");
  assert.equal(autoPost.routing?.kind, "auto");
  assert.equal(autoPost.routing?.suppressProseMentions, true);
  assert.equal(autoPost.mentions.all, false);
  assert.deepEqual(autoPost.mentions.members, ["coordinator"]);
  assert.equal(s.members["w-parked"].turns, 1, "prose mention inside autoPosted text must not wake w-parked");

  const examples = rt.postMessage(swarmId, { text: fencedMentions("@all @#main @w-parked") });
  assert.deepEqual(examples.post.mentions, { all: false, members: [], channels: [] });
  assert.deepEqual(examples.woken, []);
  assert.deepEqual(examples.queued, []);
  for (const text of ["[done]suffix", "[done]-still-open", "prefix [done]"]) {
    const { post } = rt.postMessage(swarmId, { text });
    assert.equal(isCloseoutText(text), false);
    assert.equal(isCloseoutPost(post), false);
    assert.equal(isCloseoutPost({ text, routing: { kind: "done" } }), false);
    assert.ok(!s.meta.doneAt);
  }
  assert.equal(isCloseoutText("  [DONE]\r\nclose"), true);
  assert.equal(isCloseoutText("[done]"), true);
  const reopen = rt.postMessage(swarmId, { text: "[done]suffix @w-parked finish a real task" });
  assert.deepEqual(reopen.woken, ["w-parked"]);
  assert.equal((await waitUntilIdle(rt, swarmId, "w-parked")).turns, 2);

  // Monitor / federation envelopes with suppressProseMentions bypass prose mentions completely
  const monPost = rt.board.appendPost(swarmId, {
    agent: "monitor",
    text: "System note referencing @w-parked and @#main in prose",
    kind: "system",
    routing: { kind: "monitor", wakeTargets: ["coordinator"], all: false, suppressProseMentions: true },
  });
  assert.equal(monPost.routing.kind, "monitor");
  assert.deepEqual(monPost.mentions, { all: false, members: ["coordinator"], channels: [] });

  const fedPost = rt.board.appendPost(swarmId, {
    agent: "agy:lead",
    text: "Mirrored prose with @#main and @w-parked",
    kind: "federated",
    routing: { kind: "federation", wakeTargets: ["#backend"], all: false, suppressProseMentions: true },
  });
  assert.equal(fedPost.routing.kind, "federation");
  assert.deepEqual(fedPost.mentions, { all: false, members: [], channels: ["backend"] });

  // Coordinator [done] closeout containing prose @w-parked and @all neither wakes parked workers nor blocks doneAt!
  const closeRes = rt.postMessage(swarmId, {
    agent: "coordinator",
    text: "[done] Shipped cleanly — thanks @w-parked and @all for reviewing @#main!",
  });
  assert.equal(closeRes.post.routing?.kind, "done");
  assert.equal(closeRes.post.routing?.suppressProseMentions, true);
  assert.equal(isCloseoutPost(closeRes.post), true);
  assert.deepEqual(closeRes.woken, []);
  assert.deepEqual(closeRes.queued, []);
  assert.ok(s.meta.doneAt, "coordinator [done] closeout with prose @handle must set meta.doneAt");
  assert.deepEqual(closeRes.post.mentions, { all: false, members: [], channels: [] });
  const doneAt = s.meta.doneAt;
  rt.postMessage(swarmId, {
    agent: "monitor", kind: "system", text: "FYI @w-parked",
    routing: { kind: "monitor", wakeTargets: ["coordinator"], suppressProseMentions: true },
  });
  assert.equal(s.meta.doneAt, doneAt, "monitor notices must not reopen a closed swarm");
  assert.equal((await waitUntilIdle(rt, swarmId, "w-parked")).turns, 2);
  assert.equal(s.members["w-auto"].turns, 1);
  rt.postMessage(swarmId, { text: "New work" });
  assert.ok(!s.meta.doneAt);
});

// ---------------------------------------------------------------------------
// 2. UTF-8 boundary-safe sliceUtf8Bytes, renderPostPreview, selectByteBudgetedPosts
// ---------------------------------------------------------------------------

test("2. UTF-8 boundary-safe sliceUtf8Bytes, lossless renderPostPreview paging (0 spill files), post-escaping selectByteBudgetedPosts & cursor-neutral seqs", (t) => {
  const dir = mkTmp(t, "cs-v081-utf8-");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);

  // Mix 1-byte ASCII, 3-byte CJK, and 4-byte emoji (UTF-16 surrogate pairs)
  const sample = "A中文🚀测试🎉End中文🚀!";
  const totalBytes = utf8ByteLength(sample);
  assert.ok(totalBytes > sample.length);

  // Lossless chunk-by-chunk reassembly with odd 5-byte windows (hits mid-codepoint offsets!)
  let rebuilt = "";
  let offset = 0;
  let guard = 0;
  while (offset !== null && guard++ < 50) {
    const chunk = sliceUtf8Bytes(sample, offset, 5);
    assert.ok(!chunk.text.includes("\uFFFD"), `replacement char found at offset ${offset}`);
    assert.ok(chunk.returnedBytes <= 5);
    assert.ok(chunk.returnedBytes > 0 || !chunk.truncated);
    rebuilt += chunk.text;
    offset = chunk.nextOffsetBytes;
  }
  assert.equal(rebuilt, sample, "UTF-8 byte paging must reassemble CJK + emoji losslessly");

  // Offset landing in the middle of a 4-byte emoji advances cleanly to next boundary (never emits U+FFFD)
  const midEmoji = sliceUtf8Bytes("🚀X", 2, 10);
  assert.equal(midEmoji.offsetBytes, 4);
  assert.equal(midEmoji.text, "X");
  assert.equal(midEmoji.truncated, false);
  for (const maxBytes of [1, 2, 3]) {
    const first = sliceUtf8Bytes("🚀🎉", 0, maxBytes);
    assert.deepEqual(first, {
      text: "🚀", offsetBytes: 0, totalBytes: 8, returnedBytes: 4, nextOffsetBytes: 4, truncated: true,
    });
    const last = sliceUtf8Bytes("🚀🎉", first.nextOffsetBytes, maxBytes);
    assert.equal(last.text, "🎉");
    assert.equal(last.returnedBytes, 4);
    assert.equal(last.nextOffsetBytes, null);
  }
  assert.equal(sliceUtf8Bytes("🚀", 0, 0).returnedBytes, 0, "zero budget must not consume a code point");
  const emojiPreview = renderPostPreview({ seq: 7, text: "🚀X" }, { maxChars: 1 });
  assert.ok(emojiPreview.text.startsWith("🚀"));
  assert.equal(emojiPreview.nextOffsetBytes, 4);

  // renderPostPreview: full:true returns exact text; windowed returns continuation pointer with seq
  const bigText = "前缀" + "测试🚀".repeat(300) + "尾声";
  const postObj = { seq: 42, text: bigText };
  const fullView = renderPostPreview(postObj, { full: true });
  assert.equal(fullView.text, bigText);
  assert.equal(fullView.truncated, false);
  assert.equal(fullView.nextOffsetBytes, null);

  let pagedRebuilt = "";
  let off = 0;
  let pages = 0;
  while (off !== null && pages++ < 40) {
    const win = renderPostPreview(postObj, { full: true, offsetBytes: off, maxBytes: 400 });
    assert.ok(!win.text.includes("\uFFFD"));
    if (win.truncated) {
      assert.ok(win.text.includes(`read_board({ seqs: [42], full: true, offsetBytes: ${win.nextOffsetBytes}, maxBytes: 400 })`));
      const bodyOnly = win.text.slice(0, win.text.indexOf("\n… [truncated "));
      assert.equal(utf8ByteLength(bodyOnly), win.returnedBytes);
      pagedRebuilt += bodyOnly;
    } else {
      pagedRebuilt += win.text;
    }
    off = win.nextOffsetBytes;
  }
  assert.equal(pagedRebuilt, bigText);

  // selectByteBudgetedPosts: post-JSON-escaping UTF-8 byte budget (quotes/newlines double in JSON!)
  const escapedPosts = [
    { seq: 1, agent: "a", channel: "main", text: 'line"\n'.repeat(60) },
    { seq: 2, agent: "b", channel: "main", text: "中文🚀".repeat(80) },
    { seq: 3, agent: "c", channel: "main", text: "short tail" },
  ];
  const fwd = selectByteBudgetedPosts(escapedPosts, { maxTotalBytes: 700, direction: "forward" });
  assert.ok(fwd.posts.length >= 1, "must always fit >= 1 post");
  assert.ok(utf8ByteLength(JSON.stringify(fwd.posts)) <= 700, "post-JSON-escaping UTF-8 bytes must stay within budget");
  assert.equal(fwd.nextSince, fwd.posts.at(-1).seq, "nextSince advances only to last included post");
  assert.ok(fwd.droppedSeqs.length >= 1);
  assert.ok(fwd.rawBytes > fwd.renderedBytes);

  // Backward mode selects newest posts first, returns chronological ascending order with beforeSeq
  const bwd = selectByteBudgetedPosts(escapedPosts, { maxTotalBytes: 700, direction: "backward" });
  assert.ok(bwd.posts.length >= 1);
  assert.equal(bwd.posts.at(-1).seq, 3);
  assert.equal(bwd.beforeSeq, bwd.posts[0].seq);
  assert.ok(utf8ByteLength(JSON.stringify(bwd.posts)) <= 700);

  // Huge single post > budget still returns 1 shrunk post (never empty)
  const hugeSingle = selectByteBudgetedPosts([{ seq: 9, text: "🚀中文\"\\".repeat(500) }], { maxTotalBytes: 350, direction: "forward" });
  assert.equal(hugeSingle.posts.length, 1);
  assert.equal(hugeSingle.truncatedCount, 1);
  assert.equal(hugeSingle.renderedBytes, jsonBytes(hugeSingle.posts));
  assert.ok(hugeSingle.renderedBytes <= 350);
  assert.ok(!hugeSingle.posts[0].text.includes("\uFFFD"));

  // Zero physical artifact spill files created + cursor-neutral seqs reads on BoardStore
  const store = new BoardStore(dataDir);
  onCleanup(t, () => store.close());
  const session = store.createOrRenameSwarm({ title: "No Spill Test", cwd: workDir, newSwarm: true });
  store.addMemberRecord(session.swarmId, { name: "reader", sandbox: "read-only", read_seq: 1 });
  store.appendPost(session.swarmId, { agent: "coordinator", text: "post 1" });
  store.appendPost(session.swarmId, { agent: "coordinator", text: bigText });
  store.appendPost(session.swarmId, { agent: "coordinator", text: "post 3" });

  assert.equal(fs.existsSync(path.join(session.dir, "artifacts")), false, "no physical artifacts/ spill dir may exist");
  const seqRead = store.readPosts(session.swarmId, { viewer: "reader", seqs: [2] });
  assert.equal(seqRead.messages.length, 1);
  assert.equal(seqRead.messages[0].text, bigText);
  assert.equal(session.members.reader.read_seq, 1, "seqs read must be cursor-neutral");
  const history = (opts) => store.readPosts(session.swarmId, { viewer: "reader", ...opts });
  assert.deepEqual(history({ seqs: [] }).messages, []);
  assert.deepEqual(history({ seqs: [1, 2, 3], beforeSeq: 3 }).messages.map((p) => p.seq), [1, 2]);
  assert.throws(() => history({ beforeSeq: 0 }), /beforeSeq/);
  assert.equal(history({ limit: 1 }).beforeSeq, 3);
  assert.equal(history({ beforeSeq: 3, limit: 1 }).beforeSeq, 2);
  assert.equal(session.members.reader.read_seq, 1);
});

// ---------------------------------------------------------------------------
// 3. Opt-in wakeupContext: "triggers" vs legacy default "full"
// ---------------------------------------------------------------------------

test("3. triggers keep complete assignments and direct posts, bound skipped context to 1500 B, and honor explicit full mode", async (t) => {
  const dir = mkTmp(t, "cs-v081-wake-");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);

  const captured = [];
  const mockDriver = {
    supportsSteer: false,
    async runTurn(input) {
      captured.push({ workerName: input.workerName, prompt: input.prompt });
      return {
        status: "completed",
        error: null,
        threadId: `sess-${input.workerName}`,
        finalAnswer: `@coordinator [done] ${input.workerName} ok`,
        usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
      };
    },
    async close() {},
  };

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const rt = makeRuntime(t, dataDir, binDir, { dshDriver: mockDriver });

  const meta = rt.setTitle({ title: "Wakeup Context Modes", cwd: workDir, contextId: "ctx-wake" });
  const swarmId = meta.swarmId;
  // Legacy default remains "full"
  assert.equal(meta.wakeupContext, "full");
  rt.setTitle({ swarmId, title: meta.title, cwd: workDir, wakeupContext: "triggers" });

  const longBrief = "INITIAL_BRIEF_START " + "B".repeat(4500) + " INITIAL_BRIEF_END";
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-trig",
    harness: "dsh",
    brief: longBrief,
  });
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-full",
    harness: "dsh",
    wakeupContext: "full",
    brief: "Full mode worker brief",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["w-trig"].state === "waiting" && s.members["w-trig"].turns === 1
      && s.members["w-full"].state === "waiting" && s.members["w-full"].turns === 1;
  });

  // Initial assignment brief is NEVER truncated even in triggers mode
  const initTrig = captured.find((c) => c.workerName === "w-trig");
  assert.ok(initTrig.prompt.endsWith(longBrief), "initial brief must remain verbatim in triggers mode");

  // Force the index to hit its byte cap, including multibyte snippets.
  for (let i = 1; i <= 17; i++) {
    rt.postMessage(swarmId, {
      agent: "coordinator",
      text: `Ambient essay #${i}: ` + "中".repeat(80) + `DETAIL_${i}_`.repeat(240),
    });
  }

  const triggerBody = "TRIGGER_HEAD " + "T".repeat(2500) + " 🚀 TRIGGER_TAIL";
  const trigRes = rt.postMessage(swarmId, {
    agent: "coordinator",
    text: `@w-trig @w-full ${triggerBody}`,
  });

  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return s.members["w-trig"].turns === 2 && s.members["w-trig"].state === "waiting"
      && s.members["w-full"].turns === 2 && s.members["w-full"].state === "waiting";
  });

  const wakeTrig = captured.filter((c) => c.workerName === "w-trig")[1].prompt;
  const wakeFull = captured.filter((c) => c.workerName === "w-full")[1].prompt;

  // Only ambient context is abbreviated. The assigned work itself is lossless.
  assert.ok(utf8ByteLength(wakeFull) > 25_000, `expected legacy full wakeup > 25KB, got ${utf8ByteLength(wakeFull)}`);
  assert.ok(utf8ByteLength(wakeTrig) < 4_500, `expected triggers wakeup < 4.5KB, got ${utf8ByteLength(wakeTrig)}`);
  assert.ok(wakeTrig.includes(trigRes.post.text), "targeted trigger must include TRIGGER_TAIL");
  assert.ok(wakeFull.includes(trigRes.post.text));
  assert.ok(wakeFull.includes("DETAIL_17_"));
  assert.ok(!wakeTrig.includes("DETAIL_17_"));
  assert.match(wakeTrig, /read_board\(\{ seqs:/);
  assert.match(wakeTrig, /Skipped .*unread post/);
  const skippedPart = wakeTrig.slice(wakeTrig.indexOf("Skipped "));
  assert.ok(Buffer.byteLength(skippedPart) <= 1500, `skipped index exceeds 1500 B: ${Buffer.byteLength(skippedPart)}`);
  assert.match(skippedPart, /\+\d+ more/);

  // deliveredSeq committed on acceptance
  const s = rt.board.sessions.get(swarmId);
  assert.ok(s.members["w-trig"].deliveredSeq >= trigRes.post.seq);
  assert.ok(s.members["w-full"].deliveredSeq >= trigRes.post.seq);
  const trigRecord = turnRecords(dataDir, "w-trig").at(-1);
  assert.equal(trigRecord.renderedPromptBytes, Buffer.byteLength(wakeTrig));
  assert.ok(trigRecord.rawPromptBytes > trigRecord.renderedPromptBytes);
  const fullRecord = turnRecords(dataDir, "w-full").at(-1);
  assert.equal(fullRecord.rawPromptBytes, fullRecord.renderedPromptBytes);

  // Auto-posted essays may be previewed. The abbreviated content still has
  // a usable refetch pointer to the complete, durable post.
  const auto = rt.postMessage(swarmId, {
    agent: "author", autoPosted: true, text: "@w-trig " + "A".repeat(2600) + " AUTO_TAIL",
    routing: { kind: "auto", wakeTargets: ["w-trig"], suppressProseMentions: true },
  });
  await waitUntilIdle(rt, swarmId, "w-trig");
  const preview = captured.filter((c) => c.workerName === "w-trig").at(-1).prompt;
  assert.ok(preview.includes(`read_board({ seqs: [${auto.post.seq}]`));
  assert.ok(!preview.includes("AUTO_TAIL"));
  const lookup = await rt._handleWorkerToolCall(swarmId, "w-trig", "read_board", { seqs: [auto.post.seq], full: true });
  assert.equal(JSON.parse(lookup.text).messages[0].text, auto.post.text);
});

test("swarm wake and guardrail settings survive meta.json reload, rename, and explicit resets", async (t) => {
  const settings = { wakeupContext: "triggers", maxTurnTokens: 12_345, maxTurnDurationMs: 60_000 };
  const pick = (obj) => Object.fromEntries(Object.keys(settings).map((k) => [k, obj[k]]));
  const { rt, swarmId, session, cwd, dataDir, binDir } = fixture(t, {}, settings);
  const disk = () => JSON.parse(fs.readFileSync(path.join(session.dir, "meta.json"), "utf8"));
  assert.deepEqual(pick(disk()), settings);
  rt.addWorkers(swarmId, "coordinator", { name: "inherited", brief: "check defaults" });
  rt.addWorkers(swarmId, "coordinator", {
    name: "override", brief: "check overrides", wakeupContext: "full", maxTurnTokens: 8000, maxTurnDurationMs: 30_000,
  });
  for (const name of ["inherited", "override"]) await waitUntilIdle(rt, swarmId, name);
  await rt.close();
  const reload = makeRuntime(t, dataDir, binDir);
  const reopened = reload.board.resolveSwarm(swarmId);
  assert.deepEqual(pick(reopened.meta), settings);
  const inherited = reopened.members.inherited;
  for (const [key, value] of Object.entries(settings)) {
    assert.equal(inherited[key] ?? reopened.meta[key], value, `reloaded worker should inherit ${key}`);
  }
  assert.deepEqual(pick(reopened.members.override), { wakeupContext: "full", maxTurnTokens: 8000, maxTurnDurationMs: 30_000 });
  reload.setTitle({ swarmId, cwd, title: "Renamed" });
  assert.deepEqual(pick(disk()), settings);
  for (const invalid of [{ wakeupContext: "typo" }, { maxTurnTokens: 999 }, { maxTurnDurationMs: -1 }]) {
    assert.throws(() => reload.setTitle({ swarmId, cwd, title: "Invalid", ...invalid }), /wakeupContext|maxTurn/);
    assert.throws(() => reload.addWorkers(swarmId, "coordinator", {
      name: "invalid", brief: "must not run", ...invalid,
    }), /wakeupContext|maxTurn/);
    assert.deepEqual(pick(disk()), settings);
  }
  reload.setTitle({ swarmId, cwd, title: "Defaults", wakeupContext: null, maxTurnTokens: null, maxTurnDurationMs: null });
  assert.deepEqual(pick(disk()), { wakeupContext: "full", maxTurnTokens: null, maxTurnDurationMs: null });
});

// ---------------------------------------------------------------------------
// 4. Opt-in compact worker read_board & compact worker swarm status
// ---------------------------------------------------------------------------

test("4. opt-in compact worker read_board (compact, summary, maxPostChars, maxTotalBytes, offsetBytes/maxBytes) & compact swarm status", async (t) => {
  const dir = mkTmp(t, "cs-v081-wread-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Worker Compact Read", cwd: workDir, contextId: "ctx-wread" });
  const swarmId = meta.swarmId;
  rt.board.addMemberRecord(swarmId, { name: "w-inspect", sandbox: "read-only", read_seq: 0 });
  rt.board.addMemberRecord(swarmId, { name: "w-other", sandbox: "read-only", read_seq: 1 });

  const p1 = rt.board.appendPost(swarmId, { agent: "coordinator", text: "第一条消息 " + "中文内容🚀".repeat(120) });
  const p2 = rt.board.appendPost(swarmId, { agent: "coordinator", text: "第二条消息 " + "X".repeat(1200) });
  const p3 = rt.board.appendPost(swarmId, { agent: "coordinator", text: "Third concise message" });

  // 1) Legacy default read_board stays full
  const legacyRes = await rt._handleWorkerToolCall(swarmId, "w-inspect", "read_board", { since: 0 });
  assert.equal(legacyRes.success, true);
  const legacy = JSON.parse(legacyRes.text);
  assert.equal(legacy.messages.length, 3);
  assert.equal(legacy.messages[0].text, p1.text);

  // Reset read_seq to 0 to test cursor advancement on budgeted compact reads
  rt.board.updateMember(swarmId, "w-inspect", { read_seq: 0 });

  // 2) compact + maxPostChars + maxTotalBytes advances read_seq only up to nextSince
  const compactRes = await rt._handleWorkerToolCall(swarmId, "w-inspect", "read_board", {
    since: 0,
    compact: true,
    maxPostChars: 120,
    maxTotalBytes: 420,
  });
  const compact = JSON.parse(compactRes.text);
  assert.ok(compact.messages.length >= 1 && compact.messages.length < 3);
  assert.ok(jsonBytes(compact.messages) <= 420);
  assert.equal(compact.hasMore, true);
  assert.equal(compact.nextSince, compact.messages.at(-1).seq);
  assert.deepEqual(Object.keys(compact.messages[0]).slice(0, 4), ["seq", "ch", "from", "text"]);
  assert.equal(rt.board.sessions.get(swarmId).members["w-inspect"].read_seq, compact.nextSince);

  // 3) summary mode returns 1-line-per-post index
  const sumRes = await rt._handleWorkerToolCall(swarmId, "w-inspect", "read_board", { since: 0, summary: true, maxTotalBytes: 2000 });
  const sum = JSON.parse(sumRes.text);
  assert.equal(sum.messages.length, 3);
  assert.ok(typeof sum.messages[0].summary === "string" && sum.messages[0].summary.length <= 125);

  // 4) seqs + offsetBytes/maxBytes windowed read is lossless and cursor-neutral!
  rt.board.updateMember(swarmId, "w-inspect", { read_seq: 1 });
  const winRes = await rt._handleWorkerToolCall(swarmId, "w-inspect", "read_board", {
    seqs: [p1.seq],
    full: true,
    compact: true,
    offsetBytes: 0,
    maxBytes: 120,
  });
  const win = JSON.parse(winRes.text);
  assert.equal(win.messages.length, 1);
  assert.equal(win.messages[0].truncated, true);
  assert.ok(win.messages[0].nextOffsetBytes > 0);
  assert.ok(!win.messages[0].text.includes("\uFFFD"));
  assert.equal(rt.board.sessions.get(swarmId).members["w-inspect"].read_seq, 1, "seqs window read must stay cursor-neutral");

  // 5) compact worker swarm status returns projected { name, state, read, post }
  const stCompactRes = await rt._handleWorkerToolCall(swarmId, "w-inspect", "swarm", { action: "status", compact: true });
  const stCompact = JSON.parse(stCompactRes.text);
  assert.equal(stCompact.swarmId, swarmId);
  assert.ok(stCompact.members.every((m) => Object.keys(m).sort().join(",") === "name,post,read,state"));

  // verbose overrides compact
  const stVerboseRes = await rt._handleWorkerToolCall(swarmId, "w-inspect", "swarm", { action: "status", compact: true, verbose: true });
  const stVerbose = JSON.parse(stVerboseRes.text);
  assert.ok(stVerbose.meta && stVerbose.slots);
});

// Use the bytes of the actual serialized projections, independently of the
// production byte counter. Quotes, controls and newlines expand on the wire.
const noisyText = '🚀中"\\\t\r\n\u0001'.repeat(145);

test("board selection enforces escaped caps in both directions and preserves continuation windows", () => {
  const posts = [1, 2, 3].map((seq) => ({ seq, text: noisyText }));
  const preview = renderPostPreview(posts[0], { offsetBytes: 4, maxBytes: 900, maxTotalBytes: 365 });
  assert.ok(jsonBytes(preview) <= 365);
  assert.equal(preview.nextOffsetBytes, 4 + preview.returnedBytes);
  assert.ok(preview.returnedBytes > 0 && preview.returnedBytes < 900);
  assert.match(preview.text, /maxBytes: 900/);
  assert.throws(() => renderPostPreview(posts[0], { maxTotalBytes: 20 }), RangeError);
  const serializeItem = (p) => ({ seq: p.seq, text: p.text, ...(p.truncated && { next: p.nextOffsetBytes }) });
  for (const direction of ["forward", "backward"]) {
    for (const opts of [
      { full: true }, { maxPostChars: 700 }, { summary: true, maxPostChars: 600 },
      { offsetBytes: 4 }, { offsetBytes: 4, maxBytes: 850, full: true },
    ]) {
      const maxTotalBytes = 390;
      const page = selectByteBudgetedPosts(posts, { ...opts, direction, serializeItem, maxTotalBytes });
      const expectedSeq = direction === "forward" ? 1 : 3;
      assert.deepEqual(page.posts.map((p) => p.seq), [expectedSeq]);
      assert.equal(page.nextSince, expectedSeq);
      assert.equal(page.beforeSeq, direction === "forward" ? null : 3);
      assert.deepEqual(page.droppedSeqs, direction === "forward" ? [2, 3] : [1, 2]);
      assert.equal(page.renderedBytes, jsonBytes(page.posts.map(serializeItem)));
      assert.ok(page.renderedBytes <= maxTotalBytes, JSON.stringify(opts));
      assert.equal(page.rawBytes, jsonBytes(posts.map(serializeItem)));
      const [p] = page.posts;
      assert.ok(p.text && !p.text.includes("\uFFFD"));
      if (opts.summary) assert.doesNotMatch(p.text, /[\n\r]/, "tight summary must still be a single line");
      if (opts.maxBytes) {
        assert.ok(p.nextOffsetBytes > 4 && p.nextOffsetBytes < 854);
        assert.match(p.text, /maxBytes: 850/);
        const original = Buffer.from(noisyText).subarray(4, p.nextOffsetBytes).toString("utf8");
        assert.ok(p.text.startsWith(original));
      }
    }
  }
  assert.throws(() => selectByteBudgetedPosts(posts, { maxTotalBytes: 1 }), RangeError);
});

function pagingFixture(t) {
  const f = fixture(t);
  const { rt, swarmId } = f;
  rt.board.addMemberRecord(swarmId, { name: "reader", sandbox: "read-only", read_seq: 0 });
  const posts = [1, 2, 3, 4, 5].map((n) => rt.board.appendPost(swarmId, {
    agent: "writer", text: `row-${n} @coordinator ${noisyText}END-${n}`,
  }));
  const workerRead = async (args) => {
    const out = await rt._handleWorkerToolCall(swarmId, "reader", "read_board", args);
    assert.equal(out.success, true, out.text);
    if (args.maxTotalBytes != null) {
      assert.ok(Buffer.byteLength(out.text) <= args.maxTotalBytes, `worker envelope exceeds ${args.maxTotalBytes} B`);
    }
    return JSON.parse(out.text);
  };
  return { ...f, posts, workerRead };
}

function listedSeqs(text) {
  return [...text.matchAll(/^#(\d+)\s/gm)].map((m) => Number(m[1]));
}

test("worker reads page forward, backward and by sequence without consuming deferred rows", async (t) => {
  const { rt, swarmId, session, posts, workerRead } = pagingFixture(t);
  const { reader } = session.members;
  for (const mode of [
    { compact: true }, { full: true }, { summary: true }, { compact: true, maxPostChars: 64 },
    { compact: true, full: true, offsetBytes: 7, maxBytes: 900 },
    { full: true, offsetBytes: 9, maxBytes: 900 },
  ]) {
    const maxTotalBytes = mode.summary ? 180 : 550;
    const args = { ...mode, maxTotalBytes };
    rt.board.updateMember(swarmId, "reader", { read_seq: 0 });
    const newest = await workerRead(args);
    assert.equal(newest.messages.at(-1).seq, 5);
    assert.equal(newest.beforeSeq, newest.messages[0].seq);
    assert.ok(newest.hasMore);
    assert.ok(jsonBytes(newest.messages) <= maxTotalBytes);
    assert.equal(reader.read_seq, 0, "newest-first cut must not consume older unseen posts");
    const older = await workerRead({ ...args, beforeSeq: newest.beforeSeq });
    assert.equal(older.messages.at(-1).seq, newest.beforeSeq - 1);
    assert.ok(jsonBytes(older.messages) <= maxTotalBytes);
    assert.equal(reader.read_seq, 0, "beforeSeq history is cursor-neutral");
    let since = 0;
    const seen = [];
    while (since < 5) {
      const page = await workerRead({ ...args, since });
      assert.ok(page.messages.length > 0);
      assert.ok(jsonBytes(page.messages) <= maxTotalBytes, JSON.stringify(mode));
      assert.equal(page.nextSince, page.messages.at(-1).seq);
      assert.ok(page.nextSince > since);
      assert.equal(reader.read_seq, page.nextSince);
      if (page.nextSince < 5) assert.equal(page.hasMore, true);
      if (mode.summary) for (const row of page.messages) assert.doesNotMatch(row.summary, /[\r\n]/);
      seen.push(...page.messages.map((m) => m.seq));
      since = page.nextSince;
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  }
  rt.board.updateMember(swarmId, "reader", { read_seq: 1 });
  const limited = await workerRead({ compact: true, limit: 2, maxTotalBytes: 25_000 });
  assert.deepEqual(limited.messages.map((m) => m.seq), [4, 5]);
  assert.equal(limited.beforeSeq, 4, "propagate board limit even without a byte cut");
  const history = await workerRead({ compact: true, beforeSeq: 4, limit: 2, maxTotalBytes: 25_000 });
  assert.deepEqual(history.messages.map((m) => m.seq), [2, 3]);
  assert.equal(history.beforeSeq, 2);

  rt.board.updateMember(swarmId, "reader", { read_seq: 1 });
  for (const compact of [false, true]) {
    let rebuilt = "";
    let offsetBytes = 0;
    const original = posts[3].text;
    while (offsetBytes !== null) {
      const page = await workerRead({ seqs: [4], compact, full: true, offsetBytes, maxBytes: 900, maxTotalBytes: 640 });
      assert.equal(page.messages.length, 1);
      assert.ok(jsonBytes(page.messages) <= 640);
      const [part] = page.messages;
      assert.equal(part.offsetBytes, offsetBytes);
      assert.equal(part.totalBytes, Buffer.byteLength(original));
      assert.ok(part.returnedBytes > 0 && part.returnedBytes <= 900);
      assert.equal(part.truncated, part.nextOffsetBytes !== null);
      if (part.truncated) {
        assert.equal(part.nextOffsetBytes, offsetBytes + part.returnedBytes);
        assert.match(part.text, /maxBytes: 900/);
      }
      const body = Buffer.from(part.text).subarray(0, part.returnedBytes).toString("utf8");
      assert.ok(!body.includes("\uFFFD"));
      rebuilt += body;
      offsetBytes = part.nextOffsetBytes;
      assert.equal(reader.read_seq, 1);
    }
    assert.equal(rebuilt, original);
  }
  const targeted = await workerRead({ seqs: [4], full: true });
  assert.equal(targeted.messages[0].text, posts[3].text);
  const empty = await workerRead({ seqs: [], compact: true, maxTotalBytes: 420 });
  assert.deepEqual(empty.messages, []);
  const status = await workerRead({ status: true, compact: true, maxTotalBytes: 420 });
  assert.ok(status.members.some((m) => m.name === "reader" && m.read === 1));
  assert.equal(reader.read_seq, 1);
  assert.equal(fs.existsSync(path.join(session.dir, "artifacts")), false);
  assert.deepEqual(readRows(path.join(session.dir, "board.jsonl")).map((p) => p.text), posts.map((p) => p.text));
});

test("MCP reads and waits respect escaped byte budgets, continuations and coordinator cursors", async (t) => {
  const { rt, swarmId, session, posts } = pagingFixture(t);
  const { coordinator } = session.members;
  const read = async (args, tool = "codex_read_board") => {
    const result = await executeTool(rt, tool, { swarmId, ...args });
    const text = toolText(result);
    const header = text.slice(0, text.indexOf("\n"));
    const body = text.slice(text.indexOf("\n") + 1);
    if (args.maxTotalBytes) {
      assert.ok(jsonBytes(body) <= args.maxTotalBytes, `${tool} rendered ${jsonBytes(body)} B for ${JSON.stringify(args)}`);
      assert.ok(!body.includes("\uFFFD"));
    }
    return { header, body, seqs: listedSeqs(body) };
  };
  for (const args of [
    { compact: true, maxTotalBytes: 360 },
    { full: true, maxTotalBytes: 390 },
    { summary: true, maxTotalBytes: 160 },
    { offsetBytes: 7, maxBytes: 900, full: true, maxTotalBytes: 410 },
  ]) {
    rt.board.updateMember(swarmId, "coordinator", { read_seq: 0 });
    const newest = await read(args);
    assert.deepEqual(newest.seqs, [5]);
    assert.match(newest.header, /beforeSeq=#5/);
    assert.equal(coordinator.read_seq, 0);
    const older = await read({ ...args, beforeSeq: 5 });
    assert.deepEqual(older.seqs, [4]);
    assert.match(older.header, /beforeSeq=#4/);
    assert.equal(coordinator.read_seq, 0);
    if (args.summary) assert.doesNotMatch(newest.body, /[\r\n]/);
    if (args.maxBytes) assert.match(newest.body, /maxBytes: 900/);
    for (const tool of ["codex_read_board", "codex_swarm_wait"]) {
      rt.board.updateMember(swarmId, "coordinator", { read_seq: 0 });
      for (let since = 0; since < posts.length; since++) {
        const page = await read({ ...args, since, ...(tool === "codex_swarm_wait" && { timeoutSec: 1 }) }, tool);
        assert.deepEqual(page.seqs, [since + 1]);
        assert.equal(coordinator.read_seq, since + 1);
        if (since + 1 < posts.length) assert.ok(page.header.includes(`nextSince=#${since + 1}`));
        if (args.summary) assert.doesNotMatch(page.body, /[\r\n]/);
      }
    }
  }
  rt.board.updateMember(swarmId, "coordinator", { read_seq: 1 });
  const history = await read({ beforeSeq: 5, limit: 2, full: true });
  assert.deepEqual(history.seqs, [3, 4]);
  assert.match(history.header, /beforeSeq=#3/);
  assert.equal(coordinator.read_seq, 1);
  assert.deepEqual((await read({ seqs: [] })).seqs, []);
  assert.deepEqual((await read({ seqs: [4, 5], beforeSeq: 5 })).seqs, [4]);
  assert.equal(coordinator.read_seq, 1);
  const full = await read({ seqs: [4], full: true });
  assert.ok(full.body.endsWith(posts[3].text));
  const cut = await read({ seqs: [4], offsetBytes: 0, maxBytes: 900, maxTotalBytes: 450, full: true });
  const pointer = /offsetBytes: (\d+), maxBytes: 900/.exec(cut.body);
  assert.ok(pointer);
  const offsetBytes = Number(pointer[1]);
  assert.ok(offsetBytes > 0 && offsetBytes < 900);
  const tail = await read({ seqs: [4], offsetBytes, full: true });
  const stripPrefix = (text) => text.replace(/^#[^\n]+? @writer: /, "");
  assert.equal(stripPrefix(cut.body).split("\n… [truncated ")[0] + stripPrefix(tail.body), posts[3].text);
  assert.equal(coordinator.read_seq, 1);
  assert.equal(fs.existsSync(path.join(session.dir, "artifacts")), false);
});

test("unrepresentable board budgets fail without committing worker, coordinator or wait cursors", async (t) => {
  const { rt, swarmId, session } = pagingFixture(t);
  for (const mode of [{ compact: true }, { summary: true }, { full: true, maxBytes: 50 }]) {
    const args = { ...mode, since: 0, maxTotalBytes: 1 };
    const result = await rt._handleWorkerToolCall(swarmId, "reader", "read_board", args);
    assert.equal(result.success, false);
    assert.match(result.text, /budget|maxTotalBytes/i);
    assert.equal(session.members.reader.read_seq, 0);
    for (const tool of ["codex_read_board", "codex_swarm_wait"]) {
      await assert.rejects(executeTool(rt, tool, { ...args, swarmId }), /budget|maxTotalBytes/i);
      assert.equal(session.members.coordinator.read_seq, 0);
    }
  }
  for (const args of [{ status: true, maxTotalBytes: 10 }, { maxBytes: 0 }, { maxPostChars: -1 }, { offsetBytes: -1 }]) {
    const rejected = await rt._handleWorkerToolCall(swarmId, "reader", "read_board", args);
    assert.equal(rejected.success, false);
    assert.equal(session.members.reader.read_seq, 0);
  }
});

// ---------------------------------------------------------------------------
// 5. Custom-provider effort clamp ordering + requested/sent/observedEffort
// ---------------------------------------------------------------------------

test("5. custom-provider effort clamp ordering (applied LAST despite local catalog slug collision) & effort telemetry", async (t) => {
  const dir = mkTmp(t, "cs-v081-eff-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  const fakeCodexHome = path.join(dir, "codex-home");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);
  fs.mkdirSync(fakeCodexHome);

  // Poison local catalog with a slug collision claiming openai/gpt-oss-120b only supports ["max"]!
  const catPath = path.join(fakeCodexHome, "cat.json");
  fs.writeFileSync(path.join(fakeCodexHome, "config.toml"), `model = "openai/gpt-oss-120b"\nmodel_catalog_json = ${JSON.stringify(catPath.replaceAll("\\", "/"))}\n`);
  fs.writeFileSync(catPath, JSON.stringify({
    models: [{ slug: "openai/gpt-oss-120b", supported_reasoning_levels: [{ effort: "max" }] }],
  }));

  assert.deepEqual(PROVIDER_SUPPORTED_EFFORTS, ["low", "medium", "high"]);
  assert.equal(clampProviderEffort("xhigh", "hf"), "high");
  assert.equal(clampProviderEffort("max", "ollama"), "high");
  assert.equal(clampProviderEffort("persistent", "lmstudio"), "high");
  assert.equal(clampProviderEffort("ultra", "local"), "high");
  assert.equal(clampProviderEffort("low", "hf"), "low");
  assert.equal(clampProviderEffort("xhigh", null), "xhigh");

  // Default OpenAI provider sees local catalog -> resolves "high" -> "max"
  assert.equal(resolveCodexEffort("high", "openai/gpt-oss-120b", { codexHome: fakeCodexHome }), "max");
  // Custom providers bypass local catalog slug collision and clamp LAST -> "high" (NEVER "max")!
  for (const prov of ["hf", "ollama", "lmstudio", "local"]) {
    assert.equal(resolveCodexEffort("xhigh", "openai/gpt-oss-120b", { codexHome: fakeCodexHome, modelProvider: prov }), "high");
    assert.equal(resolveCodexEffort("high", "openai/gpt-oss-120b", { codexHome: fakeCodexHome, modelProvider: prov }), "high");
    assert.equal(resolveCodexEffort("medium", "openai/gpt-oss-120b", { codexHome: fakeCodexHome, modelProvider: prov }), "medium");
  }

  // Exercise the final RPC payload as well as the pure exec command line.
  const rpcLog = path.join(dir, "rpc.log");
  withEnv(t, { MOCK_RPC_LOG: rpcLog, HF_TOKEN: "hf_testEffortClampToken1234567890" });

  const rt = makeRuntime(t, dataDir, binDir, { codexHome: fakeCodexHome });
  const meta = rt.setTitle({ title: "Effort Clamp E2E", cwd: workDir, contextId: "ctx-eff" });
  for (const provider of ["hf", "ollama", "lmstudio", "local"]) {
    const model = "openai/gpt-oss-120b";
    const pureArgs = buildPureExecArgs({
      cwd: workDir, model, modelProvider: provider, effort: "xhigh", codexHome: fakeCodexHome,
      lastMessageFile: path.join(dir, "out.md"),
    });
    assert.deepEqual(pureArgs.filter((s) => s.startsWith("model_reasoning_effort=")), ["model_reasoning_effort=high"]);
    const name = `w-${provider}-eff`;
    rt.addWorkers(meta.swarmId, "coordinator", {
      name, model: `${provider}/${model}`, effort: "xhigh",
      brief: "[[REPLY:@coordinator [done] effort-clamped]]",
    });
    const member = await waitUntilIdle(rt, meta.swarmId, name);
    const rec = terminalRecord(dataDir, name, "succeeded");
    assert.equal(rec.requestedEffort, "xhigh");
    assert.equal(rec.sentEffort, "high");
    assert.equal(rec.modelProvider, provider);
    const calls = readRows(rpcLog);
    const turns = calls.filter((c) => c.method === "turn/start" && c.params.threadId === member.threadId);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].params.effort, "high");
    assert.equal(turns[0].params.model, model);
    assert.deepEqual(calls.find((c) => c.method === "thread/start" && c.params.modelProvider === provider).params.dynamicTools, getCodexDynamicTools());
  }
});

// ---------------------------------------------------------------------------
// 6. Late-turnId startup cancel, bounded retry replay, Phase A terminal telemetry
// ---------------------------------------------------------------------------

test("6. late-turnId startup cancel, bounded retry replay, and Phase A terminal telemetry (dispatchId, failedOrPausedUsage, topTokenConsumers)", async (t) => {
  const dir = mkTmp(t, "cs-v081-tel-");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir);

  // 1) Late-turnId startup cancellation: interrupt arrives while startTurn() RPC is in flight -> immediately calls interruptTurn(lateTurnId)
  const interruptedCalls = [];
  let releaseStartTurn;
  const startTurnInFlight = new Promise((r) => { releaseStartTurn = r; });
  let startTurnEntered;
  const enteredPromise = new Promise((r) => { startTurnEntered = r; });

  const fakeAppServer = stubAppServer({
    async startThread() {
      this.loadedThreads.add("th-late");
      return { threadId: "th-late", model: "gpt-6.3-astra", procGeneration: 1 };
    },
    async startTurn() {
      startTurnEntered();
      await startTurnInFlight;
      return { turnId: "turn-late-999", sentEffort: "medium", observedEffort: "medium" };
    },
    async interruptTurn(req) {
      interruptedCalls.push(req);
      return {};
    },
  });

  const rt = new SwarmRuntime(dataDir, { appServer: fakeAppServer });
  onCleanup(t, async () => { await rt.close(); });
  const meta = rt.setTitle({ title: "Late Cancel & Retry Bounds", cwd: workDir, contextId: "ctx-late" });
  const swarmId = meta.swarmId;

  rt.addWorkers(swarmId, "coordinator", { name: "w-late", brief: "Cancel me during startTurn" });
  await enteredPromise;
  await rt.interruptWorker(swarmId, "coordinator", { name: "w-late" });
  releaseStartTurn();

  await waitUntilIdle(rt, swarmId, "w-late");
  assert.equal(interruptedCalls.length, 1, "late turnId arriving after cancel must immediately call interruptTurn");
  assert.deepEqual(interruptedCalls[0], { threadId: "th-late", turnId: "turn-late-999" });

  // Verify terminal telemetry emitted once with dispatchId & terminalReason
  assert.equal(terminalRecord(dataDir, "w-late", "paused").terminalReason, "interrupted");

  // 2) Bounded retry replay on large pure prompt (>32KB): capped at 1 retry (2 total attempts) even when CODEX_SWARM_MAX_RETRIES=3
  withEnv(t, { CODEX_SWARM_RETRY_BASE_MS: "10", CODEX_SWARM_MAX_RETRIES: "3" });

  let pureAttempts = 0;
  const rtRetry = new SwarmRuntime(path.join(dir, "data-retry"), {
    dshDriver: {
      supportsSteer: false,
      async runTurn() {
        pureAttempts++;
        return {
          status: "failed",
          error: { message: "502 upstream overloaded" },
          finalAnswer: "",
          usage: { inputTokens: 1000, cachedInputTokens: 200, cacheCreationTokens: 50, outputTokens: 20, totalTokens: 1020 },
        };
      },
      async close() {},
    },
  });
  onCleanup(t, async () => { await rtRetry.close(); });
  const mRetry = rtRetry.setTitle({ title: "Bounded Retry", cwd: workDir, contextId: "ctx-retry" });
  rtRetry.addWorkers(mRetry.swarmId, "coordinator", {
    name: "w-big-pure",
    harness: "dsh",
    pure: true,
    brief: "HUGE_PURE_BRIEF " + "P".repeat(36 * 1024),
  });
  await waitFor(() => {
    const m = rtRetry.board.sessions.get(mRetry.swarmId).members["w-big-pure"];
    return m.state === "waiting" && m.lastError !== null;
  });
  assert.equal(pureAttempts, 2, "large pure prompt (>32KB) must bound retries to 1 (2 attempts total, not 4)");
  const failed = terminalRecord(rtRetry.dataDir, "w-big-pure", "failed");
  assert.equal(failed.retryCount, 1);
  assert.deepEqual(failed.attempts.map((a) => a.strategy), ["initial", "replay"]);
  assert.equal(failed.cacheCreationTokens, 100);
  assert.equal(failed.usage.input_tokens, 2000);
  assert.equal(failed.usage.output_tokens, 40);

  // 3) Phase A telemetry aggregation: cacheCreationTokens, avgPromptBytes/maxPromptBytes, failedOrPausedUsage, topTokenConsumers
  const telData = path.join(dir, "tel-agg");
  const now = Date.now();
  const iso = (ms) => new Date(now - 30_000 + ms).toISOString();
  recordTurn(telData, {
    swarmId: "sw-agg", workerName: "heavy-ok", turn: 1, dispatchId: "d1", attempt: 1, attempts: [{ attempt: 1 }],
    terminalReason: "completed", outcome: "succeeded", finishedAt: iso(1000),
    usage: { input_tokens: 10000, cached_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 1000 },
    usageIsDelta: true, renderedPromptBytes: 4000, rawPromptBytes: 12000, compress: false,
  });
  recordTurn(telData, {
    swarmId: "sw-agg", workerName: "failed-burner", turn: 1, dispatchId: "d2", attempt: 2, attempts: [{ attempt: 1 }, { attempt: 2 }],
    terminalReason: "transient", outcome: "failed", errorKind: "transient", finishedAt: iso(2000),
    usage: { input_tokens: 6000, cached_input_tokens: 1000, cache_creation_input_tokens: 300, output_tokens: 400, reasoning_output_tokens: 100 },
    usageIsDelta: true, renderedPromptBytes: 8000, rawPromptBytes: 8000, compress: false,
  });
  // Second dispatch on same turn number (different dispatchId) must NOT overwrite d2
  recordTurn(telData, {
    swarmId: "sw-agg", workerName: "failed-burner", turn: 1, dispatchId: "d3", attempt: 1,
    terminalReason: "interrupted", outcome: "paused", finishedAt: iso(3000),
    usage: { input_tokens: 1000, cached_input_tokens: 500, cache_creation_input_tokens: 100, output_tokens: 50 },
    usageIsDelta: true, renderedPromptBytes: 2000, rawPromptBytes: 2000, compress: false,
  });

  const sum = summarizeTelemetry(telData, { days: 1 });
  assert.equal(sum.counts.turns, 3, "distinct dispatchId records on same turn must not collide");
  assert.equal(sum.totals.cacheCreationTokens, 900);
  assert.equal(sum.tokens.cacheCreationTokens, 900);
  assert.equal(sum.totals.maxPromptBytes, 8000);
  assert.equal(sum.totals.avgPromptBytes, Math.round((4000 + 8000 + 2000) / 3));
  assert.equal(sum.failedOrPausedUsage.turns, 2);
  assert.equal(sum.failedOrPausedUsage.inputTokens, 7000);
  assert.equal(sum.failedOrPausedUsage.cachedInputTokens, 1500);
  assert.equal(sum.failedOrPausedUsage.cacheCreationTokens, 400);
  assert.equal(sum.failedOrPausedUsage.uncachedInputTokens, 5500);
  assert.equal(sum.failedOrPausedUsage.outputTokens, 450);
  assert.equal(sum.failedOrPausedUsage.reasoningTokens, 100);
  assert.equal(sum.topTokenConsumers.length, 2);
  assert.equal(sum.topTokenConsumers[0].workerName, "heavy-ok");
  assert.equal(sum.topTokenConsumers[0].billableTokens, 9000); // 8000 uncached + 1000 out
  assert.equal(sum.topTokenConsumers[1].workerName, "failed-burner");
  assert.equal(sum.topTokenConsumers[1].billableTokens, 5950); // 5500 uncached + 450 out

  const formatted = formatTelemetrySummary(sum);
  assert.match(formatted, /cacheCreate=900/);
  assert.match(formatted, /Failed\/Paused: 2 turn\(s\)/);
  assert.match(formatted, /Top consumers: @heavy-ok/);
});

test("telemetry deduplicates dispatch IDs and ID-less backfill without hiding distinct dispatches", (t) => {
  const dataDir = mkTmp(t, "cs-v081-dedup-");
  const base = { swarmId: "sw-history", workerName: "same", turn: 1, usageIsDelta: true, compress: false };
  const add = (dispatchId, inputTokens) => recordTurn(dataDir, { ...base, dispatchId, usage: { inputTokens } });
  add("one", 11);
  add("one", 11);
  add("two", 22);
  recordTurn(dataDir, { ...base, turn: 2, usage: { inputTokens: 33 } });
  const backfill = [
    { ...base, usage: { input_tokens: 6000 } }, // Legacy row lacks both source and dispatchId.
    { ...base, dispatchId: "one", usage: { input_tokens: 6000 } }, // Same dispatch as the live row.
    { ...base, dispatchId: "historical", usage: { input_tokens: 55 } }, // Distinct dispatch on turn 1.
    { ...base, turn: 2, source: "backfill", usage: { input_tokens: 9000 } },
    { ...base, turn: 3, source: "backfill", usage: { input_tokens: 44 } },
  ];
  fs.writeFileSync(path.join(telemetryDir(dataDir), "turns-backfill.jsonl"), backfill.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const all = summarizeTelemetry(dataDir, { days: 0 });
  assert.equal(all.counts.turns, 5);
  assert.equal(all.counts.ledgerTurns, 3);
  assert.equal(all.counts.backfillTurns, 2);
  assert.equal(all.tokens.inputTokens, 165);
  const live = summarizeTelemetry(dataDir, { days: 0, includeBackfill: false });
  assert.equal(live.counts.turns, 3);
  assert.equal(live.tokens.inputTokens, 66);
});

test("interruption during startThread wins over a late RPC timeout without a retry", async (t) => {
  withEnv(t, { CODEX_SWARM_RETRY_BASE_MS: "1", CODEX_SWARM_MAX_RETRIES: "3" });
  let starts = 0, turns = 0, failStart;
  const appServer = stubAppServer({
    async startThread() {
      if (++starts > 1) throw new Error("unexpected retry");
      return new Promise((_, reject) => { failStart = reject; });
    },
    async startTurn() { turns++; throw new Error("unexpected turn"); },
  });
  const { rt, dataDir, session, swarmId } = fixture(t, { appServer });
  rt.addWorkers(swarmId, "coordinator", { name: "opening", brief: "cancel before thread/start resolves" });
  await waitFor(() => failStart);
  await rt.interruptWorker(swarmId, "coordinator", { name: "opening" });
  failStart(new Error("RPC timeout (500ms) on thread/start"));
  const m = await waitUntilIdle(rt, swarmId, "opening");
  assert.equal(starts, 1);
  assert.equal(turns, 0);
  assert.equal(m.deliveredSeq || 0, 0);
  assert.ok(!m.lastError);
  assert.equal(terminalRecord(dataDir, m.name, "paused").terminalReason, "interrupted");
  assert.equal(session.posts.filter((p) => p.agent === "monitor").length, 0);
});

test("a rejected turn/start replays the entire assignment on its open thread and early completion never interrupts", async (t) => {
  withEnv(t, { CODEX_SWARM_RETRY_BASE_MS: "1", CODEX_SWARM_MAX_RETRIES: "2" });
  const received = [], interrupts = [], delivered = [];
  const appServer = stubAppServer({
    async startTurn({ threadId, text }) {
      received.push({ threadId, text });
      delivered.push(session.members.replay.deliveredSeq || 0);
      if (received.length === 1) throw new Error("502 upstream overloaded");
      // A stale early event must not satisfy this turn. A matching completion
      // may arrive before the turn/start response on a fast local server.
      emitCompletion(this, threadId, "stale", { status: "failed", error: { message: "wrong turn" } });
      emitCompletion(this, threadId, "accepted", { reasoningEffort: "low" });
      // A matching usage event can follow completion before the RPC resolves.
      this.emit("thread/tokenUsage/updated", {
        threadId, turnId: "accepted", tokenUsage: { total: { inputTokens: 950, outputTokens: 250 } },
      }, { procGeneration: 1 });
      return { turnId: "accepted", sentEffort: "medium" };
    },
    async interruptTurn(req) { interrupts.push(req); },
  });
  const { rt, dataDir, session, swarmId } = fixture(t, { appServer });
  const brief = "ASSIGNMENT_BEGIN " + "中".repeat(24_000) + " ASSIGNMENT_END";
  rt.addWorkers(swarmId, "coordinator", { name: "replay", brief, effort: "medium", maxTurnTokens: 1000 });
  const m = await waitUntilIdle(rt, swarmId, "replay");
  assert.equal(received.length, 2);
  assert.ok(received[0].text.endsWith(brief));
  assert.deepEqual(received[1], received[0]);
  assert.deepEqual(delivered, [0, 0]);
  assert.ok(m.deliveredSeq >= 1);
  assert.deepEqual(interrupts, []);
  const rec = terminalRecord(dataDir, m.name, "succeeded");
  assert.deepEqual(rec.attempts.map((a) => a.strategy), ["initial", "replay"]);
  assert.equal(rec.usage.input_tokens + rec.usage.output_tokens, 1200);
  assert.ok(!rt.board.readTranscript(swarmId, m.name).some((r) => r.kind === "max_turn_tokens"));
  assert.equal(rec.renderedPromptBytes, 2 * Buffer.byteLength(received[0].text));
  assert.equal(rec.observedEffort, "low");
});

test("an accepted turn with progress uses a compact retry and accounts for both attempts", async (t) => {
  withEnv(t, { CODEX_SWARM_RETRY_BASE_MS: "1", CODEX_SWARM_MAX_RETRIES: "2" });
  const prompts = [];
  const appServer = stubAppServer({
    async startTurn({ threadId, text }) {
      prompts.push(text);
      const turnId = `try-${prompts.length}`;
      setImmediate(() => {
        this.emit("item/completed", { threadId, turnId, item: { type: "agentMessage", text: "progress" } });
        this.emit("thread/tokenUsage/updated", {
          threadId, turnId, tokenUsage: { total: { inputTokens: 700 * prompts.length, outputTokens: 70 * prompts.length } },
        });
        emitCompletion(this, threadId, turnId, prompts.length === 1
          ? { status: "failed", error: { message: "502 upstream overloaded" } }
          : {});
      });
      return { turnId };
    },
  });
  const { rt, swarmId, dataDir } = fixture(t, { appServer });
  rt.addWorkers(swarmId, "coordinator", { name: "resumable", brief: "LARGE_BRIEF " + "Z".repeat(70_000) });
  const m = await waitUntilIdle(rt, swarmId, "resumable");
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0].includes("LARGE_BRIEF"));
  assert.ok(!prompts[1].includes("LARGE_BRIEF") && Buffer.byteLength(prompts[1]) < 1000);
  const rec = terminalRecord(dataDir, m.name, "succeeded");
  assert.deepEqual(rec.attempts.map((a) => a.strategy), ["initial", "resume_retry"]);
  assert.equal(rec.usage.input_tokens, 1400);
  assert.equal(rec.usage.output_tokens, 140);
  assert.equal(rec.renderedPromptBytes, Buffer.byteLength(prompts.join("")));
});

test("retry slot lock exhaustion leaves a single terminal record, no busy worker and no lost usage", async (t) => {
  withEnv(t, { CODEX_SWARM_RETRY_BASE_MS: "1", CODEX_SWARM_MAX_RETRIES: "2" });
  const dshDriver = {
    supportsSteer: false,
    async runTurn() {
      return { status: "failed", error: { message: "502 overloaded" }, usage: { inputTokens: 777, outputTokens: 22 } };
    },
    async close() {},
  };
  const { rt, swarmId, dataDir } = fixture(t, { dshDriver });
  const acquire = rt.slots.acquire.bind(rt.slots);
  let admissions = 0;
  rt.slots.acquire = async (...args) => {
    if (++admissions === 1) return acquire(...args);
    throw Object.assign(new Error("test slot lock timeout"), { code: "LOCK_TIMEOUT" });
  };
  // Run one dispatch in isolation to inspect the result before the scheduler
  // can re-admit its restored prompt as a new dispatch.
  const m = rt.board.addMemberRecord(swarmId, { name: "locked", harness: "dsh", sandbox: "read-only" });
  const ws = rt._ws(swarmId, m.name);
  ws.initialPrompt = "one failed attempt";
  assert.equal(await rt._executeTurnWithRetry(swarmId, m.name, ws), "lock_backoff");
  assert.ok(admissions > 2, "the retry must exercise bounded lock backoff");
  assert.equal(m.turns, 1);
  assert.equal(m.state, "waiting");
  assert.ok(!m.retrying && !m.nextRetryAt && !m.queueReason);
  assert.equal(ws.initialPrompt, "one failed attempt");
  assert.equal(rt.slots.stats().active, 0);
  const rec = terminalRecord(dataDir, m.name, "paused");
  assert.equal(rec.terminalReason, "lock_timeout");
  assert.equal(rec.attempts.length, 1);
  assert.equal(rec.usage.input_tokens, 777);
  assert.equal(rec.usage.output_tokens, 22);

  // A new dispatch after the lock clears must not reset the retry allowance.
  rt.slots.acquire = acquire;
  assert.equal(await rt._executeTurnWithRetry(swarmId, m.name, ws), "done");
  assert.equal(m.turns, 3, "the two retry slots include the re-admitted attempt");
  const records = turnRecords(dataDir, m.name);
  assert.deepEqual(records.map((row) => row.outcome), ["paused", "failed"]);
  assert.notEqual(records[0].dispatchId, records[1].dispatchId);
  assert.equal(records[1].attempts.length, 2);
  assert.equal(records[1].usage.input_tokens, 2 * 777);
  assert.equal(rt.slots.stats().active, 0);
});

test("unexpected post-turn bookkeeping failure is covered by terminal telemetry in the outer finally", async (t) => {
  const { rt, swarmId, dataDir } = fixture(t, {
    dshDriver: {
      supportsSteer: false,
      async runTurn() { return { status: "completed", usage: { inputTokens: 400, outputTokens: 9 } }; },
      async close() {},
    },
  });
  const name = "bookkeeping";
  rt.board.addMemberRecord(swarmId, { name, harness: "dsh", sandbox: "read-only" });
  const ws = rt._ws(swarmId, name);
  ws.initialPrompt = "throw after worker completion";
  const update = rt.board.updateMember.bind(rt.board);
  let injected = false;
  rt.board.updateMember = (id, member, patch, ...rest) => {
    if (!injected && member === name && patch.parked_on) {
      injected = true;
      throw new Error("injected post-turn failure");
    }
    return update(id, member, patch, ...rest);
  };
  assert.equal(await rt._executeTurnWithRetry(swarmId, name, ws), "done");
  assert.ok(injected);
  assert.equal(rt.slots.stats().active, 0);
  const rec = terminalRecord(dataDir, name, "failed");
  assert.equal(rec.terminalReason, "dispatch_error");
  assert.match(rec.errorMessage, /injected post-turn failure/);
  assert.equal(rec.usage.input_tokens, 400);
  assert.equal(rec.usage.output_tokens, 9);
});

for (const guard of ["max_turn_tokens", "max_turn_duration_ms"]) {
  test(`${guard} warns once off-board, interrupts once, and records a paused dispatch`, async (t) => {
    const interrupts = [];
    const appServer = stubAppServer({
      async startTurn() { return { turnId: "bounded" }; },
      async interruptTurn({ threadId, turnId }) {
        interrupts.push(turnId);
        emitCompletion(this, threadId, turnId, { status: "interrupted" });
      },
    });
    const byTokens = guard === "max_turn_tokens";
    const opts = byTokens ? { maxTurnTokens: 1000 } : { maxTurnDurationMs: 1000 };
    const { rt, dataDir, swarmId, session } = fixture(t, { appServer }, opts);
    const name = "bounded";
    rt.addWorkers(swarmId, "coordinator", { name, brief: "stay inside the budget" });
    await waitFor(() => rt.workers.get(`${swarmId}:${name}`)?.active?.turnId === "bounded");
    const transcript = () => rt.board.readTranscript(swarmId, name).filter((r) => r.kind === guard);
    if (byTokens) {
      const usage = (inputTokens, turnId = "bounded", procGeneration = 1) => appServer.emit("thread/tokenUsage/updated", {
        threadId: "th-test", turnId, tokenUsage: { total: { inputTokens, outputTokens: 100 } },
      }, { procGeneration });
      usage(1100, "previous");
      usage(1100, "bounded", 0);
      assert.equal(session.members[name].usage?.inputTokens ?? 0, 0, "stale totals must not pollute live accounting");
      assert.deepEqual(interrupts, []);
      usage(699);
      assert.equal(transcript().length, 0);
      usage(700);
      usage(750);
      assert.deepEqual(transcript().map((r) => r.type), ["guardrail_warn"]);
      assert.deepEqual(interrupts, []);
      usage(900);
    }
    await waitUntilIdle(rt, swarmId, name);
    assert.deepEqual(interrupts, ["bounded"]);
    assert.deepEqual(transcript().map((r) => r.type), ["guardrail_warn", "guardrail_stop"]);
    assert.deepEqual(session.posts.map((p) => p.kind), ["brief"]);
    const rec = terminalRecord(dataDir, name, "paused");
    assert.equal(rec.terminalReason, guard);
    assert.equal(rec.attempts.length, 1);
    if (byTokens) {
      assert.equal(rec.usage.input_tokens, 900);
      assert.equal(rec.usage.output_tokens, 100);
    }
  });
}

// Exercise the real driver parsers. The only usage frame arrives at completion,
// and the driver also returns those totals to the runtime when it settles.
for (const harness of ["claude", "codex"]) {
  test(`${harness === "codex" ? "pure Codex" : "Claude"} terminal usage over maxTurnTokens keeps the final post and one successful dispatch`, async (t) => {
    const answer = `${harness} finished the assignment`;
    const usage = { input_tokens: 950, output_tokens: 250 };
    const frames = harness === "claude" ? [
      { type: "system", subtype: "init", session_id: "terminal-claude" },
      { type: "result", subtype: "success", is_error: false, session_id: "terminal-claude", result: answer, usage },
    ] : [
      { type: "thread.started", thread_id: "terminal-codex" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: answer, phase: "final_answer" } },
      { type: "turn.completed", usage },
    ];
    for (const ending of ["\n", ""]) {
      const bin = mkTmp(t);
      const script = path.join(bin, "terminal.mjs");
      const wire = frames.map((frame) => JSON.stringify(frame)).join("\n") + ending;
      fs.writeFileSync(script, `process.stdin.once("data", () => {
        process.stdout.write(${JSON.stringify(wire)}, () => process.exit(0));
      });\n`);
      const executable = makeExecutableWrapper(bin, "terminal", script);
      const opts = { [`${harness}Bin`]: executable };
      const { rt, session, swarmId, dataDir } = fixture(t, opts, { maxTurnTokens: 1000 });
      const name = ending ? "newline" : "eof";
      rt.addWorkers(swarmId, "coordinator", { name, harness, pure: harness === "codex", brief: "send the final answer" });
      const member = await waitUntilIdle(rt, swarmId, name);
      assert.equal(member.turns, 1);
      assert.deepEqual(session.posts.filter((p) => p.agent === name).map((p) => p.text), [`@coordinator ${answer}`]);
      assert.deepEqual(rt.board.readTranscript(swarmId, name).filter((r) => r.kind === "max_turn_tokens"), []);
      assert.equal(member.usage.inputTokens + member.usage.outputTokens, 1200, "terminal and returned totals count once");
      const rec = terminalRecord(dataDir, name, "succeeded");
      assert.equal(rec.terminalReason, "completed");
      assert.equal(rec.attempts.length, 1);
      assert.equal(rec.usage.input_tokens, usage.input_tokens);
      assert.equal(rec.usage.output_tokens, usage.output_tokens);
    }
  });
}

test("returned usage without a live event cannot interrupt a completed external turn", async (t) => {
  let interrupted = 0;
  const dshDriver = {
    supportsSteer: false,
    async runTurn({ signal }) {
      signal.addEventListener("abort", () => interrupted++);
      return { status: "completed", finalAnswer: "result only", usage: { inputTokens: 950, outputTokens: 250 } };
    },
    async interrupt() { interrupted++; },
    async close() {},
  };
  const { rt, swarmId, dataDir, session } = fixture(t, { dshDriver }, { maxTurnTokens: 1000 });
  rt.addWorkers(swarmId, "coordinator", { name: "result", harness: "dsh", brief: "finish" });
  await waitUntilIdle(rt, swarmId, "result");
  assert.equal(interrupted, 0);
  assert.deepEqual(session.posts.filter((p) => p.autoPosted).map((p) => p.text), ["@coordinator result only"]);
  const rec = terminalRecord(dataDir, "result", "succeeded");
  assert.equal(rec.usage.input_tokens + rec.usage.output_tokens, 1200);
});

test("failed external spawn preserves the brief and direct triggers until an accepted deliberate wake", async (t) => {
  withEnv(t, { CODEX_SWARM_MAX_RETRIES: "0" });
  const missing = path.join(mkTmp(t), "missing-dsh.exe");
  const { rt, swarmId, dataDir } = fixture(t, { dshBin: missing }, { wakeupContext: "triggers" });
  const name = "unavailable";
  const brief = "INITIAL_BRIEF " + "B".repeat(2500) + " BRIEF_END";
  rt.addWorkers(swarmId, "coordinator", { name, harness: "dsh", brief });
  const m = await waitUntilIdle(rt, swarmId, name);
  assert.match(m.lastError.message, /not available|not found|spawn|ENOENT/i);
  assert.equal(m.deliveredSeq || 0, 0);
  terminalRecord(dataDir, name, "failed");
  const first = rt.postMessage(swarmId, { text: "@unavailable " + "T".repeat(2500) + " FIRST_END" });
  await waitUntilIdle(rt, swarmId, name);
  assert.equal(m.deliveredSeq || 0, 0);
  assert.ok(m.read_seq < first.post.seq, "failed launch must not consume the targeted wake");
  rt.readBoard(swarmId, { viewer: name, since: 0 });
  assert.ok(m.read_seq >= first.post.seq);
  assert.equal(m.deliveredSeq || 0, 0, "reading is distinct from accepting a turn");
  const prompts = [];
  rt.drivers.dsh.runTurn = async ({ prompt, onAccepted }) => {
    prompts.push(prompt);
    onAccepted();
    return { status: "completed", finalAnswer: "recovered" };
  };
  const retry = rt.postMessage(swarmId, { text: "@unavailable recover now" });
  await waitUntilIdle(rt, swarmId, name);
  assert.equal(prompts.length, 1);
  for (const text of [brief, first.post.text, retry.post.text]) assert.ok(prompts[0].includes(text));
  assert.equal(m.deliveredSeq, retry.post.seq);
  assert.deepEqual(turnRecords(dataDir, name).map((rec) => rec.outcome), ["failed", "failed", "succeeded"]);
});

test("an external driver that rejects after reporting usage retains the burn and bounds replay", async (t) => {
  withEnv(t, { CODEX_SWARM_RETRY_BASE_MS: "1", CODEX_SWARM_MAX_RETRIES: "3" });
  const prompts = [];
  const driver = {
    supportsSteer: false,
    async runTurn({ onEvent, prompt }) {
      prompts.push(prompt);
      onEvent({ type: "usage", usage: { inputTokens: 50_000, cachedInputTokens: 100, cacheCreationTokens: 12, outputTokens: 77 } });
      throw new Error("502 upstream overloaded");
    },
    async close() {},
  };
  const { rt, dataDir, swarmId } = fixture(t, { dshDriver: driver });
  rt.addWorkers(swarmId, "coordinator", { name: "expensive", harness: "dsh", brief: "short prompt, large usage" });
  const m = await waitUntilIdle(rt, swarmId, "expensive");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], prompts[1]);
  const rec = terminalRecord(dataDir, m.name, "failed");
  assert.equal(rec.usage.input_tokens, 100_000);
  assert.equal(rec.usage.output_tokens, 154);
  assert.equal(rec.cacheCreationTokens, 24);
  const summary = summarizeTelemetry(dataDir, { days: 1 });
  assert.equal(summary.failedOrPausedUsage.inputTokens, 100_000);
  assert.equal(summary.failedOrPausedUsage.cachedInputTokens, 200);
  assert.equal(summary.failedOrPausedUsage.cacheCreationTokens, 24);
});

// ---------------------------------------------------------------------------
// 7. Spurious stall re-ping guard, DSH supportsSteer:false, Claude async steer(),
//    external driver command IDs, Pi/OMP no-op switchModel
// ---------------------------------------------------------------------------

test("7. DSH queues peer posts and trips the breaker, with consistent steer capabilities and command keys", async (t) => {
  const dir = mkTmp(t, "cs-v081-drv-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(binDir);
  fs.mkdirSync(workDir);

  // 1) supportsSteer metadata across HARNESS_META, detectHarnesses, and driver instances
  assert.equal(HARNESS_META.codex.supportsSteer, true);
  assert.equal(HARNESS_META.claude.supportsSteer, true);
  assert.equal(HARNESS_META.pi.supportsSteer, true);
  assert.equal(HARNESS_META.omp.supportsSteer, true);
  assert.equal(HARNESS_META.dsh.supportsSteer, false);

  const claudeBin = makeExecutableWrapper(binDir, "claude-mock", MOCK_CLAUDE);
  const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);
  const piBin = makeExecutableWrapper(binDir, "pi-mock", MOCK_PI_RPC);
  const detected = detectHarnesses({ claudeBin, dshBin, piBin });
  assert.equal(detected.claude.supportsSteer, true);
  assert.equal(detected.dsh.supportsSteer, false);

  // 2) ClaudeDriver.steer() returns a Promise<boolean> and resolves false on closed/missing worker
  const cDrv = new ClaudeDriver({ claudeBin });
  const missSteer = cDrv.steer("nonexistent", "hello");
  assert.equal(typeof missSteer?.then, "function", "ClaudeDriver.steer must return a Promise");
  assert.equal(await missSteer, false);

  // 3) DSH supportsSteer:false -> never counted in steered while working AND increments peerWakeStreak -> trips breaker
  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Drivers & Stall Guard", cwd: workDir, contextId: "ctx-drv", maxPeerWakes: 2 });
  const swarmId = meta.swarmId;
  assert.equal(rt.drivers.dsh.supportsSteer, false);
  assert.equal(rt.drivers.claude.supportsSteer, true);
  assert.equal(rt.drivers.pi.supportsSteer, true);
  assert.equal(rt.drivers.omp.supportsSteer, true);

  rt.board.addMemberRecord(swarmId, { name: "peer-a", sandbox: "read-only" });
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-dsh-busy",
    harness: "dsh",
    brief: "[[SLOW:4000]] [[REPLY:@coordinator dsh-finished]]",
  });
  await waitFor(() => rt.board.sessions.get(swarmId).members["w-dsh-busy"].state === "working");

  const r1 = rt.postMessage(swarmId, { agent: "peer-a", text: "@w-dsh-busy msg 1" });
  const r2 = rt.postMessage(swarmId, { agent: "peer-a", text: "@w-dsh-busy msg 2" });
  const r3 = rt.postMessage(swarmId, { agent: "peer-a", text: "@w-dsh-busy msg 3" });
  assert.deepEqual(r1.steered, [], "DSH supportsSteer:false must never be counted in steered");
  assert.deepEqual(r2.steered, []);
  assert.deepEqual(r3.circuitBroken, ["w-dsh-busy"], "DSH peer messages while working must trip peer breaker");
  await rt.interruptWorker(swarmId, "coordinator", { name: "w-dsh-busy" });
  await waitFor(() => rt.board.sessions.get(swarmId).members["w-dsh-busy"].state === "waiting");

  // Check the actual DSH quota classification as well as the isolated diagnoses below.
  rt.addWorkers(swarmId, "coordinator", {
    name: "w-hard-quota",
    harness: "dsh",
    brief: "[[ERROR:quota:credit balance is too low]]",
  });
  await waitFor(() => {
    const m = rt.board.sessions.get(swarmId).members["w-hard-quota"];
    return m.state === "waiting" && m.lastError?.retryable === false;
  });
  const s = rt.board.sessions.get(swarmId);
  assert.equal(s.members["w-hard-quota"].lastError.kind, "hard_quota");
  const breaker = s.posts.filter((p) => p.agent === "monitor" && /circuit breaker/.test(p.text));
  assert.equal(breaker.length, 1);
  assert.deepEqual(breaker[0].routing.wakeTargets, ["coordinator"]);
  assert.deepEqual(r1.queued, ["w-dsh-busy"]);
  assert.deepEqual(r2.queued, ["w-dsh-busy"]);
  assert.equal(s.members["w-dsh-busy"].turns, 1, "interrupt must clear queued wakes");
  assert.equal(rt.isWorkerQueued(swarmId, "w-dsh-busy"), false);

  // Isolate runtime fallback keys from the wire format tested below.
  const active = {
    swarmId, name: "peer-a", commandCount: 0, startupRitualCount: 0, progressItems: 0,
    interactiveHangSuspected: false, activeCommands: new Map(),
  };
  for (const key of ["id", "itemId", "tool_use_id", "toolCallId", "callId"]) {
    const item = { type: "commandExecution", [key]: `${key}-1`, command: "npm test" };
    rt._onItemEvent(active, "started", item);
    assert.deepEqual([...active.activeCommands.keys()], [item[key]]);
    rt._onItemEvent(active, "completed", { ...item, status: "completed", exitCode: 0 });
    assert.equal(active.activeCommands.size, 0);
  }
});

test("stall alerts route cycles and escalations to coordinator, and only re-pings to the worker", (t) => {
  // Replay a stationary board through the real monitor. CLI mode suppresses
  // dispatch while seeding unanswered posts and inspecting the emitted alerts.
  const { rt, swarmId, session } = fixture(t, { cliMode: true });
  for (const name of ["alice", "bob"]) rt.board.addMemberRecord(swarmId, { name, sandbox: "read-only" });
  const check = (caseId, target) => {
    rt.board.updateMember(swarmId, "coordinator", { read_seq: session.head });
    const alert = rt.checkStall(swarmId, { ignoreGrace: true });
    assert.equal(alert?.caseId, caseId);
    const { post } = alert;
    assert.equal(post.kind, "stall");
    assert.equal(post.routing.kind, "monitor");
    assert.equal(post.routing.suppressProseMentions, true);
    assert.deepEqual(post.routing.wakeTargets, [target]);
    assert.deepEqual(post.mentions, { all: false, members: [target], channels: [] });
    assert.equal(rt.board.doesPostWakeMember(session, "alice", post), target === "alice");
    return post;
  };
  const request = rt.postMessage(swarmId, { text: "@alice please respond" });
  assert.ok(check("reping", "alice").text.includes(`#${request.post.seq}`));
  check("escalate", "coordinator");
  rt.postMessage(swarmId, { agent: "alice", text: "@bob waiting on the review" });
  rt.postMessage(swarmId, { agent: "bob", text: "@alice waiting on the patch" });
  assert.match(check("chain", "coordinator").text, /chain deadlock/);
});

test("stall diagnoses exclude non-retryable failures, delivered posts, old interrupts and completion notices", async (t) => {
  const { rt, swarmId, session } = fixture(t, { cliMode: true });
  const add = (name, patch = {}) => rt.board.addMemberRecord(swarmId, { name, sandbox: "read-only", ...patch });
  for (const kind of ["hard_quota", "invalid_request", "permanent"]) {
    add(kind, { lastError: { kind, code: kind, retryable: false } });
    rt.postMessage(swarmId, { text: `@${kind} check status` });
  }
  add("interrupted");
  rt.postMessage(swarmId, { text: "@interrupted before interrupt" });
  await rt.interruptWorker(swarmId, "coordinator", { name: "interrupted" });
  add("delivered");
  const done = rt.postMessage(swarmId, { text: "@delivered already handled" });
  rt.board.updateMember(swarmId, "delivered", { deliveredSeq: done.post.seq });
  add("fyi");
  rt.postMessage(swarmId, { agent: "reviewer", text: "@fyi [done] for information" });
  rt.board.updateMember(swarmId, "coordinator", { read_seq: session.head });
  const diagnosis = rt.checkStall(swarmId, { ignoreGrace: true });
  assert.equal(diagnosis?.caseId, "idle", "guard must run with all workers idle");
  assert.deepEqual(diagnosis.post.mentions.members, ["coordinator"]);
  rt.postMessage(swarmId, { agent: "reviewer", text: "@fyi [done]suffix is still a request" });
  const genuine = rt.checkStall(swarmId, { ignoreGrace: true });
  assert.equal(genuine?.caseId, "reping");
  assert.deepEqual(genuine.post.routing.wakeTargets, ["fyi"]);
});

test("Claude steer awaits write acknowledgement, rejects closed or failed writes and removes listeners", async () => {
  const driver = new ClaudeDriver({ claudeBin: MOCK_CLAUDE });
  for (const scenario of ["ack", "closed", "write-error", "stream-error", "settled"]) {
    const stdin = new EventEmitter();
    let ack, written;
    stdin.writable = true;
    stdin.write = (frame, encoding, cb) => {
      written = JSON.parse(frame);
      ack = cb;
      return true;
    };
    const entry = { child: { stdin } };
    driver.activeProcs.set("live", entry);
    let resolved = false;
    const pending = driver.steer("live", "a 🚀 note").then((ok) => { resolved = true; return ok; });
    await Promise.resolve();
    assert.equal(resolved, false, "stdin.write returning true is not an acknowledgement");
    assert.equal(written.message.content, "a 🚀 note");
    if (scenario === "closed") stdin.emit("close");
    if (scenario === "stream-error") stdin.emit("error", new Error("EPIPE"));
    if (scenario === "settled") entry.settled = true;
    ack(scenario === "write-error" ? new Error("EPIPE") : null);
    assert.equal(await pending, scenario === "ack");
    assert.equal(stdin.listenerCount("error"), 0);
    assert.equal(stdin.listenerCount("close"), 0);
    driver.activeProcs.delete("live");
  }
});

for (const accepted of [true, false]) {
  test(`late ${accepted ? "accepted" : "rejected"} external steer schedules ${accepted ? "zero follow-up turns" : "one follow-up turn"}`, async (t) => {
    let finishTurn, ack;
    const prompts = [];
    const driver = {
      supportsSteer: true,
      async runTurn({ prompt, onAccepted }) {
        prompts.push(prompt);
        onAccepted();
        if (prompts.length === 1) await new Promise((resolve) => { finishTurn = resolve; });
        return { status: "completed", finalAnswer: "" };
      },
      steer() { return new Promise((resolve) => { ack = resolve; }); },
      async close() {},
    };
    const { rt, swarmId, session, dataDir } = fixture(t, { claudeDriver: driver });
    const name = "late-ack";
    rt.addWorkers(swarmId, "coordinator", { name, harness: "claude", brief: "initial brief" });
    await waitFor(() => finishTurn);
    const res = rt.postMessage(swarmId, { text: "@late-ack follow up" });
    assert.deepEqual(res.steered, [name]);
    assert.deepEqual(res.queued, []);
    finishTurn();
    await waitUntilIdle(rt, swarmId, name);
    const m = session.members[name];
    assert.ok(m.deliveredSeq < res.post.seq);
    ack(accepted);
    await waitFor(() => m.deliveredSeq === res.post.seq);
    await waitUntilIdle(rt, swarmId, name);
    assert.equal(m.turns, accepted ? 1 : 2);
    assert.equal(prompts.length, m.turns);
    assert.equal(turnRecords(dataDir, name).length, m.turns);
    if (!accepted) assert.ok(prompts[1].includes(res.post.text));
    assert.equal(rt.isWorkerQueued(swarmId, name), false);
  });
}

for (const harness of ["claude", "pi", "omp", "dsh"]) {
  test(`${harness} wire command IDs close out of order, with exact usage and no duplicate turn`, async (t) => {
    const { rt, swarmId, dataDir, session } = fixture(t, {}, { wakeupContext: "triggers" });
    const name = `driver-${harness}`;
    const events = [];
    const onItem = rt._onItemEvent.bind(rt);
    rt._onItemEvent = (active, phase, item) => {
      onItem(active, phase, item);
      if (item.type === "commandExecution") events.push({ phase, item, open: [...active.activeCommands.keys()] });
    };
    const canSteer = harness !== "dsh";
    const brief = "[[CMD:first]] [[CMD:second]] [[CACHE_WRITE:13]] [[REPLY:@coordinator finished]]"
      + (canSteer ? " [[SLOW:10000]]" : "");
    rt.addWorkers(swarmId, "coordinator", { name, harness, brief });
    if (canSteer) {
      await waitFor(() => /working|thinking/.test(rt.getLiveText(swarmId, name)));
      const steer = rt.postMessage(swarmId, {
        agent: "sender", text: `@${name} unique-steer ` + "中".repeat(2150) + " STEER_TAIL",
      });
      assert.deepEqual(steer.steered, [name]);
      assert.deepEqual(steer.queued, []);
      assert.deepEqual(steer.woken, []);
      await waitFor(() => session.members[name].deliveredSeq >= steer.post.seq);
      assert.equal(session.members[name].peerWakeStreak, 0);
    }
    const m = await waitUntilIdle(rt, swarmId, name);
    assert.equal(m.turns, 1);
    const replies = session.posts.filter((p) => p.agent === name);
    assert.equal(replies.length, 1);
    if (canSteer) {
      assert.equal(replies[0].text.match(/unique-steer/g)?.length, 1);
      assert.match(replies[0].text, /STEER_TAIL/);
    }
    const idKey = harness === "claude" ? "tool_use_id" : harness === "dsh" ? "callId" : "toolCallId";
    assert.deepEqual(events.map(({ phase }) => phase), ["started", "started", "completed", "completed"]);
    assert.deepEqual(events.map(({ item }) => item.command), ["first", "second", "second", "first"]);
    assert.deepEqual(events.map(({ open }) => open), [["cmd-0"], ["cmd-0", "cmd-1"], ["cmd-0"], []]);
    for (const { item } of events) {
      assert.equal(item[idKey], item.id);
      assert.equal(item.itemId, item.id);
    }
    const rec = terminalRecord(dataDir, name, "succeeded");
    assert.equal(rec.commandCount, 2);
    assert.equal(rec.cacheCreationTokens, harness === "claude" ? 10 : 13);
    assert.equal(rec.usage.cache_creation_input_tokens, rec.cacheCreationTokens);
    assert.equal(m.usage.cacheCreationTokens, rec.cacheCreationTokens);
  });
}

for (const harness of ["pi", "omp"]) {
  test(`${harness} exact and equivalent model swaps reuse the process, and a changed model restarts it`, async (t) => {
    const { rt, swarmId, dir } = fixture(t);
    const log = path.join(dir, "pi-processes.log");
    withEnv(t, { MOCK_PI_RPC_LOG: log });
    const model = `mock-${harness}/primary-model`;
    const name = `warm-${harness}`;
    const proc = () => rt.drivers[harness].procs.get(`${swarmId}:${name}`);
    rt.addWorkers(swarmId, "coordinator", { name, harness, model, effort: "ultra", brief: "first turn" });
    await waitUntilIdle(rt, swarmId, name);
    const before = proc();
    assert.ok(before?.usable);
    const exact = rt.switchModel(swarmId, "coordinator", { name, model, effort: "ultra" });
    assert.deepEqual(exact.skippedNoop, [name]);
    assert.equal(rt.workers.get(`${swarmId}:${name}`).modelReset, false);
    rt.switchModel(swarmId, "coordinator", { name, model, effort: "persistent" });
    rt.postMessage(swarmId, { text: `@${name} second turn` });
    assert.equal((await waitUntilIdle(rt, swarmId, name)).turns, 2);
    assert.equal(proc(), before);
    assert.equal(readRows(log).length, 1);
    const changed = `mock-${harness}/fast-1`;
    rt.switchModel(swarmId, "coordinator", { name, model: changed });
    rt.postMessage(swarmId, { text: `@${name} third turn` });
    const m = await waitUntilIdle(rt, swarmId, name);
    assert.equal(m.turns, 3);
    assert.equal(m.resolvedModel, changed);
    assert.notEqual(proc(), before);
    assert.deepEqual(readRows(log).map((r) => r.modelArg), [model, changed]);
  });
}

// ---------------------------------------------------------------------------
// 8. Canonical worker-tools-manifest.mjs parity across Codex, bridge-mcp, pi-board-ext
// ---------------------------------------------------------------------------

test("8. canonical worker-tools-manifest.mjs parity across Codex dynamicTools, bridge-mcp.mjs, and pi-board-ext.mjs (<4096B)", async () => {
  const codexTools = getCodexDynamicTools();
  const bridgeTools = getBridgeMcpTools();
  const piTools = getPiExtensionTools();

  assert.deepEqual(WORKER_DYNAMIC_TOOLS, codexTools);
  assert.equal(JSON.stringify(WORKER_DYNAMIC_TOOLS), JSON.stringify(codexTools));
  assert.deepEqual(WORKER_TOOL_SPECS.map((s) => s.name), ["post_message", "read_board", "swarm"]);
  assert.deepEqual(codexTools.map((t) => t.name), ["post_message", "read_board", "swarm"]);
  assert.deepEqual(bridgeTools.map((t) => t.name), ["post_message", "read_board", "swarm"]);
  assert.deepEqual(piTools.map((t) => t.name), ["post_message", "read_board", "swarm"]);

  // Exact schema + deterministic property key order parity
  for (let i = 0; i < WORKER_TOOL_SPECS.length; i++) {
    assert.deepEqual(codexTools[i].inputSchema, WORKER_TOOL_SPECS[i].inputSchema);
    assert.deepEqual(bridgeTools[i].inputSchema, WORKER_TOOL_SPECS[i].inputSchema);
    assert.deepEqual(piTools[i].parameters, WORKER_TOOL_SPECS[i].inputSchema);
    assert.deepEqual(
      Object.keys(codexTools[i].inputSchema.properties),
      Object.keys(bridgeTools[i].inputSchema.properties),
    );
    assert.deepEqual(
      Object.keys(codexTools[i].inputSchema.properties),
      Object.keys(piTools[i].parameters.properties),
    );
  }

  // Verify Phase A opt-in properties + v0.8 properties present
  const readProps = WORKER_TOOL_SPECS[1].inputSchema.properties;
  for (const k of ["beforeSeq", "seqs", "compact", "full", "summary", "maxPostChars", "maxTotalBytes", "offsetBytes", "maxBytes"]) {
    assert.ok(k in readProps, `read_board missing Phase A property ${k}`);
  }
  const swarmProps = WORKER_TOOL_SPECS[2].inputSchema.properties;
  for (const k of ["compact", "verbose", "resetThread", "modelProvider", "discard"]) {
    assert.ok(k in swarmProps, `swarm missing property ${k}`);
  }

  // All serialized adapters stay compact (< 4096 B)
  assert.ok(utf8ByteLength(JSON.stringify(codexTools)) < 4096);
  assert.ok(utf8ByteLength(JSON.stringify(bridgeTools)) < 4096);
  assert.ok(utf8ByteLength(JSON.stringify(piTools)) < 4096);

  // Live pi-board-ext.mjs registration matches manifest
  const prevSock = process.env.SWARM_BRIDGE_SOCK;
  const prevTok = process.env.SWARM_BRIDGE_TOKEN;
  process.env.SWARM_BRIDGE_SOCK = "test-sock";
  process.env.SWARM_BRIDGE_TOKEN = "test-tok";
  const registered = [];
  try {
    piBoardExt({ registerTool(def) { registered.push(def); } });
  } finally {
    if (prevSock === undefined) delete process.env.SWARM_BRIDGE_SOCK; else process.env.SWARM_BRIDGE_SOCK = prevSock;
    if (prevTok === undefined) delete process.env.SWARM_BRIDGE_TOKEN; else process.env.SWARM_BRIDGE_TOKEN = prevTok;
  }
  assert.deepEqual(registered.map((r) => r.name), ["post_message", "read_board", "swarm"]);
  assert.equal(JSON.stringify(registered), JSON.stringify(piTools));
  assert.ok(jsonBytes(registered) < 4096);
  for (const tool of registered) assert.equal(typeof tool.execute, "function");

  // Live bridge-mcp.mjs stdio tools/list matches manifest identically
  const bridge = new BoardBridge({ onToolCall: async () => ({ success: true, text: "ok" }) });
  try {
    const sock = await bridge.ensureStarted();
    const tok = bridge.issueToken("sw-m", "w-m");
    const liveTools = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BRIDGE_MCP], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
          timeout: 15_000,
        env: { ...process.env, SWARM_BRIDGE_SOCK: sock, SWARM_BRIDGE_TOKEN: tok },
      });
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id === 2) resolve(msg.result.tools);
      });
      child.on("error", reject);
        child.on("close", (code) => reject(new Error(`bridge exited (${code}) before tools/list`)));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      child.stdin.end();
    });
    assert.deepEqual(liveTools, bridgeTools);
      assert.equal(JSON.stringify(liveTools), JSON.stringify(bridgeTools));
      assert.ok(jsonBytes(liveTools) < 4096);
  } finally {
    await bridge.close();
  }
});

// ---------------------------------------------------------------------------
// 9. Compact cross-swarm federation & compact MCP replies + op rawBytes/renderedBytes
// ---------------------------------------------------------------------------

test("9. compact federation preserves routing, CRLF code and complete oversized outbox refetches", async (t) => {
  const dir = mkTmp(t, "cs-v081-mcp-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  const repoDir = path.join(dir, "repo");
  const appDataDir = path.join(dir, "agy-appdata");
  const conversationId = "conv-v081-compact";
  const nativeDir = path.join(appDataDir, "brain", conversationId, ".system_generated", "swarm");
  fs.mkdirSync(binDir);
  fs.mkdirSync(repoDir);
  fs.mkdirSync(nativeDir, { recursive: true });

  fs.writeFileSync(path.join(nativeDir, "swarm.json"), JSON.stringify({ title: "Native Compact", head: 2 }));
  fs.writeFileSync(path.join(nativeDir, "members.json"), JSON.stringify({
    coordinator: { role: "coordinator", state: "waiting", killed: false },
    "ui-1": { role: "worker", state: "working", killed: false },
  }));
  fs.writeFileSync(path.join(nativeDir, "plan.json"), JSON.stringify({ goal: "Big plan", tasks: { a: "x".repeat(2000) } }));
  fs.writeFileSync(
    path.join(nativeDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "ui-1", text: "Old post 1 " + "A".repeat(1500), time: "2027-01-01 10:00:00" }),
      JSON.stringify({ seq: 2, agent: "ui-1", text: "Old post 2 " + "B".repeat(1500), time: "2027-01-01 10:01:00" }),
    ].join("\n") + "\n",
    "utf8"
  );

  // Inspect the exported model-visible schemas as well as the live adapters.
  for (const tool of TOOLS) {
    assert.ok(utf8ByteLength(JSON.stringify(tool)) < 4096, `tool ${tool.name} exceeds 4KB`);
  }
  for (const name of ["codex_swarm", "codex_worker_add"]) {
    const props = TOOLS.find((tool) => tool.name === name).inputSchema.properties;
    for (const key of ["wakeupContext", "maxTurnTokens", "maxTurnDurationMs"]) assert.ok(key in props);
  }
  const ops = TOOLS.find((tool) => tool.name === "codex_swarm_ops").inputSchema.properties;
  for (const key of ["ids", "compact", "full", "includePosts", "maxTotalBytes", "maxMirrorChars"]) assert.ok(key in ops);

  const rt = makeRuntime(t, dataDir, binDir);
  const meta = rt.setTitle({ title: "Compact MCP & Fed", cwd: repoDir, contextId: "ctx-mcp" });
  const swarmId = meta.swarmId;
  rt.board.addMemberRecord(swarmId, { name: "w-fed", sandbox: "read-only" });

  await executeTool(rt, "codex_swarm_ops", { action: "link_native", swarmId, conversationId, appDataDir });

  // 1) native_status compact metadata-only vs includePosts:true
  const stCompact = await executeTool(rt, "codex_swarm_ops", { action: "native_status", swarmId, compact: true });
  assert.deepEqual(stCompact.structuredContent.nativeSnapshot.recentPosts, []);
  assert.equal(stCompact.structuredContent.nativeSnapshot.hasPlan, true);
  assert.equal("plan" in stCompact.structuredContent.nativeSnapshot, false);
  assert.equal(stCompact.structuredContent.nativeSnapshot.workingCount, 1);
  assert.doesNotMatch(JSON.stringify(stCompact.structuredContent), /Old post|Big plan/);

  const stWithPosts = await executeTool(rt, "codex_swarm_ops", {
    action: "native_status", swarmId, compact: true, includePosts: true, maxPostChars: 80, maxTotalBytes: 600,
  });
  assert.ok(stWithPosts.structuredContent.nativeSnapshot.recentPosts.length >= 1);
  assert.ok(stWithPosts.structuredContent.postsMeta.rawBytes > stWithPosts.structuredContent.postsMeta.renderedBytes);
  const recent = stWithPosts.structuredContent.nativeSnapshot.recentPosts;
  assert.equal(recent.at(-1).seq, 2);
  assert.ok(recent.every((p) => p.truncated));
  assert.ok(jsonBytes(recent) <= 600);
  assert.equal(stWithPosts.structuredContent.postsMeta.renderedBytes, jsonBytes(recent));
  const legacy = await executeTool(rt, "codex_swarm_ops", { action: "native_status", swarmId });
  assert.deepEqual(legacy.structuredContent.nativeSnapshot.recentPosts.map((p) => p.seq), [1, 2]);
  assert.equal(legacy.structuredContent.nativeSnapshot.plan.goal, "Big plan");

  // 2) sync_native compact returns seq mappings without duplicated body AND routing suppresses unquoted @#main prose
  fs.appendFileSync(
    path.join(nativeDir, "board.jsonl"),
    JSON.stringify({
      seq: 3,
      agent: "ui-1",
      text: "@codex:w-fed check unquoted @#main and prose @ghost " + "Z".repeat(500),
      time: "2027-01-01 10:02:00",
    }) + "\n",
    "utf8"
  );
  const synced = await executeTool(rt, "codex_swarm_ops", {
    action: "sync_native", swarmId, compact: true, maxMirrorChars: 120,
  });
  assert.equal(synced.structuredContent.syncedCount, 1);
  const mapped = synced.structuredContent.posts[0];
  assert.equal(mapped.nativeSeq, 3);
  assert.equal(typeof mapped.codexSeq, "number");
  assert.equal("text" in mapped, false, "compact sync_native must omit duplicated text");
  assert.equal("codexPost" in mapped, false, "compact sync_native must omit duplicated codexPost");
  assert.equal(mapped.truncated, true);
  const mirroredPost = rt.board.sessions.get(swarmId).posts.find((p) => p.seq === mapped.codexSeq);
  assert.equal(mirroredPost.routing?.kind, "federation");
  assert.equal(mirroredPost.routing?.suppressProseMentions, true);
  assert.deepEqual(mirroredPost.mentions.members, ["w-fed"]);
  assert.equal(mirroredPost.mentions.all, false);
  assert.ok(mirroredPost.text.includes("@#main"));
  assert.match(mirroredPost.text, /truncated native #3/);
  await waitUntilIdle(rt, swarmId, "w-fed");

  const code = fencedMentions("@codex:all @cs:#backend @codex:w-fed @agy:mirror [sync]");
  const nativeBoard = path.join(nativeDir, "board.jsonl");
  const nextRows = [
    { seq: 4, agent: "ui-1", text: code },
    { seq: 5, agent: "ui-1", text: code + "\r\n@codex:coordinator ready. Prose @all @w-fed @#main" },
  ];
  fs.appendFileSync(nativeBoard, nextRows.map((p) => JSON.stringify(p)).join("\r\n") + "\r\n");
  const beforeSync = fs.readFileSync(nativeBoard, "utf8");
  const syncCode = await executeTool(rt, "codex_swarm_ops", { action: "sync_native", swarmId, compact: true });
  assert.equal(syncCode.structuredContent.skippedCount, 1);
  assert.equal(syncCode.structuredContent.syncedCount, 1);
  assert.equal(syncCode.structuredContent.inboundCursorSeq, 5);
  const translated = rt.board.sessions.get(swarmId).posts.find((p) => p.origin?.seq === 5);
  assert.deepEqual(translated.mentions, { all: false, members: ["coordinator"], channels: [] });
  assert.ok(translated.text.includes(code), "masking must preserve the actual code samples");
  assert.ok(translated.text.includes("\r\n@coordinator ready."));
  assert.equal(rt.board.sessions.get(swarmId).members["w-fed"].turns, 1);
  assert.equal((await executeTool(rt, "codex_swarm_ops", { action: "sync_native", swarmId })).structuredContent.syncedCount, 0);
  assert.equal(fs.readFileSync(nativeBoard, "utf8"), beforeSync);
  assert.equal(rt.pullNativeOutbox(swarmId).totalPending, 0);
  const suppressed = [
    { text: "[done] discussed @agy:ui-1" },
    { agent: "w-fed", text: code },
    { agent: "monitor", kind: "system", text: "FYI @native:ui-1", routing: { kind: "monitor", suppressProseMentions: true, wakeTargets: ["coordinator"] } },
  ];
  for (const spec of suppressed) assert.equal(rt.postMessage(swarmId, spec).nativeOutboxQueued, 0);

  // 3) pull_native_outbox compact emits relayText once (omits duplicate text) + byte paging
  rt.postMessage(swarmId, { agent: "w-fed", text: "@agy:ui-1 Outbox item 1 " + "M".repeat(400) });
  rt.postMessage(swarmId, { agent: "w-fed", text: "@agy:ui-1 Outbox item 2 " + "N".repeat(400) });
  const outP1 = await executeTool(rt, "codex_swarm_ops", {
    action: "pull_native_outbox", swarmId, compact: true, maxTotalBytes: 600,
  });
  assert.equal(outP1.structuredContent.entries.length, 1);
  assert.equal("text" in outP1.structuredContent.entries[0], false, "compact outbox must emit relayText once without duplicate text");
  assert.match(outP1.structuredContent.entries[0].relayText, /^@ui-1 \[codex-relay:#\d+ from @w-fed\]/);
  assert.equal(outP1.structuredContent.hasMore, true);
  assert.equal(outP1.structuredContent.nextAfterId, 1);
  assert.ok(outP1.structuredContent.rawBytes > outP1.structuredContent.renderedBytes);

  const outP2 = await executeTool(rt, "codex_swarm_ops", {
    action: "pull_native_outbox", swarmId, compact: true, afterId: outP1.structuredContent.nextAfterId, maxTotalBytes: 600,
  });
  assert.equal(outP2.structuredContent.entries.length, 1);
  assert.equal(outP2.structuredContent.entries[0].id, 2);

  const relayBody = noisyText + " OUTBOX_END";
  const oversized = rt.postMessage(swarmId, { agent: "w-fed", text: `@agy:ui-1 ${relayBody}` });
  assert.equal(oversized.nativeOutboxQueued, 1);
  rt.postMessage(swarmId, { agent: "w-fed", text: "@native:ui-1 after the gap" });
  const expectedRelay = `@ui-1 [codex-relay:#${oversized.post.seq} from @w-fed] ${relayBody}`;
  for (const maxTotalBytes of [80, 128, 175, 200, 440]) {
    const page = await executeTool(rt, "codex_swarm_ops", {
      action: "pull_native_outbox", swarmId, compact: true, afterId: 2, maxTotalBytes,
    });
    const data = page.structuredContent;
    assert.equal(data.entries.length, 1);
    assert.equal(data.nextAfterId, 2, "do not advance over undelivered text");
    assert.equal(data.hasMore, true);
    assert.deepEqual(data.refetchIds, [3]);
    assert.equal(data.truncatedCount, 1);
    assert.equal(data.renderedBytes, jsonBytes(data.entries));
    assert.ok(data.renderedBytes <= maxTotalBytes);
    const [stub] = data.entries;
    assert.equal(stub.id, 3);
    assert.equal(stub.refetchId, 3);
    assert.equal(stub.truncated, true);
    assert.equal(stub.totalBytes, Buffer.byteLength(expectedRelay));
    assert.ok(!("relayText" in stub) && !("text" in stub));
    assert.match(page.text, /refetchIds=\[3\]/);
    assert.doesNotMatch(stub.preview || "", /\uFFFD/);
  }
  const gap = rt.pullNativeOutbox(swarmId, { compact: true, maxPostChars: 600, maxTotalBytes: 4096 });
  assert.deepEqual(gap.entries.map((entry) => entry.id), [1, 2, 3, 4]);
  assert.deepEqual(gap.refetchIds, [3]);
  assert.equal(gap.nextAfterId, 2);
  assert.match(gap.entries[3].relayText, /after the gap/);
  assert.throws(() => rt.pullNativeOutbox(swarmId, { compact: true, afterId: 2, maxTotalBytes: 20 }), /maxTotalBytes/);
  const recovered = await executeTool(rt, "codex_swarm_ops", {
    action: "pull_native_outbox", swarmId, ids: gap.refetchIds, afterId: 2, full: true, maxPostChars: 30, maxTotalBytes: 120,
  });
  const [entry] = recovered.structuredContent.entries;
  assert.equal(recovered.structuredContent.entries.length, 1);
  assert.deepEqual(recovered.structuredContent.refetchIds, []);
  assert.equal(recovered.structuredContent.nextAfterId, 2);
  assert.equal(entry.id, 3);
  assert.equal(entry.relayText, expectedRelay);
  assert.equal(entry.acked, false);
  assert.equal(rt.pullNativeOutbox(swarmId).totalPending, 4, "reading or refetching must not acknowledge entries");

  // Leading native targets in automatic replies still route; incidental
  // examples in the brief or the body do not wake unrelated peers.
  const session = rt.board.sessions.get(swarmId);
  const since = session.head;
  const reply = "@agy:ui-1 ready. Prose @w-fed @agy:ignored @native:all @agy:all @all";
  rt.addWorkers(swarmId, "coordinator", {
    name: "relay", brief: `Avoid incidental @agy:irrelevant [[REPLY:${reply}]]`,
  });
  await waitUntilIdle(rt, swarmId, "relay");
  const auto = session.posts.find((p) => p.agent === "relay" && p.autoPosted);
  assert.deepEqual(auto.routing.nativeTargets, ["ui-1"]);
  assert.deepEqual(auto.mentions.members, []);
  assert.equal(session.members["w-fed"].turns, 1);
  const alerts = await rt.waitForBoard(swarmId, { since, timeoutSec: 1, mentions_only: true });
  assert.deepEqual(alerts.messages.map((p) => p.seq), [auto.seq]);
  const outbound = rt.pullNativeOutbox(swarmId, { afterId: 4 });
  assert.equal(outbound.entries.length, 1);
  assert.equal(outbound.entries[0].codexSeq, auto.seq);
  const [relay] = outbound.entries;
  assert.deepEqual(relay.targets, ["ui-1"]);
  assert.equal(relay.toAll, false);
  assert.equal(auto.text, reply);
  assert.equal(relay.text, reply, "neutralizing relay handles must not edit the source post");
  assert.equal(relay.relayText,
    `@ui-1 [codex-relay:#${auto.seq} from relay] ready. Prose [at]w-fed [at]agy:ignored [at]native:all [at]agy:all [at]all`);
  assert.deepEqual(relay.relayText.match(/@\S+/g), ["@ui-1"]);

  const sample = rt.postMessage(swarmId, { agent: "w-fed", text: `@agy:ui-1 see @native:ui-1\r\n${code}` });
  assert.equal(sample.nativeOutboxQueued, 1);
  const mixed = rt.pullNativeOutbox(swarmId, { afterId: outbound.entries[0].id });
  assert.equal(mixed.entries.length, 1);
  assert.equal(mixed.entries[0].relayText, `@ui-1 [codex-relay:#${sample.post.seq} from @w-fed] see @ui-1\r\n${code}`);
});

function linkedNativeFixture(t, texts) {
  const prompts = [];
  const dshDriver = {
    supportsSteer: false,
    async runTurn({ prompt }) {
      prompts.push(prompt);
      return { status: "completed", finalAnswer: "" };
    },
    async close() {},
  };
  const { rt, session, swarmId, dir } = fixture(t, { dshDriver }, { wakeupContext: "triggers" });
  rt.board.addMemberRecord(swarmId, { name: "mirror", harness: "dsh", sandbox: "read-only" });
  const nativeSwarmDir = path.join(dir, "native");
  fs.mkdirSync(nativeSwarmDir);
  const rows = texts.map((text, i) => ({ seq: i + 1, agent: "sender", text, time: null }));
  fs.writeFileSync(path.join(nativeSwarmDir, "swarm.json"), JSON.stringify({ head: rows.length }));
  fs.writeFileSync(path.join(nativeSwarmDir, "board.jsonl"), rows.map((row) => JSON.stringify(row)).join("\r\n") + "\r\n");
  rt.linkNativeSwarm(swarmId, { nativeSwarmDir, conversationId: "conv-budget", fromSeq: 0 });
  const link = () => rt.crossSwarm.getLink(session.dir);
  const boardFile = path.join(session.dir, "board.jsonl");
  const persisted = () => fs.existsSync(boardFile) ? readRows(boardFile) : [];
  const ops = async (action, options) => (await executeTool(rt, "codex_swarm_ops", { action, swarmId, ...options })).structuredContent;
  // The synchronous route goes through MCP and the runtime. The async bridge
  // uses the same real board append and worker scheduling callback.
  const sync = async (method, options) => method === "syncInbound"
    ? ops("sync_native", options)
    : rt.crossSwarm.syncInboundAsync(session.dir, async (payload) => rt.postMessage(swarmId, payload), options);
  return { rt, session, swarmId, rows, prompts, link, persisted, ops, sync };
}

const escapedAssignment = `@codex:mirror read ${noisyText.repeat(14)} ASSIGNMENT_TAIL`;

test("native_status fits the newest escaped preview in 600 bytes and rejects impossible caps before sync", async (t) => {
  const { ops, link, persisted, rows, prompts } = linkedNativeFixture(t, ["older row", escapedAssignment]);
  const before = link();
  for (const compact of [false, true]) {
    const opts = { compact, includePosts: true };
    for (const maxTotalBytes of [1, 20]) {
      await assert.rejects(ops("native_status", { ...opts, maxTotalBytes }), /maxTotalBytes/);
    }
    const status = await ops("native_status", { ...opts, maxTotalBytes: 600 });
    const posts = status.nativeSnapshot.recentPosts;
    assert.deepEqual(posts.map((p) => p.seq), [2]);
    assert.equal(posts[0].truncated, true);
    assert.ok(posts[0].text.length > 0 && escapedAssignment.startsWith(posts[0].text));
    assert.doesNotMatch(posts[0].text, /\uFFFD|[\uD800-\uDBFF]$/);
    assert.equal(status.postsMeta.rawBytes, jsonBytes(rows));
    assert.equal(status.postsMeta.renderedBytes, jsonBytes(posts));
    assert.ok(jsonBytes(posts) <= 600);
    assert.equal(status.postsMeta.droppedCount, 1);
    assert.equal(status.postsMeta.truncatedCount, 1);
  }
  assert.deepEqual(link(), before);
  assert.deepEqual(persisted(), []);
  assert.deepEqual(prompts, []);
});

for (const method of ["syncInbound", "syncInboundAsync"]) {
  test(`${method} rejects impossible caps before a wake or checkpoint and fits escaped mappings in 600 bytes`, async (t) => {
    const { rt, swarmId, session, sync, link, persisted, prompts } = linkedNativeFixture(t, [
      "skip this untargeted row", escapedAssignment, "@codex:coordinator " + noisyText,
    ]);
    const before = link();
    for (const compact of [false, true]) {
      for (const maxTotalBytes of [1, 20]) {
        await assert.rejects(sync(method, { compact, maxTotalBytes }), /maxTotalBytes/);
        assert.deepEqual(link(), before, "even a skipped prefix cannot be checkpointed on rejection");
        assert.deepEqual(session.posts, []);
        assert.deepEqual(persisted(), []);
        assert.equal(session.members.mirror.turns, 0);
        assert.deepEqual(prompts, []);
      }
    }
    const result = await sync(method, { maxTotalBytes: 600 });
    assert.equal(result.syncedCount, 2);
    assert.equal(result.skippedCount, 1);
    assert.equal(result.inboundCursorSeq, 3);
    assert.equal(link().inboundCursorSeq, 3);
    assert.deepEqual(link().mirroredNativeSeqs, [2, 3]);
    assert.equal(result.postsDroppedCount, 1);
    assert.equal(result.postsTruncatedCount, 1);
    assert.equal(result.renderedBytes, jsonBytes(result.posts));
    assert.ok(result.renderedBytes <= 600 && result.rawBytes > 72_000);
    assert.equal(result.posts.length, 1);
    const [mapping] = result.posts;
    const stored = persisted();
    assert.deepEqual(stored.map((p) => p.origin.seq), [2, 3]);
    assert.equal(mapping.nativeSeq, 2);
    assert.equal(mapping.codexSeq, stored[0].seq);
    assert.equal(mapping.truncated, true);
    assert.ok(!("text" in mapping) && !("codexPost" in mapping));
    assert.equal(stored[0].text, "[agy:#2 @agy:sender] " + escapedAssignment.replace("@codex:mirror", "@mirror"));
    await waitUntilIdle(rt, swarmId, "mirror");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /ASSIGNMENT_TAIL/);
    assert.equal((await sync(method)).syncedCount, 0);
    assert.equal(persisted().length, 2);
  });

  test(`${method} applies maxPostChars only to replies and maxMirrorChars only when explicitly requested for storage`, async (t) => {
    const body = "A".repeat(90) + " KEEP_THIS " + "B".repeat(150) + " FINAL_INSTRUCTION";
    const { rt, swarmId, sync, link, persisted, prompts } = linkedNativeFixture(t, Array(3).fill(`@codex:mirror ${body}`));
    const rewritten = `@mirror ${body}`;
    for (const seq of [1, 2, 3]) {
      const compact = seq !== 2;
      const clip = seq === 3;
      const result = await sync(method, { limit: 1, compact, maxPostChars: 80, maxTotalBytes: 600, ...(clip ? { maxMirrorChars: 120 } : {}) });
      await waitUntilIdle(rt, swarmId, "mirror");
      assert.equal(result.syncedCount, 1);
      assert.equal(link().inboundCursorSeq, seq);
      const [row] = result.posts;
      const post = persisted().at(-1);
      const prefix = `[agy:#${seq} @agy:sender] `;
      const expected = clip
        ? `${rewritten.slice(0, 120)}\n... [truncated native #${seq}; ${rewritten.length} chars total]`
        : rewritten;
      assert.equal(post.text, prefix + expected);
      assert.deepEqual(post.mentions.members, ["mirror"]);
      assert.equal(row.nativeSeq, seq);
      assert.equal(row.codexSeq, post.seq);
      assert.equal(result.postsTruncatedCount, clip || !compact ? 1 : 0);
      assert.equal(result.postsDroppedCount, 0);
      assert.equal(result.renderedBytes, jsonBytes(result.posts));
      assert.ok(result.renderedBytes <= 600);
      assert.equal("codexPost" in row, false, "the response must not leak a second unabridged copy");
      if (compact) assert.equal("text" in row, false);
      else assert.equal(row.text, post.text.slice(0, 80));
      assert.equal(prompts.length, seq);
      assert.ok(prompts.at(-1).includes("KEEP_THIS"));
      assert.equal(prompts.at(-1).includes("FINAL_INSTRUCTION"), !clip);
    }
    assert.equal((await sync(method)).syncedCount, 0);
    assert.equal(persisted().length, 3);
  });
}

test("syncInboundAsync retries only the uncommitted suffix after a rejected append", async (t) => {
  const { rt, swarmId, session, sync, link, persisted } = linkedNativeFixture(t, [
    "@codex:coordinator saved", "@codex:coordinator retry me", "@codex:coordinator pending",
  ]);
  await assert.rejects(rt.crossSwarm.syncInboundAsync(session.dir, async (payload) => {
    await Promise.resolve();
    if (payload.origin.seq === 2) throw new Error("append failed");
    return rt.postMessage(swarmId, payload);
  }, { compact: true, maxTotalBytes: 600 }), /append failed/);
  assert.equal(link().inboundCursorSeq, 1);
  assert.deepEqual(link().mirroredNativeSeqs, [1]);
  assert.deepEqual(persisted().map((p) => p.origin.seq), [1]);
  const retry = await sync("syncInboundAsync", { compact: true, maxTotalBytes: 600 });
  assert.deepEqual(retry.posts.map((p) => p.nativeSeq), [2, 3]);
  assert.equal(link().inboundCursorSeq, 3);
  assert.deepEqual(persisted().map((p) => p.origin.seq), [1, 2, 3]);
});

test("compact rules and dashboard replies retain structured details and track actual op bytes", async (t) => {
  const rulesFile = path.join(mkTmp(t), "rules", "AGENTS.local.md");
  const { rt, swarmId, dataDir } = fixture(t, { rulesFile });
  assert.match(formatRulesSummary(getCustomRules({ rulesFile })), /not configured/);
  addCustomRule({ rule: "Always keep responses concise", title: "Brevity", scope: "coordinator" }, { rulesFile });
  addCustomRule({ rule: "Run unit tests", title: "Tests", scope: "worker" }, { rulesFile });
  const rulesRes = await executeTool(rt, "codex_rules", { action: "get" });
  assert.equal(rulesRes.text, formatRulesSummary(getCustomRules({ rulesFile })));
  assert.match(rulesRes.text, /Custom rules:/);
  assert.match(rulesRes.text, /1 coordinator, 1 worker/);
  assert.equal(rulesRes.text.match(/Run unit tests/g)?.length, 1);
  assert.match(rulesRes.text, /Worker rules: \d+ line\(s\), \d+\/\d+ bytes/);
  assert.ok(rulesRes.structuredContent.workerRules.includes("Run unit tests"));
  const bounded = formatRulesSummary(rulesRes.structuredContent, { maxItems: 1, maxItemChars: 22 });
  assert.match(bounded, /\(\+1 more rule\(s\)\)/);
  assert.doesNotMatch(bounded, /Run unit tests/);
  assert.ok(rulesRes._opMetrics.rawBytes > rulesRes._opMetrics.renderedBytes);

  const dashRes = await executeTool(rt, "codex_swarm_dashboard", { swarmId });
  const dashLines = dashRes.text.split("\n");
  assert.equal(dashLines.length, 2, `codex_swarm_dashboard text must be 2 lines, got ${dashLines.length}`);
  assert.match(dashLines[0], /^Tier:/);
  assert.match(dashLines[1], /^Active:/);
  assert.equal(dashRes.structuredContent.selectedSwarmId, swarmId);

  recordOp(dataDir, { tool: "codex_read_board", durationMs: 12, ok: true, responseBytes: 300, wireBytes: 360, renderedBytes: 300, rawBytes: 4200 });
  const opSum = summarizeTelemetry(dataDir, { days: 1 });
  assert.equal(opSum.ops.renderedBytes, 300);
  assert.equal(opSum.ops.rawBytes, 4200);
  assert.equal(cli(dataDir, "codex_swarm_dashboard", { swarmId }).split(/\r?\n/).length, 2);
  rt.postMessage(swarmId, { text: noisyText });
  const compact = cli(dataDir, "codex_read_board", { swarmId, since: 0, compact: true, maxTotalBytes: 450 });
  const opDir = telemetryDir(dataDir);
  const records = fs.readdirSync(opDir).filter((f) => /^ops-.*\.jsonl$/.test(f)).flatMap((f) => readRows(path.join(opDir, f)));
  const last = records.at(-1);
  assert.equal(last.tool, "codex_read_board");
  assert.equal(last.renderedBytes, Buffer.byteLength(compact));
  assert.ok(last.wireBytes > last.renderedBytes && last.rawBytes > last.wireBytes);
});

test("merge_check, integrate and prune_worktrees retain CLI JSON and concise MCP text with array counts", async (t) => {
  const { rt, swarmId, dataDir, cwd } = fixture(t);
  initGitRepo(cwd);
  const jsonOp = (args) => JSON.parse(cli(dataDir, "codex_swarm_ops", { swarmId, ...args }));
  const added = rt.addWorkers(swarmId, "coordinator", {
    name: "wt-a",
    tasks: ["[[REPLY:@coordinator [done] a]]", "[[REPLY:@coordinator [done] b]]"],
    sandbox: "workspace-write",
    brief: "Write files",
  });
  await waitFor(() => {
    const s = rt.board.sessions.get(swarmId);
    return added.members.every((m) => s.members[m.name].state === "waiting" && s.members[m.name].turns >= 1);
  });
  fs.writeFileSync(path.join(added.members[0].workspace.worktreeRoot, "shared.txt"), "from a\n");
  fs.writeFileSync(path.join(added.members[1].workspace.worktreeRoot, "shared.txt"), "from b\n");

  const mcOverlap = await executeTool(rt, "codex_swarm_ops", { action: "merge_check", swarmId });
  assert.equal(mcOverlap.structuredContent.status, "overlap");
  assert.match(mcOverlap.text, /merge_check: status=overlap/);
  assert.match(mcOverlap.text, /! overlap @wt-a-1 <-> @wt-a-2.*shared\.txt/);
  const cliOverlap = jsonOp({ action: "merge_check" });
  assert.equal(cliOverlap.status, "overlap");
  assert.deepEqual(cliOverlap.overlaps, mcOverlap.structuredContent.overlaps);

  // Resolve overlap and verify integrate text summary
  fs.rmSync(path.join(added.members[1].workspace.worktreeRoot, "shared.txt"));
  fs.writeFileSync(path.join(added.members[1].workspace.worktreeRoot, "only-b.txt"), "from b\n");
  const plan = jsonOp({ action: "integrate", dryRun: true });
  assert.equal(plan.ok, true);
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.integrated, ["wt-a-1", "wt-a-2"]);
  assert.deepEqual([...plan.untrackedFiles].sort(), ["only-b.txt", "shared.txt"]);
  assert.ok(!fs.existsSync(path.join(cwd, "shared.txt")));
  const intRes = await executeTool(rt, "codex_swarm_ops", { action: "integrate", swarmId, dryRun: false });
  assert.equal(intRes.structuredContent.ok, true);
  assert.match(intRes.text, /integrate \(strategy=patch\): ok/);
  assert.match(intRes.text, /integrated=2 \[wt-a-1, wt-a-2\]/);
  assert.match(intRes.text, /shared\.txt/);
  assert.match(intRes.text, /only-b\.txt/);

  assert.equal(fs.readFileSync(path.join(cwd, "shared.txt"), "utf8"), "from a\n");
  assert.equal(fs.readFileSync(path.join(cwd, "only-b.txt"), "utf8"), "from b\n");
  const trash = path.join(dataDir, "worktrees", ".trash");
  for (const n of ["old-a", "old-b"]) fs.mkdirSync(path.join(trash, n), { recursive: true });
  const prune = await executeTool(rt, "codex_swarm_ops", { action: "prune_worktrees", swarmId });
  assert.equal(prune.structuredContent.trashRemoved.length, 2);
  assert.match(prune.text, /\btrashRemoved=2\b/);
  assert.doesNotMatch(prune.text, /NaN|old-a|old-b/);
  fs.mkdirSync(path.join(trash, "old-c"), { recursive: true });
  const cliPrune = jsonOp({ action: "prune_worktrees", force: false });
  assert.equal(cliPrune.ok, true);
  assert.equal(cliPrune.force, false);
  assert.deepEqual(cliPrune.trashRemoved, [path.join(trash, "old-c")]);
  assert.deepEqual(cliPrune.errors, []);
  for (const m of added.members) assert.ok(fs.existsSync(m.workspace.worktreeRoot));
});
