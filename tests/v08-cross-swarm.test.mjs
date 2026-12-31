import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseMentions, BoardStore } from "../server/board.mjs";
import {
  BRIDGE_FILENAME,
  CROSS_SWARM_SCHEMA_VERSION,
  OUTBOX_FILENAME,
  CrossSwarmBridge,
  buildNativeSwarmDashboardSummary,
  parseCrossSwarmMentions,
  readNativeBoardSince,
  readNativeSwarmSnapshot,
  resolveNativeSwarmDir,
  sanitizeFederatedSender,
  translateInboundToCodex,
} from "../server/cross-swarm.mjs";

let tmpRoot;
let savedAgyAppDataDir;

function makeNativeFixture(rootDir, {
  conversationId = "conv-test-001",
  swarm = null,
  members = null,
  plan = null,
  boardLines = null,
} = {}) {
  const nativeDir = path.join(rootDir, "appData", "brain", conversationId, ".system_generated", "swarm");
  fs.mkdirSync(nativeDir, { recursive: true });
  if (swarm !== null) {
    fs.writeFileSync(
      path.join(nativeDir, "swarm.json"),
      typeof swarm === "string" ? swarm : JSON.stringify(swarm, null, 2),
      "utf8",
    );
  }
  if (members !== null) {
    fs.writeFileSync(
      path.join(nativeDir, "members.json"),
      typeof members === "string" ? members : JSON.stringify(members, null, 2),
      "utf8",
    );
  }
  if (plan !== null) {
    fs.writeFileSync(
      path.join(nativeDir, "plan.json"),
      typeof plan === "string" ? plan : JSON.stringify(plan, null, 2),
      "utf8",
    );
  }
  if (boardLines !== null) {
    const content = Array.isArray(boardLines)
      ? boardLines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n"
      : String(boardLines);
    fs.writeFileSync(path.join(nativeDir, "board.jsonl"), content, "utf8");
  }
  return {
    appDataDir: path.join(rootDir, "appData"),
    conversationId,
    nativeDir,
  };
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "v08-cross-swarm-"));
  savedAgyAppDataDir = process.env.AGY_APP_DATA_DIR;
  delete process.env.AGY_APP_DATA_DIR;
});

afterEach(() => {
  if (savedAgyAppDataDir === undefined) delete process.env.AGY_APP_DATA_DIR;
  else process.env.AGY_APP_DATA_DIR = savedAgyAppDataDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. resolveNativeSwarmDir & Path Traversal Rejection
// ---------------------------------------------------------------------------

test("resolveNativeSwarmDir resolves via appDataDir, env var, and explicit nativeSwarmDir", () => {
  const customAppData = path.join(tmpRoot, "agy-data");
  const expected = path.resolve(customAppData, "brain", "a215c585-139e-40d5-a7f0-7b747ef38bb7", ".system_generated", "swarm");
  assert.equal(
    resolveNativeSwarmDir({ conversationId: "a215c585-139e-40d5-a7f0-7b747ef38bb7", appDataDir: customAppData }),
    expected,
  );

  process.env.AGY_APP_DATA_DIR = customAppData;
  assert.equal(
    resolveNativeSwarmDir({ conversationId: "conv_v0.8-alpha" }),
    path.resolve(customAppData, "brain", "conv_v0.8-alpha", ".system_generated", "swarm"),
  );

  const direct = path.join(tmpRoot, "custom", "swarm");
  assert.equal(resolveNativeSwarmDir({ nativeSwarmDir: direct }), path.resolve(direct));
});

test("resolveNativeSwarmDir rejects path traversal, invalid conversationIds, and Windows reserved names", () => {
  const badIds = [
    "",
    "   ",
    "../secret",
    "..\\secret",
    "..",
    ".",
    ".hidden",
    "-leading-dash",
    "a/b",
    "a\\b",
    "conv\0evil",
    "trailing-dot.",
    "CON",
    "nul",
    "COM1",
    "LPT9.txt",
    "a".repeat(129),
    null,
    undefined,
  ];
  for (const id of badIds) {
    assert.throws(
      () => resolveNativeSwarmDir({ conversationId: id, appDataDir: tmpRoot }),
      (err) => err?.code === "INVALID_CONVERSATION_ID",
      `Expected INVALID_CONVERSATION_ID for ${JSON.stringify(id)}`,
    );
  }

  // Max allowed length (128 chars) succeeds
  const maxId = "a".repeat(128);
  assert.ok(resolveNativeSwarmDir({ conversationId: maxId, appDataDir: tmpRoot }).includes(maxId));

  // Explicit nativeSwarmDir with traversal segments or NUL byte must also be rejected
  for (const badDir of ["../outside", "foo/../bar", "C:\\temp\\..\\secret", "good\0bad"]) {
    assert.throws(
      () => resolveNativeSwarmDir({ nativeSwarmDir: badDir }),
      (err) => err?.code === "INVALID_NATIVE_SWARM_DIR",
      `Expected INVALID_NATIVE_SWARM_DIR for ${JSON.stringify(badDir)}`,
    );
  }

  // Both provided: bad conversationId still rejected even when nativeSwarmDir is valid
  assert.throws(
    () => resolveNativeSwarmDir({ conversationId: "../escape", nativeSwarmDir: path.join(tmpRoot, "ok") }),
    (err) => err?.code === "INVALID_CONVERSATION_ID",
  );
});

// ---------------------------------------------------------------------------
// 2. Strict Read-Only Native Swarm Snapshot & Board Reader
// ---------------------------------------------------------------------------

test("readNativeSwarmSnapshot parses full fixture strictly read-only without mutating files", () => {
  const { nativeDir } = makeNativeFixture(tmpRoot, {
    swarm: { title: "Native Swarm v0.8", head: 3, updatedAt: "2026-12-30T18:50:00.000Z" },
    members: {
      "worker-b": { role: "worker", model: "gemini-3-pro", model_display_name: "Gemini Neon", state: "working", killed: false, last_post_seq: 2, last_post_time: "2026-12-30 18:45:00" },
      coordinator: { role: "coordinator", model: "gemini-3-pro", modelDisplayName: "Gemini Neon (XHigh)", state: "waiting", killed: false, last_post_seq: 1, last_post_time: "2026-12-30 18:40:00" },
      "old-worker": { role: "worker", model: "gpt-5", state: "killed" },
    },
    plan: { goal: "Ship v0.8", tasks: { t1: "Cross-swarm" } },
    boardLines: [
      { seq: 1, agent: "coordinator", text: "@worker-b start", time: "2026-12-30 18:40:00" },
      { seq: 2, agent: "worker-b", text: "in progress", time: "2026-12-30 18:45:00" },
      { seq: 3, agent: "worker-b", text: "@codex:worker-1 please verify", time: "2026-12-30 18:49:00" },
    ],
  });

  const beforeFiles = fs.readdirSync(nativeDir).sort();
  const snap = readNativeSwarmSnapshot(nativeDir, { maxPosts: 2 });
  const afterFiles = fs.readdirSync(nativeDir).sort();

  assert.deepEqual(afterFiles, beforeFiles, "Reader must never create files in native swarm dir");
  assert.equal(snap.exists, true);
  assert.equal(snap.nativeSwarmDir, path.resolve(nativeDir));
  assert.equal(snap.title, "Native Swarm v0.8");
  assert.equal(snap.head, 3);
  assert.equal(snap.updatedAt, "2026-12-30T18:50:00.000Z");
  assert.deepEqual(snap.plan, { goal: "Ship v0.8", tasks: { t1: "Cross-swarm" } });
  assert.equal(snap.recentPosts.length, 2);
  assert.deepEqual(snap.recentPosts.map((p) => p.seq), [2, 3]);

  // Coordinator sorted first; board seq backfills worker-b's newer last_post_seq=3
  assert.equal(snap.members[0].name, "coordinator");
  assert.equal(snap.members[0].modelDisplayName, "Gemini Neon (XHigh)");
  const wb = snap.members.find((m) => m.name === "worker-b");
  assert.equal(wb.state, "working");
  assert.equal(wb.killed, false);
  assert.equal(wb.modelDisplayName, "Gemini Neon");
  assert.equal(wb.last_post_seq, 3);
  assert.equal(wb.last_post_time, "2026-12-30 18:49:00");
  const old = snap.members.find((m) => m.name === "old-worker");
  assert.equal(old.killed, true);
  assert.equal(old.state, "killed");
});

test("readNativeSwarmSnapshot tolerates missing dir, array members.json, BOM, partial/malformed JSON & JSONL lines", () => {
  // Missing directory never throws
  const missing = readNativeSwarmSnapshot(path.join(tmpRoot, "does-not-exist"));
  assert.equal(missing.exists, false);
  assert.equal(missing.head, 0);
  assert.deepEqual(missing.members, []);
  assert.deepEqual(missing.recentPosts, []);

  // Partial/race-in-progress files + BOM + malformed middle & trailing JSONL lines
  const { nativeDir } = makeNativeFixture(tmpRoot, {
    conversationId: "conv-partial",
    swarm: '{"title": "Truncated mid-write',
    members: "\uFEFF" + JSON.stringify([
      { name: "alpha", state: "waiting", model_id: "claude-opus-5-6", display_name: "Claude Opus" },
    ]),
    plan: "{corrupt plan json",
    boardLines: [
      "\uFEFF" + JSON.stringify({ seq: 1, agent: "coordinator", text: "first", time: "2026-12-30 18:00:00" }),
      '{"seq": 2, "agent": "alpha", "text": "broken middle line',
      "not json at all",
      JSON.stringify({ seq: 3, agent: "alpha", text: "valid third", time: "2026-12-30 18:02:00" }),
      '{"seq": 4, "agent": "alpha", "text": "race-in-progress tail',
    ].join("\r\n"),
  });

  const snap = readNativeSwarmSnapshot(nativeDir);
  assert.equal(snap.exists, true);
  assert.equal(snap.title, null);
  assert.equal(snap.plan, null);
  assert.equal(snap.head, 3);
  assert.deepEqual(snap.recentPosts.map((p) => p.seq), [1, 3]);
  assert.equal(snap.members.length, 1);
  assert.equal(snap.members[0].name, "alpha");
  assert.equal(snap.members[0].model, "claude-opus-5-6");
  assert.equal(snap.members[0].modelDisplayName, "Claude Opus");
  assert.equal(snap.members[0].last_post_seq, 3);

  // readNativeBoardSince handles partial JSONL cleanly and returns oldest-first with limit
  const since0 = readNativeBoardSince(nativeDir, 0, { limit: 1 });
  assert.equal(since0.head, 3);
  assert.deepEqual(since0.posts.map((p) => p.seq), [1]);
  assert.equal(since0.hasMore, true);

  const since1 = readNativeBoardSince(nativeDir, 1, { limit: 10 });
  assert.deepEqual(since1.posts.map((p) => p.seq), [3]);
  assert.equal(since1.hasMore, false);

  assert.throws(() => readNativeBoardSince(nativeDir, -1), (e) => e.code === "INVALID_SINCE_SEQ");
});

// ---------------------------------------------------------------------------
// 3. Cross-Swarm Mention Parsing & Inbound Translation
// ---------------------------------------------------------------------------

test("parseCrossSwarmMentions handles @agy/@native outbound and @codex/@cs inbound mentions", () => {
  const res = parseCrossSwarmMentions(
    "Ping @agy:coordinator, @NATIVE:Dashboard-UI, @agy:all and @codex:Worker-1, @cs:worker-2, @codex:#backend, @cs:#qa, @cs:all. Ignore user@agy:fake and [agy:#5 @agy:ignored-sender].",
  );
  assert.deepEqual(res.toNative, ["coordinator", "dashboard-ui"]);
  assert.equal(res.toNativeAll, true);
  assert.deepEqual(res.toCodex, ["worker-1", "worker-2"]);
  assert.deepEqual(res.toCodexChannels, ["backend", "qa"]);
  assert.equal(res.toCodexAll, true);

  // @codex:#main maps to toCodexAll (so board.mjs never throws on @#main)
  const mainCh = parseCrossSwarmMentions("@codex:#main status check");
  assert.deepEqual(mainCh.toCodexChannels, []);
  assert.equal(mainCh.toCodexAll, true);

  // Empty / non-string inputs
  assert.deepEqual(parseCrossSwarmMentions(null), {
    toNative: [], toCodex: [], toCodexChannels: [], toCodexAll: false, toNativeAll: false,
  });
});

test("translateInboundToCodex rewrites mentions for native Codex wakeups and enforces anti-loop rules", () => {
  // Targeted @codex:<worker>, @cs:#channel, @codex:all
  const t1 = translateInboundToCodex({
    seq: 14,
    agent: "coordinator",
    text: "@codex:worker-1 please review @cs:#backend and notify @codex:all (plus @codex:#main)",
    time: "2026-12-30 19:00:00",
  });
  assert.equal(t1.shouldMirror, true);
  assert.equal(t1.text, "[agy:#14 @agy:coordinator] @worker-1 please review @#backend and notify @all (plus @all)");
  assert.deepEqual(t1.origin, {
    system: "antigravity",
    seq: 14,
    agent: "coordinator",
    time: "2026-12-30 19:00:00",
  });

  // Verify translated text triggers real Codex BoardStore mention parsing without throwing on @#main
  const codexMentions = parseMentions(t1.text);
  assert.equal(codexMentions.all, true);
  assert.ok(codexMentions.members.includes("worker-1"));
  assert.ok(codexMentions.channels.includes("backend"));

  // [handoff] and [codex-sync] tags mirror even without @codex:...
  assert.equal(translateInboundToCodex({ seq: 15, agent: "ui", text: "[handoff] Ready for QA" }).shouldMirror, true);
  assert.equal(translateInboundToCodex({ seq: 16, agent: "ui", text: "[codex-sync] Schema locked" }).shouldMirror, true);

  // Untargeted post skipped when mirrorAll=false, mirrored when mirrorAll=true
  const untargeted = { seq: 17, agent: "ui", text: "@dashboard-ui local CSS tweak", time: "2026-12-30 19:01:00" };
  assert.equal(translateInboundToCodex(untargeted, { mirrorAll: false }).shouldMirror, false);
  const mirroredAll = translateInboundToCodex(untargeted, { mirrorAll: true });
  assert.equal(mirroredAll.shouldMirror, true);
  assert.equal(mirroredAll.text, "[agy:#17 @agy:ui] @dashboard-ui local CSS tweak");

  // Loop-prevention markers ALWAYS skipped even with mirrorAll=true and @codex:<worker>
  assert.equal(
    translateInboundToCodex(
      { seq: 18, agent: "coordinator", text: "@coordinator [codex-relay:#9 from @worker-1] @codex:worker-2 loop!" },
      { mirrorAll: true },
    ).shouldMirror,
    false,
  );
  assert.equal(
    translateInboundToCodex(
      { seq: 19, agent: "coordinator", text: "@codex:worker-1 ping", originSystem: "codex-swarm" },
      { mirrorAll: true },
    ).shouldMirror,
    false,
  );
  assert.equal(
    translateInboundToCodex(
      { seq: 20, agent: "coordinator", text: "@codex:worker-1 ping", origin: { system: "codex-swarm" } },
      { mirrorAll: true },
    ).shouldMirror,
    false,
  );
});

test("sanitizeFederatedSender stays backward-compatible when omitted and validates additive sender fields", () => {
  assert.deepEqual(sanitizeFederatedSender(), { agent: "coordinator", originSystem: null, kind: "post" });
  assert.deepEqual(
    sanitizeFederatedSender({ fromAgent: "dashboard-ui", originSystem: "antigravity" }),
    { agent: "agy:dashboard-ui", originSystem: "antigravity", kind: "federated" },
  );
  assert.deepEqual(
    sanitizeFederatedSender({ fromAgent: "agy:coordinator", originSystem: "antigravity" }),
    { agent: "agy:coordinator", originSystem: "antigravity", kind: "federated" },
  );
  assert.throws(() => sanitizeFederatedSender({ fromAgent: "bad\nagent" }), (e) => e.code === "INVALID_FEDERATED_SENDER");
  assert.throws(() => sanitizeFederatedSender({ originSystem: "../evil" }), (e) => e.code === "INVALID_FEDERATED_SENDER");
});

// ---------------------------------------------------------------------------
// 4. CrossSwarmBridge: link/unlink, syncInbound + BoardStore wakeup, outbox, anti-loop
// ---------------------------------------------------------------------------

test("CrossSwarmBridge link initializes cursor to head (no historical replay) and syncInbound wakes Codex workers", () => {
  const { appDataDir, conversationId, nativeDir } = makeNativeFixture(tmpRoot, {
    swarm: { title: "Native Coordinator Swarm", head: 2 },
    members: {
      coordinator: { role: "coordinator", model: "gemini-3-pro", modelDisplayName: "Neon", state: "waiting", killed: false },
      "dashboard-ui": { role: "worker", model: "gemini-3-pro", modelDisplayName: "Neon", state: "working", killed: false },
    },
    boardLines: [
      { seq: 1, agent: "coordinator", text: "@codex:worker-1 historical message 1", time: "2026-12-30 18:00:00" },
      { seq: 2, agent: "coordinator", text: "@codex:worker-1 historical message 2", time: "2026-12-30 18:01:00" },
    ],
  });

  // Real Codex BoardStore in isolated temp dir to prove native Codex wakeups end-to-end
  const dataDir = path.join(tmpRoot, "codex-data");
  const store = new BoardStore(dataDir);
  try {
    const session = store.createOrRenameSwarm({ title: "Codex Test Swarm", cwd: tmpRoot });
    store.addMemberRecord(session.swarmId, { name: "worker-1", role: "worker", channels: ["main"] });

    const bridge = new CrossSwarmBridge();
    const { link, nativeSnapshot } = bridge.link(session.dir, { conversationId, appDataDir });

    assert.equal(link.schemaVersion, CROSS_SWARM_SCHEMA_VERSION);
    assert.equal(link.linked, true);
    assert.equal(link.inboundCursorSeq, 2, "Should initialize cursor to current head=2 to avoid replaying old posts");
    assert.equal(nativeSnapshot.head, 2);

    // Syncing right after link must mirror 0 old posts
    const initialSync = bridge.syncInbound(session.dir, (p) => store.appendPost(session.swarmId, p));
    assert.equal(initialSync.syncedCount, 0);
    assert.equal(initialSync.inboundCursorSeq, 2);

    // Append new native posts: 1 untargeted, 1 targeted at @codex:worker-1, 1 relayed echo (must skip!)
    fs.appendFileSync(
      path.join(nativeDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 3, agent: "dashboard-ui", text: "internal note", time: "2026-12-30 18:05:00" }),
        JSON.stringify({ seq: 4, agent: "dashboard-ui", text: "@codex:worker-1 please run tests", time: "2026-12-30 18:06:00" }),
        JSON.stringify({ seq: 5, agent: "coordinator", text: "@dashboard-ui [codex-relay:#1 from @worker-1] @codex:worker-1 echo", time: "2026-12-30 18:07:00" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const synced = bridge.syncInbound(session.dir, (p) => store.appendPost(session.swarmId, p));
    assert.equal(synced.syncedCount, 1);
    assert.equal(synced.skippedCount, 2);
    assert.equal(synced.inboundCursorSeq, 5);
    assert.equal(synced.posts.length, 1);
    assert.equal(synced.posts[0].agent, "agy:dashboard-ui");
    assert.equal(synced.posts[0].text, "[agy:#4 @agy:dashboard-ui] @worker-1 please run tests");

    // Verify Codex board post wakes worker-1 natively
    const codexPost = synced.posts[0].codexPost;
    assert.equal(codexPost.kind, "federated");
    assert.equal(store.doesPostWakeMember(session, "worker-1", codexPost), true);

    // Running syncInbound again is idempotent (0 duplicates)
    const syncedAgain = bridge.syncInbound(session.dir, (p) => store.appendPost(session.swarmId, p));
    assert.equal(syncedAgain.syncedCount, 0);
    assert.equal(syncedAgain.skippedCount, 0);
    assert.equal(syncedAgain.inboundCursorSeq, 5);

    // Verify compact dashboard summary
    const dash = buildNativeSwarmDashboardSummary(session.dir);
    assert.equal(dash.linked, true);
    assert.equal(dash.conversationId, conversationId);
    assert.equal(dash.title, "Native Coordinator Swarm");
    assert.equal(dash.head, 5);
    assert.equal(dash.liveCount, 1);
    assert.equal(dash.workingCount, 1);
    assert.equal(dash.pendingOutbox, 0);
    assert.equal(dash.inboundCursorSeq, 5);
    assert.equal("recentPosts" in dash, false, "Dashboard summary must remain compact without full posts");
  } finally {
    store.close();
  }
});

test("CrossSwarmBridge outbound queue, pullOutbox, ackOutbox, bidirectional anti-loop, and unlink preserving outbox", () => {
  const { appDataDir, conversationId, nativeDir } = makeNativeFixture(tmpRoot, {
    swarm: { title: "Native Target", head: 0 },
    boardLines: [],
  });
  const sessionDir = path.join(tmpRoot, "codex-session");
  fs.mkdirSync(sessionDir, { recursive: true });

  // Constructor with bound sessionDir (verify single-arg method calls work too)
  const bridge = new CrossSwarmBridge({ sessionDir, appDataDir });
  bridge.link({ conversationId, fromSeq: 0 });

  // 1. Outbound posts targeting @agy:<worker> and @native:all
  const q1 = bridge.enqueueOutbound({
    codexSeq: 10,
    fromAgent: "worker-1",
    channel: "main",
    text: "@agy:coordinator @agy:dashboard-ui Build passed on Windows!",
  });
  assert.equal(q1.queued, true);
  assert.equal(q1.entries.length, 1);
  assert.equal(q1.entries[0].id, 1);
  assert.equal(
    q1.entries[0].relayText,
    "@coordinator @dashboard-ui [codex-relay:#10 from @worker-1] Build passed on Windows!",
  );

  // Duplicate codexSeq is ignored (idempotent)
  const q1Dup = bridge.enqueueOutbound({
    codexSeq: 10,
    fromAgent: "worker-1",
    text: "@agy:coordinator Duplicate!",
  });
  assert.equal(q1Dup.queued, false);
  assert.equal(q1Dup.reason, "duplicate_codex_seq");

  const q2 = bridge.enqueueOutbound({
    codexSeq: 11,
    fromAgent: "worker-2",
    text: "@native:all Release notes ready; Re: [agy:#4 @agy:dashboard-ui] confirmed.",
  });
  assert.equal(q2.queued, true);
  assert.equal(q2.entries[0].id, 2);
  assert.equal(q2.entries[0].toAll, true);
  assert.deepEqual(q2.entries[0].targets, [], "Provenance tag [agy:#4 @agy:dashboard-ui] must not become an outbound target");
  assert.equal(
    q2.entries[0].relayText,
    "@all [codex-relay:#11 from @worker-2] Release notes ready; Re: [agy:#4 @agy:dashboard-ui] confirmed.",
  );

  const q3 = bridge.enqueueOutbound({
    codexSeq: 12,
    fromAgent: "worker-3",
    text: "Tell @agy:coordinator tests are green",
  });
  assert.equal(q3.queued, true);
  assert.equal(q3.entries[0].id, 3);
  assert.equal(q3.entries[0].relayText, "@coordinator [codex-relay:#12 from @worker-3] Tell @coordinator tests are green");

  // 2. Strict anti-loop guards on outbound: federated / antigravity origin / agy: agent / provenance prefix
  assert.equal(
    bridge.enqueueOutbound({ codexSeq: 13, fromAgent: "worker-1", kind: "federated", text: "@agy:coordinator loop" }).queued,
    false,
  );
  assert.equal(
    bridge.enqueueOutbound({
      codexSeq: 14, fromAgent: "worker-1", origin: { system: "antigravity", seq: 4 }, text: "@agy:coordinator loop",
    }).queued,
    false,
  );
  assert.equal(
    bridge.enqueueOutbound({ codexSeq: 15, fromAgent: "agy:coordinator", text: "@agy:dashboard-ui loop" }).queued,
    false,
  );
  assert.equal(
    bridge.enqueueOutbound({ codexSeq: 16, fromAgent: "worker-1", text: "[agy:#4 @agy:coordinator] @agy:dashboard-ui loop" }).queued,
    false,
  );
  assert.equal(
    bridge.enqueueOutbound({ codexSeq: 17, fromAgent: "worker-1", text: "plain codex message with no native mention" }).queued,
    false,
  );

  // 3. pullOutbox & ackOutbox (both individual ids and upToId)
  const pulledAll = bridge.pullOutbox();
  assert.equal(pulledAll.totalPending, 3);
  assert.deepEqual(pulledAll.entries.map((e) => e.id), [1, 2, 3]);
  assert.equal(bridge.getStatus().pendingOutboxCount, 3);

  // Ack id 2 specifically
  const ack2 = bridge.ackOutbox({ ids: [2] });
  assert.equal(ack2.ackedOutboxUpToId, 0);
  assert.deepEqual(ack2.ackedIds, [2]);
  assert.equal(ack2.pendingOutboxCount, 2);
  assert.deepEqual(bridge.pullOutbox().entries.map((e) => e.id), [1, 3]);

  // Simulate relaying entry 1 onto the native Antigravity board -> inbound sync MUST NOT echo it back!
  fs.appendFileSync(
    path.join(nativeDir, "board.jsonl"),
    JSON.stringify({ seq: 1, agent: "coordinator", text: pulledAll.entries[0].relayText, time: "2026-12-30 19:10:00" }) + "\n",
    "utf8",
  );
  const appended = [];
  const syncRes = bridge.syncInbound((p) => { appended.push(p); return p; }, { mirrorAll: true });
  assert.equal(syncRes.syncedCount, 0, "Relayed codex post must never bounce back into Codex");
  assert.equal(syncRes.skippedCount, 1);
  assert.equal(appended.length, 0);

  // Ack upToId=2 prunes id 2 from ackedIds and leaves only id 3 pending
  const ackUpTo2 = bridge.ackOutbox({ upToId: 2 });
  assert.equal(ackUpTo2.ackedOutboxUpToId, 2);
  assert.deepEqual(ackUpTo2.ackedIds, []);
  assert.equal(ackUpTo2.pendingOutboxCount, 1);
  assert.deepEqual(bridge.pullOutbox().entries.map((e) => e.id), [3]);
  assert.deepEqual(bridge.pullOutbox({ includeAcked: true }).entries.map((e) => ({ id: e.id, acked: e.acked })), [
    { id: 1, acked: true },
    { id: 2, acked: true },
    { id: 3, acked: false },
  ]);

  // 4. Unlink removes native-bridge.json cleanly while preserving native-outbox.jsonl audit log & ack state
  const unlinkRes = bridge.unlink();
  assert.equal(unlinkRes.unlinked, true);
  assert.equal(unlinkRes.previousConversationId, conversationId);
  assert.equal(unlinkRes.outboxPreserved, true);
  assert.equal(fs.existsSync(path.join(sessionDir, BRIDGE_FILENAME)), false);
  assert.equal(fs.existsSync(path.join(sessionDir, `${BRIDGE_FILENAME}.bak`)), false);
  assert.equal(fs.existsSync(path.join(sessionDir, OUTBOX_FILENAME)), true);
  assert.equal(bridge.getLink(), null);
  assert.equal(bridge.getStatus().linked, false);

  // Acked entries (1 & 2) MUST stay acked after unlink() and across re-link() (never inflate or duplicate-relay!)
  assert.equal(bridge.getStatus().pendingOutboxCount, 1);
  assert.equal(bridge.getStatus().totalOutboxCount, 3);
  assert.equal(bridge.getDashboardSummary().pendingOutbox, 1);
  assert.deepEqual(bridge.pullOutbox().entries.map((e) => e.id), [3]);
  assert.equal(bridge.pullOutbox().ackedOutboxUpToId, 2);

  // Re-linking seeds ackedOutboxUpToId from durable outbox ack log without replaying entries 1 & 2
  const relinked = bridge.link({ conversationId });
  assert.equal(relinked.link.ackedOutboxUpToId, 2);
  assert.deepEqual(relinked.link.ackedIds, []);
  assert.equal(bridge.getDashboardSummary().pendingOutbox, 1);
  assert.deepEqual(bridge.pullOutbox().entries.map((e) => e.id), [3]);

  // Acking entry 3 after unlink does not recreate native-bridge.json and drops pending count to 0
  bridge.unlink();
  const unlinkedAck = bridge.ackOutbox({ ids: [3] });
  assert.equal(unlinkedAck.ackedOutboxUpToId, 2);
  assert.deepEqual(unlinkedAck.ackedIds, [3]);
  assert.equal(unlinkedAck.pendingOutboxCount, 0);
  assert.equal(fs.existsSync(path.join(sessionDir, BRIDGE_FILENAME)), false);
  assert.equal(bridge.getDashboardSummary().pendingOutbox, 0);
  assert.deepEqual(bridge.pullOutbox().entries, []);

  // Re-linking again preserves both ackedOutboxUpToId=2 and ackedIds=[3]
  const relinked2 = bridge.link({ conversationId });
  assert.equal(relinked2.link.ackedOutboxUpToId, 2);
  assert.deepEqual(relinked2.link.ackedIds, [3]);
  assert.equal(bridge.getDashboardSummary().pendingOutbox, 0);
});

// ---------------------------------------------------------------------------
// 5. Windows-Safe Atomic State Persistence, `.bak` Recovery & Partial Failure Safety
// ---------------------------------------------------------------------------

test("Atomic persistence leaves zero .tmp residue, recovers from corrupt primary via .bak, and checkpoints partial sync failures", () => {
  const { appDataDir, conversationId, nativeDir } = makeNativeFixture(tmpRoot, {
    swarm: { title: "Atomic Test", head: 0 },
    boardLines: [
      { seq: 1, agent: "coordinator", text: "@codex:worker-1 step 1", time: "2026-12-30 19:20:00" },
      { seq: 2, agent: "coordinator", text: "@codex:worker-1 step 2", time: "2026-12-30 19:21:00" },
      { seq: 3, agent: "coordinator", text: "@codex:worker-1 step 3", time: "2026-12-30 19:22:00" },
    ],
  });
  const sessionDir = path.join(tmpRoot, "atomic-session");
  fs.mkdirSync(sessionDir, { recursive: true });
  const bridge = new CrossSwarmBridge({ sessionDir, appDataDir });

  bridge.link({ conversationId, fromSeq: 0 });
  // Trigger a second write so `.bak` is created with a valid snapshot
  bridge.ackOutbox({ upToId: 0, ids: [99] });

  // Zero leftover .tmp files in sessionDir
  const leftoverTmps = fs.readdirSync(sessionDir).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftoverTmps, []);

  // Corrupt primary native-bridge.json -> must transparently recover from `.bak`
  const bridgePath = path.join(sessionDir, BRIDGE_FILENAME);
  assert.equal(fs.existsSync(`${bridgePath}.bak`), true);
  fs.writeFileSync(bridgePath, "{corrupt truncated json", "utf8");

  const recovered = bridge.getLink();
  assert.ok(recovered, "Must recover valid link state from .bak");
  assert.equal(recovered.conversationId, conversationId);

  // Partial failure mid-batch during syncInbound must persist cursor for already-posted seq 1
  const delivered = [];
  assert.throws(
    () => bridge.syncInbound((post) => {
      if (post.origin.seq === 2) throw new Error("Simulated transient write error");
      delivered.push(post.origin.seq);
      return post;
    }),
    /Simulated transient write error/,
  );
  assert.deepEqual(delivered, [1]);
  assert.equal(bridge.getLink().inboundCursorSeq, 1, "Cursor must advance past already-delivered seq 1");

  // Retry delivers seq 2 and 3 without duplicating seq 1
  const retry = bridge.syncInbound((post) => {
    delivered.push(post.origin.seq);
    return post;
  });
  assert.equal(retry.syncedCount, 2);
  assert.equal(retry.inboundCursorSeq, 3);
  assert.deepEqual(delivered, [1, 2, 3]);
});

test("CrossSwarmBridge supports syncInboundAsync, explicit targets, pagination, requireLinked, and cursor preservation on relink", async () => {
  const { appDataDir, conversationId, nativeDir } = makeNativeFixture(tmpRoot, {
    swarm: { title: "Async & Pagination", head: 1 },
    boardLines: [
      { seq: 1, agent: "coordinator", text: "@codex:worker-1 initial", time: "2026-12-30 19:30:00" },
    ],
  });
  const sessionDir = path.join(tmpRoot, "async-session");
  fs.mkdirSync(sessionDir, { recursive: true });
  const bridge = new CrossSwarmBridge({ sessionDir, appDataDir });

  // requireLinked blocks outbound queueing while unlinked
  const blocked = bridge.enqueueOutbound({ codexSeq: 1, text: "@agy:coordinator wait", requireLinked: true });
  assert.equal(blocked.queued, false);
  assert.equal(blocked.reason, "not_linked");

  // Link starts at head=1, then seq 2 arrives before updating link options (cursor must stay at 1!)
  bridge.link({ conversationId });
  fs.appendFileSync(
    path.join(nativeDir, "board.jsonl"),
    JSON.stringify({ seq: 2, agent: "ui", text: "untargeted post mirrored after toggle", time: "2026-12-30 19:31:00" }) + "\n",
    "utf8",
  );
  const relinked = bridge.link({ conversationId, mirrorAll: true });
  assert.equal(relinked.link.inboundCursorSeq, 1, "Updating options on same linked target must preserve unsynced cursor");

  const asyncReceived = [];
  const asyncRes = await bridge.syncInboundAsync(async (post) => {
    await Promise.resolve();
    asyncReceived.push(post);
    return { seq: 100, ...post };
  });
  assert.equal(asyncRes.syncedCount, 1);
  assert.equal(asyncRes.inboundCursorSeq, 2);
  assert.equal(asyncReceived[0].text, "[agy:#2 @agy:ui] untargeted post mirrored after toggle");

  // Explicit targets + afterId/limit pagination in pullOutbox
  bridge.enqueueOutbound({ codexSeq: 20, fromAgent: "worker-a", text: "Explicit target msg 1", targets: ["coordinator", "dashboard-ui"] });
  bridge.enqueueOutbound({ codexSeq: 21, fromAgent: "worker-b", text: "Explicit target msg 2", targets: "@agy:qa-neon" });
  bridge.enqueueOutbound({ codexSeq: 22, fromAgent: "worker-c", text: "@agy:coordinator Direct msg 3" });

  const page1 = bridge.pullOutbox({ afterId: 0, limit: 2 });
  assert.deepEqual(page1.entries.map((e) => e.id), [1, 2]);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.totalPending, 3);
  assert.equal(page1.entries[0].relayText, "@coordinator @dashboard-ui [codex-relay:#20 from @worker-a] Explicit target msg 1");
  assert.equal(page1.entries[1].relayText, "@qa-neon [codex-relay:#21 from @worker-b] Explicit target msg 2");

  const page2 = bridge.pullOutbox({ afterId: 2, limit: 2 });
  assert.deepEqual(page2.entries.map((e) => e.id), [3]);
  assert.equal(page2.hasMore, false);
});

