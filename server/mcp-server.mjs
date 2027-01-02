#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  selectByteBudgetedPosts,
  sliceUtf8Bytes,
  utf8ByteLength,
} from "./board.mjs";
import { sanitizeFederatedSender } from "./cross-swarm.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  listQuotaTiers,
  MAX_CONCURRENT_LIMIT,
  QUOTA_TIERS,
} from "./quota-tiers.mjs";
import {
  addCustomRule,
  formatRulesSummary,
  getCustomRules,
  removeCustomRule,
  resetCustomRules,
  setCustomRules,
} from "./rules.mjs";
import { SwarmRuntime } from "./runtime.mjs";
import { formatStorageSummary, resolveEffectiveDataDir } from "./storage-config.mjs";
import {
  backfillHistoricalTelemetry,
  compactHistoricalLogs,
  formatTelemetrySummary,
  recordOpTelemetry,
  summarizeTelemetry,
} from "./telemetry.mjs";
import { PLUGIN_ROOT, PLUGIN_VERSION } from "./version.mjs";
import {
  FILE_ACCESS_SCHEMA,
  HARNESS_SCHEMA,
  MODEL_PROVIDER_SCHEMA,
  SWARM_ACCESS_FIELDS,
  WORKER_ACCESS_FIELDS,
} from "./worker-tools-manifest.mjs";
import { captureGitSnapshot, captureGitSnapshotAsync } from "./worktree.mjs";

export { PLUGIN_ROOT };

const SERVER_NAME = "codex-swarm";
const SERVER_VERSION = PLUGIN_VERSION;
export const APP_URI = "ui://codex-swarm/dashboard.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-01-26"]);

const DEFAULT_COMPACT_POST_CHARS = 2_000;
const DEFAULT_COMPACT_TOTAL_BYTES = 12_000;
const MAX_FLEET_KILLED = 100;

const DASHBOARD_CAPABILITIES = Object.freeze({
  resetThread: true,
  discardWorktree: true,
  modelsByHarness: true,
  providers: true,
  accessControls: true,
  storage: true,
  showAllSwarms: true,
  telemetry: true,
  stateRev: true,
  ifNoneMatchRev: true,
  crossSwarm: true,
});

// Advertise the same actions accepted by dispatch, including through the legacy swarm alias.
const SWARM_ACTIONS = ["title", "status", "storage", "set_storage", "switch", "models", "set_tier", "set_concurrency", "delete"];
const CONTROL_ACTIONS = ["model", "interrupt", "kill", "reset_thread"];
const OPS_ACTIONS = [
  "channel", "launch_wave", "merge_check", "preflight_integrate", "integrate", "prune_worktrees",
  "link_native", "unlink_native", "sync_native", "native_status", "pull_native_outbox", "batch_pull_outbox", "ack_native_outbox",
];
const TOOL_ALLOWED_ACTIONS = Object.freeze({
  codex_swarm: new Set(SWARM_ACTIONS),
  codex_worker_control: new Set(CONTROL_ACTIONS),
  codex_swarm_ops: new Set(OPS_ACTIONS),
  codex_worker_add: new Set(["add"]),
  swarm: new Set([...SWARM_ACTIONS, "add", ...CONTROL_ACTIONS, ...OPS_ACTIONS]),
});

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const QUOTA_TIER = { type: "string", enum: Object.keys(QUOTA_TIERS) };
const WAKEUP_CONTEXT = { type: "string", enum: ["full", "triggers"] };
const REQUIRED_ROLES = { type: "array", items: S };
const APP_ONLY = { ui: { visibility: ["app"] } };
const NULLABLE_BOOL = { type: ["boolean", "null"] };
const OPTIONAL_FILE_ACCESS = { type: ["string", "null"], enum: [...FILE_ACCESS_SCHEMA.enum, null] };
const OPTIONAL_DIRS = { type: ["array", "null"], items: S };
const toolDef = (name, description, properties, required, extra) => ({
  name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) }, ...extra,
});

export const TOOLS = [
  toolDef(
    "codex_swarm",
    "Manage swarms, storage, models and quotas.",
    {
      action: { type: "string", enum: SWARM_ACTIONS },
      swarmId: S, contextId: S, title: S, cwd: S, newSwarm: B,
      drive: S, dataDir: S, worktreesDir: S, allowSystemDrive: B,
      defaultHarness: HARNESS_SCHEMA, harness: HARNESS_SCHEMA, defaultModel: S,
      defaultModelProvider: MODEL_PROVIDER_SCHEMA, modelProvider: MODEL_PROVIDER_SCHEMA,
      defaultEffort: S, defaultPure: B, maxPeerWakes: I(1, 50),
      ...SWARM_ACCESS_FIELDS,
      wakeupContext: WAKEUP_CONTEXT, maxTurnTokens: I(1), maxTurnDurationMs: I(1),
      tier: S, maxConcurrent: I(1, MAX_CONCURRENT_LIMIT), reset: B, discard: B,
      listAll: B, all: B, compact: B, verbose: B,
    },
    ["action"]
  ),
  toolDef(
    "codex_worker_add",
    "Spawn workers. CLI harness=grok|gemini or Codex modelProvider=xai|gemini.",
    {
      swarmId: S, contextId: S, name: S, brief: S, role: S, cwd: S,
      harness: HARNESS_SCHEMA, n: I(1, MAX_CONCURRENT_LIMIT), tasks: S, fork: S, channels: S,
      workspace: S, sandbox: S, model: S, modelProvider: MODEL_PROVIDER_SCHEMA, effort: S,
      pure: B, allowSharedCheckout: B,
      ...WORKER_ACCESS_FIELDS,
      wakeupContext: WAKEUP_CONTEXT, maxTurnTokens: I(1), maxTurnDurationMs: I(1),
    },
    ["name", "brief"]
  ),
  toolDef(
    "codex_worker_control",
    "Control workers. Switch providers with resetThread.",
    {
      action: { type: "string", enum: CONTROL_ACTIONS },
      swarmId: S, contextId: S, name: S, model: S, modelProvider: MODEL_PROVIDER_SCHEMA, effort: S, reason: S,
      resetThread: B, discard: B,
    },
    ["action", "name"]
  ),
  toolDef(
    "codex_swarm_ops",
    "Waves (workers=[{name,task,role}]), channels, worktrees and native links.",
    {
      action: { type: "string", enum: OPS_ACTIONS },
      swarmId: S, contextId: S, op: S, channel: S, name: S, topic: S, fromSeq: I(0),
      workers: { type: ["array", "string"], items: { type: ["object", "string"] } },
      requestId: S, title: S, cwd: S, briefRef: S, brief: S, defaults: { type: "object" }, requiredRoles: REQUIRED_ROLES,
      previewId: S, dryRun: B, includeUntracked: B, strategy: S, force: B,
      conversationId: S, nativeSwarmDir: S, appDataDir: S, mirrorAll: B, useCoordinatorAgent: B,
      afterId: I(0), includeAcked: B, limit: I(1, 500), upToId: I(0), ids: { type: "array", items: I(1) },
      compact: B, full: B, includePosts: B, maxPostChars: I(1), maxTotalBytes: I(1), maxMirrorChars: I(1),
    },
    ["action"]
  ),
  toolDef(
    "codex_post_message",
    "Post to board (@name, @#ch, @all, @agy:<agent>, or '[done] ...').",
    { swarmId: S, contextId: S, text: S, channel: S, fromAgent: S, originSystem: S }, ["text"]
  ),
  toolDef(
    "codex_read_board",
    "Read posts or member status.",
    {
      swarmId: S, contextId: S, since: I(0), beforeSeq: I(1), seqs: { type: "array", items: I(1) }, limit: I(1, 200), channel: S, status: B,
      compact: B, full: B, summary: B, maxPostChars: I(1), maxTotalBytes: I(1), offsetBytes: I(0), maxBytes: I(1),
    }
  ),
  toolDef(
    "codex_swarm_wait",
    "Wait for posts or a wave barrier.",
    {
      swarmId: S, contextId: S, since: I(0), mentions_only: B, timeoutSec: I(1, 145),
      waveId: S, until: { type: "string", enum: ["settled", "quorum", "decision"] }, requiredRoles: REQUIRED_ROLES, quorumCount: I(1),
      compact: B, full: B, summary: B, maxPostChars: I(1), maxTotalBytes: I(1), offsetBytes: I(0), maxBytes: I(1),
    },
    ["since"]
  ),
  toolDef(
    "codex_telemetry",
    "Manage telemetry.",
    {
      action: { type: "string", enum: ["summary", "compact", "backfill"] },
      days: I(0, 365), dryRun: B, minBytes: I(1024), format: { type: "string", enum: ["text", "json"] },
    }
  ),
  toolDef(
    "codex_rules",
    "Manage custom rules.",
    {
      action: { type: "string", enum: ["get", "add", "set", "remove", "reset"] },
      rule: S, title: S, scope: { type: "string", enum: ["coordinator", "worker"] },
      content: S, index: I(1, 500), match: S,
    },
    ["action"]
  ),
  toolDef(
    "codex_swarm_dashboard",
    "Open live dashboard.",
    { swarmId: S, contextId: S, swarmLimit: I(1, 200) }, null,
    {
      title: "Codex Swarm",
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Codex Swarm", hideFloatingComposer: true },
            { type: "global", title: "Codex Swarm" },
          ],
        },
      },
    }
  ),
  toolDef("app_get_state", "Dashboard state (app-only).", {
    swarmId: S, contextId: S, limit: I(1), swarmLimit: I(1), showAllSwarms: B, ifNoneMatchRev: S,
  }, null, { _meta: APP_ONLY }),
  toolDef("app_get_storage_config", "Storage paths and drives (app-only).", {}, null, { _meta: APP_ONLY }),
  toolDef("app_set_storage_config", "Choose a storage drive (app-only).", {
    drive: S, worktreesOnly: B, allowSystemDrive: B,
  }, ["drive"], { _meta: APP_ONLY }),
  toolDef("app_read_worker", "Worker stream, transcript, and Git (app-only).", { swarmId: S, name: S, includeGit: B }, ["name"], { _meta: APP_ONLY }),
  toolDef("app_post_message", "Post board message (app-only).", { swarmId: { type: "string", minLength: 1 }, channel: S, text: S }, ["swarmId", "text"], { _meta: APP_ONLY }),
  toolDef("app_worker_action", "Worker control action (app-only).", {
    swarmId: { type: "string", minLength: 1 },
    action: { type: "string", enum: ["kill", "model", "interrupt", "reset_thread", "access"] },
    name: S, model: { type: ["string", "null"] }, modelProvider: { ...MODEL_PROVIDER_SCHEMA, type: ["string", "null"] },
    effort: { type: ["string", "null"] }, discard: B, reason: S, resetThread: B,
    allowInternet: NULLABLE_BOOL, fileAccess: OPTIONAL_FILE_ACCESS, allowFileAccess: NULLABLE_BOOL,
    extraDirs: OPTIONAL_DIRS, writableRoots: OPTIONAL_DIRS,
  }, ["swarmId", "action", "name"], { _meta: APP_ONLY }),
  toolDef("app_set_access_defaults", "Set access defaults for new workers (app-only).", {
    swarmId: { type: "string", minLength: 1 },
    defaultAllowInternet: NULLABLE_BOOL, defaultFileAccess: OPTIONAL_FILE_ACCESS, defaultExtraDirs: OPTIONAL_DIRS,
  }, ["swarmId"], { _meta: APP_ONLY }),
  toolDef("app_set_tier", "Set quota tier (app-only).", { tier: QUOTA_TIER }, ["tier"], { _meta: APP_ONLY }),
  toolDef("app_set_concurrency", "Set concurrency cap (app-only).", {
    maxConcurrent: I(1, MAX_CONCURRENT_LIMIT), reset: B,
  }, null, { _meta: APP_ONLY }),
  toolDef("app_delete_swarm", "Delete swarm (app-only).", {
    swarmId: { type: "string", minLength: 1 }, contextId: S, discard: B,
  }, ["swarmId"], { _meta: APP_ONLY }),
  toolDef("app_get_telemetry", "Telemetry summary or log compaction (app-only).", {
    action: { type: "string", enum: ["summary", "compact"] },
    days: I(0, 365), dryRun: B, minBytes: I(1024),
  }, null, { _meta: APP_ONLY }),
  toolDef("app_get_rules", "Read custom rules (app-only).", {}, null, { _meta: APP_ONLY }),
  toolDef("app_save_rules", "Save custom rules (app-only).", {
    content: S, action: S, rule: S, title: S, scope: S,
  }, null, { _meta: APP_ONLY }),
];

function resolveStartupStorage(cliDataDir) {
  return resolveEffectiveDataDir({
    cliDataDir, envDataDir: process.env.CODEX_SWARM_DATA_DIR || null, pluginRoot: PLUGIN_ROOT,
  });
}

export function resolveDataDir(cliDataDir = null) {
  return resolveStartupStorage(cliDataDir).dataDir;
}

// SwarmRuntime pins both explicit sources as cliDataDir. Retain the distinction
// for storage output without modifying the runtime's live board or gate.
const envDataDirRuntimes = new WeakSet();
function createRuntime(cliDataDir = null, cliMode = false) {
  const effective = resolveStartupStorage(cliDataDir);
  const runtime = new SwarmRuntime(effective.dataDir, {
    cliMode, cliDataDir, explicitDataDir: Boolean(cliDataDir || process.env.CODEX_SWARM_DATA_DIR),
  });
  if (effective.source === "env") envDataDirRuntimes.add(runtime);
  return runtime;
}

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

let _cachedDashboardHtml = { path: null, mtimeMs: -1, size: -1, text: null };
function loadDashboardHtml() {
  const htmlPath = process.env.CODEX_SWARM_APP_HTML || path.join(PLUGIN_ROOT, "ui", "dist", "dashboard.html");
  if (!fs.existsSync(htmlPath)) throw new Error(`Dashboard HTML not found at ${htmlPath}. Run 'npm run build' in ui/.`);
  const st = fs.statSync(htmlPath);
  if (_cachedDashboardHtml.path === htmlPath && _cachedDashboardHtml.mtimeMs === st.mtimeMs && _cachedDashboardHtml.size === st.size && _cachedDashboardHtml.text !== null) {
    return _cachedDashboardHtml.text;
  }
  const text = fs.readFileSync(htmlPath, "utf8");
  _cachedDashboardHtml = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, text };
  return text;
}

function computeUsageSummary(members) {
  const workers = members.filter((m) => m.role !== "coordinator");
  let reportedWorkers = 0;
  let inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, reasoningOutputTokens = 0, totalTokens = 0;
  let allComplete = workers.length > 0;
  for (const w of workers) {
    const u = w.usage;
    const has = Boolean(w.usageReported || (u && (u.inputTokens > 0 || u.outputTokens > 0 || u.totalTokens > 0)));
    if (has) {
      reportedWorkers++;
      inputTokens += Number(u?.inputTokens || 0);
      cachedInputTokens += Number(u?.cachedInputTokens || 0);
      outputTokens += Number(u?.outputTokens || 0);
      reasoningOutputTokens += Number(u?.reasoningOutputTokens || 0);
      totalTokens += Number(u?.totalTokens || ((u?.inputTokens || 0) + (u?.outputTokens || 0)));
      if (!w.usageComplete) allComplete = false;
    } else {
      allComplete = false;
    }
  }
  const usageStatus = reportedWorkers === 0 ? "pending" : (reportedWorkers === workers.length && allComplete) ? "reported" : "partial";
  return {
    usageStatus,
    reportedWorkers,
    totalWorkers: workers.length,
    cumulativeUsage: reportedWorkers > 0
      ? { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens }
      : null,
  };
}

function providerStatus(p) {
  return p.status || (!p.configured ? "no-token" : p.kind === "remote" ? "ready" : "opt-in");
}

function formatProviderStatus(p) {
  const status = providerStatus(p);
  const summary = `${p.id}:${status}`;
  if (p.id === "xai" && status === "invalid-url") return `${summary} (check CODEX_SWARM_XAI_BASE_URL or XAI_BASE_URL)`;
  if (p.id === "xai" && status === "no-token") return `${summary} (set XAI_API_KEY or GROK_API_KEY)`;
  if (p.id !== "gemini") return summary;
  const overrides = "CODEX_SWARM_GEMINI_BASE_URL or GEMINI_OPENAI_BASE_URL";
  if (status === "invalid-url") return `${summary} (check ${overrides})`;
  if (p.requiresResponsesGateway) {
    return `${summary} (Google's default uses Chat Completions. Codex needs a Responses-compatible gateway via ${overrides}.)`;
  }
  return p.baseUrlOverridden ? `${summary} (custom endpoint, Responses support unverified)` : summary;
}

function storageStatus(runtime, status = runtime.getStorageStatus()) {
  if (envDataDirRuntimes.has(runtime)) status = { ...status, effective: { ...status.effective, source: "env" } };
  // A save in another client can leave the live board on the old root.
  if (status.restartRequired != null || !runtime.dataDir) return status;
  const nextDataDir = status.effective.dataDir;
  if (!path.relative(runtime.dataDir, nextDataDir)) return status;
  return { ...status, activeDataDir: runtime.dataDir, nextDataDir, restartRequired: true };
}

function storageRevision(storage) {
  // Keep paths out of the revision and ignore small fluctuations on busy disks.
  const drives = storage.drives.map((d) => [
    d.drive, d.isSystemDrive, d.recommended, d.totalGB, Math.floor(d.freeGB), d.freeBytes > 0,
  ]);
  return createHash("sha256").update(JSON.stringify([
    storage.effective, storage.worktreesDir, storage.activeDataDir, storage.restartRequired, storage.driveSelectionRequired,
    storage.gate?.recommendedDrive, drives,
  ])).digest("base64url").slice(0, 16);
}

// Older runtimes expose only live rows. Their listSwarms() summaries may
// omit members, so prefer the underlying sessions and project public fields.
function killedFleetFromBoard(board) {
  const rows = [];
  for (const swarm of board.sessions?.values() ?? board.listSwarms()) {
    const session = swarm.members ? swarm : board.resolveSwarm?.(swarm.swarmId);
    for (const m of Object.values(session?.members ?? {})) {
      if (m.role === "coordinator" || (!m.killed && m.state !== "killed")) continue;
      rows.push({
        swarmId: swarm.swarmId, swarmTitle: session.meta?.title ?? swarm.title, name: m.name,
        state: "killed", killed: true, killedAt: m.killedAt ?? null, queued: false, retrying: false,
        harness: m.harness || "codex", modelProvider: m.modelProvider, model: m.model, resolvedModel: m.resolvedModel,
        effort: m.effort, sandbox: m.sandbox, fileAccess: m.fileAccess, pure: Boolean(m.pure), turns: m.turns || 0,
        lastActivity: m.lastActivity, lastProgressAt: m.lastProgressAt, lastError: m.lastError,
        usage: m.usage, usageReported: Boolean(m.usageReported),
      });
    }
  }
  return rows;
}

export function buildDashboardState(runtime, { swarmId, contextId, limit, swarmLimit, showAllSwarms, ifNoneMatchRev = null } = {}) {
  const quotaTier = getQuotaTierConfig(runtime.dataDir);
  const maxConcurrentConfig = getMaxConcurrentConfig(runtime.dataDir, quotaTier);
  const maxConcurrent = maxConcurrentConfig.maxConcurrent;
  const activeSwarmId = runtime.board.getActiveSwarmId();
  const sel = runtime.board.selectSwarm({ swarmId, contextId });
  const session = sel.session;
  const listLimit = showAllSwarms === true ? Infinity
    : [limit, swarmLimit].find((n) => Number.isSafeInteger(n) && n > 0) ?? 60;
  const storage = storageStatus(runtime);
  const slots = runtime.slots.stats();
  const stall = session ? runtime.getStallState(session.swarmId) : null;
  const globalRev = runtime.board.getStateRev?.() ?? 0;
  const sessionRev = session ? (runtime.board.getStateRev?.(session.swarmId) ?? session.stateRev ?? 0) : 0;
  const wtRev = session ? (runtime.getWorktreeOverviewRev?.(session.swarmId) ?? 0) : 0;
  const nativeRev = session ? (runtime.getNativeRev?.(session.swarmId) ?? 0) : 0;
  const nativeSwarm = session && runtime.crossSwarm ? runtime.crossSwarm.getDashboardSummary(session.dir) : null;
  const nativeSig = nativeSwarm?.linked
    ? `l:${nativeSwarm.head}:${nativeSwarm.liveCount}:${nativeSwarm.workingCount}:${nativeSwarm.pendingOutbox}:${nativeSwarm.inboundCursorSeq}`
    : `u:${nativeSwarm?.pendingOutbox || 0}`;
  const modelsRev = runtime.getModelsRev?.() ?? 0;
  // A configuration change can invalidate a pending model selection without a board event.
  // Only public status flags belong in a revision returned to the client.
  const providers = runtime.getProviders();
  const providerRev = providers.map((p) =>
    `${p.id}=${providerStatus(p)}/${Number(!!p.baseUrlOverridden)}/${Number(!!p.requiresResponsesGateway)}`
  ).join(",");
  const queueSig = slots.queued > 0 && Array.isArray(runtime.slots.waiters)
    ? runtime.slots.waiters.map((w) => w.reason || "").join(",")
    : "";
  const globalFleet = runtime.getGlobalFleet({ includeKilled: true });
  const killed = globalFleet.fleetKilled ?? runtime.getGlobalFleetKilled?.() ?? killedFleetFromBoard(runtime.board);
  const fleetKilledCount = globalFleet.fleetKilledCount ?? killed.length;
  const stateRev = [
    "v8", globalRev, sessionRev, sel.selectionSource, session?.swarmId || "-", sel.contextSwarmId || "-", activeSwarmId || "-",
    `${slots.active}/${slots.max}/${slots.queued}/${queueSig}`, quotaTier.id, maxConcurrent, listLimit,
    wtRev, `${nativeRev}/${nativeSig}`, modelsRev, providerRev, stall ? `${stall.dormant ? 1 : 0}/${stall.alertCount}` : "-",
    storageRevision(storage), fleetKilledCount,
  ].join(":");

  if (ifNoneMatchRev !== undefined && ifNoneMatchRev !== null && String(ifNoneMatchRev) === stateRev) {
    return {
      unchanged: true,
      stateRev,
      schemaVersion: 7,
      generatedAt: new Date().toISOString(),
    };
  }

  const allSwarms = runtime.board.listSwarms();
  const includedIds = new Set([session?.swarmId, sel.contextSwarmId].filter(Boolean));
  const swarms = [];
  for (const s of allSwarms) {
    if (includedIds.has(s.swarmId) || swarms.length < listLimit) swarms.push(s);
  }
  const fleetKilled = [...killed].sort((a, b) => (b.killedAt || "").localeCompare(a.killedAt || ""))
    .slice(0, MAX_FLEET_KILLED);

  const rawWt = session ? runtime.getWorktreeOverview(session.swarmId) : null;
  const worktreeOverview = rawWt ? {
    status: rawWt.status,
    baseCommit: rawWt.baseCommit ?? null,
    overlaps: (rawWt.overlaps || []).slice(0, 20).map((o) => ({ a: o.a, b: o.b, paths: (o.paths || []).slice(0, 12) })),
    manualReviewRequired: Array.isArray(rawWt.manualReviewRequired) ? rawWt.manualReviewRequired.slice(0, 20) : Boolean(rawWt.manualReviewRequired),
  } : null;

  let currentSwarm = null;
  if (session) {
    const members = Object.values(session.members).map(({ threadId: _t, threadPendingDelete: _p, ...m }) => ({
      ...m,
      channels: [...m.channels],
      queued: runtime.isWorkerQueued(session.swarmId, m.name),
      queueReason: m.queueReason || runtime.slots.queueReasonFor(`${session.swarmId}:${m.name}`),
    }));
    const usageMeta = computeUsageSummary(members);
    const totalBoardPosts = session.posts.length;
    const board = session.posts.slice(-200).map((p) => ({
      ...p, text: p.text.length > 2000 ? `${p.text.slice(0, 2000)}... [truncated]` : p.text,
    }));
    currentSwarm = {
      meta: session.meta,
      channels: runtime.board.listChannels(session.swarmId),
      members,
      board,
      totalBoardPosts,
      boardTruncated: totalBoardPosts > board.length,
      ...usageMeta,
      plan: runtime.board.loadPlan(session.swarmId) || runtime.getNativeSwarmPlan?.(session) || null,
      nativeSwarm,
      worktreeOverview,
      stallState: stall,
    };
  }
  return {
    schemaVersion: 7,
    serverVersion: SERVER_VERSION,
    stateRev,
    capabilities: DASHBOARD_CAPABILITIES,
    storage,
    generatedAt: new Date().toISOString(),
    slots,
    maxConcurrent,
    maxConcurrentConfig,
    quotaTier,
    quotaTiers: listQuotaTiers(),
    harnesses: runtime.getHarnesses(),
    providers,
    fleet: globalFleet.fleet.filter((m) => !m.killed && m.state !== "killed"),
    fleetKilled,
    fleetKilledCount,
    recentAlerts: globalFleet.alerts,
    activeSwarmId,
    selectedSwarmId: session?.swarmId ?? null,
    selectionSource: sel.selectionSource,
    selectionError: sel.selectionError,
    requestedSwarmId: sel.requestedSwarmId,
    contextId: sel.contextId,
    contextSwarmId: sel.contextSwarmId,
    totalSwarms: allSwarms.length,
    swarmsTruncated: allSwarms.length > swarms.length,
    swarms,
    currentSwarm,
    models: runtime.getCachedModels(),
    modelsByHarness: runtime.getModelsByHarness(),
  };
}

export function buildWorkerDetail(runtime, { swarmId, name, includeGit = true } = {}) {
  const session = runtime.board.resolveSwarm(swarmId), member = session.members[name];
  if (!member) throw new Error(`Member "@${name}" not found in swarm "${session.swarmId}".`);
  let git = null;
  if (includeGit !== false) {
    try { git = captureGitSnapshot(member.workspace || session.meta.cwd); } catch {}
  }
  const { threadId: _t, threadPendingDelete: _p, ...safe } = member;
  return {
    swarmId: session.swarmId,
    member: {
      ...safe,
      queued: runtime.isWorkerQueued(session.swarmId, name),
      queueReason: safe.queueReason || runtime.slots.queueReasonFor(`${session.swarmId}:${name}`),
    },
    liveText: runtime.getLiveText(session.swarmId, name),
    transcript: runtime.board.readTranscript(session.swarmId, name, 120),
    git,
  };
}

export async function buildWorkerDetailAsync(runtime, { swarmId, name, includeGit = true } = {}) {
  const session = runtime.board.resolveSwarm(swarmId), member = session.members[name];
  if (!member) throw new Error(`Member "@${name}" not found in swarm "${session.swarmId}".`);
  let git = null;
  if (includeGit !== false) {
    try { git = await captureGitSnapshotAsync(member.workspace || session.meta.cwd); } catch {}
  }
  const { threadId: _t, threadPendingDelete: _p, ...safe } = member;
  return {
    swarmId: session.swarmId,
    member: {
      ...safe,
      queued: runtime.isWorkerQueued(session.swarmId, name),
      queueReason: safe.queueReason || runtime.slots.queueReasonFor(`${session.swarmId}:${name}`),
    },
    liveText: runtime.getLiveText(session.swarmId, name),
    transcript: runtime.board.readTranscript(session.swarmId, name, 120),
    git,
  };
}

function formatCursorRow(m, { compact = false } = {}) {
  const state = m.retrying ? `retrying(${m.retryCount})` : m.queued ? `${m.state}(queued${m.queueReason ? `:${m.queueReason}` : ""})` : m.state;
  const lastPost = m.last_post_seq ? `#${m.last_post_seq} (${(m.last_post_time || "").slice(11, 19)})` : "—";
  if (compact) {
    const err = m.lastError ? ` !${m.lastError.code}` : "";
    return `- @${m.name} [${state}] read=#${m.read_seq || 0} post=${lastPost}${err}`;
  }
  const parked = m.parked_on ? `${m.parked_on.mode}@#${m.parked_on.since}` : "-";
  const ws = m.workspace?.mode === "worktree" ? ` ${m.autoWorktree ? "auto-wt" : "wt"}:${m.workspace.branch || "detached"}` : "";
  const harnessTag = m.role === "coordinator" ? "" : ` harness=${m.harness || "codex"}`;
  const pureTag = m.pure ? " pure" : "";
  const policyTag = m.policyBlocked ? " [policy]" : "";
  const baseMdl = m.resolvedModel || m.model || "default";
  const provMdl = m.modelProvider && !String(baseMdl).startsWith(`${m.modelProvider}/`) ? `${m.modelProvider}/${baseMdl}` : baseMdl;
  const mdl = `${provMdl}${m.effort ? `/${m.effort}` : ""}`;
  const err = m.lastError ? ` !${m.lastError.code}` : "";
  const act = m.lastActivity ? ` | ${m.lastActivity.replace(/\n/g, " ").slice(0, 90)}` : "";
  return `- @${m.name} [${state}]${harnessTag} model=${mdl}${pureTag}${policyTag} ch=[${m.channels.join(",")}]${ws} parked=${parked} read=#${m.read_seq || 0} post=${lastPost}${err}${act}`;
}

const formatPostLine = (p) =>
  `#${p.seq} [${(p.ts || "").slice(11, 19)}] #${p.channel} @${p.agent}${p.autoPosted ? " (auto)" : ""}: ${p.text}`;

const formatPostSummaryLine = (p) =>
  `#${p.seq} [${(p.ts || "").slice(11, 19)}] #${p.channel} @${p.agent} (${p.sourceBytes}B): ${p.text}`;

// Reject impossible inputs before waiting for a post. Even an empty JSON
// string needs two bytes. The selector checks the actual first post later.
function validateBoardLimits(args) {
  for (const [key, min] of [["maxTotalBytes", 2], ["maxPostChars", 1], ["maxBytes", 1], ["offsetBytes", 0]]) {
    if (args[key] != null && (!Number.isSafeInteger(args[key]) || args[key] < min)) {
      throw new RangeError(`${key} must be an integer >= ${min}.`);
    }
  }
}

// Wave waits send actual message objects. Text-only reads measure formatted
// lines instead, with JSON array framing covering the escaped line breaks.
function selectBoardPage(res, args, { direction, structured = false }) {
  const { messages } = res;
  const windowed = args.offsetBytes > 0 || args.maxBytes != null;
  const summary = Boolean(args.summary) && !windowed;
  const full = Boolean(args.full) && !summary;
  const defaultBudget = args.compact && (!full || windowed) ? DEFAULT_COMPACT_TOTAL_BYTES : null;
  const maxTotalBytes = args.maxTotalBytes ?? defaultBudget;
  const maxPostChars = summary ? (args.maxPostChars ?? 120)
    : full || windowed ? null : (args.maxPostChars ?? (args.compact ? DEFAULT_COMPACT_POST_CHARS : null));
  const format = summary ? formatPostSummaryLine : formatPostLine;
  const projected = summary || windowed || maxPostChars != null || maxTotalBytes != null;
  // A large wake-target list can exhaust a wave preview's budget before
  // even one character fits. Keep routing details on unabridged reads.
  let source = structured && projected && !full
    ? messages.map(({ mentions: _m, routing: _r, ...post }) => post)
    : messages;
  if (summary) source = source.map((p) => ({ ...p, sourceBytes: utf8ByteLength(p.text) }));
  const budgeted = projected
    ? selectByteBudgetedPosts(source, {
      maxTotalBytes, maxPostChars, summary, full, direction, serializeItem: structured ? null : format,
      offsetBytes: windowed ? args.offsetBytes : 0,
      maxBytes: windowed ? args.maxBytes : null,
    })
    : { posts: messages, truncatedCount: 0, droppedSeqs: [], nextSince: messages.at(-1)?.seq ?? null };
  const { posts, nextSince, truncatedCount, droppedSeqs } = budgeted;
  const beforeSeq = budgeted.beforeSeq ?? res.beforeSeq ?? null;
  const meta = [];
  if (summary) meta.push("summary");
  if (windowed && args.offsetBytes > 0) meta.push(`offsetBytes=${args.offsetBytes}`);
  if (!summary && truncatedCount) meta.push(`${truncatedCount} truncated`);
  if (droppedSeqs.length) {
    meta.push(`${droppedSeqs.length} ${summary ? "omitted" : "deferred"}`);
    if (direction === "forward" && nextSince != null) meta.push(`nextSince=#${nextSince}`);
  }
  if (beforeSeq != null) meta.push(`beforeSeq=#${beforeSeq}`);
  return {
    posts, format, maxTotalBytes, nextSince, beforeSeq, truncatedCount, droppedCount: droppedSeqs.length,
    note: meta.length ? ` [${meta.join(", ")}]` : "",
  };
}

function renderBoardMessagesText(res, args, { direction, emptyText }) {
  const { posts, format, maxTotalBytes, nextSince, beforeSeq, note } = selectBoardPage(res, args, { direction });
  let body = posts.length ? posts.map(format).join("\n") : emptyText;
  if (!posts.length && maxTotalBytes != null && utf8ByteLength(JSON.stringify(body)) > maxTotalBytes) body = "";
  return { body, emptyText, count: posts.length, note, nextSince, beforeSeq };
}

/** Only commit a successfully rendered, unfiltered page. Never rewind a concurrent read. */
function finishBoardReply(runtime, args, res, rendered, header, rawHeader) {
  const { body, emptyText, nextSince, beforeSeq } = rendered;
  const text = `${header}\n${body}`;
  let reply = text;
  if (header !== rawHeader || !body) {
    // Avoid constructing a second, potentially very large, unabridged reply for metrics.
    const rawBytes = utf8ByteLength(rawHeader) + (res.messages.length
      ? res.messages.reduce((n, p) => n + 1 + utf8ByteLength(formatPostLine(p)), 0)
      : 1 + utf8ByteLength(emptyText));
    reply = withMetricMeta(text, undefined, rawBytes);
  }

  const filtered = Array.isArray(args.seqs) || args.beforeSeq != null || (args.channel && args.channel !== "*");
  if (!filtered && beforeSeq == null && nextSince != null && !runtime.cliMode && args.updateCursor !== false) {
    const coord = runtime.board.sessions.get(res.swarmId)?.members?.coordinator;
    if (coord && nextSince > (coord.read_seq || 0) && !runtime.board.isOwnedByOtherLiveProcess(res.swarmId)) {
      runtime.board.updateMember(res.swarmId, "coordinator", { read_seq: nextSince }, { immediate: false });
    }
  }
  return reply;
}

function formatRateLimitsLine(rateLimits) {
  if (!rateLimits) return null;
  if (typeof rateLimits === "string") return rateLimits.trim() || null;
  if (typeof rateLimits !== "object") return String(rateLimits);
  const parts = [];
  const fmtBucket = (label, b) => {
    if (!b || typeof b !== "object") return;
    const used = b.usedPercent ?? b.used_percent ?? b.percentUsed;
    const rem = b.remaining ?? b.remainingRequests ?? b.remainingTokens;
    const lim = b.limit ?? b.max ?? b.limitRequests ?? b.limitTokens;
    const win = b.windowDurationMins ? `${b.windowDurationMins}m` : (b.window || "");
    const segs = [];
    if (used !== undefined && used !== null) segs.push(`${Number(used).toFixed(0)}% used`);
    if (rem !== undefined && lim !== undefined) segs.push(`${rem}/${lim} left`);
    else if (rem !== undefined) segs.push(`${rem} left`);
    if (win) segs.push(win);
    if (b.resetsAt || b.resetAt) segs.push(`resets ${String(b.resetsAt || b.resetAt).slice(0, 19)}`);
    if (segs.length) parts.push(`${label}(${segs.join(", ")})`);
  };
  if (rateLimits.planType || rateLimits.plan_type) parts.push(`plan=${rateLimits.planType || rateLimits.plan_type}`);
  fmtBucket("primary", rateLimits.primary);
  fmtBucket("secondary", rateLimits.secondary);
  if (!parts.length) {
    for (const [k, v] of Object.entries(rateLimits)) {
      if (v && typeof v === "object") fmtBucket(k, v);
      else if (v !== null && v !== undefined && v !== "") parts.push(`${k}=${v}`);
      if (parts.length >= 4) break;
    }
  }
  if (parts.length) return parts.join(" | ");
  const raw = JSON.stringify(rateLimits);
  return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw;
}

function formatMergeCheckText(report) {
  if (!report || typeof report !== "object") return String(report ?? "");
  const workers = Array.isArray(report.workers) ? report.workers : [];
  const overlaps = Array.isArray(report.overlaps) ? report.overlaps : [];
  const baseShort = report.baseCommit ? String(report.baseCommit).slice(0, 12) : "mixed/none";
  const lines = [
    `merge_check: status=${report.status} | base=${baseShort} | workers=${workers.length} | overlaps=${overlaps.length}`,
  ];
  for (const w of workers) {
    const err = w.error ? ` error="${w.error}"` : "";
    const unmerged = w.unmergedPaths?.length ? ` unmerged=[${w.unmergedPaths.join(", ")}]` : "";
    const count = Number.isInteger(w.fileCount) ? w.fileCount : (w.paths?.length || 0);
    const sample = Array.isArray(w.paths) && w.paths.length
      ? ` (${w.paths.slice(0, 8).join(", ")}${w.paths.length > 8 ? `, +${w.paths.length - 8} more` : ""})`
      : "";
    lines.push(`- @${w.name}: ${count} file(s)${sample}${unmerged}${err}`);
  }
  for (const o of overlaps) {
    lines.push(`! overlap @${o.a} <-> @${o.b} (${o.count || o.paths?.length || 0}): ${(o.paths || []).join(", ")}`);
  }
  if (Array.isArray(report.manualReviewRequired) && report.manualReviewRequired.length) {
    lines.push(`Manual review required: ${report.manualReviewRequired.map((n) => `@${n}`).join(", ")}`);
  }
  return lines.join("\n");
}

function formatPreflightText(report) {
  const { status, workerCount, dirtyCount, overlapCount, conflictCount, retainedCount, manualReviewCount, previewId } = report;
  const counts = `workers=${workerCount} dirty=${dirtyCount} overlaps=${overlapCount} conflicts=${conflictCount} retained=${retainedCount} manualReview=${manualReviewCount}`;
  const first = report.exceptions?.[0];
  const detail = previewId ? `previewId=${previewId}` : first ? `${first.worker}: ${first.reason}` : "";
  return `preflight_integrate: status=${status} | ${counts}${detail ? ` | ${detail}` : ""}`;
}

// Count the entire text field, including its JSON quotes, escaped header and
// line breaks. Iterate code points only when the compact reply needs clipping.
function fitWaveText(text, budget) {
  if (text.length <= budget && utf8ByteLength(JSON.stringify(text)) <= budget) return text;
  let remaining = budget - utf8ByteLength(JSON.stringify("…"));
  if (remaining < 0) return "";
  let end = 0;
  for (const char of text) {
    remaining -= utf8ByteLength(JSON.stringify(char)) - 2;
    if (remaining < 0) break;
    end += char.length;
  }
  return text.slice(0, end) + "…";
}

function waveReply(res, args = null) {
  // digestLine is deterministic, starts with the wave ID and lists issues
  // before pending workers. Keep the barrier result even on very large waves.
  const header = res.barrierMet === undefined
    ? `launch_wave swarmId=${res.swarmId} cursor=${res.cursor} deduplicated=${res.deduplicated}`
    : `swarmId=${res.swarmId} head=#${res.head} barrierMet=${res.barrierMet} reason=${res.reason} timedOut=${res.timedOut}`;
  const { digestLine, passed, failed, blocked, pending } = res.digest;
  let text = `${header} | passed=${passed} failed=${failed} blocked=${blocked} pending=${pending}\n${digestLine}`;
  const rawBytes = utf8ByteLength(JSON.stringify(res));
  if (!args) return withMetricMeta(sliceUtf8Bytes(text, 0, 1500).text, res, rawBytes);

  const page = selectBoardPage(res, args, { direction: "forward", structured: true });
  const budget = Math.min(page.maxTotalBytes ?? 1500, 1500);
  // The compact text may show fewer rows than the structured page. Reserve
  // room for its own cursor so text-only clients never skip unseen posts.
  const cursorNote = (seq) => ` [nextSince=#${seq}]`;
  const noteBytes = Math.max(utf8ByteLength(page.note), page.posts.length > 1 ? utf8ByteLength(cursorNote(page.nextSince)) : 0);
  // The two JSON quotes around the body pay for the escaped joining newline.
  // Refit from the original rows so the text continuation is never clipped
  // or measured relative to a preview that already contains a refetch call.
  const bodyBytes = budget - utf8ByteLength(JSON.stringify(text)) - noteBytes;
  if (page.posts.length && bodyBytes >= 2) {
    const messages = res.messages.slice(0, page.posts.length);
    try {
      const preview = renderBoardMessagesText({ messages }, { ...args, maxTotalBytes: bodyBytes }, {
        direction: "forward", emptyText: "",
      });
      const note = preview.count < page.posts.length ? cursorNote(preview.nextSince) : page.note;
      text += `${note}\n${preview.body}`;
    } catch (err) {
      // A valid structured page may leave too little room after the barrier.
      if (!(err instanceof RangeError)) throw err;
    }
  }
  return withMetricMeta(fitWaveText(text, budget), {
    ...res, messages: page.posts, nextSince: page.nextSince, hasMore: page.droppedCount > 0,
    truncatedCount: page.truncatedCount, droppedCount: page.droppedCount,
  }, rawBytes);
}

function formatIntegrateText(report) {
  if (!report || typeof report !== "object") return String(report ?? "");
  const integrated = Array.isArray(report.integrated) ? report.integrated : [];
  const retained = Array.isArray(report.retained) ? report.retained : [];
  const conflicts = Array.isArray(report.conflicts) ? report.conflicts : [];
  const tracked = Array.isArray(report.trackedFiles) ? report.trackedFiles : [];
  const untracked = Array.isArray(report.untrackedCopied)
    ? report.untrackedCopied
    : (Array.isArray(report.untrackedFiles) ? report.untrackedFiles : []);
  const mode = report.dryRun ? "dry-run " : "";
  const headNote = report.newHead
    ? ` head=${String(report.targetHead || "").slice(0, 8)}->${String(report.newHead).slice(0, 8)}`
    : (report.targetHead ? ` head=${String(report.targetHead).slice(0, 8)}` : "");
  const lines = [
    `integrate (${mode}strategy=${report.strategy || "patch"}): ${report.ok ? "ok" : "failed"}${headNote} | integrated=${integrated.length} [${integrated.join(", ") || "none"}] | retained=${retained.length}${retained.length ? ` [${retained.map((r) => r.name || r).join(", ")}]` : ""}`,
  ];
  if (tracked.length || untracked.length) {
    const allFiles = [...tracked, ...untracked.map((f) => `${f} (new)`)];
    lines.push(`Files (${tracked.length} tracked, ${untracked.length} untracked): ${allFiles.slice(0, 20).join(", ")}${allFiles.length > 20 ? `, +${allFiles.length - 20} more` : ""}`);
  }
  if (typeof report.diffStat === "string" && report.diffStat.trim()) {
    const statLine = report.diffStat.trim().split(/\r?\n/).at(-1);
    if (statLine) lines.push(`Diff: ${statLine.trim()}`);
  }
  for (const c of conflicts) {
    lines.push(`! conflict @${c.worker || "unknown"}${c.path ? ` (${c.path})` : ""}: ${c.reason || "conflict"}`);
  }
  if (report.rolledBack !== undefined) lines.push(`Rollback: ${report.rolledBack ? "clean" : "incomplete"}`);
  if (report.recoveryHint) lines.push(`Hint: ${report.recoveryHint}`);
  return lines.join("\n");
}

function formatPruneWorktreesText(report) {
  if (!report || typeof report !== "object") return String(report ?? "");
  const removed = Array.isArray(report.removed) ? report.removed : [];
  const retained = Array.isArray(report.retained) ? report.retained : [];
  const errors = Array.isArray(report.errors) ? report.errors : [];
  const trashCount = Array.isArray(report.trashRemoved) ? report.trashRemoved.length : (Number(report.trashRemoved) || 0);
  const lines = [
    `prune_worktrees (force=${Boolean(report.force)}): ${report.ok ? "ok" : "errors"} | removed=${removed.length}${removed.length ? ` [${removed.map((r) => r.name).join(", ")}]` : ""} | retained=${retained.length}${retained.length ? ` [${retained.map((r) => `${r.name}:${r.reason}`).join(", ")}]` : ""} | trashRemoved=${trashCount}`,
  ];
  for (const e of errors) lines.push(`! error ${e.name || e.worktreeRoot || ""}: ${e.error}`);
  return lines.join("\n");
}

function formatSlotHeader({ quotaTier, maxConcurrentConfig, slots }) {
  const capLabel = maxConcurrentConfig?.source === "settings"
    ? `custom ${slots.max}`
    : maxConcurrentConfig?.source === "env"
      ? `env ${slots.max}`
      : `cap ${slots.max}`;
  return `Tier: ${quotaTier.id} (${capLabel}) | Slots: ${slots.active}/${slots.max}${slots.queued ? ` (+${slots.queued} queued)` : ""}`;
}

function withMetricMeta(text, structuredContent, rawBytes, renderedBytes = utf8ByteLength(text)) {
  const out = structuredContent === undefined ? { text } : { text, structuredContent };
  Object.defineProperty(out, "_opMetrics", {
    value: { rawBytes, renderedBytes },
    enumerable: false,
  });
  return out;
}

function storageReply(runtime, settings) {
  const res = settings ? storageStatus(runtime, runtime.setStorageConfig(settings)) : storageStatus(runtime);
  const lines = [settings ? `dataDir=${res.nextDataDir}. ${res.message}` : formatStorageSummary(res)];
  if (res.restartRequired) lines.push(`Restart required. Active dataDir=${res.activeDataDir}.`);
  return { text: lines.join("\n"), structuredContent: res };
}

function dashboardStorageSettings(runtime, { drive, worktreesOnly = false, allowSystemDrive }) {
  if (typeof drive !== "string" || !drive.trim()) throw new Error("drive is required for app_set_storage_config.");
  if (typeof worktreesOnly !== "boolean") throw new Error("worktreesOnly must be a boolean.");
  if (!worktreesOnly) return { drive, allowSystemDrive };

  // A save replaces the config. Preserve the saved board choice (including
  // any pending restart) without persisting a temporary CLI or env override.
  const { config, drives } = runtime.getStorageStatus();
  const target = drives.find((d) => d.drive === drive);
  if (!target?.suggestedWorktreesDir) throw new Error(`Drive ${drive} is unavailable. Refresh drives and choose again.`);
  return {
    drive: config?.drive, dataDir: config?.dataDir, worktreesDir: target.suggestedWorktreesDir,
    allowSystemDrive: allowSystemDrive ?? config?.allowSystemDrive,
  };
}

async function handleSwarmTool(runtime, args, toolName = "swarm") {
  const allowed = TOOL_ALLOWED_ACTIONS[toolName];
  if (allowed && !allowed.has(args.action)) {
    throw new Error(`Unsupported ${toolName} action "${args.action}" (allowed: ${[...allowed].join(", ")}).`);
  }
  switch (args.action) {
    case "storage": return storageReply(runtime);
    case "set_storage": {
      const { drive, dataDir, worktreesDir, allowSystemDrive } = args;
      return storageReply(runtime, { drive, dataDir, worktreesDir, allowSystemDrive });
    }
    case "switch": {
      if (typeof args.swarmId !== "string" || !args.swarmId.trim()) throw new Error("swarmId is required for action='switch'.");
      const res = runtime.switchSwarm(args.swarmId);
      return { text: `Active swarm "${res.title}" (${res.swarmId}) | head=#${res.head}`, structuredContent: res };
    }
    case "title": {
      const meta = runtime.setTitle({ ...args, quotaTier: args.quotaTier ?? args.tier });
      return `Swarm "${meta.title}" (${meta.swarmId})\ncwd: ${meta.cwd}\ndefaultHarness: ${meta.defaultHarness || "codex"}${meta.defaultModelProvider ? `\ndefaultModelProvider: ${meta.defaultModelProvider}` : ""}${meta.defaultModel ? `\ndefaultModel: ${meta.defaultModel}` : ""}${meta.defaultPure ? "\ndefaultPure: true (zero-memory)" : ""}${meta.wakeupContext && meta.wakeupContext !== "full" ? `\nwakeupContext: ${meta.wakeupContext}` : ""}${meta.maxPeerWakes ? `\nmaxPeerWakes: ${meta.maxPeerWakes}` : ""}${meta.contextId ? `\ncontextId: ${meta.contextId}` : ""}`;
    }
    case "status": {
      const st = runtime.getStatus(args.swarmId, { contextId: args.contextId, listAll: Boolean(args.listAll) });
      const slotLine = formatSlotHeader(st);
      if (args.listAll) {
        if (!st.swarms.length) return `${slotLine}\nNo swarms recorded yet.`;
        return [slotLine, ...st.swarms.map((s) => `- ${s.swarmId} "${s.title}" cwd=${s.cwd} live=${s.liveCount} working=${s.workingCount} head=#${s.head}${s.defaultPure ? " [pure]" : ""}${s.doneAt ? " [done]" : ""}`)].join("\n");
      }
      const chLine = `Channels: ${st.channels.map((c) => `#${c.name}(${c.subscriberCount}${c.archived ? ",archived" : ""})`).join(" ")}`;
      const wt = st.worktreeOverview;
      const wtLine = wt ? `Worktrees: ${wt.status}${wt.overlaps.length ? ` (${wt.overlaps.length} overlap)` : ""}` : null;
      const hdr = `Swarm: "${st.meta.title}" (${st.swarmId}) | cwd=${st.meta.cwd} | head=#${st.head} | killed=${st.killedCount}${st.meta.defaultPure ? " [PURE]" : ""}${st.meta.doneAt ? " [DONE]" : ""}`;
      const isCompact = Boolean(args.compact) && !args.verbose;
      return [slotLine, hdr, ...(isCompact ? [] : [chLine]), ...(wtLine ? [wtLine] : []), ...st.members.map((m) => formatCursorRow(m, { compact: isCompact }))].join("\n");
    }
    case "models": {
      const res = await runtime.listModels({ all: Boolean(args.all), harness: args.harness || null, modelProvider: args.modelProvider || null });
      const hSummary = res.harnesses
        ? Object.values(res.harnesses).map((h) => `${h.id}:${h.available ? "ready" : "missing"}`).join(", ")
        : "";
      const pSummary = Array.isArray(res.providers) && res.providers.length
        ? res.providers.map(formatProviderStatus).join(", ")
        : "";
      const lines = [
        ...(hSummary ? [`Harnesses: ${hSummary}`] : []),
        ...(pSummary ? [`Providers: ${pSummary}`] : []),
        `Default model (${res.harness || "codex"}${res.modelProvider ? `/${res.modelProvider}` : ""}): ${res.defaultModel || res.defaultLabel || "(default)"}`,
      ];
      if (res.error) lines.push(`Note: ${res.error}`);
      const quotaLine = formatRateLimitsLine(res.rateLimits);
      if (quotaLine) lines.push(`Rate limits: ${quotaLine}`);
      else if (res.quotaNote) lines.push(`Quota note: ${res.quotaNote}`);
      for (const m of res.models || []) {
        lines.push(`- ${m.slug}${m.isDefault ? " (default)" : ""}${m.isGroup ? " [group]" : ""}${m.modelProvider ? ` [provider=${m.modelProvider}]` : ""}${m.reasoningLevels?.length ? ` effort=[${m.reasoningLevels.join(",")}]` : ""}`);
      }
      return lines.join("\n");
    }
    case "add": {
      const res = await runtime.addWorkersAsync(args.swarmId, "coordinator", args);
      const rows = res.members.map((m, i) => `- @${m.name} (#${res.briefSeqs[i]} in #${res.channel}) harness=${m.harness || "codex"}${m.modelProvider ? ` provider=${m.modelProvider}` : ""} sandbox=${m.sandbox}${m.pure ? " pure" : ""}${m.workspace?.mode === "worktree" ? ` ${m.autoWorktree ? "auto-wt" : "wt"}=${m.workspace.branch}` : ""}${m.forkParent ? ` fork=${m.forkParent}` : ""}`);
      return [`Added ${res.members.length} worker(s) to swarm ${res.swarmId}:`, ...rows].join("\n");
    }
    case "model": {
      const res = runtime.switchModel(args.swarmId, "coordinator", { ...args, resetThread: Boolean(args.resetThread) });
      const provTag = res.modelProvider ? `${res.modelProvider}/` : "";
      const resetNote = res.threadReset?.length ? ` (reset thread for: ${res.threadReset.join(", ")})` : "";
      return `Switched model for [${res.updated.join(", ")}] in ${res.swarmId} -> ${provTag}${res.model || "default"}${res.effort ? ` (effort=${res.effort})` : ""}${resetNote}`;
    }
    case "reset_thread": {
      const res = await runtime.resetThread(args.swarmId, "coordinator", args);
      const provTag = res.modelProvider ? `${res.modelProvider}/` : "";
      return {
        text: `Reset thread for [${res.reset.join(", ")}] in ${res.swarmId} (model=${provTag}${res.model || "default"}${res.effort ? `, effort=${res.effort}` : ""}; worktree/board/transcript preserved).`,
        structuredContent: res,
      };
    }
    case "interrupt": {
      const res = await runtime.interruptWorker(args.swarmId, "coordinator", args);
      return `Interrupted [${res.interrupted.join(", ") || "none"}] in ${res.swarmId}`;
    }
    case "channel": {
      const res = runtime.channelOp(args.swarmId, "coordinator", args);
      if (args.op === "list") {
        return res.channels.map((c) => `- #${c.name} subs=${c.subscriberCount} posts=${c.postCount}${c.archived ? " [archived]" : ""}${c.fromSeq ? ` from=#${c.fromSeq}` : ""}${c.topic ? ` — ${c.topic}` : ""}`).join("\n");
      }
      return `Channel ${args.op} ok: #${res.channel || res.name || args.channel}${res.channels ? ` [${res.channels.join(",")}]` : ""}`;
    }
    case "kill": {
      const res = await runtime.killWorkers(args.swarmId, "coordinator", {
        name: args.name, contextId: args.contextId ?? null, discard: Boolean(args.discard),
      });
      const orphan = res.orphanedHelpers.length ? `\nNote: orphaned helpers still live: ${res.orphanedHelpers.map((n) => `@${n}`).join(", ")}` : "";
      const retained = res.retainedWorktrees?.length
        ? `\nRetained unintegrated worktree(s): ${res.retainedWorktrees.map((w) => `${w.name} (${w.reason}${w.worktreeRoot ? ` at ${w.worktreeRoot}` : ""})`).join("; ")}. Pass discard=true or use codex_swarm_ops{action:"prune_worktrees", force:true} to discard.`
        : "";
      return {
        text: `Killed [${res.killed.join(", ")}] in ${res.swarmId}${orphan}${retained}`,
        structuredContent: res,
      };
    }
    case "launch_wave": return waveReply(await runtime.launchWave(args));
    case "merge_check": {
      const report = await runtime.runMergeCheckAsync(args.swarmId, args);
      const text = formatMergeCheckText(report);
      return withMetricMeta(text, report, utf8ByteLength(JSON.stringify(report, null, 2)));
    }
    case "preflight_integrate": {
      const report = await runtime.preflightIntegrate(args.swarmId, args);
      return withMetricMeta(formatPreflightText(report), report, utf8ByteLength(JSON.stringify(report, null, 2)));
    }
    case "integrate": {
      // A failed preflight returns null. Never turn that into an unchecked apply.
      if (args.previewId !== undefined && (typeof args.previewId !== "string" || !args.previewId.trim())) {
        throw Object.assign(new Error("Use a previewId from a successful preflight_integrate."), { code: "STALE_MERGE_PREVIEW" });
      }
      // Leave omitted options unset so previewId can supply the checked strategy and file selection.
      const report = await runtime.runIntegrateAsync(args.swarmId, args);
      const text = formatIntegrateText(report);
      return withMetricMeta(text, report, utf8ByteLength(JSON.stringify(report, null, 2)));
    }
    case "prune_worktrees": {
      const report = await runtime.pruneWorktrees(args.swarmId ?? null, { force: Boolean(args.force), contextId: args.contextId ?? null });
      const text = formatPruneWorktreesText(report);
      return withMetricMeta(text, report, utf8ByteLength(JSON.stringify(report, null, 2)));
    }
    case "link_native": {
      const res = runtime.linkNativeSwarm(args.swarmId, {
        conversationId: args.conversationId,
        nativeSwarmDir: args.nativeSwarmDir,
        channel: args.channel || "main",
        mirrorAll: Boolean(args.mirrorAll),
        appDataDir: args.appDataDir,
        fromSeq: args.fromSeq,
        contextId: args.contextId ?? null,
      });
      return {
        text: `Linked swarm ${res.swarmId} to native Antigravity swarm ${res.link.conversationId || res.link.nativeSwarmDir} (channel=#${res.link.channel}, cursor=#${res.link.inboundCursorSeq}, nativeHead=#${res.nativeSnapshot?.head || 0}, exists=${Boolean(res.nativeSnapshot?.exists)}).`,
        structuredContent: res,
      };
    }
    case "unlink_native": {
      const res = runtime.unlinkNativeSwarm(args.swarmId, { contextId: args.contextId ?? null });
      return {
        text: `Unlinked native Antigravity swarm from ${res.swarmId}${res.previousConversationId ? ` (was ${res.previousConversationId})` : ""}${res.outboxPreserved ? " (outbox history preserved)" : ""}.`,
        structuredContent: res,
      };
    }
    case "native_status": {
      const res = runtime.getNativeSwarmStatus(args.swarmId, {
        maxPosts: args.limit ?? 100,
        compact: args.compact,
        includePosts: args.includePosts,
        maxPostChars: args.maxPostChars,
        maxTotalBytes: args.maxTotalBytes,
        contextId: args.contextId ?? null,
      });
      const summary = res.linked
        ? `Linked to ${res.link.conversationId || res.link.nativeSwarmDir} (title="${res.nativeSnapshot?.title || "—"}", head=#${res.nativeSnapshot?.head || 0}, cursor=#${res.link.inboundCursorSeq}, pendingOutbox=${res.pendingOutboxCount})`
        : `Not linked to a native Antigravity swarm (pendingOutbox=${res.pendingOutboxCount}).`;
      const text = `Native federation status (${res.swarmId}): ${summary}`;
      return withMetricMeta(text, res, res.postsMeta?.rawBytes ?? utf8ByteLength(text), res.postsMeta?.renderedBytes ?? utf8ByteLength(text));
    }
    case "sync_native": {
      const res = runtime.syncNativeSwarm(args.swarmId, {
        limit: args.limit,
        mirrorAll: args.mirrorAll,
        channel: args.channel,
        useCoordinatorAgent: Boolean(args.useCoordinatorAgent),
        compact: Boolean(args.compact),
        maxMirrorChars: args.maxMirrorChars,
        maxPostChars: args.maxPostChars,
        maxTotalBytes: args.maxTotalBytes,
        contextId: args.contextId ?? null,
      });
      const text = res.linked
        ? `Synced native swarm into ${res.swarmId}: mirrored=${res.syncedCount}, skipped=${res.skippedCount}, cursor=#${res.inboundCursorSeq}${res.hasMore ? " (more available)" : ""}.`
        : `Swarm ${res.swarmId} is not linked to a native Antigravity swarm.`;
      return withMetricMeta(text, res, res.rawBytes ?? utf8ByteLength(text), res.renderedBytes ?? utf8ByteLength(text));
    }
    case "pull_native_outbox": {
      const res = runtime.pullNativeOutbox(args.swarmId, {
        afterId: args.afterId ?? 0,
        includeAcked: Boolean(args.includeAcked),
        limit: args.limit ?? 50,
        compact: args.compact,
        full: Boolean(args.full),
        ids: parseOutboxIds(args.ids),
        maxPostChars: args.maxPostChars,
        maxTotalBytes: args.maxTotalBytes,
        contextId: args.contextId ?? null,
      });
      const nextNote = res.hasMore && res.nextAfterId !== undefined ? `, nextAfterId=${res.nextAfterId}` : "";
      const refetchNote = Array.isArray(res.refetchIds) && res.refetchIds.length ? `, refetchIds=[${res.refetchIds.join(",")}]` : "";
      const text = `Native outbox (${res.swarmId}): ${res.entries.length} entry(s) returned (${res.totalPending} pending total, headId=${res.headId}${nextNote}${refetchNote}).`;
      return withMetricMeta(text, res, res.rawBytes ?? utf8ByteLength(text), res.renderedBytes ?? utf8ByteLength(text));
    }
    case "batch_pull_outbox": {
      const res = runtime.batchPullNativeOutbox(args.swarmId, args);
      const header = `${res.digest} nextAfterId=${res.nextAfterId} confirmAckIds=[${res.confirmAckIds.join(",")}] refetchIds=[${res.refetchIds.join(",")}]`;
      const relays = res.entries.filter((entry) => !entry.truncated).map(({ id, relayText }) => `#${id} ${relayText}`);
      const text = [header, ...relays].join("\n");
      return withMetricMeta(text, res, res.rawBytes ?? utf8ByteLength(text), res.renderedBytes);
    }
    case "ack_native_outbox": {
      const ids = parseOutboxIds(args.ids, "INVALID_ACK_ID");
      const opts = { upToId: args.upToId, contextId: args.contextId ?? null };
      const res = ids === undefined
        ? runtime.ackNativeOutbox(args.swarmId, opts)
        : runtime.ackNativeOutboxSparse(args.swarmId, { ...opts, ids });
      return {
        text: `Acknowledged native outbox (${res.swarmId}): ${ids ? `ids=[${ids.join(",")}], ` : ""}upToId=${res.ackedOutboxUpToId}, pending=${res.pendingOutboxCount}.`,
        structuredContent: res,
      };
    }
    case "set_tier": {
      const res = runtime.setTier(args.tier);
      const note = res.quotaTier.source === "env" ? ` (saved ${res.quotaTier.savedTier}; CODEX_SWARM_TIER env active)` : "";
      return {
        text: `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})${note}`,
        structuredContent: res,
      };
    }
    case "set_concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error(`Specify maxConcurrent (1-${MAX_CONCURRENT_LIMIT}) or reset=true.`);
      }
      const res = runtime.setConcurrency(args.reset ? null : args.maxConcurrent);
      const cfg = res.maxConcurrentConfig;
      const mode = cfg.source === "settings" ? `custom cap ${res.maxConcurrent}` : cfg.source === "env" ? `env cap ${res.maxConcurrent}` : `tier default ${res.maxConcurrent} (${res.quotaTier.id})`;
      const warn = cfg.envWarning ? ` (warning: ${cfg.envWarning})` : "";
      return {
        text: `Global concurrency limit: ${mode}${warn}`,
        structuredContent: res,
      };
    }
    case "delete": {
      if (typeof args.swarmId !== "string" || !args.swarmId.trim()) {
        throw new Error("swarmId is required for action='delete' (refusing to guess the active swarm).");
      }
      const res = await runtime.deleteSwarm(args.swarmId, { contextId: args.contextId ?? null, discard: Boolean(args.discard) });
      const retained = res.retainedWorktrees?.length
        ? ` | retained ${res.retainedWorktrees.length} unintegrated worktree(s)`
        : "";
      return {
        text: `Deleted swarm ${res.deleted}${res.nextActiveSwarmId ? ` (active -> ${res.nextActiveSwarmId})` : " (no swarms remaining)"}${retained}`,
        structuredContent: res,
      };
    }
    default:
      throw new Error(`Unsupported ${toolName} action "${args.action}".`);
  }
}

function parseStringList(val, splitNewlines = false) {
  if (val == null || Array.isArray(val)) return val;
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) return parsed.map(String); } catch {}
  }
  return trimmed.split(splitNewlines ? /\r?\n/ : /[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function parseOutboxIds(ids, code = "INVALID_OUTBOX_IDS") {
  if (ids == null) return undefined;
  const list = parseStringList(ids);
  const parsed = Array.isArray(list) && list.map((id) => typeof id === "string" ? Number(id) : id);
  if (!parsed || parsed.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw Object.assign(new Error("ids must be a list of positive integers."), { code });
  }
  return parsed;
}

function parseWaveWorkers(value) {
  let workers;
  try { workers = JSON.parse(value); } catch {}
  if (!Array.isArray(workers)) throw new Error("launch_wave workers must be a JSON array of worker specs.");
  return workers;
}

const rulesOptionsFor = (runtime) => (runtime?.rulesFile ? { rulesFile: runtime.rulesFile } : {});

function formatCustomRulesResult(action, res) {
  if (action === "get") return formatRulesSummary(res);
  if (action === "add") {
    return res.duplicate
      ? `Duplicate rule ignored (already present in ${res.path}).`
      : `Added rule to ${res.path} (${res.items.length} rule(s), ${res.bytes}/${res.maxBytes} bytes).`;
  }
  if (action === "set") {
    return res.deleted
      ? `Custom rules cleared (${res.path} removed).`
      : `Saved custom rules to ${res.path} (${res.bytes}/${res.maxBytes} bytes).`;
  }
  if (action === "remove") {
    return `Removed rule "${res.removed}" (${res.items.length} remaining; ${res.exists ? `${res.bytes}/${res.maxBytes} bytes` : "file deleted"}).`;
  }
  if (action === "reset") return `Custom rules reset (${res.path} removed).`;
  return formatRulesSummary(res);
}

// Dashboard edits are patches. Keep false, null and [] distinct from omission,
// and never let a defaults edit rename, move or activate the selected swarm.
function accessPatch(args, defaults = false) {
  const fields = defaults ? SWARM_ACCESS_FIELDS : WORKER_ACCESS_FIELDS;
  const patch = {};
  for (const key of Object.keys(fields)) {
    if (args[key] !== undefined) patch[key] = args[key];
  }
  if (!Object.keys(patch).length) throw new Error("Specify at least one access setting.");
  return patch;
}

export async function executeTool(runtime, name, rawArgs = {}, { allowLongWait = false } = {}) {
  const merged = rawArgs?.options && typeof rawArgs.options === "object" ? { ...rawArgs.options, ...rawArgs } : { ...rawArgs };
  if (typeof merged.tasks === "string") merged.tasks = parseStringList(merged.tasks, true);
  if (typeof merged.channels === "string") merged.channels = parseStringList(merged.channels, false);
  if (typeof merged.workers === "string") {
    merged.workers = merged.action === "launch_wave" ? parseWaveWorkers(merged.workers) : parseStringList(merged.workers);
  }
  const args = merged;

  if (["app_post_message", "app_worker_action", "app_set_access_defaults", "app_delete_swarm"].includes(name) &&
      (typeof args.swarmId !== "string" || !args.swarmId.trim())) {
    throw new Error(`swarmId is required for ${name}.`);
  }

  switch (name) {
    case "codex_swarm":
    case "codex_worker_control":
    case "codex_swarm_ops":
    case "swarm": return handleSwarmTool(runtime, args, name);
    case "codex_worker_add": return handleSwarmTool(runtime, { ...args, action: "add" }, "codex_worker_add");
    case "codex_post_message":
    case "post_message": {
      const sender = sanitizeFederatedSender({ fromAgent: args.fromAgent, originSystem: args.originSystem });
      const origin = sender.originSystem ? { system: sender.originSystem, agent: sender.agent } : null;
      const res = runtime.postMessage(args.swarmId, {
        agent: sender.agent, channel: args.channel, text: args.text, kind: sender.kind, origin, contextId: args.contextId,
      });
      const notes = [
        res.woken.length && `woken=${res.woken.join(",")}`,
        res.steered.length && `steered=${res.steered.join(",")}`,
        res.queued.length && `queued=${res.queued.join(",")}`,
        res.skippedPure?.length && `skippedPure=${res.skippedPure.join(",")}`,
        res.skippedPolicy?.length && `skippedPolicy=${res.skippedPolicy.join(",")}`,
        res.circuitBroken?.length && `circuitBroken=${res.circuitBroken.join(",")}`,
        res.nativeOutboxQueued && `nativeOutboxQueued=${res.nativeOutboxQueued}`,
      ].filter(Boolean).join(" ");
      return `Posted #${res.post.seq} in #${res.post.channel} (${res.swarmId})${notes ? ` | ${notes}` : ""}`;
    }
    case "codex_read_board":
    case "read_board": {
      validateBoardLimits(args);
      const res = runtime.readBoard(args.swarmId, { ...args, viewer: "coordinator", updateCursor: false });
      if (args.status) {
        const isCompact = Boolean(args.compact);
        const body = res.members.map((m) => formatCursorRow(m, { compact: isCompact })).join("\n");
        if (args.maxTotalBytes != null && utf8ByteLength(JSON.stringify(body)) > args.maxTotalBytes) {
          throw new RangeError("maxTotalBytes is too small for the status table. Use compact or increase maxTotalBytes.");
        }
        return `Swarm "${res.title}" (${res.swarmId}) | head=#${res.head} | live=${res.members.length} killed=${res.killedCount}${res.doneAt ? " [DONE]" : ""}\n${body}`;
      }
      const direction = args.since != null && !Array.isArray(args.seqs) ? "forward" : "backward";
      const rendered = renderBoardMessagesText(res, args, { direction, emptyText: "(no matching posts)" });
      const prefix = `Board (${res.swarmId}) | head=#${res.head} | showing `;
      const suffix = ` post(s)${res.hasMore ? " (more available)" : ""}`;
      const rawHeader = `${prefix}${res.messages.length}${suffix}:`;
      const header = rendered.note ? `${prefix}${rendered.count}/${res.messages.length}${suffix}${rendered.note}:` : rawHeader;
      return finishBoardReply(runtime, args, res, rendered, header, rawHeader);
    }
    case "codex_swarm_wait":
    case "swarm_wait": {
      validateBoardLimits(args);
      const res = await runtime.waitForBoard(args.swarmId, {
        ...args, updateCursor: false, maxTimeoutSec: allowLongWait ? 3600 : 145,
      });
      if (args.waveId != null) return waveReply(res, args);
      const working = res.status.members.filter((m) => m.role !== "coordinator" && m.state === "working").map((m) => m.name);
      const rendered = renderBoardMessagesText(res, args, { direction: "forward", emptyText: "(no new matching posts)" });
      const rawHeader = `codex_swarm_wait ${res.timedOut ? "TIMED OUT" : `WOKE (${res.messages.length} new)`} | swarm=${res.swarmId} head=#${res.head} | working=[${working.join(",")}]`;
      return finishBoardReply(runtime, args, res, rendered, rawHeader + rendered.note, rawHeader);
    }
    case "codex_rules": {
      const rulesOpts = rulesOptionsFor(runtime);
      const action = args.action || "get";
      let res;
      if (action === "get") res = getCustomRules(rulesOpts);
      else if (action === "add") res = addCustomRule({ rule: args.rule, title: args.title, scope: args.scope || "coordinator" }, rulesOpts);
      else if (action === "set") res = setCustomRules({ content: args.content }, rulesOpts);
      else if (action === "remove") res = removeCustomRule({ index: args.index, match: args.match }, rulesOpts);
      else if (action === "reset") res = resetCustomRules(rulesOpts);
      else throw new Error(`Unsupported codex_rules action "${action}".`);
      const text = formatCustomRulesResult(action, res);
      return withMetricMeta(text, res, utf8ByteLength(JSON.stringify(res)));
    }
    case "codex_telemetry":
    case "swarm_telemetry": {
      const action = args.action || "summary";
      if (action === "backfill") {
        const res = backfillHistoricalTelemetry(runtime.dataDir);
        return { text: `Telemetry backfill complete: indexed ${res.indexed} turn(s) (skipped ${res.skippedExisting}).`, structuredContent: res };
      }
      if (action === "compact") {
        const res = compactHistoricalLogs(runtime.dataDir, { minBytes: args.minBytes ?? undefined, dryRun: Boolean(args.dryRun) });
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
        return {
          text: `${res.dryRun ? "[dry-run] " : ""}Scanned ${res.scanned} raw log files (skipped ${res.skippedActive} active): ${res.compressed} compacted, ${mb(res.rawBytes)} -> ${mb(res.compressedBytes)} (saved ${mb(res.savedBytes)}).`,
          structuredContent: res,
        };
      }
      const summary = summarizeTelemetry(runtime.dataDir, { days: args.days ?? 7, includeBackfill: args.includeBackfill !== false });
      return { text: args.format === "json" ? JSON.stringify(summary, null, 2) : formatTelemetrySummary(summary), structuredContent: summary };
    }
    case "codex_swarm_dashboard":
    case "swarm_dashboard": {
      const state = buildDashboardState(runtime, args), cur = state.currentSwarm;
      const lines = [formatSlotHeader(state)];
      if (cur) {
        const live = cur.members.filter((m) => !m.killed && m.role !== "coordinator");
        const working = live.filter((m) => m.state === "working").length;
        const nativeNote = cur.nativeSwarm?.linked ? ` | native=${cur.nativeSwarm.conversationId || "linked"}(outbox=${cur.nativeSwarm.pendingOutbox})` : "";
        lines.push(`Active: "${cur.meta.title}" (${cur.meta.swarmId}) | head=#${cur.board.at(-1)?.seq || 0} | live=${live.length} (working=${working})${nativeNote}`);
      } else if (state.selectionError === "SWARM_NOT_FOUND") {
        lines.push(`Swarm ${state.requestedSwarmId} not found.`);
      } else if (state.selectionSource === "context_unbound") {
        lines.push(`No swarm bound to context ${state.contextId}.`);
      } else {
        lines.push("No active Codex swarms yet.");
      }
      const text = lines.join("\n");
      return withMetricMeta(text, state, utf8ByteLength(JSON.stringify(state)));
    }
    case "app_get_state": {
      const state = buildDashboardState(runtime, args);
      if (state.unchanged) return { text: `State unchanged (${state.stateRev})`, structuredContent: state };
      return { text: `State (${state.slots.active}/${state.slots.max} slots)`, structuredContent: state };
    }
    case "app_get_storage_config": return storageReply(runtime);
    case "app_set_storage_config": return storageReply(runtime, dashboardStorageSettings(runtime, args));
    case "app_read_worker": {
      const detail = await buildWorkerDetailAsync(runtime, { swarmId: args.swarmId, name: args.name, includeGit: args.includeGit });
      return { text: `Worker @${detail.member.name} [${detail.member.state}]`, structuredContent: detail };
    }
    case "app_post_message": {
      const res = runtime.postMessage(args.swarmId, { agent: "coordinator", channel: args.channel, text: args.text });
      return { text: `Posted #${res.post.seq}`, structuredContent: res };
    }
    case "app_worker_action": {
      if (args.action === "access") {
        const res = await runtime.setWorkerAccess(args.swarmId, "coordinator", { name: args.name, ...accessPatch(args) });
        return { text: `Access settings saved for @${args.name}`, structuredContent: res };
      }
      const res = args.action === "kill" ? await runtime.killWorkers(args.swarmId, "coordinator", { name: args.name, discard: Boolean(args.discard) })
        : args.action === "interrupt" ? await runtime.interruptWorker(args.swarmId, "coordinator", { name: args.name })
          : args.action === "model" ? runtime.switchModel(args.swarmId, "coordinator", { ...args, resetThread: Boolean(args.resetThread) })
            : args.action === "reset_thread" ? await runtime.resetThread(args.swarmId, "coordinator", args)
              : (() => { throw new Error(`Unsupported app_worker_action "${args.action}".`); })();
      return { text: `${args.action} @${args.name} ok`, structuredContent: res };
    }
    case "app_set_access_defaults": {
      const { swarmId } = args;
      const { title } = runtime.board.resolveSwarm(swarmId).meta;
      const { defaultAllowInternet, defaultFileAccess, defaultExtraDirs } = runtime.setTitle({
        swarmId, title, preserveActive: true, ...accessPatch(args, true),
      });
      return {
        text: "Access defaults saved for new workers.",
        structuredContent: { swarmId, defaultAllowInternet, defaultFileAccess, defaultExtraDirs },
      };
    }
    case "app_set_tier": {
      const res = runtime.setTier(args.tier);
      return { text: `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})`, structuredContent: res };
    }
    case "app_set_concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error(`Specify maxConcurrent (1-${MAX_CONCURRENT_LIMIT}) or reset=true.`);
      }
      const res = runtime.setConcurrency(args.reset ? null : args.maxConcurrent);
      return { text: `Global concurrency cap: ${res.maxConcurrent}`, structuredContent: res };
    }
    case "app_delete_swarm": {
      const res = await runtime.deleteSwarm(args.swarmId, { contextId: args.contextId ?? null, discard: Boolean(args.discard) });
      return { text: `Deleted swarm ${res.deleted}`, structuredContent: res };
    }
    case "app_get_telemetry": {
      const action = args.action || "summary";
      if (action === "compact") {
        const res = compactHistoricalLogs(runtime.dataDir, { minBytes: args.minBytes ?? undefined, dryRun: Boolean(args.dryRun) });
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
        return {
          text: `${res.dryRun ? "[dry-run] " : ""}Compacted ${res.compressed} transcript/event + ${res.opsCompressed || 0} ops file(s), saved ${mb(res.savedBytes)}.`,
          structuredContent: res,
        };
      }
      if (action === "summary") {
        const summary = summarizeTelemetry(runtime.dataDir, { days: args.days ?? 7, includeBackfill: true });
        return { text: formatTelemetrySummary(summary), structuredContent: summary };
      }
      throw new Error(`Unsupported app_get_telemetry action "${action}".`);
    }
    case "app_get_rules": {
      const res = getCustomRules(rulesOptionsFor(runtime));
      return { text: `Custom rules (${res.exists ? `${res.bytes}/${res.maxBytes} bytes` : "not configured"})`, structuredContent: res };
    }
    case "app_save_rules": {
      const rulesOpts = rulesOptionsFor(runtime);
      const action = args.action || (args.rule !== undefined ? "add" : "set");
      let res;
      if (action === "reset") res = resetCustomRules(rulesOpts);
      else if (action === "add") res = addCustomRule({ rule: args.rule, title: args.title, scope: args.scope || "coordinator" }, rulesOpts);
      else if (action === "set" || action === "save") res = setCustomRules({ content: args.content }, rulesOpts);
      else throw new Error(`Unsupported app_save_rules action "${action}".`);
      return { text: formatCustomRulesResult(action === "save" ? "set" : action, res), structuredContent: res };
    }
    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

function toolErrorResult(err) {
  const message = err?.message || String(err);
  if (err?.code === "STORAGE_DRIVE_SELECTION_REQUIRED") {
    // The runtime gate already lists free GB, a recommended set_storage call
    // and the explicit system-drive override. Keep the same choices on CLI.
    const gate = err.storageGate;
    const text = `${err.code}: ${gate?.message || message}\nYou can also choose Storage Drive in the Dashboard UI.`;
    return { content: [{ type: "text", text }], isError: true, structuredContent: { code: err.code, gate } };
  }
  if (err?.waveId || ["SWARM_NOT_FOUND", "WAVE_NOT_FOUND", "STALE_MERGE_PREVIEW"].includes(err?.code)) {
    const { code = "WAVE_LAUNCH_FAILED", swarmId, waveId } = err;
    const ids = waveId ? ` swarmId=${swarmId} waveId=${waveId}` : "";
    return { content: [{ type: "text", text: `${code}${ids}: ${message}` }], isError: true, structuredContent: { code, swarmId, waveId } };
  }
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

async function executeToolTracked(runtime, name, rawArgs = {}, opts = {}) {
  const start = Date.now();
  const skipTelemetryTool = name === "codex_telemetry" || name === "swarm_telemetry" || name === "app_get_telemetry";
  try {
    const raw = await executeTool(runtime, name, rawArgs, opts);
    const durationMs = Date.now() - start;
    const isFastPoll = (name === "app_get_state" || name === "app_read_worker") && durationMs < 500;
    if (!skipTelemetryTool && !isFastPoll) {
      const text = typeof raw === "string" ? raw : (raw?.text || "");
      const sc = raw && typeof raw === "object" ? raw.structuredContent : undefined;
      const opMetrics = raw && typeof raw === "object" ? raw._opMetrics : null;
      const resultPayload = sc !== undefined
        ? { content: [{ type: "text", text }], isError: false, structuredContent: sc }
        : { content: [{ type: "text", text }], isError: false };
      let wireBytes = null;
      try { wireBytes = Buffer.byteLength(JSON.stringify(resultPayload), "utf8"); } catch {}
      const textBytes = Buffer.byteLength(text, "utf8");
      const renderedBytes = opMetrics?.renderedBytes ?? textBytes;
      const rawBytes = opMetrics?.rawBytes ?? (sc !== undefined ? (wireBytes ?? textBytes) : textBytes);
      recordOpTelemetry(runtime.dataDir, {
        tool: name,
        durationMs,
        ok: true,
        args: rawArgs,
        resultMeta: sc && typeof sc === "object" ? {
          swarmId: sc.selectedSwarmId ?? sc.swarmId,
          contextId: sc.contextId,
          selectionSource: sc.selectionSource,
          selectionError: sc.selectionError,
          maxConcurrent: sc.maxConcurrent,
          mergeCheckStatus: sc.status,
          overlapCount: Array.isArray(sc.overlaps) ? sc.overlaps.length : undefined,
        } : {},
        responseBytes: textBytes,
        wireBytes,
        renderedBytes,
        rawBytes,
      });
    }
    return raw;
  } catch (err) {
    const durationMs = Date.now() - start;
    if (!skipTelemetryTool) {
      const errMsg = err?.message || String(err);
      let wireBytes = null;
      try { wireBytes = Buffer.byteLength(JSON.stringify(toolErrorResult(err)), "utf8"); } catch {}
      recordOpTelemetry(runtime.dataDir, {
        tool: name,
        durationMs,
        ok: false,
        errorCode: err?.code || "ERROR",
        errorMessage: errMsg,
        args: rawArgs,
        responseBytes: 0,
        wireBytes,
        renderedBytes: 0,
        rawBytes: 0,
      });
    }
    throw err;
  }
}

// --- Zero-Dependency MCP Stdio Server (NDJSON & Content-Length framing) ---

export function startMcpServer(cliDataDir) {
  const runtime = createRuntime(cliDataDir);
  let useContentLength = false, buf = Buffer.alloc(0), pending = 0, stdinEnded = false, closing = false;

  const send = (obj) => {
    const json = JSON.stringify(obj);
    process.stdout.write(useContentLength ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}` : `${json}\n`);
  };
  const shutdown = async (immediate = false) => {
    if (closing) return;
    closing = true;
    const force = setTimeout(() => process.exit(0), 3500);
    force.unref?.();
    await runtime.close().catch(() => {});
    if (immediate) return process.exit(0);
    process.stdout.end(() => process.exit(0));
  };
  const maybeExit = () => { if (stdinEnded && pending === 0) void shutdown(false); };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return;
    const { id, method, params } = msg;
    try {
      if (method === "initialize") {
        const ver = PROTOCOL_VERSIONS.has(params?.protocolVersion) ? params.protocolVersion : "2025-03-26";
        return send({ jsonrpc: "2.0", id, result: { protocolVersion: ver, capabilities: { tools: {}, resources: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "resources/list") {
        return send({ jsonrpc: "2.0", id, result: { resources: [{ uri: APP_URI, name: "Codex Swarm Dashboard", description: "Live Global Fleet, Session-Bound Overview, Agents Conversation Stream, and Channels/Board.", mimeType: APP_MIME_TYPE, _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "resources/read") {
        if (params?.uri !== APP_URI) return send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } });
        return send({ jsonrpc: "2.0", id, result: { contents: [{ uri: APP_URI, mimeType: APP_MIME_TYPE, text: loadDashboardHtml(), _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      if (method === "tools/call") {
        try {
          const raw = await executeToolTracked(runtime, params?.name, params?.arguments || {});
          const result = { content: [{ type: "text", text: typeof raw === "string" ? raw : raw.text }], isError: false };
          if (raw && typeof raw === "object" && raw.structuredContent !== undefined) result.structuredContent = raw.structuredContent;
          return send({ jsonrpc: "2.0", id, result });
        } catch (err) {
          return send({ jsonrpc: "2.0", id, result: toolErrorResult(err) });
        }
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } });
    }
  };

  const dispatch = (msg) => { pending++; Promise.resolve(handleMessage(msg)).catch(() => {}).finally(() => { pending--; maybeExit(); }); };

  const drainBuffer = () => {
    while (buf.length > 0) {
      if (/^Content-Length:/i.test(buf.subarray(0, Math.min(buf.length, 64)).toString("utf8"))) {
        useContentLength = true;
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const m = buf.subarray(0, headerEnd).toString("utf8").match(/Content-Length:\s*(\d+)/i);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const len = Number.parseInt(m[1], 10), start = headerEnd + 4;
        if (buf.length < start + len) return;
        const body = buf.subarray(start, start + len).toString("utf8");
        buf = buf.subarray(start + len);
        try { dispatch(JSON.parse(body)); } catch {}
      } else {
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line) try { dispatch(JSON.parse(line)); } catch {}
      }
    }
  };

  process.stdin.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); drainBuffer(); });
  process.stdin.on("end", () => { stdinEnded = true; maybeExit(); });
  process.stdout.on("error", () => void shutdown(true));
  process.on("SIGTERM", () => void shutdown(true));
  process.on("SIGINT", () => void shutdown(true));
  return runtime;
}

async function runCli(cliDataDir, argv) {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        `${SERVER_NAME} v${SERVER_VERSION} CLI`,
        "Usage:",
        "  node server/mcp-server.mjs [--data-dir <dir>] --cli <tool> [<json> | --stdin | --file <path>]",
        "  node server/mcp-server.mjs --cli set_tier pro200",
        "  node server/mcp-server.mjs --cli set_concurrency 32",
        "  node server/mcp-server.mjs --cli set_concurrency auto",
        "  node server/mcp-server.mjs --cli rules '{\"action\":\"get\"}'",
        "  node server/mcp-server.mjs --cli codex_rules '{\"action\":\"get\"}'",
        "  node server/mcp-server.mjs --cli telemetry '{\"days\":7}'",
        "  node server/mcp-server.mjs --cli compact_logs '{\"dryRun\":true}'",
        "  node server/mcp-server.mjs --cli backfill_telemetry",
      ].join("\n")
    );
    return;
  }
  const rest = argv.slice(1);
  let parsed = {};
  if (rest[0] === "--stdin") { const raw = fs.readFileSync(0, "utf8").trim(); parsed = raw ? JSON.parse(raw) : {}; }
  else if (rest[0] === "--file" && rest[1]) parsed = JSON.parse(fs.readFileSync(path.resolve(rest[1]), "utf8"));
  else if (cmd === "set_tier" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) parsed = { tier: rest[0] };
  else if (cmd === "set_concurrency" && rest.length === 1 && !rest[0].trimStart().startsWith("{")) {
    const val = rest[0].trim().toLowerCase();
    parsed = ["auto", "tier", "default", "reset", "null"].includes(val) ? { reset: true } : { maxConcurrent: Number.parseInt(val, 10) };
  } else if (rest[0]) parsed = JSON.parse(rest.join(" "));

  const runtime = createRuntime(cliDataDir, true);
  try {
    let toolName = cmd;
    let toolArgs = parsed;
    if (cmd === "set_tier") { toolName = "codex_swarm"; toolArgs = { action: "set_tier", tier: parsed.tier }; }
    else if (cmd === "set_concurrency") { toolName = "codex_swarm"; toolArgs = { action: "set_concurrency", ...parsed }; }
    else if (cmd === "telemetry") { toolName = "codex_telemetry"; toolArgs = { action: "summary", ...parsed }; }
    else if (cmd === "compact_logs") { toolName = "codex_telemetry"; toolArgs = { action: "compact", ...parsed }; }
    else if (cmd === "backfill_telemetry") { toolName = "codex_telemetry"; toolArgs = { action: "backfill", ...parsed }; }
    else if (cmd === "rules") { toolName = "codex_rules"; toolArgs = { action: "get", ...parsed }; }
    const out = await executeToolTracked(runtime, toolName, toolArgs, { allowLongWait: true });
    const isJsonCliOp = (toolName === "codex_swarm_ops" || toolName === "swarm")
      && ["merge_check", "preflight_integrate", "integrate", "prune_worktrees"].includes(toolArgs?.action ?? toolArgs?.options?.action);
    if (isJsonCliOp && out && typeof out === "object" && out.structuredContent !== undefined) {
      console.log(JSON.stringify(out.structuredContent, null, 2));
    } else {
      console.log(typeof out === "string" ? out : out.text);
    }
  } finally {
    await runtime.close();
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; }
  catch { return false; }
})();
if (isMain) {
  const rawArgs = process.argv.slice(2);
  const cliDataDir = parseDataDirArg(rawArgs);
  const cliIdx = rawArgs.indexOf("--cli");
  if (cliIdx !== -1) {
    runCli(cliDataDir, rawArgs.slice(cliIdx + 1)).catch((err) => { console.error(toolErrorResult(err).content[0].text); process.exit(1); });
  } else startMcpServer(cliDataDir);
}
