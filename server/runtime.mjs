import fs from "node:fs";
import path from "node:path";
import {
  AppServerClient,
  classifyTurnError,
  isRoutingGroupModel,
  listLocalModels,
  normalizeModelSelection,
  resolvePureMode,
  runPureExecTurn,
  toSandboxPolicy,
} from "./app-server.mjs";
import { BoardBridge } from "./board-bridge.mjs";
import { BoardStore, validateChannel, validateName } from "./board.mjs";
import { CrossSwarmBridge, parseCrossSwarmMentions, readNativeSwarmSnapshot } from "./cross-swarm.mjs";
import { ClaudeDriver } from "./drivers/claude-driver.mjs";
import { DshDriver } from "./drivers/dsh-driver.mjs";
import { detectHarnesses, HARNESS_META, HARNESSES, normalizeHarness } from "./drivers/index.mjs";
import { PiRpcDriver } from "./drivers/pi-rpc-driver.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  MAX_CONCURRENT_LIMIT,
  setMaxConcurrent,
  setQuotaTier,
} from "./quota-tiers.mjs";
import {
  buildCodexProviderOptions,
  getProviderStatus,
  isKnownProvider,
  listProviderPresets,
  normalizeProviderId,
  parseProviderModel,
  redactSecrets,
  resolveProviderEnv,
} from "./providers.mjs";
import { getCustomRules } from "./rules.mjs";
import { CrossProcessSlotPool } from "./slot-lock.mjs";
import { compressEventsFile, recordRuntimeTurnTelemetry } from "./telemetry.mjs";
import {
  createWorktree,
  createWorktreeAsync,
  getGitCheckoutIdentity,
  integrateWorktrees,
  integrateWorktreesAsync,
  isWriteSandbox,
  mergeCheck,
  mergeCheckAsync,
  pruneWorktrees,
  removeWorktree,
  removeWorktreeAsync,
  resolveCanonicalPath,
} from "./worktree.mjs";

const SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const RETRY_CAPS_MS = [3_000, 8_000, 18_000, 36_000, 72_000, 144_000];
const DEFAULT_EFFORT = "medium";
const HARNESS_DEFAULT_EFFORT = Object.freeze({ omp: "max" });
function defaultEffortForHarness(harness) { return HARNESS_DEFAULT_EFFORT[harness] || DEFAULT_EFFORT; }
const STARTUP_RITUAL_RE = /\bRTK\.md\b|mem-search|claude-mem/i;
const INTERACTIVE_CMD_RE = /\bpython3?\b[^\n]*\s-i\b|for\s+\w+\s+in\s+sys\.stdin\b|\bstty\s+-echo\b/i;
const RESUME_RETRY_PROMPT =
  "[System Auto-Retry] Your previous Codex turn was interrupted by a transient upstream error. " +
  "Continue from current workspace state and finish your assignment without repeating completed work.";
const PROVIDER_EFFORTS = new Set(["low", "medium", "high"]);
const PROVIDER_DEFAULT_MODEL = Object.freeze({ hf: "openai/gpt-oss-120b" });
const MAX_DELTA_ITEMS = 16;
const MAX_DELTA_CHARS = 128 * 1024;
const WT_OVERVIEW_TTL_MS = 15_000;
const USAGE_KEYS = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"];

/** Normalize any usage shape (camelCase / snake_case) to camelCase numbers, or null. */
function normUsage(u) {
  if (!u || typeof u !== "object") return null;
  const n = (a, b) => Number(u[a] ?? u[b] ?? 0) || 0;
  const out = {
    inputTokens: n("inputTokens", "input_tokens"),
    cachedInputTokens: n("cachedInputTokens", "cached_input_tokens"),
    outputTokens: n("outputTokens", "output_tokens"),
    reasoningOutputTokens: n("reasoningOutputTokens", "reasoning_output_tokens"),
    totalTokens: n("totalTokens", "total_tokens"),
  };
  if (!out.totalTokens) out.totalTokens = out.inputTokens + out.outputTokens;
  return out;
}
const addUsage = (a, b) => {
  const x = normUsage(a), y = normUsage(b);
  if (!x) return y; if (!y) return x;
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, x[k] + y[k]]));
};
const subUsage = (a, b) => {
  const x = normUsage(a), y = normUsage(b);
  if (!x) return null; if (!y) return x;
  return Object.fromEntries(USAGE_KEYS.map((k) => [k, Math.max(0, x[k] - y[k])]));
};
const usageIsZero = (u) => !u || USAGE_KEYS.every((k) => !u[k]);
const clampProviderEffort = (effort) => (!effort || PROVIDER_EFFORTS.has(effort) ? effort : "high");
const isLockTimeout = (err) => err?.code === "LOCK_TIMEOUT" || /LOCK_TIMEOUT|lock timeout/i.test(String(err?.message || ""));

const nowIso = () => new Date().toISOString();
const workerKey = (swarmId, name) => `${swarmId}:${name}`;
const defaultCh = (session, m) => m?.channels?.find((c) => c !== "main" && session?.channels?.[c] && !session.channels[c].archived) || "main";
const formatPosts = (posts) => posts.map((p) => `#${p.seq} [#${p.channel}] @${p.agent}: ${p.text}`).join("\n\n");
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const envInt = (name, fallback, min = 0, max = Infinity) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback;
};

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const fnTool = (name, description, properties, required) => ({
  type: "function", name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) },
});

export const WORKER_DYNAMIC_TOOLS = Object.freeze([
  fnTool("post_message", "Post to the shared board. Tag @peer or @coordinator to wake them; prefix completion posts with [done].", { text: S, channel: S }, ["text"]),
  fnTool("read_board", "Read board messages oldest-first, or set status=true for the live member cursor table.", {
    since: I(0), seqs: { type: "array", items: I(1) }, limit: I(1, 200), channel: S, status: B,
  }),
  fnTool("swarm", "Inspect status/models, manage channels, or add/model/kill/reset_thread your own helpers.", {
    action: { type: "string", enum: ["status", "models", "add", "model", "channel", "kill", "reset_thread"] },
    name: S, brief: S, fork: S, harness: { type: "string", enum: [...HARNESSES] }, model: S, modelProvider: S, role: S, channel: S, topic: S, reason: S, all: B, discard: B, resetThread: B,
    n: I(1, MAX_CONCURRENT_LIMIT), tasks: { type: "array", items: S, minItems: 1, maxItems: MAX_CONCURRENT_LIMIT }, channels: { type: "array", items: S },
    workspace: { type: "string", enum: ["inherit", "worktree", "share"] },
    effort: { type: "string", enum: [...EFFORT_LEVELS] }, sandbox: { type: "string", enum: Object.keys(SANDBOX_RANK) },
    op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"] }, fromSeq: I(1),
  }, ["action"]),
]);

function retryDelayMs(attempt) {
  const base = envInt("CODEX_SWARM_RETRY_BASE_MS", -1, 0);
  if (base >= 0) return base * attempt;
  const cap = RETRY_CAPS_MS[Math.min(attempt - 1, RETRY_CAPS_MS.length - 1)];
  return 1_000 + Math.floor(Math.random() * Math.max(1, cap - 1_000));
}

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
    const t = setTimeout(done, ms);
    t.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function backendFor(harness, pure) {
  if (harness === "claude") return pure ? "claude-pure" : "claude-stream";
  if (harness === "pi") return pure ? "pi-pure" : "pi-rpc";
  if (harness === "omp") return pure ? "omp-pure" : "omp-rpc";
  if (harness === "dsh") return pure ? "dsh-pure" : "dsh-headless";
  return pure ? "exec" : "app-server";
}

function buildWorkerInstructions(session, m, opts = {}) {
  const adder = m.addedBy || "coordinator";
  const harness = m.harness || "codex";
  const hLabel = HARNESS_META[harness]?.label || "Codex";
  const ws = m.workspace?.mode === "worktree"
    ? `Isolated Git worktree${m.autoWorktree ? " (auto-isolated)" : ""}: ${m.workspace.actualCwd} (branch: ${m.workspace.branch || "detached"}, base: ${m.workspace.baseCommit.slice(0, 8)}).`
    : `Shared workspace: ${m.workspace?.actualCwd || session.meta.cwd} (edit ONLY files assigned to you).`;
  if (m.pure) {
    return `You are @${m.name}, a clean zero-memory ${hLabel} worker in swarm "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox}
${ws}
- Start immediately; skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Deliver a complete, evidence-backed final answer citing exact file paths, commands run, and results.`;
  }
  const toolHint = (harness === "claude" || harness === "dsh")
    ? "MCP tools: `mcp__swarm__post_message` (`post_message`), `mcp__swarm__read_board` (`read_board`), `mcp__swarm__swarm` (`swarm`)."
    : "Tools: `post_message`, `read_board`, `swarm` (status, models, channels, adding/killing/modelling your own helpers).";
  const roHint = m.sandbox === "read-only" && harness !== "codex" && harness !== "dsh"
    ? "\n- Read-only mode: Bash and file-editing tools are disabled; use your native file reading/search tools (Read/Glob/Grep) directly and do NOT call Bash."
    : "";
  const base = `You are @${m.name}, a ${hLabel} worker in Swarm "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox} | Channels: ${m.channels.map((c) => `#${c}`).join(", ")}
${ws}
${toolHint}${roHint}
- Start immediately; never post greetings and skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Tag ONLY the next peer (@peer) or @${adder} via \`post_message\`; prefix completion posts with \`[done]\`, then END your turn.
- Ending your turn parks you at zero cost until @mentioned again; never poll \`read_board\`. Cite posts by \`#seq\`.
- Helpers you add should report to @${m.name}; integrate their work and \`kill\` them before finishing.`;
  let workerRules = "";
  try {
    ({ workerRules } = getCustomRules({ rulesFile: opts.rulesFile }));
  } catch {}
  return workerRules ? `${base}\n\n## Custom Worker Rules (from AGENTS.local.md)\n${workerRules}` : base;
}

export class SwarmRuntime {
  constructor(dataDir, opts = {}) {
    this.dataDir = path.resolve(dataDir);
    this.cliMode = Boolean(opts.cliMode);
    this.rulesFile = opts.rulesFile ? path.resolve(opts.rulesFile) : null;
    this.board = new BoardStore(this.dataDir, { normalizeOnLoad: !this.cliMode });
    this.slots = new CrossProcessSlotPool(this.dataDir);
    this.crossSwarm = opts.crossSwarm || new CrossSwarmBridge({ appDataDir: opts.appDataDir });
    this.appServer = opts.appServer || new AppServerClient({
      codexBin: opts.codexBin, codexHome: opts.codexHome, onToolCall: (p) => this._handleDynamicToolCall(p),
      envProvider: () => this._providerSpawnEnv(),
    });
    if (opts.appServer && !opts.appServer.onToolCall) this.appServer.onToolCall = (p) => this._handleDynamicToolCall(p);
    this.bridge = new BoardBridge({
      onToolCall: (req) => this._handleWorkerToolCall(req.swarmId, req.workerName, req.tool, req.arguments),
    });
    this.drivers = {
      claude: opts.claudeDriver || new ClaudeDriver({ claudeBin: opts.claudeBin }),
      pi: opts.piDriver || new PiRpcDriver("pi", { piBin: opts.piBin }),
      omp: opts.ompDriver || new PiRpcDriver("omp", { ompBin: opts.ompBin }),
      dsh: opts.dshDriver || new DshDriver({ dshBin: opts.dshBin }),
    };
    this.binOverrides = {
      codexBin: opts.codexBin || null,
      claudeBin: opts.claudeBin || null,
      piBin: opts.piBin || null,
      ompBin: opts.ompBin || null,
      dshBin: opts.dshBin || null,
    };
    Object.assign(this, {
      threadIndex: new Map(), workers: new Map(), coordWaiters: new Map(),
      stallState: new Map(), stallTimers: new Map(), closed: false, _cachedModels: null,
      _wtOverview: new Map(), _wtOverviewRev: new Map(), _nativeRev: new Map(), _harnessModels: new Map(), _modelsByHarnessCache: null,
      _modelsRev: 0, _doneCompressed: new Set(), _hungWarned: new Set(),
    });
    for (const s of this.board.sessions.values()) {
      for (const m of Object.values(s.members)) if (m.threadId) this.threadIndex.set(m.threadId, { swarmId: s.swarmId, name: m.name });
    }
    this._bindEvents();
  }

  _ws(swarmId, name) {
    const key = workerKey(swarmId, name);
    let ws = this.workers.get(key);
    if (!ws) this.workers.set(key, (ws = { active: null, wakeups: new Set(), initialPrompt: null, queuedAt: null, loop: null, abort: null, modelReset: false, pureConsumed: false, breakerNotified: false }));
    return ws;
  }

  /** Secret env merged into the persistent app-server at spawn (only providers with resolvable credentials). */
  _providerSpawnEnv() {
    const env = {};
    for (const id of ["hf", "local"]) {
      try { Object.assign(env, resolveProviderEnv(id).env); } catch {}
    }
    return env;
  }

  /**
   * Resolve `{ model, modelProvider }` for a harness. Codex: `hf/...`-style prefixes win, then the explicit
   * provider, then `inheritProvider`; provider models keep their exact IDs (incl. `org/` and `:backend`).
   */
  _resolveModelProvider(harness, rawModel, explicitProvider, { inheritProvider = null } = {}) {
    const hasModel = rawModel !== undefined;
    if (harness !== "codex") {
      const provider = explicitProvider !== undefined ? (explicitProvider ? String(explicitProvider).trim() : null) : inheritProvider;
      return { model: hasModel ? (rawModel ? String(rawModel).trim() : null) : undefined, modelProvider: provider || null };
    }
    const parsed = hasModel ? parseProviderModel(rawModel, explicitProvider ?? undefined) : { provider: null, model: undefined };
    let provider = parsed.provider ?? (explicitProvider !== undefined ? normalizeProviderId(explicitProvider) : normalizeProviderId(inheritProvider));
    provider = provider || null;
    assert(!provider || isKnownProvider(provider), `Unknown modelProvider "${provider}" (supported: hf, ollama, lmstudio, local).`);
    let model = parsed.model;
    if (hasModel && model && !provider) model = this._normModel(model);
    if (hasModel && !model) model = null;
    return { model, modelProvider: provider };
  }
  _live(session) { return Object.values(session.members).filter((m) => m.role !== "coordinator" && !m.killed); }
  _activeFor(tid) { const r = this.threadIndex.get(tid); return r ? (this.workers.get(workerKey(r.swarmId, r.name))?.active || null) : null; }
  _memberOf(a) { return a ? this.board.sessions.get(a.swarmId)?.members[a.name] : null; }
  _normModel(model) { return normalizeModelSelection(model, { codexHome: this.appServer.codexHome }); }
  _localModels() { return listLocalModels({ codexHome: this.appServer.codexHome }); }

  _bindEvents() {
    this.board.on("post", ({ swarmId, post }) => {
      if (this.cliMode) return;
      const session = this.board.sessions.get(swarmId);
      if (session) {
        try {
          const out = this.crossSwarm.enqueueOutbound(session.dir, {
            codexSeq: post.seq, fromAgent: post.agent, channel: post.channel,
            text: post.text, kind: post.kind, origin: post.origin || null, requireLinked: true,
          });
          if (out?.queued && out.entries?.length) {
            this._bumpNativeRev(swarmId);
            if (this._lastRouting) this._lastRouting.nativeOutboxQueued = (this._lastRouting.nativeOutboxQueued || 0) + out.entries.length;
          }
        } catch {}
      }
      if (post.kind !== "stall") this._ensureStallTimer(swarmId);
      if (post.kind !== "brief") this._routePost(swarmId, post);
      if (post.agent === "coordinator") this._maybeCompressOnDone(swarmId);
    });
    // App-server events are correlated by (procGeneration, threadId, turnId) and only ever touch
    // persistent Codex app-server actives (never pure exec or external-harness turns).
    const activeFor = (p, meta, turnId = p?.turnId) => {
      const a = this._activeFor(p?.threadId);
      if (!a || a.kind !== "appserver") return null;
      if (meta?.procGeneration != null && a.procGeneration != null && meta.procGeneration !== a.procGeneration) return null;
      if (turnId && a.turnId && turnId !== a.turnId) return null;
      return a;
    };
    const listeners = {
      "item/agentMessage/delta": (p, meta) => {
        const a = activeFor(p, meta);
        if (!a) return;
        const now = nowIso();
        if (!a.firstProgressAt) a.firstProgressAt = now;
        this._appendDelta(a, p.itemId || "_default", p.delta || "", now);
      },
      "item/started": (p, meta) => this._onItemEvent(activeFor(p, meta), "started", p?.item),
      "item/completed": (p, meta) => this._onItemEvent(activeFor(p, meta), "completed", p?.item),
      "thread/tokenUsage/updated": (p, meta) => {
        const ref = this.threadIndex.get(p?.threadId), t = p?.tokenUsage?.total;
        if (!ref || !t) return;
        const a = this._activeFor(p?.threadId);
        if (a && a.kind === "appserver" && meta?.procGeneration != null && a.procGeneration != null && meta.procGeneration !== a.procGeneration) return;
        this._applyThreadUsage(ref.swarmId, ref.name, p.threadId, t, a?.kind === "appserver" ? a : null);
      },
      error: (p, meta) => {
        const a = activeFor(p, meta);
        if (!a || !p?.willRetry) return;
        const msg = redactSecrets(p?.error?.message || "Reconnecting...");
        if (this._memberOf(a)) this._memberOf(a).lastActivity = msg.slice(0, 110);
        this.board.appendTranscript(a.swarmId, a.name, { type: "retry", code: "internal_retry", message: msg });
      },
      "turn/completed": (p, meta) => {
        const turnId = p?.turn?.id || p?.turnId || null;
        const a = this._activeFor(p?.threadId);
        if (!a || a.kind !== "appserver") return;
        if (meta?.procGeneration != null && a.procGeneration != null && meta.procGeneration !== a.procGeneration) return;
        const payload = { status: p?.turn?.status || "completed", error: p?.turn?.error || null };
        if (!a.turnId && turnId) { a.earlyCompletions.set(turnId, payload); return; } // turn/start response not yet seen
        if (turnId && a.turnId && turnId !== a.turnId) return; // stale completion from an older turn
        a.finish(payload);
      },
      exit: ({ reason, procGeneration } = {}) => {
        const error = { message: `codex app-server disconnected (${reason})`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
        for (const ws of this.workers.values()) {
          const a = ws.active;
          if (!a || a.kind !== "appserver") continue;
          if (procGeneration != null && a.procGeneration != null && a.procGeneration !== procGeneration) continue;
          a.finish({ status: "failed", error });
        }
      },
    };
    for (const [ev, fn] of Object.entries(listeners)) this.appServer.on(ev, fn);
  }

  _appendDelta(a, id, delta, now = nowIso()) {
    let next = (a.deltas.get(id) || "") + delta;
    if (next.length > MAX_DELTA_CHARS) next = next.slice(-MAX_DELTA_CHARS);
    a.deltas.delete(id); a.deltas.set(id, next); a.lastItemId = id;
    while (a.deltas.size > MAX_DELTA_ITEMS) a.deltas.delete(a.deltas.keys().next().value);
    const line = next.trim().split(/\r?\n/).at(-1)?.slice(0, 110);
    const m = this._memberOf(a);
    if (m) {
      if (line) m.lastActivity = line;
      m.lastProgressAt = now;
      const nowMs = Date.now();
      if (!a._lastMetaBumpMs || nowMs - a._lastMetaBumpMs >= 250) {
        a._lastMetaBumpMs = nowMs;
        this.board.updateMember(a.swarmId, a.name, { ...(line ? { lastActivity: line } : {}), lastProgressAt: now }, { immediate: false });
      }
    }
    a.lastProgressAt = now;
  }

  /** Fold a cumulative per-thread token total into lifetime member.usage without double counting. */
  _applyThreadUsage(swarmId, name, threadId, total, active = null) {
    const m = this.board.sessions.get(swarmId)?.members[name];
    if (!m) return;
    const t = normUsage(total);
    if (!t) return;
    const bl = m.usageTurnBaseline;
    // Legacy (<=0.7) members stored the thread total directly in usage: use it as the baseline.
    const base = bl && bl.threadId === threadId ? normUsage(bl.total) : (!bl && m.threadId === threadId ? normUsage(m.usage) : null);
    const reset = base && (t.inputTokens < base.inputTokens || t.outputTokens < base.outputTokens);
    const inc = reset ? t : subUsage(t, base);
    const usage = usageIsZero(inc) ? (normUsage(m.usage) || t) : addUsage(m.usage, inc);
    if (active) active.turnUsage = t;
    this.board.updateMember(swarmId, name, {
      usage, usageReported: true, usageComplete: true, usageTurnBaseline: { threadId, total: t },
    }, { immediate: false });
  }

  /** Fold a running per-turn usage report (external harness / pure exec) into lifetime member.usage. */
  _applyTurnUsage(active, usage) {
    const m = this._memberOf(active);
    const u = normUsage(usage);
    if (!m || !u) return;
    const prev = active.lastTurnUsage;
    const reset = prev && (u.inputTokens < prev.inputTokens || u.outputTokens < prev.outputTokens);
    const inc = reset ? u : subUsage(u, prev);
    active.lastTurnUsage = u;
    active.turnUsage = u;
    if (!usageIsZero(inc) || !m.usageReported) {
      this.board.updateMember(active.swarmId, active.name, {
        usage: usageIsZero(inc) ? (normUsage(m.usage) || u) : addUsage(m.usage, inc),
        usageReported: true, usageComplete: true,
      }, { immediate: false });
    }
  }

  _maybeCompressOnDone(swarmId) {
    const session = this.board.sessions.get(swarmId);
    if (!session?.meta?.doneAt || this._doneCompressed.has(swarmId)) return;
    this._doneCompressed.add(swarmId);
    for (const m of Object.values(session.members)) {
      if (m.role === "coordinator" || m.state === "working" || m.retrying) continue;
      this._compressTranscriptLater(swarmId, m.name);
    }
  }

  _compressTranscriptLater(swarmId, name) {
    const file = this.board.transcriptFilePath?.(swarmId, name);
    if (!file) return;
    const t = setTimeout(() => {
      if (this.closed || !this.board.sessions.has(swarmId)) return;
      try { compressEventsFile(file); } catch {}
    }, 50);
    t.unref?.();
  }

  setTitle({ swarmId, contextId = null, title, cwd, newSwarm = false, quotaTier, defaultHarness, defaultModel, defaultModelProvider, defaultEffort, defaultPure, planPath, maxPeerWakes }) {
    assert(typeof title === "string" && title.trim(), "title is required.");
    assert(!defaultEffort || EFFORT_LEVELS.has(defaultEffort), `Invalid defaultEffort "${defaultEffort}".`);
    assert(defaultPure === undefined || typeof defaultPure === "boolean", "defaultPure must be a boolean.");
    assert(maxPeerWakes === undefined || maxPeerWakes === null || (Number.isInteger(maxPeerWakes) && maxPeerWakes >= 1 && maxPeerWakes <= 50), "maxPeerWakes must be an integer 1..50 (or null to use the env default).");
    const normHarness = defaultHarness !== undefined ? normalizeHarness(defaultHarness) : undefined;
    const activeId = !swarmId && !newSwarm ? this.board.getActiveSwarmId(contextId) : null;
    const active = activeId ? this.board.sessions.get(activeId) : null;
    const existing = (!newSwarm && swarmId) ? this.board.sessions.get(swarmId) : active;
    const createNew = Boolean(newSwarm) || Boolean(active && cwd && path.resolve(cwd) !== path.resolve(active.meta.cwd));
    const effectiveDefaultHarness = normHarness ?? (createNew ? null : existing?.meta?.defaultHarness) ?? "codex";
    const harnessChanged = normHarness !== undefined && normHarness !== (existing?.meta?.defaultHarness ?? "codex");
    const nextDefaultEffort = defaultEffort !== undefined
      ? defaultEffort
      : (!existing || createNew || harnessChanged)
        ? defaultEffortForHarness(effectiveDefaultHarness)
        : undefined;
    const model = defaultModel !== undefined
      ? (effectiveDefaultHarness === "codex" ? this._normModel(defaultModel) : (defaultModel ? String(defaultModel).trim() : null))
      : undefined;
    // Provider: `hf/...` prefix on defaultModel wins; else explicit defaultModelProvider; a new defaultModel without
    // prefix/explicit provider keeps the existing provider only for non-codex harnesses (codex resets to default).
    let nextModel = model;
    let nextProvider;
    if (defaultModel !== undefined || defaultModelProvider !== undefined) {
      const inherit = createNew ? null : (existing?.meta?.defaultModelProvider ?? null);
      const r = this._resolveModelProvider(effectiveDefaultHarness, defaultModel, defaultModelProvider,
        { inheritProvider: defaultModel !== undefined && effectiveDefaultHarness === "codex" ? null : inherit });
      if (defaultModel !== undefined) nextModel = r.model;
      else if (effectiveDefaultHarness === "codex" && existing && !createNew && (r.modelProvider || null) !== inherit) nextModel = null;
      nextProvider = r.modelProvider;
    }
    return this.board.createOrRenameSwarm({
      swarmId, contextId, title, cwd, newSwarm: createNew, quotaTier,
      ...(normHarness !== undefined ? { defaultHarness: normHarness } : {}),
      defaultModel: nextModel,
      ...(nextProvider !== undefined ? { defaultModelProvider: nextProvider } : {}),
      ...(maxPeerWakes !== undefined ? { maxPeerWakes } : {}),
      ...(nextDefaultEffort !== undefined ? { defaultEffort: nextDefaultEffort } : {}),
      ...(defaultPure !== undefined ? { defaultPure } : {}),
      planPath,
    }).meta;
  }

  setTier(tier) {
    const quotaTier = setQuotaTier(this.dataDir, tier);
    const maxConcurrentConfig = getMaxConcurrentConfig(this.dataDir, quotaTier);
    this.slots.drain();
    return { quotaTier, maxConcurrent: maxConcurrentConfig.maxConcurrent, maxConcurrentConfig };
  }

  setConcurrency(raw) {
    const maxConcurrentConfig = setMaxConcurrent(this.dataDir, raw);
    const quotaTier = getQuotaTierConfig(this.dataDir);
    this.slots.drain();
    return { quotaTier, maxConcurrent: maxConcurrentConfig.maxConcurrent, maxConcurrentConfig };
  }

  getHarnesses({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._harnessesCache && now - this._harnessesCache.at < 30_000) {
      return this._harnessesCache.value;
    }
    const value = detectHarnesses(this.binOverrides);
    this._harnessesCache = { at: now, value };
    return value;
  }

  async listModels({ all = false, harness = null, modelProvider = null, fresh = false } = {}) {
    const harnesses = this.getHarnesses();
    if (harness) {
      const h = normalizeHarness(harness);
      const remember = (res) => {
        if (!all && !modelProvider && Array.isArray(res?.models)) {
          this._harnessModels.set(h, { at: Date.now(), models: res.models });
          this._modelsByHarnessCache = null;
          this._modelsRev++;
        }
        return res;
      };
      if (h === "claude") return { ...remember(this.drivers.claude.listModels({ all })), harnesses };
      if (h === "dsh") return { ...remember(this.drivers.dsh.listModels({ all })), harnesses };
      if (h === "pi" || h === "omp") return { ...remember(await this.drivers[h].listModels({ all, ...(modelProvider ? { modelProvider } : {}) })), harnesses };
    }
    const res = await this.appServer.listModels({ all, modelProvider, fresh });
    if (!all && !modelProvider && Array.isArray(res?.models) && res.models.length) {
      this._cachedModels = res.models;
      this._modelsByHarnessCache = null;
      this._modelsRev++;
    }
    return { harness: "codex", ...res, providers: getProviderStatus(), harnesses };
  }
  getCachedModels() { return this._cachedModels || this._localModels().models; }
  getModelsRev() { return this._modelsRev; }
  getWorktreeOverviewRev(swarmId) { return this._wtOverviewRev.get(swarmId) || 0; }
  getNativeRev(swarmId) { return this._nativeRev.get(swarmId) || 0; }
  _bumpNativeRev(swarmId) { this._nativeRev.set(swarmId, (this._nativeRev.get(swarmId) || 0) + 1); }

  _doesPostNeedNativeRelay(session, post) {
    if (!session || !post) return false;
    if (post.kind === "federated" || post.origin?.system === "antigravity") return false;
    if (post.agent === "coordinator" || String(post.agent || "").startsWith("agy:")) return false;
    const m = parseCrossSwarmMentions(post.text);
    if (!m.toNative.length && !m.toNativeAll) return false;
    try { return Boolean(this.crossSwarm.getLink(session.dir)); } catch { return false; }
  }

  getNativeSwarmPlan(session) {
    if (!session) return null;
    let link;
    try { link = this.crossSwarm.getLink(session.dir); } catch { return null; }
    if (!link?.nativeSwarmDir) return null;
    let snap;
    try { snap = readNativeSwarmSnapshot(link.nativeSwarmDir, { maxPosts: 0 }); } catch { return null; }
    const raw = snap?.plan;
    const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
    if (!isObj(raw)) return null;
    const g = raw.goal;
    const goal = typeof g === "string" && g.trim() ? { title: g.trim(), line: "" }
      : isObj(g) && typeof g.title === "string" && g.title.trim() ? { title: g.title.trim(), line: typeof g.line === "string" ? g.line.trim() : "" } : null;
    if (!goal || !isObj(raw.tasks) || !Array.isArray(raw.threads)) return null;
    if (raw.threads.some((t) => !isObj(t) || typeof t.title !== "string" || !Array.isArray(t.tasks))) return null;
    return {
      goal,
      tasks: Object.fromEntries(Object.entries(raw.tasks).filter(([, v]) => typeof v === "string")),
      threads: raw.threads.map((t, i) => ({
        id: typeof t.id === "string" ? t.id : `thread-${i + 1}`,
        title: t.title,
        goal: typeof t.goal === "string" ? t.goal : "",
        tasks: t.tasks.filter((x) => typeof x === "string"),
      })),
    };
  }

  linkNativeSwarm(swarmId, { conversationId, nativeSwarmDir, channel = "main", mirrorAll = false, appDataDir, fromSeq, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const ch = typeof channel === "string" && channel.trim() ? channel.trim().replace(/^#+/, "").toLowerCase() : "main";
    assert(session.channels[ch] && !session.channels[ch].archived, `Channel "#${ch}" does not exist or is archived.`);
    const res = this.crossSwarm.link(session.dir, { conversationId, nativeSwarmDir, channel: ch, mirrorAll: Boolean(mirrorAll), appDataDir, fromSeq });
    this._bumpNativeRev(session.swarmId);
    return { swarmId: session.swarmId, ...res };
  }

  unlinkNativeSwarm(swarmId, { contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const res = this.crossSwarm.unlink(session.dir);
    this._bumpNativeRev(session.swarmId);
    return { swarmId: session.swarmId, ...res };
  }

  getNativeSwarmStatus(swarmId, { maxPosts = 100, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return { swarmId: session.swarmId, ...this.crossSwarm.getStatus(session.dir, { maxPosts }) };
  }

  syncNativeSwarm(swarmId, { limit, mirrorAll, channel, useCoordinatorAgent = false, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (channel !== undefined && channel !== null && String(channel).trim() !== "") {
      const ch = String(channel).trim().replace(/^#+/, "").toLowerCase();
      assert(session.channels[ch] && !session.channels[ch].archived, `Channel "#${ch}" does not exist or is archived.`);
    }
    const res = this.crossSwarm.syncInbound(
      session.dir,
      ({ agent, channel: ch, text, kind, origin }) => this.postMessage(session.swarmId, { agent, channel: ch, text, kind, origin }),
      { limit, mirrorAll, channel, useCoordinatorAgent: Boolean(useCoordinatorAgent) },
    );
    this._bumpNativeRev(session.swarmId);
    return { swarmId: session.swarmId, ...res };
  }

  pullNativeOutbox(swarmId, { afterId = 0, includeAcked = false, limit = 50, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return { swarmId: session.swarmId, ...this.crossSwarm.pullOutbox(session.dir, { afterId, includeAcked: Boolean(includeAcked), limit }) };
  }

  ackNativeOutbox(swarmId, { upToId, ids, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const res = this.crossSwarm.ackOutbox(session.dir, { upToId, ids });
    this._bumpNativeRev(session.swarmId);
    return { swarmId: session.swarmId, ...res };
  }

  /** Dashboard model catalog grouped by harness (cached; never spawns blocking probes on the poll path). */
  getModelsByHarness() {
    const now = Date.now();
    if (this._modelsByHarnessCache && now - this._modelsByHarnessCache.at < 30_000) return this._modelsByHarnessCache.value;
    const norm = (harness, list) => (Array.isArray(list) ? list : []).map((m) => {
      const slug = m?.slug || m?.id || m?.model;
      if (!slug) return null;
      return {
        slug: String(slug), displayName: m.displayName || m.display_name || m.name || String(slug), description: m.description || "",
        isDefault: Boolean(m.isDefault), isGroup: Boolean(m.isGroup),
        reasoningLevels: m.reasoningLevels || m.supportedReasoningEfforts || m.efforts || [],
        harness, modelProvider: m.modelProvider || m.provider || null, ...(m.preset ? { preset: true } : {}),
        ...(m.available === false ? { available: false } : {}),
      };
    }).filter(Boolean);
    let hfReady = false;
    try { hfReady = resolveProviderEnv("hf").tokenPresent; } catch {}
    const codex = norm("codex", this.getCachedModels());
    const seen = new Set(codex.map((m) => m.slug));
    for (const p of listProviderPresets()) {
      if (seen.has(p.slug)) continue;
      codex.push({
        slug: p.slug, displayName: p.displayName, description: p.description, isDefault: false, isGroup: false,
        reasoningLevels: p.supportedReasoningEfforts || [], harness: "codex", modelProvider: p.modelProvider, preset: true,
        ...(hfReady ? {} : { available: false }),
      });
    }
    const value = { codex };
    for (const h of ["claude", "dsh"]) {
      try { value[h] = norm(h, this._harnessModels.get(h)?.models || this.drivers[h]?.listModels?.({ all: false })?.models); } catch { value[h] = []; }
    }
    for (const h of ["pi", "omp"]) {
      const cached = this._harnessModels.get(h);
      if (cached) value[h] = norm(h, cached.models);
      this._maybeProbeHarnessModels(h);
    }
    this._modelsByHarnessCache = { at: now, value };
    return value;
  }

  _maybeProbeHarnessModels(h) {
    if (this.cliMode || this.closed) return;
    const cached = this._harnessModels.get(h);
    if (cached?.probing || (cached && Date.now() - cached.at < 10 * 60_000)) return;
    if (!this.getHarnesses()?.[h]?.available) return;
    this._harnessModels.set(h, { ...(cached || { models: [] }), at: cached?.at || 0, probing: true });
    Promise.resolve()
      .then(() => this.drivers[h].listModels({ all: false }))
      .then((res) => { this._harnessModels.set(h, { at: Date.now(), models: Array.isArray(res?.models) ? res.models : [] }); this._modelsByHarnessCache = null; this._modelsRev++; })
      .catch(() => { this._harnessModels.set(h, { at: Date.now(), models: cached?.models || [] }); });
  }

  getProviders() { return getProviderStatus(); }

  getGlobalFleet() {
    const fleet = [];
    const alerts = [];
    for (const s of this.board.sessions.values()) {
      for (const m of this._live(s)) {
        const queued = this.isWorkerQueued(s.swarmId, m.name);
        if (m.state === "working" || m.retrying || queued) {
          fleet.push({
            swarmId: s.swarmId, swarmTitle: s.meta.title, name: m.name, state: m.state,
            harness: m.harness || "codex", modelProvider: m.modelProvider || null, policyBlocked: Boolean(m.policyBlocked),
            model: m.model, resolvedModel: m.resolvedModel, effort: m.effort, sandbox: m.sandbox,
            pure: Boolean(m.pure), autoWorktree: Boolean(m.autoWorktree), workspace: m.workspace,
            turns: m.turns || 0, retrying: Boolean(m.retrying), retryCount: m.retryCount || 0,
            nextRetryAt: m.nextRetryAt || null, queued, queueReason: m.queueReason || this.slots.queueReasonFor(workerKey(s.swarmId, m.name)),
            lastActivity: m.lastActivity, lastProgressAt: m.lastProgressAt, lastError: m.lastError,
            usage: m.usage, usageReported: Boolean(m.usageReported),
          });
        }
        if (m.lastError) {
          alerts.push({
            swarmId: s.swarmId, swarmTitle: s.meta.title, name: m.name, kind: "error",
            message: m.lastError.message || m.lastError.code, timestamp: m.lastError.at || s.meta.updatedAt,
          });
        }
      }
    }
    alerts.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    return { fleet, alerts: alerts.slice(0, 30) };
  }

  getStatus(swarmId, { contextId = null, listAll = false } = {}) {
    const quotaTier = getQuotaTierConfig(this.dataDir);
    const maxConcurrentConfig = getMaxConcurrentConfig(this.dataDir, quotaTier);
    const slots = this.slots.stats();
    if (listAll) return { quotaTier, maxConcurrentConfig, slots, swarms: this.board.listSwarms() };
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const table = this.board.getStatusTable(session.swarmId);
    return {
      swarmId: session.swarmId, meta: session.meta, quotaTier, maxConcurrentConfig, slots,
      head: table.head, killedCount: table.killedCount, channels: table.channels,
      members: table.members.map((m) => ({
        ...m,
        queued: this.isWorkerQueued(session.swarmId, m.name),
        queueReason: m.queueReason || this.slots.queueReasonFor(workerKey(session.swarmId, m.name)),
      })),
      worktreeOverview: this.getWorktreeOverview(session.swarmId),
      stall: this.getStallState(session.swarmId),
    };
  }

  channelOp(swarmId, caller, { op, channel, topic, fromSeq, name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (op === "list") return { swarmId: session.swarmId, channels: this.board.listChannels(session.swarmId) };
    if (op === "create") {
      assert(channel && channel !== "main", "Provide a non-main channel name.");
      return this.board.createChannel(session.swarmId, { channel, topic, fromSeq, creator: caller });
    }
    if (op === "archive") {
      const ch = session.channels[channel];
      assert(!ch || caller === "coordinator" || ch.creator === caller, `Permission denied: cannot archive #${channel}.`);
      return this.board.archiveChannel(session.swarmId, { channel });
    }
    assert(op === "subscribe" || op === "unsubscribe", `Unsupported channel op "${op}".`);
    const target = name || caller;
    this._assertCanManageMember(session, caller, target, { allowSelf: true });
    return this.board[op === "subscribe" ? "subscribeChannel" : "unsubscribeChannel"](session.swarmId, { channel, name: target });
  }

  _hasActiveWriterConflict(canonicalRoot, { excludeSwarmId = null } = {}) {
    if (this.slots.findActiveWriterConflict(canonicalRoot)) return true;
    for (const s of this.board.sessions.values()) {
      for (const m of this._live(s)) {
        if (!isWriteSandbox(m.sandbox)) continue;
        const active = m.state === "working" || m.retrying || this.isWorkerQueued(s.swarmId, m.name);
        if (!active) continue;
        if (m.workspace?.mode === "worktree") continue;
        const mCwd = m.workspace?.actualCwd || s.meta.cwd;
        if (!mCwd) continue;
        const id = getGitCheckoutIdentity(mCwd);
        const mRoot = id.topLevel || id.canonicalPath;
        if (mRoot === canonicalRoot) return true;
      }
    }
    return false;
  }

  addWorkers(swarmId, caller, args = {}) {
    const plan = this._planAddWorkers(swarmId, caller, args);
    const workspaces = [];
    try {
      for (const s of plan.specs) workspaces.push(plan.wsMode === "worktree"
        ? createWorktree({ dataDir: this.dataDir, swarmId: plan.session.swarmId, name: s.name, baseCwd: plan.baseCwd })
        : { mode: "inherit", actualCwd: plan.baseCwd, ...(plan.serializeDir ? { serializeDir: plan.serializeDir } : {}) });
    } catch (err) {
      for (const ws of workspaces) if (ws.mode === "worktree") try { removeWorktree(ws, { discard: true }); } catch {}
      throw err;
    }
    return this._commitAddWorkers(plan, workspaces);
  }

  /** Non-blocking variant used by MCP/worker tools: Git worktrees are created with async git spawns. */
  async addWorkersAsync(swarmId, caller, args = {}) {
    const plan = this._planAddWorkers(swarmId, caller, args);
    const workspaces = [];
    const rollback = async () => {
      for (const ws of workspaces) if (ws.mode === "worktree") await removeWorktreeAsync(ws, { discard: true }).catch(() => {});
    };
    try {
      for (const s of plan.specs) workspaces.push(plan.wsMode === "worktree"
        ? await createWorktreeAsync({ dataDir: this.dataDir, swarmId: plan.session.swarmId, name: s.name, baseCwd: plan.baseCwd })
        : { mode: "inherit", actualCwd: plan.baseCwd, ...(plan.serializeDir ? { serializeDir: plan.serializeDir } : {}) });
      return this._commitAddWorkers(plan, workspaces);
    } catch (err) {
      await rollback();
      throw err;
    }
  }

  _planAddWorkers(swarmId, caller, args = {}) {
    const {
      name, brief, n, tasks, fork, channels, workspace = "inherit", cwd, harness, model, effort, sandbox, role,
      pure: explicitPure, allowSharedCheckout = false, contextId = null, profile = null, modelProvider: explicitProvider,
    } = args;
    assert(typeof brief === "string" && brief.trim(), "brief is required.");
    assert(!(n !== undefined && tasks !== undefined), "Specify either n or tasks, not both.");
    assert(n === undefined || (Number.isInteger(n) && n >= 1 && n <= MAX_CONCURRENT_LIMIT), `n must be 1..${MAX_CONCURRENT_LIMIT}.`);
    assert(
      tasks === undefined || (Array.isArray(tasks) && tasks.length >= 1 && tasks.length <= MAX_CONCURRENT_LIMIT && tasks.every((t) => typeof t === "string" && t.trim())),
      `tasks must be 1..${MAX_CONCURRENT_LIMIT} non-empty strings.`
    );
    assert(!effort || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    assert(explicitPure === undefined || explicitPure === null || typeof explicitPure === "boolean", "pure must be a boolean.");
    assert(typeof allowSharedCheckout === "boolean", "allowSharedCheckout must be a boolean.");

    // Validate harness + pure + model/profile before auto-creating a swarm.
    const existingSwarmId = swarmId ?? this.board.getActiveSwarmId(contextId);
    const existingSession = existingSwarmId ? this.board.sessions.get(existingSwarmId) : null;
    const preCaller = existingSession?.members?.[caller];
    const preHarness = normalizeHarness(harness ?? (caller !== "coordinator" ? preCaller?.harness : null) ?? existingSession?.meta?.defaultHarness ?? "codex");
    const prePure = resolvePureMode({ explicit: explicitPure, swarm: existingSession?.meta });
    if (prePure) {
      assert(!profile, "Cannot combine pure=true (--ignore-user-config) with profile (-p).");
      assert(!fork, "Cannot fork into a pure=true zero-memory worker.");
      if (preHarness === "codex" && model) {
        const preParsed = parseProviderModel(model, explicitProvider ?? undefined);
        const norm = preParsed.provider ? preParsed.model : this._normModel(model);
        assert(
          !isRoutingGroupModel(norm),
          `Routing group model "${norm}" cannot be used with pure=true (--ignore-user-config disables $CODEX_HOME/config.toml). Omit model to use the default direct model or pass a direct model slug.`
        );
      }
    }

    const hasSwarm = Boolean(existingSession || (swarmId !== undefined && swarmId !== null));
    assert(hasSwarm || caller === "coordinator", "No active swarm exists.");
    const session = hasSwarm
      ? this.board.resolveSwarm(swarmId, { contextId })
      : this.board.createOrRenameSwarm({ title: `Swarm (${name})`, cwd: cwd || process.cwd(), contextId });

    const pure = resolvePureMode({ explicit: explicitPure, swarm: session.meta });
    if (pure) {
      assert(!profile, "Cannot combine pure=true (--ignore-user-config) with profile (-p).");
      assert(!fork, "Cannot fork into a pure=true zero-memory worker.");
    }

    const callerMember = session.members[caller];
    const effectiveHarness = normalizeHarness(harness ?? (caller !== "coordinator" ? callerMember?.harness : null) ?? session.meta.defaultHarness ?? "codex");
    let wsMode = workspace === "share" ? "worktree" : workspace;
    assert(caller === "coordinator" || cwd === undefined, "Permission denied: workers cannot override cwd.");
    assert(wsMode === "inherit" || wsMode === "worktree", `Invalid workspace "${workspace}".`);
    const effectiveSandbox = sandbox || (wsMode === "worktree" ? "workspace-write" : "read-only");
    assert(Object.hasOwn(SANDBOX_RANK, effectiveSandbox), `Invalid sandbox "${effectiveSandbox}".`);
    assert(caller === "coordinator" || !callerMember || SANDBOX_RANK[effectiveSandbox] <= SANDBOX_RANK[callerMember.sandbox],
      `Permission denied: @${caller} (${callerMember?.sandbox}) cannot spawn "${effectiveSandbox}" helper.`);

    const forkSource = fork ? session.members[fork] : null;
    if (fork) {
      assert(fork !== "coordinator", "Cannot fork coordinator (only worker sessions can be forked). Reference #seq posts instead.");
      assert(effectiveHarness !== "dsh", 'Harness "dsh" does not support session fork; add a fresh worker and reference #seq posts instead.');
      assert(forkSource && !forkSource.killed && forkSource.threadId, `Fork source "@${fork}" must be a live worker with an active session.`);
      assert((forkSource.harness || "codex") === effectiveHarness, `Cannot fork ${forkSource.harness || "codex"} worker "@${fork}" into harness "${effectiveHarness}".`);
      assert(!forkSource.pure, `Cannot fork pure zero-memory worker "@${fork}" (--ephemeral has no persistent rollout).`);
      assert(forkSource.state !== "working", `Cannot fork "@${fork}" while it is working.`);
    }
    const inherited = caller !== "coordinator" && callerMember
      ? callerMember.channels.filter((c) => c !== "main" && session.channels[c] && !session.channels[c].archived)
      : [];
    const extraCh = (channels ?? inherited).filter((c) => c !== "main");
    for (const ch of extraCh) { validateChannel(ch); assert(session.channels[ch] && !session.channels[ch].archived, `Channel "#${ch}" does not exist or is archived.`); }
    const postChannel = extraCh[0] || "main";
    const specs = tasks ? tasks.map((t, i) => ({ name: `${name}-${i + 1}`, group: name, brief: `${brief}\n\nAssigned slice: ${t}` }))
      : n && n > 1 ? Array.from({ length: n }, (_, i) => ({ name: `${name}-${i + 1}`, group: name, brief })) : [{ name, group: null, brief }];
    for (const s of specs) { validateName(s.name); assert(!session.members[s.name], `Member "@${s.name}" already exists (killed names cannot be reused).`); }

    const baseCwd = path.resolve(cwd || (caller !== "coordinator" ? callerMember?.workspace?.actualCwd : null) || session.meta.cwd);
    assert(fs.existsSync(baseCwd), `Working directory does not exist: ${baseCwd}`);

    // Model resolution (only apply Codex aliases/routing-group checks to Codex workers; avoid leaking Codex defaultModel onto other harnesses).
    const sameAsSwarmDefaultHarness = effectiveHarness === (session.meta.defaultHarness || "codex");
    const swarmProvider = sameAsSwarmDefaultHarness ? (session.meta.defaultModelProvider || null) : null;
    const forkInherit = Boolean(forkSource) && model === undefined && explicitProvider === undefined;
    const resolvedMP = this._resolveModelProvider(effectiveHarness, model, explicitProvider, {
      inheritProvider: forkInherit ? (forkSource.modelProvider || null) : swarmProvider,
    });
    const modelProvider = resolvedMP.modelProvider;
    let resolvedModel = model !== undefined
      ? resolvedMP.model
      : forkInherit ? (forkSource.model || null)
        : (sameAsSwarmDefaultHarness ? (session.meta.defaultModel || null) : null);
    if (effectiveHarness === "codex" && model === undefined && !forkInherit && (modelProvider || null) !== swarmProvider) {
      // Provider differs from the swarm default: the inherited default model belongs to another provider.
      resolvedModel = modelProvider ? (PROVIDER_DEFAULT_MODEL[modelProvider] || null) : null;
    }
    if (effectiveHarness === "codex" && modelProvider && !resolvedModel) {
      resolvedModel = PROVIDER_DEFAULT_MODEL[modelProvider] || null;
      assert(resolvedModel, `model is required when using modelProvider "${modelProvider}".`);
    }
    if (forkSource && effectiveHarness === "codex") {
      assert((forkSource.modelProvider || null) === (modelProvider || null),
        `Cannot fork @${fork} (provider ${forkSource.modelProvider || "openai"}) into provider ${modelProvider || "openai"}: cross-provider thread reuse is not allowed. Add a fresh worker instead.`);
    }
    if (pure && effectiveHarness === "codex" && !modelProvider) {
      if (model && isRoutingGroupModel(resolvedModel)) {
        throw new Error(`Routing group model "${resolvedModel}" cannot be used with pure=true (--ignore-user-config disables $CODEX_HOME/config.toml).`);
      }
      if (!model && isRoutingGroupModel(resolvedModel)) {
        resolvedModel = null;
      }
    }
    const resolvedEffort = effort ?? (sameAsSwarmDefaultHarness ? session.meta.defaultEffort : null) ?? defaultEffortForHarness(effectiveHarness);

    // Automatic write isolation (Git concurrent writers -> auto managed worktree; non-Git -> automatic serialization).
    let autoWorktree = false;
    let serializeDir = null;
    const checkoutId = getGitCheckoutIdentity(baseCwd);
    const checkoutRoot = checkoutId.topLevel || checkoutId.canonicalPath;
    if (isWriteSandbox(effectiveSandbox) && !allowSharedCheckout && wsMode !== "worktree") {
      const concurrentConflict = specs.length >= 2 || this._hasActiveWriterConflict(checkoutRoot);
      if (concurrentConflict) {
        if (checkoutId.isGit && checkoutId.hasHead) {
          wsMode = "worktree";
          autoWorktree = true;
        } else {
          serializeDir = resolveCanonicalPath(baseCwd);
        }
      } else if (!checkoutId.isGit || !checkoutId.hasHead) {
        // Always register non-Git writers on their canonical dir so a subsequent writer serializes behind it.
        serializeDir = resolveCanonicalPath(baseCwd);
      }
    }

    return {
      session, caller, specs, wsMode, baseCwd, serializeDir, autoWorktree, checkoutRoot, postChannel, extraCh, role,
      effectiveHarness, forkSource, resolvedModel, modelProvider, resolvedEffort, effectiveSandbox, pure, allowSharedCheckout,
    };
  }

  _commitAddWorkers(plan, workspaces) {
    const {
      session, caller, specs, autoWorktree, checkoutRoot, postChannel, extraCh, role,
      effectiveHarness, forkSource, resolvedModel, modelProvider, resolvedEffort, effectiveSandbox, pure, allowSharedCheckout,
    } = plan;
    assert(this.board.sessions.get(session.swarmId) === session, `Swarm "${session.swarmId}" was deleted while adding workers.`);
    for (const s of specs) assert(!session.members[s.name], `Member "@${s.name}" already exists (killed names cannot be reused).`);

    if (autoWorktree) {
      this.board.appendPost(session.swarmId, {
        agent: "coordinator", channel: postChannel, kind: "system",
        text: `Concurrent writers detected in ${checkoutRoot}. Automatically isolated ${specs.map((s) => `@${s.name}`).join(", ")} in managed Git worktree(s).`,
      });
    }
    const briefPosts = specs.map((s) => this.board.appendPost(session.swarmId, { agent: caller, channel: postChannel, text: `@${s.name} ${s.brief}`, kind: "brief" }));
    const batchHead = briefPosts.at(-1).seq;
    const created = specs.map((s, i) => {
      const rec = this.board.addMemberRecord(session.swarmId, {
        name: s.name, label: role || null, group: s.group, harness: effectiveHarness, addedBy: caller, forkParent: forkSource?.name || null,
        model: resolvedModel, modelProvider: modelProvider || null, effort: resolvedEffort, sandbox: effectiveSandbox,
        pure, backend: backendFor(effectiveHarness, pure), autoWorktree, allowSharedCheckout,
        channels: ["main", ...extraCh], workspace: workspaces[i], read_seq: batchHead,
      });
      const ws = this._ws(session.swarmId, rec.name);
      ws.initialPrompt = `Your assignment (board #${briefPosts[i].seq} in #${postChannel}):\n\n${s.brief}`;
      ws.queuedAt = nowIso();
      ws.pureConsumed = Boolean(pure);
      this._scheduleWorker(session.swarmId, rec.name);
      return rec;
    });
    this._ensureStallTimer(session.swarmId);
    this._invalidateWorktreeOverview(session.swarmId);
    return { swarmId: session.swarmId, channel: postChannel, autoWorktree, members: created, briefSeqs: briefPosts.map((p) => p.seq) };
  }

  switchModel(swarmId, caller, { name, model, modelProvider, effort, reason, resetThread = false, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(effort == null || effort === "" || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    const targetName = name || (caller !== "coordinator" ? caller : null);
    assert(targetName, "name is required for action='model'.");
    const targets = this._resolveTargets(session, caller, targetName, { allowSelf: true });
    for (const m of targets) {
      assert(!m.pure, `Worker @${m.name} is pure zero-memory (--ephemeral) and cannot hot-swap/resume. Add a new worker instead.`);
      assert((m.state !== "working" && !m.retrying) || m.name === caller, `Cannot switch model of @${m.name} while it is ${m.retrying ? "retrying" : "working"}.`);
    }
    const hasModel = model !== undefined;
    // Resolve per-target provider first so a cross-provider swap is rejected before any member is mutated.
    const plans = targets.map((m) => {
      const h = m.harness || "codex";
      const r = (hasModel || modelProvider !== undefined)
        ? this._resolveModelProvider(h, hasModel ? model : undefined, modelProvider, { inheritProvider: m.modelProvider || null })
        : { model: undefined, modelProvider: m.modelProvider || null };
      const nextProvider = r.modelProvider || null;
      const providerChanged = nextProvider !== (m.modelProvider || null);
      let normalized = hasModel ? r.model : undefined;
      let modelChanged = hasModel || (providerChanged && h === "codex");
      if (!hasModel && providerChanged && h === "codex") normalized = nextProvider ? (PROVIDER_DEFAULT_MODEL[nextProvider] || null) : null;
      if (h === "codex" && nextProvider) {
        const effectiveModel = modelChanged ? normalized : m.model;
        if (!effectiveModel) {
          normalized = PROVIDER_DEFAULT_MODEL[nextProvider] || null;
          assert(normalized, `model is required when using modelProvider "${nextProvider}".`);
          modelChanged = true;
        }
      }
      if (providerChanged && h === "codex" && m.threadId) {
        assert(resetThread,
          `Switching @${m.name} from provider ${m.modelProvider || "openai"} to ${nextProvider || "openai"} cannot reuse its existing thread. Pass resetThread=true or use action="reset_thread" with model/modelProvider.`);
      }
      return { m, h, nextProvider, providerChanged, normalized, modelChanged, hadThread: Boolean(m.threadId) };
    });
    let lastNormalized;
    for (const { m, h, nextProvider, providerChanged, normalized, modelChanged } of plans) {
      lastNormalized = normalized;
      const hadError = Boolean(m.lastError), ws = this._ws(session.swarmId, m.name);
      if (providerChanged && h === "codex" && m.threadId) this._dropThread(session, m, { reason: reason || "provider switch" });
      const patch = {
        lastError: null, ...(modelChanged ? { model: normalized } : {}), ...(effort !== undefined ? { effort: effort || null } : {}),
        ...(providerChanged ? { modelProvider: nextProvider, resolvedModel: null } : {}),
      };
      this.board.updateMember(session.swarmId, m.name, patch);
      ws.modelReset = !(providerChanged && h === "codex");
      if (m.name !== caller && !m.policyBlocked && (hadError || ws.wakeups.size > 0)) {
        const nextM = modelChanged ? normalized : m.model;
        const nextE = effort !== undefined ? (effort || null) : m.effort;
        ws.initialPrompt = `[System] Model config updated (${nextProvider ? `${nextProvider}/` : ""}${nextM || "default"}${nextE ? `/${nextE}` : ""})${reason ? ` (${reason})` : ""}. Resume your unfinished work from where you left off.`;
        ws.queuedAt = nowIso();
        this._scheduleWorker(session.swarmId, m.name);
      }
    }
    return {
      swarmId: session.swarmId, updated: targets.map((m) => m.name), model: plans.some((p) => p.modelChanged) ? lastNormalized : undefined,
      modelProvider: plans.length ? plans.at(-1).nextProvider : undefined, effort: effort !== undefined ? (effort || null) : undefined,
      threadReset: plans.filter((p) => p.providerChanged && p.h === "codex" && p.hadThread).map((p) => p.m.name),
    };
  }

  /** Forget a member's session thread (best-effort delete) without touching worktree/board/transcript/channels. */
  _dropThread(session, m, { reason = null } = {}) {
    const old = m.threadId;
    const h = m.harness || "codex";
    if (old) {
      this.threadIndex.delete(old);
      const hasForkChildren = Object.values(session.members).some((c) => c.forkParent === m.name && !c.killed && !c.threadId);
      if (h === "codex" && !m.pure && !hasForkChildren && (this.appServer.ready || this.appServer.loadedThreads.has(old))) {
        void this.appServer.deleteThread(old).catch(() => {});
      }
    }
    if (h !== "codex" && this.drivers[h]) {
      const key = workerKey(session.swarmId, m.name);
      try {
        if (typeof this.drivers[h].resetSession === "function") this.drivers[h].resetSession(key);
        else this.drivers[h].cleanupWorker?.(key, { sessionDir: session.dir, workerName: m.name });
      } catch {}
    }
    this.board.updateMember(session.swarmId, m.name, {
      threadId: null, threadPendingDelete: false, threadModelProvider: null, forkParent: null,
      usageTurnBaseline: { threadId: null, total: null },
    });
    this.board.appendTranscript(session.swarmId, m.name, { type: "reset_thread", previousThreadId: old ? `${String(old).slice(0, 8)}…` : null, reason });
    return old;
  }

  /**
   * Recovery: give an idle non-pure worker a fresh session thread. Drops the old thread + stale forkParent,
   * clears policyBlocked/lastError, preserves worktree/board/transcript/channels, optionally updates
   * model/modelProvider/effort. The coordinator re-briefs/re-pings afterwards.
   */
  async resetThread(swarmId, caller, { name, model, modelProvider, effort, reason = null, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(name, "name is required for action='reset_thread'.");
    assert(effort == null || effort === "" || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    const targets = this._resolveTargets(session, caller, name, { allowSelf: false });
    for (const m of targets) {
      assert(!m.pure, `Worker @${m.name} is pure zero-memory (one-shot, no thread to reset). Add a new worker instead.`);
      assert(m.state !== "working" && !m.retrying, `Cannot reset @${m.name} while it is ${m.retrying ? "retrying" : "working"}; interrupt it first.`);
    }
    const plans = targets.map((m) => {
      const h = m.harness || "codex";
      const r = (model !== undefined || modelProvider !== undefined)
        ? this._resolveModelProvider(h, model, modelProvider, { inheritProvider: m.modelProvider || null })
        : { model: undefined, modelProvider: m.modelProvider || null };
      let nextModel = model !== undefined ? r.model : undefined;
      const nextProvider = r.modelProvider || null;
      if (model === undefined && h === "codex" && nextProvider !== (m.modelProvider || null)) nextModel = nextProvider ? (PROVIDER_DEFAULT_MODEL[nextProvider] || null) : null;
      if (h === "codex" && nextProvider) {
        const effectiveModel = nextModel !== undefined ? nextModel : m.model;
        if (!effectiveModel) {
          nextModel = PROVIDER_DEFAULT_MODEL[nextProvider] || null;
          assert(nextModel, `model is required when using modelProvider "${nextProvider}".`);
        }
      }
      return { m, nextModel, nextProvider };
    });
    for (const { m, nextModel, nextProvider } of plans) {
      const ws = this._ws(session.swarmId, m.name);
      this._dropThread(session, m, { reason });
      ws.modelReset = false;
      ws.breakerNotified = false;
      this.board.updateMember(session.swarmId, m.name, {
        policyBlocked: false, lastError: null, retryCount: 0, peerWakeStreak: 0, resolvedModel: null,
        modelProvider: nextProvider,
        ...(nextModel !== undefined ? { model: nextModel } : {}),
        ...(effort !== undefined ? { effort: effort || null } : {}),
        lastActivity: `Thread reset${reason ? ` (${String(reason).slice(0, 80)})` : ""}; waiting for a new assignment.`,
      });
      const st = this.stallState.get(session.swarmId);
      if (st) for (const tag of [...st.repinged]) if (tag.startsWith(`${m.name}:`)) st.repinged.delete(tag);
      if (ws.wakeups.size || ws.initialPrompt) this._scheduleWorker(session.swarmId, m.name);
    }
    const last = plans.at(-1);
    return {
      swarmId: session.swarmId, reset: plans.map((p) => p.m.name),
      model: last?.nextModel !== undefined ? last.nextModel : last?.m.model ?? null,
      modelProvider: last?.nextProvider ?? null,
      effort: effort !== undefined ? (effort || null) : (last?.m.effort ?? null),
    };
  }

  async _interruptActive(swarmId, m, { dropQueued = false } = {}) {
    const key = workerKey(swarmId, m.name);
    const ws = this.workers.get(key);
    // Interrupting a queued (not yet running) worker cancels its pending admission explicitly.
    if (ws && dropQueued && !ws.active) { ws.initialPrompt = null; ws.wakeups.clear(); ws.queuedAt = null; }
    ws?.abort?.abort();
    const active = ws?.active;
    if (!active) return false;
    const h = m.harness || "codex";
    if (h === "codex") {
      if (!m.pure && active.turnId && m.threadId) await this.appServer.interruptTurn({ threadId: m.threadId, turnId: active.turnId }).catch(() => {});
      else active.finish({ status: "interrupted", error: null });
    } else if (this.drivers[h]) {
      await Promise.resolve(this.drivers[h].interrupt(key)).catch(() => {});
    } else {
      active.finish({ status: "interrupted", error: null });
    }
    return true;
  }

  async interruptWorker(swarmId, caller, { name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId }), interrupted = [];
    for (const m of this._resolveTargets(session, caller, name, { allowSelf: false })) if (await this._interruptActive(session.swarmId, m, { dropQueued: true })) interrupted.push(m.name);
    return { swarmId: session.swarmId, interrupted };
  }

  /** Whether a member's managed worktree was integrated with no turn since (safe to discard). */
  _worktreeSafeToDiscard(m) {
    return Boolean(m?.worktreeIntegratedAt && m.state !== "working" && !m.retrying);
  }

  async killWorkers(swarmId, caller, { name, contextId = null, discard = false, skipCompress = false } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(name, "name is required for action='kill'.");
    const targets = this._resolveTargets(session, caller, name, { allowSelf: false }), killed = [], orphans = new Set(), retainedWorktrees = [];
    for (const m of targets) {
      const key = workerKey(session.swarmId, m.name), ws = this.workers.get(key);
      const safeDiscard = this._worktreeSafeToDiscard(m);
      const loopPromise = ws?.loop || null;
      this.board.updateMember(session.swarmId, m.name, { killed: true, state: "killed", killedAt: nowIso(), retrying: false, nextRetryAt: null, queueReason: null });
      if (ws) { ws.wakeups.clear(); ws.initialPrompt = null; ws.modelReset = false; }
      await this._interruptActive(session.swarmId, m);
      ws?.active?.finish({ status: "interrupted", error: null });
      this.bridge.revokeWorker(session.swarmId, m.name);
      const h = m.harness || "codex";
      let cleanupPromise = null;
      if (h !== "codex" && this.drivers[h]) {
        try { cleanupPromise = this.drivers[h].cleanupWorker(key, { sessionDir: session.dir, workerName: m.name }) || null; } catch {}
      }
      this.slots.release(key);
      if (m.workspace?.mode === "worktree") {
        // Wait briefly for child processes / turn loop to release CWD handles before removing worktrees on Windows.
        const waits = [cleanupPromise, loopPromise].filter(Boolean);
        if (waits.length) {
          await Promise.race([
            Promise.allSettled(waits),
            new Promise((resolve) => { const t = setTimeout(resolve, 2_500); t.unref?.(); }),
          ]);
        }
        try {
          const res = await removeWorktreeAsync(m.workspace, { discard: Boolean(discard) || safeDiscard });
          if (res?.retained) {
            retainedWorktrees.push({
              name: m.name, worktreeRoot: res.worktreeRoot || m.workspace.worktreeRoot || null, branch: res.branch || m.workspace.branch || null,
              reason: res.reason || "unintegrated_changes", dirty: Boolean(res.dirty), commitsAhead: Number(res.commitsAhead) || 0,
            });
          }
        } catch (err) {
          retainedWorktrees.push({ name: m.name, worktreeRoot: m.workspace.worktreeRoot || null, branch: m.workspace.branch || null, reason: `remove_failed: ${err.message}`, dirty: null, commitsAhead: null });
        }
      }
      await this._tryDeleteThreadTree(session.swarmId, m);
      if (!skipCompress) this._compressTranscriptLater(session.swarmId, m.name);
      killed.push(m.name);
      for (const o of Object.values(session.members)) if (!o.killed && o.addedBy === m.name) orphans.add(o.name);
    }
    for (const k of killed) orphans.delete(k);
    this._invalidateWorktreeOverview(session.swarmId);
    return { swarmId: session.swarmId, killed, orphanedHelpers: [...orphans], retainedWorktrees };
  }

  async deleteSwarm(swarmId, { contextId = null, discard = false } = {}) {
    assert(typeof swarmId === "string" && swarmId.trim(), "swarmId is required to delete a swarm (refusing to guess the active swarm).");
    const session = this.board.sessions.get(swarmId);
    if (!session) throw Object.assign(new Error(`Swarm "${swarmId}" not found.`), { code: "SWARM_NOT_FOUND" });
    if (contextId && session.meta.contextId && session.meta.contextId !== contextId) {
      throw Object.assign(new Error(`Swarm "${swarmId}" belongs to a different context; refusing to delete.`), { code: "CONTEXT_MISMATCH" });
    }
    const id = session.swarmId;
    const timer = this.stallTimers.get(id);
    if (timer) clearInterval(timer);
    this.stallTimers.delete(id);
    this.stallState.delete(id);
    // Settle parked coordinator waits BEFORE the session disappears from board.sessions.
    const waiters = this.coordWaiters.get(id);
    if (waiters) for (const fn of [...waiters]) { try { fn(); } catch {} }
    this.coordWaiters.delete(id);
    let retainedWorktrees = [];
    const liveWorkers = Object.values(session.members).filter((m) => m.role !== "coordinator" && !m.killed);
    if (liveWorkers.length) retainedWorktrees = (await this.killWorkers(id, "coordinator", { name: "all", discard, skipCompress: true })).retainedWorktrees || [];
    for (const key of [...this.workers.keys()]) if (key.startsWith(`${id}:`)) this.workers.delete(key);
    for (const [tid, ref] of [...this.threadIndex.entries()]) if (ref.swarmId === id) this.threadIndex.delete(tid);
    this.bridge.revokeSwarm(id);
    this._wtOverview.delete(id);
    this._wtOverviewRev.delete(id);
    this._nativeRev.delete(id);
    this._doneCompressed.delete(id);
    for (const wk of [...this._hungWarned]) if (wk.startsWith(`${id}:`)) this._hungWarned.delete(wk);
    // Only wipe the swarm's worktree root when explicitly discarding; otherwise retained (unintegrated) work survives.
    const swarmWtDir = path.join(this.dataDir, "worktrees", id);
    if (discard) {
      await pruneWorktrees({ dataDir: this.dataDir, swarmId: id, baseCwd: session.meta.cwd, force: true }).catch(() => {});
      await fs.promises.rm(swarmWtDir, { recursive: true, force: true }).catch(() => {});
    } else if (!retainedWorktrees.length) {
      await fs.promises.rmdir(swarmWtDir).catch(() => {});
    }
    const res = this.board.deleteSwarm(id, { contextId });
    return { ...res, retainedWorktrees };
  }

  async _tryDeleteThreadTree(swarmId, member) {
    const session = this.board.sessions.get(swarmId);
    if (!session || !member?.threadId) return;
    if (member.pure) {
      this.threadIndex.delete(member.threadId);
      this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
      return;
    }
    if (Object.values(session.members).some((c) => c.forkParent === member.name && (!c.killed || Boolean(c.threadId)))) {
      return void this.board.updateMember(swarmId, member.name, { threadPendingDelete: true });
    }
    const tid = member.threadId;
    if ((member.harness || "codex") === "codex" && (this.appServer.ready || this.appServer.loadedThreads.has(tid))) {
      await this.appServer.deleteThread(tid).catch(() => {});
    }
    this.threadIndex.delete(tid);
    this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
    const parent = member.forkParent ? session.members[member.forkParent] : null;
    if (parent?.threadPendingDelete && parent.threadId) await this._tryDeleteThreadTree(swarmId, parent);
  }

  postMessage(swarmId, { agent = "coordinator", channel, text, kind = "post", autoPosted = false, origin = null, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const targetCh = channel || (agent !== "coordinator" && session.members[agent] ? defaultCh(session, session.members[agent]) : "main");
    const routing = { woken: [], steered: [], queued: [], skippedPure: [], skippedPolicy: [], circuitBroken: [], nativeOutboxQueued: 0 };
    this._lastRouting = routing;
    try {
      const post = this.board.appendPost(session.swarmId, { agent, channel: targetCh, text, kind, autoPosted, ...(origin ? { origin } : {}) });
      return { swarmId: session.swarmId, post, ...routing };
    } finally { this._lastRouting = null; }
  }

  readBoard(swarmId, opts = {}) {
    const id = this.board.resolveSwarm(swarmId, { contextId: opts.contextId }).swarmId;
    return opts.status ? this.board.getStatusTable(id) : this.board.readPosts(id, opts);
  }

  waitForBoard(swarmId, { since, mentions_only = true, timeoutSec = 120, maxTimeoutSec = 145, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (this.cliMode) this.board.syncSwarmFromDisk?.(session.swarmId);
    assert(Number.isInteger(since) && since >= 0, "since must be a non-negative integer.");
    const waitMs = Math.max(1, Math.min(Number(timeoutSec) || 120, Math.max(1, Number(maxTimeoutSec) || 145))) * 1000;
    const wakesCoord = (p) => this.board.doesPostWakeMember(session, "coordinator", p, { mentionsOnly: mentions_only })
      || this._doesPostNeedNativeRelay(session, p);
    const reply = (timedOut, messages) => {
      const coord = session.members.coordinator;
      if (!this.cliMode && messages.length && messages.at(-1).seq > (coord.read_seq || 0)) this.board.updateMember(session.swarmId, "coordinator", { read_seq: messages.at(-1).seq });
      return { swarmId: session.swarmId, timedOut, head: session.head, messages, status: this.board.getStatusTable(session.swarmId) };
    };
    const matching = () => session.posts.filter((p) => p.seq > since && wakesCoord(p));
    const existing = matching();
    if (existing.length) return Promise.resolve(reply(false, existing));
    if (!this.cliMode) {
      this.board.updateMember(session.swarmId, "coordinator", { state: "waiting", parked_on: { mode: mentions_only ? "mentions" : "anything", since } });
      this._ensureStallTimer(session.swarmId);
    }
    return new Promise((resolve) => {
      const waiters = this.coordWaiters.get(session.swarmId) || new Set();
      this.coordWaiters.set(session.swarmId, waiters);
      let settled = false, watcher = null;
      const done = (timedOut, msgs) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.board.off("post", onPost); waiters.delete(cancel);
        try { watcher?.close(); } catch {}
        resolve(reply(timedOut, msgs));
      };
      const cancel = () => done(true, []);
      const onPost = ({ swarmId: sid, post }) => { if (sid === session.swarmId && post.seq > since && wakesCoord(post)) done(false, matching()); };
      const timer = setTimeout(cancel, waitMs);
      waiters.add(cancel);
      this.board.on("post", onPost);
      if (this.cliMode) {
        try {
          watcher = fs.watch(session.dir, () => { try { this.board.syncSwarmFromDisk?.(session.swarmId); } catch {} });
          watcher.on("error", () => {});
        } catch {}
        try { this.board.syncSwarmFromDisk?.(session.swarmId); } catch {}
      }
    });
  }

  _maxPeerWakes(session) {
    const fromMeta = Number(session?.meta?.maxPeerWakes);
    if (Number.isInteger(fromMeta) && fromMeta >= 1) return Math.min(fromMeta, 50);
    return envInt("CODEX_SWARM_MAX_PEER_WAKES", 6, 1, 50);
  }

  _routePost(swarmId, post) {
    const session = this.board.sessions.get(swarmId);
    if (!session) return;
    const isFederated = post.kind === "federated" || post.origin?.system === "antigravity" || post.agent === "agy:coordinator";
    const isCoordPost = post.agent === "coordinator" || post.agent === "agy:coordinator";
    const isPeerPost = !isCoordPost && !isFederated && post.agent !== "monitor";
    const maxPeerWakes = this._maxPeerWakes(session);
    const breakerAlerts = [];

    for (const w of this._live(session)) {
      if (!this.board.doesPostWakeMember(session, w, post, { mentionsOnly: w.parked_on?.mode !== "anything" })) continue;
      // Pure ephemeral workers are strictly one-shot zero-memory sessions and never resume from board mentions
      // (the one-shot is reserved at enqueue time so a mention before the first turn cannot double-execute).
      const ws = this._ws(swarmId, w.name);
      if (w.pure && ((w.turns || 0) >= 1 || ws.pureConsumed || ws.initialPrompt)) {
        this._lastRouting?.skippedPure.push(w.name);
        continue;
      }
      // Policy-blocked threads are deterministic refusals: never auto-wake them from peer/monitor posts.
      if (w.policyBlocked && !isCoordPost) {
        this._lastRouting?.skippedPolicy?.push(w.name);
        continue;
      }
      if (isCoordPost && (w.peerWakeStreak || ws.breakerNotified)) {
        ws.breakerNotified = false;
        if (w.peerWakeStreak) this.board.updateMember(swarmId, w.name, { peerWakeStreak: 0 });
      }
      const enqueue = () => {
        ws.wakeups.add(post.seq);
        if (!ws.queuedAt) ws.queuedAt = nowIso();
        this._scheduleWorker(swarmId, w.name);
      };
      const h = w.harness || "codex";
      const steerText = `[Board update]\n${formatPosts([post])}`;
      const canSteer = !w.pure && w.state === "working" && !w.retrying && !ws.modelReset && (h !== "codex" || ws.active?.turnId);
      if (!canSteer && isPeerPost) {
        // Only actual idle peer wakeups count toward the ping-pong breaker (live steers are free).
        const nextStreak = (w.peerWakeStreak || 0) + 1;
        if (nextStreak > maxPeerWakes) {
          this._lastRouting?.circuitBroken.push(w.name);
          if (!ws.breakerNotified) {
            ws.breakerNotified = true;
            breakerAlerts.push({ w, channel: defaultCh(session, w) });
          }
          continue;
        }
        this.board.updateMember(swarmId, w.name, { peerWakeStreak: nextStreak });
      }
      if (canSteer) {
        this._lastRouting?.steered.push(w.name);
        const markRead = () => { if (post.seq > (w.read_seq || 0)) this.board.updateMember(swarmId, w.name, { read_seq: post.seq }, { immediate: false }); };
        if (h === "codex") {
          void this.appServer.steerTurn({ threadId: w.threadId, expectedTurnId: ws.active.turnId, text: steerText }).then(markRead, enqueue);
        } else if (this.drivers[h]) {
          void Promise.resolve(this.drivers[h].steer(workerKey(swarmId, w.name), steerText)).then(
            (ok) => (ok ? markRead() : enqueue()),
            enqueue
          );
        } else {
          enqueue();
        }
      } else {
        const stats = this.slots.stats();
        const wasBusy = stats.active >= stats.max || Boolean(ws.loop);
        enqueue();
        (wasBusy ? this._lastRouting?.queued : this._lastRouting?.woken)?.push(w.name);
      }
    }
    // Breaker alerts are posted AFTER routing and never @mention the peers, so _routePost cannot recurse into them.
    for (const { w, channel } of breakerAlerts) {
      this.board.appendPost(swarmId, {
        agent: "monitor", channel, kind: "stall",
        text: `@coordinator [stall] peer ping-pong circuit breaker tripped for worker "${w.name}" (${maxPeerWakes} consecutive idle peer wakeups without coordinator input, triggered by #${post.seq} from "${post.agent}"). Further peer wakeups are dropped until a coordinator post addresses it.`,
      });
    }
  }

  isWorkerQueued(swarmId, name) {
    const m = this.board.sessions.get(swarmId)?.members[name], ws = this.workers.get(workerKey(swarmId, name));
    return Boolean(m && !m.killed && m.state !== "working" && ws && (ws.wakeups.size > 0 || ws.initialPrompt));
  }
  getLiveText(swarmId, name) {
    const a = this.workers.get(workerKey(swarmId, name))?.active;
    return a?.lastItemId ? (a.deltas.get(a.lastItemId) || "") : "";
  }

  _scheduleWorker(swarmId, name) {
    const ws = this._ws(swarmId, name);
    if (this.closed || ws.loop) return;
    ws.loop = (async () => {
      while (!this.closed) {
        const session = this.board.sessions.get(swarmId), m = session?.members[name];
        if (!m || m.killed || (!ws.initialPrompt && !ws.wakeups.size)) return;
        const outcome = await this._executeTurnWithRetry(swarmId, name, ws);
        if (outcome === "lock_backoff") {
          await abortableSleep(2_000, null);
          continue;
        }
        if (outcome === "aborted") return;
      }
    })().finally(() => { ws.loop = null; if (!this.closed && this.isWorkerQueued(swarmId, name)) this._scheduleWorker(swarmId, name); });
  }

  _hasOtherActiveCodexTurn(swarmId, excludeName) {
    const excludeKey = workerKey(swarmId, excludeName);
    for (const [k, ws] of this.workers.entries()) {
      if (k === excludeKey) continue;
      if (ws.active?.kind === "appserver") return true;
    }
    return false;
  }

  async _executeTurnWithRetry(swarmId, name, ws) {
    const key = workerKey(swarmId, name), maxRetries = envInt("CODEX_SWARM_MAX_RETRIES", 3, 0, 6);
    const idlePatch = { state: "waiting", retrying: false, nextRetryAt: null, queueReason: null };
    const turnStartedAt = nowIso();
    let initialPrompt = null;
    let queuedAt = null;
    let firstSlotGrantedAt = null;
    let hadProgress = false;
    let firstProgressAt = null;
    let commandCount = 0;
    let startupRitualCount = 0;
    let interactiveHangSuspected = false;
    let turnUsageDelta = null;

    for (let attempt = 0, prompt = null; ; attempt++) {
      const session = this.board.sessions.get(swarmId), m = session?.members[name];
      if (!m || m.killed || this.closed) return "aborted";
      if (attempt === 0 && !ws.initialPrompt && !ws.wakeups.size) return "done";

      // Acquire slot BEFORE popping queued prompts/wakeups or advancing read_seq so admission failures never lose work.
      let slotAcquired = false;
      for (let lockAttempt = 0; !slotAcquired; lockAttempt++) {
        const s0 = this.board.sessions.get(swarmId), m0 = s0?.members[name];
        if (!m0 || m0.killed || this.closed) return "aborted";
        if (attempt === 0 && !ws.initialPrompt && !ws.wakeups.size) return "done";
        ws.abort = new AbortController();
        const cwd0 = m0.workspace?.actualCwd || s0.meta.cwd;
        const checkoutId0 = getGitCheckoutIdentity(cwd0);
        const slotMeta = {
          swarmId, name,
          isWriter: isWriteSandbox(m0.sandbox),
          allowSharedCheckout: Boolean(m0.allowSharedCheckout),
          checkoutRoot: m0.workspace?.mode === "worktree"
            ? resolveCanonicalPath(m0.workspace.worktreeRoot || cwd0)
            : (checkoutId0.topLevel || checkoutId0.canonicalPath),
          serializeDir: m0.workspace?.serializeDir || null,
        };
        try {
          await this.slots.acquire(key, ws.abort.signal, slotMeta);
          slotAcquired = true;
        } catch (err) {
          const wasAborted = Boolean(ws.abort?.signal?.aborted);
          ws.abort = null;
          if (isLockTimeout(err) && !wasAborted && !this.closed && !s0?.members[name]?.killed) {
            if (lockAttempt >= 6) return "lock_backoff";
            const backoffMs = Math.min(5_000, 250 * (lockAttempt + 1));
            this.board.updateMember(swarmId, name, { queueReason: "lock_timeout" }, { immediate: false });
            ws.abort = new AbortController();
            await abortableSleep(backoffMs, ws.abort.signal);
            const sleepAborted = Boolean(ws.abort?.signal?.aborted);
            ws.abort = null;
            if (sleepAborted || this.closed || this.board.sessions.get(swarmId)?.members[name]?.killed) return "aborted";
            continue;
          }
          return "aborted";
        }
      }

      const slotGrantedAt = nowIso();
      if (!firstSlotGrantedAt) firstSlotGrantedAt = slotGrantedAt;

      let out;
      try {
        const liveSession = this.board.sessions.get(swarmId);
        const liveM = liveSession?.members[name];
        if (!liveM || liveM.killed || this.closed) return "aborted";
        if (attempt === 0) {
          const intro = ws.initialPrompt; ws.initialPrompt = null;
          queuedAt = ws.queuedAt; ws.queuedAt = null;
          const triggers = new Set(ws.wakeups); ws.wakeups.clear();
          const prevRead = liveM.read_seq || 0;
          const posts = triggers.size
            ? liveSession.posts.filter((p) => p.agent !== name && ((p.seq > prevRead && this.board.isPostVisibleTo(liveSession, name, p)) || triggers.has(p.seq)))
            : [];
          if (posts.length && posts.at(-1).seq > prevRead) this.board.updateMember(swarmId, name, { read_seq: posts.at(-1).seq }, { immediate: false });
          initialPrompt = [intro, posts.length ? `New board message(s) for @${name}:\n\n${formatPosts(posts)}` : ""].filter(Boolean).join("\n\n");
          if (!initialPrompt) return "done";
          prompt = initialPrompt;
          if (liveM.worktreeIntegratedAt) this.board.updateMember(swarmId, name, { worktreeIntegratedAt: null }, { immediate: false });
          for (const wk of [...this._hungWarned]) if (wk.startsWith(`${swarmId}:${name}:`)) this._hungWarned.delete(wk);
        }
        const h = liveM.harness || "codex";
        if (h === "codex") {
          out = liveM.pure
            ? await this._runPureTurn(liveSession, liveM, ws, prompt)
            : await this._runSingleTurn(liveSession, liveM, ws, prompt);
        } else {
          out = await this._runExternalHarnessTurn(liveSession, liveM, ws, prompt);
        }
        if (out.firstProgressAt && !firstProgressAt) firstProgressAt = out.firstProgressAt;
        commandCount += out.commandCount || 0;
        startupRitualCount += out.startupRitualCount || 0;
        interactiveHangSuspected ||= Boolean(out.interactiveHangSuspected);
        if (out.usageDelta) turnUsageDelta = addUsage(turnUsageDelta, out.usageDelta);
      } catch (err) {
        out = {
          status: "failed",
          error: {
            message: err?.message || String(err),
            ...(err?.code !== undefined ? { code: err.code } : {}),
            ...(err?.rpcError ? { rpcError: err.rpcError } : {}),
            ...(err?.codexErrorInfo !== undefined ? { codexErrorInfo: err.codexErrorInfo } : {}),
            ...(err?.additionalDetails !== undefined ? { additionalDetails: err.additionalDetails } : {}),
          },
          finalAnswer: "", postedDuringTurn: false, progressItems: 0,
        };
      } finally {
        this.slots.release(key);
        ws.active = null;
        ws.abort = null;
      }

      const fresh = this.board.sessions.get(swarmId)?.members[name];
      if (!fresh || fresh.killed || this.closed) return "aborted";
      if (fresh.workspace?.mode === "worktree") this._invalidateWorktreeOverview(swarmId);
      hadProgress ||= out.progressItems > 0;
      const emitTelemetry = (outcome, errorKind = null, { policyBlocked = false, errorMessage = null } = {}) => {
        recordRuntimeTurnTelemetry(this.dataDir, {
          swarmId,
          contextId: session.meta.contextId || null,
          workerName: name,
          turn: fresh.turns || 1,
          threadId: fresh.threadId || null,
          harness: fresh.harness || "codex",
          backend: fresh.backend || backendFor(fresh.harness || "codex", fresh.pure),
          pure: Boolean(fresh.pure),
          model: fresh.resolvedModel || fresh.model || null,
          modelProvider: fresh.modelProvider || null,
          effort: fresh.effort || defaultEffortForHarness(fresh.harness || "codex"),
          sandbox: fresh.sandbox,
          worktree: fresh.workspace?.mode === "worktree",
          autoWorktree: Boolean(fresh.autoWorktree),
          allowSharedCheckout: Boolean(fresh.allowSharedCheckout),
          outcome,
          errorKind,
          errorMessage,
          policyBlocked: Boolean(policyBlocked),
          retryCount: attempt,
          queuedAt,
          startedAt: turnStartedAt,
          slotGrantedAt: firstSlotGrantedAt,
          firstProgressAt,
          finishedAt: nowIso(),
          promptBytes: Buffer.byteLength(initialPrompt || "", "utf8"),
          commandCount,
          startupRitualCount,
          interactiveHangSuspected,
          peerWakeStreak: fresh.peerWakeStreak || 0,
          usage: turnUsageDelta,
          usageIsDelta: true,
          cumulativeUsage: fresh.usage || null,
          usageComplete: Boolean(fresh.usageComplete || turnUsageDelta),
          transcriptFile: this.board.transcriptFilePath(swarmId, name),
          compress: false,
        });
      };

      if (out.status === "completed") {
        this.board.updateMember(swarmId, name, { ...idlePatch, retryCount: 0, lastError: null, policyBlocked: false, parked_on: { mode: "mentions", since: fresh.read_seq || 0 } });
        if (!out.postedDuringTurn && out.finalAnswer.trim()) {
          const safe = out.finalAnswer.trim().replace(/(?<![A-Za-z0-9_.-])@#main(?![A-Za-z0-9_-])/gi, "@all");
          const hasAt = /(?<![A-Za-z0-9_.-])@#?[a-z0-9][a-z0-9_-]{0,31}(?![A-Za-z0-9_-])/i.test(safe);
          try { this.postMessage(swarmId, { agent: name, text: hasAt ? safe : `@${fresh.addedBy || "coordinator"} ${safe}`, autoPosted: true }); } catch {}
        }
        emitTelemetry("succeeded", null);
        return "done";
      }
      if (out.status === "interrupted") {
        this.board.updateMember(swarmId, name, { ...idlePatch, state: fresh.killed ? "killed" : "waiting" });
        emitTelemetry(fresh.killed ? "killed" : "paused", null);
        return "aborted";
      }
      const cls = classifyTurnError(out.error);
      if (cls.retryable && attempt < maxRetries && !fresh.killed && !this.closed) {
        const delayMs = retryDelayMs(attempt + 1);
        this.board.updateMember(swarmId, name, { state: "waiting", retrying: true, retryCount: attempt + 1, nextRetryAt: new Date(Date.now() + delayMs).toISOString(), lastActivity: `Retrying (${attempt + 1}/${maxRetries}, ${cls.kind}): ${cls.message.slice(0, 100)}` });
        this.board.appendTranscript(swarmId, name, { type: "retry", code: cls.code, attempt: attempt + 1, maxRetries, message: `${cls.message} (${delayMs}ms)` });
        ws.abort = new AbortController();
        await abortableSleep(delayMs, ws.abort.signal);
        const sleepAborted = Boolean(ws.abort?.signal?.aborted);
        ws.abort = null;
        const afterSleep = this.board.sessions.get(swarmId)?.members[name];
        if (sleepAborted || !afterSleep || afterSleep.killed || this.closed) {
          if (afterSleep && !afterSleep.killed) this.board.updateMember(swarmId, name, { ...idlePatch });
          emitTelemetry(afterSleep?.killed ? "killed" : "paused", null);
          return "aborted";
        }
        // Ephemeral pure runs have no saved thread; always retry with full prompt on fresh_exec.
        prompt = !afterSleep.pure && hadProgress ? RESUME_RETRY_PROMPT : initialPrompt;
        continue;
      }
      const errRecord = {
        code: cls.code, kind: cls.kind, message: cls.message, retryable: cls.retryable,
        ...(cls.rpcCode != null ? { rpcCode: cls.rpcCode } : {}),
        ...(cls.details ? { details: cls.details } : {}),
        at: nowIso(),
      };
      if (cls.kind === "policy_blocked") {
        const alreadyBlocked = Boolean(fresh.policyBlocked);
        this.board.updateMember(swarmId, name, {
          ...idlePatch, policyBlocked: true, lastError: errRecord,
          lastActivity: `Policy blocked (${cls.code}): ${cls.message.slice(0, 110)}`,
        });
        this.board.appendTranscript(swarmId, name, { type: "error", code: cls.code, kind: cls.kind, message: cls.message });
        if (!alreadyBlocked) {
          const targetMention = fresh.addedBy && fresh.addedBy !== "coordinator" ? `@coordinator @${fresh.addedBy}` : "@coordinator";
          this.postMessage(swarmId, {
            agent: "monitor", channel: defaultCh(session, fresh), kind: "system",
            text: `${targetMention} [policy] worker "${name}" was blocked by ${cls.code || "cyberPolicy"}: ${cls.message.slice(0, 220)}. Auto-reping and peer wakeups are paused; recover with codex_worker_control{action:"reset_thread", name:"${name}"} (optionally changing model/modelProvider) before re-assigning.`,
          });
        }
        emitTelemetry("failed", "policy_blocked", { policyBlocked: true, errorMessage: cls.message });
        return "done";
      }
      this.board.updateMember(swarmId, name, { ...idlePatch, lastError: errRecord, lastActivity: `Failed (${cls.kind}): ${cls.message.slice(0, 120)}` });
      this.board.appendTranscript(swarmId, name, { type: "error", code: cls.code, kind: cls.kind, message: cls.message });
      this.postMessage(swarmId, { agent: "monitor", channel: defaultCh(session, fresh), kind: "system", text: `@${fresh.addedBy || "coordinator"} [error] worker "${name}" turn failed (${cls.code}/${cls.kind}): ${cls.message.slice(0, 220)}.${fresh.pure ? "" : ` Switch model with codex_worker_control{action:"model"}, reset with action:"reset_thread", or re-ping to retry.`}` });
      emitTelemetry("failed", cls.kind || cls.code, { errorMessage: cls.message });
      return "done";
    }
  }

  async _runExternalHarnessTurn(session, member, ws, text) {
    const swarmId = session.swarmId;
    const name = member.name;
    const harness = member.harness || "codex";
    const driver = this.drivers[harness];
    assert(driver, `Unsupported harness "${harness}".`);
    const key = workerKey(swarmId, name);
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const hLabel = HARNESS_META[harness]?.label || harness;

    let bridgeSocketPath = null;
    let bridgeToken = null;
    if (!member.pure) {
      bridgeSocketPath = await this.bridge.ensureStarted();
      bridgeToken = this.bridge.issueToken(swarmId, name);
    }

    const forkParentThreadId = !member.threadId && member.forkParent
      ? (session.members[member.forkParent]?.threadId || null)
      : null;
    const modelReset = Boolean(ws.modelReset);
    ws.modelReset = false;

    let extraEnv = null;
    if (member.modelProvider && isKnownProvider(member.modelProvider)) {
      try { extraEnv = resolveProviderEnv(member.modelProvider).env; } catch {}
    }

    const startedAt = nowIso();
    const active = {
      kind: "external",
      swarmId, name, harness, threadId: member.threadId || null, turnId: `${harness}-${Date.now()}`,
      postedDuringTurn: false, progressItems: 0, commandCount: 0, startupRitualCount: 0,
      interactiveHangSuspected: false, activeCommands: new Map(), startedAt, lastProgressAt: startedAt,
      firstProgressAt: null, turnUsage: null, lastTurnUsage: null,
      deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working", retrying: false, nextRetryAt: null, queueReason: null,
      turns: (member.turns || 0) + 1,
      lastProgressAt: startedAt,
      lastActivity: `Starting ${member.pure ? "pure " : ""}${hLabel}...`,
    });

    const res = await driver.runTurn({
      workerKey: key,
      sessionDir: session.dir,
      workerName: name,
      cwd,
      workspace: member.workspace,
      sandbox: member.sandbox,
      model: member.model || null,
      modelProvider: member.modelProvider || null,
      effort: member.effort || defaultEffortForHarness(harness),
      pure: Boolean(member.pure),
      prompt: text,
      instructions,
      threadId: member.threadId || null,
      forkParentThreadId,
      modelReset,
      bridgeSocketPath,
      bridgeToken,
      extraEnv,
      signal: ws.abort?.signal,
      onEvent: (ev) => {
        if (ev.type === "threadStarted" && ev.threadId) {
          active.threadId = ev.threadId;
          if (!member.pure) this.threadIndex.set(ev.threadId, { swarmId, name });
          this.board.updateMember(swarmId, name, {
            threadId: ev.threadId,
            ...(ev.model ? { resolvedModel: ev.model } : {}),
          });
        } else if (ev.type === "resolvedModel" && ev.model) {
          this.board.updateMember(swarmId, name, { resolvedModel: ev.model });
        } else if (ev.type === "delta" && typeof ev.delta === "string") {
          const now = nowIso();
          if (!active.firstProgressAt) active.firstProgressAt = now;
          this._appendDelta(active, ev.itemId || "_default", ev.delta, now);
        } else if (ev.type === "usage" && ev.usage) {
          this._applyTurnUsage(active, ev.usage);
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });

    if (res.threadId && res.threadId !== active.threadId) {
      if (!member.pure) this.threadIndex.set(res.threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, { threadId: res.threadId });
    }
    if (res.resolvedModel) {
      this.board.updateMember(swarmId, name, { resolvedModel: res.resolvedModel });
    }
    if (res.usage) this._applyTurnUsage(active, res.usage);
    const usageDelta = active.turnUsage || normUsage(res.usage);
    return {
      status: res.status || "failed",
      error: res.error || null,
      postedDuringTurn: active.postedDuringTurn,
      progressItems: active.progressItems,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: usageDelta,
      usageDelta,
      finalAnswer: res.finalAnswer || active.finalAnswer || active.lastAgentText || [...active.deltas.values()].join(""),
    };
  }

  async _runPureTurn(session, member, ws, text) {
    const swarmId = session.swarmId, name = member.name, cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const fullPrompt = `${instructions}\n\n${text}`;
    const lastMessageFile = path.join(session.dir, "pure", `${name}-t${(member.turns || 0) + 1}.last.md`);
    const checkoutId = getGitCheckoutIdentity(cwd);
    const provider = member.modelProvider || null;
    const providerEnv = provider ? resolveProviderEnv(provider).env : null;
    const effort = provider ? clampProviderEffort(member.effort || DEFAULT_EFFORT) : (member.effort || DEFAULT_EFFORT);
    const startedAt = nowIso();
    const active = {
      kind: "pure",
      swarmId, name, threadId: null, turnId: null, postedDuringTurn: false, progressItems: 0,
      commandCount: 0, startupRitualCount: 0, interactiveHangSuspected: false,
      activeCommands: new Map(), startedAt, lastProgressAt: startedAt,
      firstProgressAt: null, turnUsage: null, lastTurnUsage: null,
      deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working", retrying: false, nextRetryAt: null, queueReason: null,
      turns: (member.turns || 0) + 1, lastProgressAt: startedAt,
      lastActivity: `Starting pure Codex${provider ? ` (${provider})` : ""}...`,
    });
    const res = await runPureExecTurn({
      codexBin: this.appServer.codexBin,
      codexHome: this.appServer.codexHome || null,
      cwd,
      sandbox: member.sandbox,
      model: member.model || null,
      modelProvider: provider,
      providerEnv,
      effort,
      prompt: fullPrompt,
      lastMessageFile,
      skipGitRepoCheck: !checkoutId.isGit,
      signal: ws.abort?.signal,
      onEvent: (ev) => {
        if (ev.type === "threadStarted" && ev.threadId) {
          this.board.updateMember(swarmId, name, { threadId: ev.threadId });
        } else if (ev.type === "usage" && ev.usage) {
          this._applyTurnUsage(active, ev.usage);
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });
    if (res.usage) this._applyTurnUsage(active, res.usage);
    const usageDelta = active.turnUsage || normUsage(res.usage);
    return {
      ...res,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: usageDelta,
      usageDelta,
    };
  }

  async _runSingleTurn(session, member, ws, text) {
    const swarmId = session.swarmId, name = member.name, cwd = member.workspace?.actualCwd || session.meta.cwd;
    const provider = member.modelProvider || null;
    const provOpts = provider ? buildCodexProviderOptions(provider) : null;
    if (provOpts?.childEnv && Object.keys(provOpts.childEnv).length && typeof this.appServer.ensureEnv === "function") {
      await this.appServer.ensureEnv(provOpts.childEnv, { canRestart: !this._hasOtherActiveCodexTurn(swarmId, name) });
    }
    let threadId = member.threadId;
    if (threadId && member.threadModelProvider !== undefined && (member.threadModelProvider || null) !== (provider || null)) {
      throw new Error(`Worker @${name} thread belongs to provider ${member.threadModelProvider || "openai"}, cannot reuse with provider ${provider || "openai"}. Use action="reset_thread" first.`);
    }
    let procGeneration = this.appServer.procGeneration ?? null;
    if (!threadId) {
      const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
      const opened = member.forkParent
        ? await this.appServer.forkThread({
            threadId: session.members[member.forkParent].threadId, cwd, sandbox: member.sandbox,
            model: member.model, modelProvider: provOpts?.modelProvider || null, config: provOpts?.config || null,
            developerInstructions: instructions,
          })
        : await this.appServer.startThread({
            cwd, sandbox: member.sandbox, model: member.model,
            modelProvider: provOpts?.modelProvider || null, config: provOpts?.config || null,
            developerInstructions: instructions, dynamicTools: WORKER_DYNAMIC_TOOLS,
          });
      threadId = opened.threadId;
      procGeneration = opened.procGeneration ?? this.appServer.procGeneration ?? null;
      this.threadIndex.set(threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, {
        threadId, threadModelProvider: provider || null, resolvedModel: opened.model || member.model || null,
      });
    } else if (!this.appServer.loadedThreads.has(threadId) || ws.modelReset) {
      const swapModel = ws.modelReset
        ? (member.model || (provider ? (PROVIDER_DEFAULT_MODEL[provider] || null) : (this._localModels().defaultModel || null)))
        : member.model;
      const resumed = await this.appServer.resumeThread({
        threadId, cwd, sandbox: member.sandbox, model: swapModel,
        modelProvider: provOpts?.modelProvider || null, config: provOpts?.config || null,
        forceModelSwap: ws.modelReset,
      });
      procGeneration = resumed.procGeneration ?? this.appServer.procGeneration ?? null;
      ws.modelReset = false;
      if (resumed.model) this.board.updateMember(swarmId, name, { resolvedModel: resumed.model });
    }
    const cur = this.board.sessions.get(swarmId)?.members[name];
    if (this.closed || !cur || cur.killed) {
      if (cur?.killed && cur.threadId) await this._tryDeleteThreadTree(swarmId, cur);
      return { status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" };
    }
    const baselineBefore = cur.usageTurnBaseline?.threadId === threadId && cur.usageTurnBaseline?.total
      ? normUsage(cur.usageTurnBaseline.total)
      : (!cur.usageTurnBaseline && cur.threadId === threadId && cur.usageReported ? normUsage(cur.usage) : null);
    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const startedAt = nowIso();
    const active = {
      kind: "appserver",
      procGeneration: procGeneration ?? this.appServer.procGeneration ?? null,
      swarmId, name, threadId, turnId: null, earlyCompletions: new Map(),
      postedDuringTurn: false, progressItems: 0,
      commandCount: 0, startupRitualCount: 0, interactiveHangSuspected: false,
      activeCommands: new Map(), startedAt, lastProgressAt: startedAt,
      firstProgressAt: null, turnUsage: null, deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: (p) => { if (!active.finished) { active.finished = true; resolveDone(p); } },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working", retrying: false, nextRetryAt: null, queueReason: null,
      turns: (cur.turns || 0) + 1, lastProgressAt: startedAt, lastActivity: "Starting turn...",
    });
    const effort = provider ? clampProviderEffort(cur.effort || DEFAULT_EFFORT) : (cur.effort || DEFAULT_EFFORT);
    const started = await this.appServer.startTurn({
      threadId, text, model: cur.model || null, effort, sandboxPolicy: toSandboxPolicy(cur.sandbox, cwd),
    });
    active.turnId = started.turnId;
    if (active.turnId && active.earlyCompletions.has(active.turnId)) {
      const early = active.earlyCompletions.get(active.turnId);
      active.earlyCompletions.delete(active.turnId);
      active.finish(early);
    }
    if (active.finished || this.closed || this.board.sessions.get(swarmId)?.members[name]?.killed) {
      if (!active.finished && active.turnId) void this.appServer.interruptTurn({ threadId, turnId: active.turnId }).catch(() => {});
      active.finish({ status: "interrupted", error: null });
    }
    const completed = await donePromise;
    const usageDelta = !active.turnUsage ? null
      : (baselineBefore && active.turnUsage.inputTokens >= baselineBefore.inputTokens && active.turnUsage.outputTokens >= baselineBefore.outputTokens)
        ? subUsage(active.turnUsage, baselineBefore)
        : active.turnUsage;
    return {
      status: completed.status || "failed",
      error: completed.error || null,
      postedDuringTurn: active.postedDuringTurn,
      progressItems: active.progressItems,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: usageDelta,
      usageDelta,
      finalAnswer: active.finalAnswer || active.lastAgentText || [...active.deltas.values()].join(""),
    };
  }

  _onItemEvent(active, phase, item) {
    if (!active || !item) return;
    const now = nowIso();
    if (item.type !== "userMessage") {
      if (!active.firstProgressAt) active.firstProgressAt = now;
      active.lastProgressAt = now;
    }
    const m = this._memberOf(active), log = (entry) => this.board.appendTranscript(active.swarmId, active.name, entry);
    if (phase === "completed" && item.type !== "userMessage") active.progressItems++;
    let nextActivity = null;
    if (item.type === "agentMessage" && phase === "completed" && typeof item.text === "string") {
      active.lastAgentText = item.text;
      if (item.phase === "final_answer") active.finalAnswer = item.text;
      const deltaKey = item.id || "_default";
      active.deltas.delete(deltaKey);
      if (active.lastItemId === deltaKey) active.lastItemId = null;
      log({ type: "agentMessage", text: item.text, phase: item.phase || null });
      nextActivity = item.text.trim().split(/\r?\n/)[0].slice(0, 110);
    } else if (item.type === "commandExecution") {
      const cmd = String(item.command || "");
      if (phase === "started") {
        active.commandCount++;
        const cmdId = item.id || `cmd-${active.commandCount}`;
        const interactive = INTERACTIVE_CMD_RE.test(cmd);
        if (active.commandCount <= 5 && STARTUP_RITUAL_RE.test(cmd)) active.startupRitualCount++;
        if (interactive) active.interactiveHangSuspected = true;
        active.activeCommands?.set(cmdId, { command: cmd, startedAt: Date.now(), interactive });
      } else if (phase === "completed") {
        if (item.id && active.activeCommands?.has(item.id)) active.activeCommands.delete(item.id);
        else if (!item.id && active.activeCommands?.size) active.activeCommands.delete(active.activeCommands.keys().next().value);
        log({ type: "commandExecution", command: cmd, status: item.status, exitCode: item.exitCode ?? null, aggregatedOutput: String(item.aggregatedOutput || "").slice(0, 4000) });
      }
      nextActivity = `${phase === "started" ? "Running" : "Ran"}: ${cmd.slice(0, 90)}`;
    } else if (item.type === "fileChange" && phase === "completed") {
      const changes = (item.changes || []).map((c) => ({ path: c.path, kind: c.kind, diff: String(c.diff || "").slice(0, 3000) }));
      nextActivity = `Edited ${changes.map((c) => c.path).join(", ").slice(0, 90)}`;
      log({ type: "fileChange", status: item.status, changes });
    } else if (item.type === "dynamicToolCall") {
      const a = item.arguments || {};
      const detail = a.file_path || a.path || a.pattern || a.query || a.text || "";
      nextActivity = `${item.tool || "tool"}${detail ? `: ${String(detail).replace(/\s+/g, " ").slice(0, 80)}` : ""}`;
      if (phase === "completed") {
        log({ type: "dynamicToolCall", tool: item.tool, arguments: item.arguments, status: item.status, success: item.success, contentItems: item.contentItems });
      }
    }
    if (m && (nextActivity || item.type !== "userMessage")) {
      this.board.updateMember(active.swarmId, active.name, {
        ...(nextActivity ? { lastActivity: nextActivity } : {}),
        ...(item.type !== "userMessage" ? { lastProgressAt: now } : {}),
      }, { immediate: false });
    }
  }

  async _handleDynamicToolCall(params) {
    const ref = this.threadIndex.get(params?.threadId);
    if (!ref) return { success: false, text: "Unknown or killed worker thread." };
    return this._handleWorkerToolCall(ref.swarmId, ref.name, params.tool, params.arguments);
  }

  async _handleWorkerToolCall(swarmId, name, tool, rawArgs) {
    const worker = this.board.sessions.get(swarmId)?.members[name];
    if (!worker || worker.killed) return { success: false, text: "Unknown or killed worker thread." };
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const ok = (data) => ({ success: true, text: JSON.stringify(data) });
    try {
      if (tool === "post_message") {
        const r = this.postMessage(swarmId, { agent: name, channel: args.channel, text: args.text });
        const active = this.workers.get(workerKey(swarmId, name))?.active;
        if (active) active.postedDuringTurn = true;
        return ok({
          seq: r.post.seq, channel: r.post.channel, woken: r.woken, steered: r.steered, queued: r.queued,
          ...(r.skippedPure?.length ? { skippedPure: r.skippedPure } : {}),
          ...(r.skippedPolicy?.length ? { skippedPolicy: r.skippedPolicy } : {}),
          ...(r.circuitBroken?.length ? { circuitBroken: r.circuitBroken } : {}),
          ...(r.nativeOutboxQueued ? { nativeOutboxQueued: r.nativeOutboxQueued } : {}),
        });
      }
      if (tool === "read_board") return ok(this.readBoard(swarmId, { ...args, viewer: name }));
      if (tool === "swarm") {
        const handlers = {
          status: () => this.getStatus(swarmId),
          models: () => this.listModels({ all: Boolean(args.all), harness: args.harness, modelProvider: args.modelProvider || null }),
          add: async () => { const r = await this.addWorkersAsync(swarmId, name, args); return { added: r.members.map((m) => m.name), channel: r.channel, autoWorktree: r.autoWorktree, briefSeqs: r.briefSeqs }; },
          kill: () => this.killWorkers(swarmId, name, { name: args.name, discard: Boolean(args.discard) }),
          model: () => this.switchModel(swarmId, name, args),
          reset_thread: () => this.resetThread(swarmId, name, args),
          channel: () => this.channelOp(swarmId, name, args),
        };
        assert(Object.hasOwn(handlers, args.action), `Permission denied: workers cannot invoke swarm action "${args.action}".`);
        return ok(await handlers[args.action]());
      }
      return { success: false, text: `Unknown dynamic tool "${tool}".` };
    } catch (err) { return { success: false, text: `Error: ${err.message}` }; }
  }

  _worktreeMembers(session, names) {
    if (!Array.isArray(names) || !names.length) return this._live(session).filter((m) => m.workspace?.mode === "worktree");
    return names.map((n) => { const m = session.members[n]; assert(m && !m.killed, `Live worker "@${n}" not found.`); return m; });
  }
  _invalidateWorktreeOverview(swarmId) {
    this._wtOverview.delete(swarmId);
    this._wtOverviewRev.set(swarmId, (this._wtOverviewRev.get(swarmId) || 0) + 1);
  }
  _markIntegratedMembers(session, members, report, dryRun, includeUntracked = true) {
    if (dryRun || !report?.ok || includeUntracked === false) return;
    const integratedNames = new Set(Array.isArray(report.integrated) && report.integrated.length ? report.integrated : members.map((m) => m.name));
    const ts = nowIso();
    for (const m of members) {
      if (integratedNames.has(m.name) && session.members[m.name] && !session.members[m.name].killed) {
        this.board.updateMember(session.swarmId, m.name, { worktreeIntegratedAt: ts });
      }
    }
    this._invalidateWorktreeOverview(session.swarmId);
  }
  runMergeCheck(swarmId, { workers, contextId = null } = {}) { return mergeCheck(this._worktreeMembers(this.board.resolveSwarm(swarmId, { contextId }), workers)); }
  async runMergeCheckAsync(swarmId, { workers, contextId = null } = {}) {
    return mergeCheckAsync(this._worktreeMembers(this.board.resolveSwarm(swarmId, { contextId }), workers));
  }
  runIntegrate(swarmId, { workers, dryRun = false, includeUntracked = true, strategy = "patch", contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const members = this._worktreeMembers(session, workers);
    const report = integrateWorktrees({ baseCwd: session.meta.cwd, members, dryRun, includeUntracked, strategy });
    this._markIntegratedMembers(session, members, report, dryRun, includeUntracked);
    return report;
  }
  async runIntegrateAsync(swarmId, { workers, dryRun = false, includeUntracked = true, strategy = "patch", contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const members = this._worktreeMembers(session, workers);
    const report = await integrateWorktreesAsync({ baseCwd: session.meta.cwd, members, dryRun, includeUntracked, strategy });
    this._markIntegratedMembers(session, members, report, dryRun, includeUntracked);
    return report;
  }
  async pruneWorktrees(swarmId, { force = false, contextId = null } = {}) {
    const session = swarmId != null || contextId != null ? this.board.resolveSwarm(swarmId, { contextId }) : null;
    const activeWorktreeRoots = [];
    for (const s of this.board.sessions.values()) {
      for (const m of this._live(s)) {
        if (m.workspace?.mode === "worktree" && m.workspace.worktreeRoot) activeWorktreeRoots.push(m.workspace.worktreeRoot);
      }
    }
    const report = await pruneWorktrees({
      dataDir: this.dataDir,
      swarmId: session?.swarmId || null,
      baseCwd: session?.meta?.cwd || null,
      force: Boolean(force),
      activeWorktreeRoots,
    });
    if (session) this._invalidateWorktreeOverview(session.swarmId);
    return report;
  }
  /** Cached non-blocking worktree overview: never runs synchronous git on dashboard/status polls. */
  getWorktreeOverview(swarmId) {
    const session = this.board.sessions.get(swarmId), wt = session ? this._worktreeMembers(session) : [];
    if (wt.length < 2 || wt.some((m) => m.state === "working")) return null;
    const now = Date.now();
    const entry = this._wtOverview.get(swarmId);
    if (entry && !entry.pending && now - entry.at < WT_OVERVIEW_TTL_MS) return entry.value;
    if (!entry?.pending && !this.closed) {
      const next = { at: entry?.at || 0, value: entry?.value ?? null, pending: true };
      this._wtOverview.set(swarmId, next);
      Promise.resolve()
        .then(() => mergeCheckAsync(wt))
        .then((val) => {
          if (this.board.sessions.has(swarmId) && this._wtOverview.get(swarmId) === next) {
            this._wtOverview.set(swarmId, { at: Date.now(), value: val, pending: false });
            this._wtOverviewRev.set(swarmId, (this._wtOverviewRev.get(swarmId) || 0) + 1);
          }
        })
        .catch(() => {
          if (this._wtOverview.get(swarmId) === next) {
            this._wtOverview.set(swarmId, { at: Date.now(), value: entry?.value ?? null, pending: false });
          }
        });
    }
    return entry?.value ?? null;
  }

  _ensureStallTimer(swarmId) {
    if (this.closed || this.cliMode || this.stallTimers.has(swarmId)) return;
    const timer = setInterval(() => { try { this.checkStall(swarmId); } catch {} }, envInt("CODEX_SWARM_STALL_INTERVAL_MS", 90_000, 20));
    timer.unref?.();
    this.stallTimers.set(swarmId, timer);
  }
  getStallState(swarmId) {
    const st = this.stallState.get(swarmId);
    return { dormant: !this.stallTimers.has(swarmId), lastAlertSeq: st?.lastAlertSeq ?? null, alertCount: st?.alertCount ?? 0 };
  }

  /** Non-destructive hung-command & silence watchdog for currently working workers. */
  _checkLiveHungWorkers(session, live, { now = Date.now(), ignoreGrace = false } = {}) {
    const swarmId = session.swarmId;
    const silenceWarnMs = envInt("CODEX_SWARM_SILENCE_WARN_MS", 15 * 60_000, 1_000);
    const interactiveWarnMs = Math.min(silenceWarnMs, envInt("CODEX_SWARM_INTERACTIVE_WARN_MS", 60_000, 1_000));
    for (const w of live) {
      if (w.state !== "working") continue;
      const a = this.workers.get(workerKey(swarmId, w.name))?.active;
      if (!a) continue;
      const turn = w.turns || 0;
      if (a.activeCommands?.size) {
        for (const [cmdId, cmd] of a.activeCommands.entries()) {
          if (!cmd.interactive) continue;
          const elapsed = now - (cmd.startedAt || now);
          if (!ignoreGrace && elapsed < interactiveWarnMs) continue;
          const warnKey = `${swarmId}:${w.name}:${turn}:interactive:${cmdId}`;
          if (this._hungWarned.has(warnKey)) continue;
          this._hungWarned.add(warnKey);
          const res = this.postMessage(swarmId, {
            agent: "monitor", channel: defaultCh(session, w), kind: "stall",
            text: `@coordinator [warn] worker "${w.name}" has an unclosed interactive-looking command open for ${Math.max(0, Math.round(elapsed / 1000))}s: \`${String(cmd.command || "").slice(0, 120)}\`. Inspect with app_read_worker or stop via codex_worker_control{action:"interrupt", name:"${w.name}"}.`,
          });
          return { caseId: "hung_interactive", post: res.post };
        }
      }
      const lastProgIso = a.lastProgressAt || w.lastProgressAt || a.startedAt || null;
      const lastProgMs = Date.parse(lastProgIso || 0) || now;
      const silentMs = now - lastProgMs;
      if (silentMs >= silenceWarnMs) {
        const warnKey = `${swarmId}:${w.name}:${turn}:silence:${lastProgIso || "start"}`;
        if (this._hungWarned.has(warnKey)) continue;
        this._hungWarned.add(warnKey);
        const unclosed = a.activeCommands?.size ? [...a.activeCommands.values()].at(-1) : null;
        const cmdNote = unclosed ? ` (unclosed command: \`${String(unclosed.command || "").slice(0, 100)}\`)` : "";
        const res = this.postMessage(swarmId, {
          agent: "monitor", channel: defaultCh(session, w), kind: "stall",
          text: `@coordinator [warn] worker "${w.name}" has been working with no progress for ${Math.max(1, Math.round(silentMs / 60_000))}m${cmdNote}. Inspect or stop via codex_worker_control{action:"interrupt", name:"${w.name}"}.`,
        });
        return { caseId: "hung_silence", post: res.post };
      }
    }
    return null;
  }

  checkStall(swarmId, { now = Date.now(), ignoreGrace = false } = {}) {
    const session = this.board.sessions.get(swarmId);
    if (!session) return null;
    const live = this._live(session);
    if (session.meta.doneAt || !live.length) { clearInterval(this.stallTimers.get(swarmId)); this.stallTimers.delete(swarmId); return null; }
    let st = this.stallState.get(swarmId);
    if (!st) this.stallState.set(swarmId, (st = { tick: 0, lastSig: null, alertCount: 0, lastAlertTick: -99, lastAlertSeq: null, quietTicks: 0, repinged: new Set() }));
    st.tick++;
    if (live.some((w) => w.state === "working" || w.retrying || this.isWorkerQueued(swarmId, w.name))) {
      st.quietTicks = 0;
      const warn = this._checkLiveHungWorkers(session, live, { now, ignoreGrace });
      if (warn) {
        st.lastAlertSeq = warn.post.seq;
        return warn;
      }
      return null;
    }

    const parked = (this.coordWaiters.get(swarmId)?.size || 0) > 0, envGrace = envInt("CODEX_SWARM_STALL_GRACE_MS", -1, 0);
    const graceMs = parked ? Math.min(envGrace >= 0 ? envGrace : 15_000, 15_000) : (envGrace >= 0 ? envGrace : 180_000);
    const nonStall = session.posts.filter((p) => p.kind !== "stall"), lastReal = nonStall.at(-1);
    if (!ignoreGrace && now - Math.max(Date.parse(lastReal?.ts || 0) || 0, Date.parse(session.meta.createdAt || 0) || 0) < graceMs) return null;

    const sinceTime = (lastReal?.ts || session.meta.createdAt || nowIso()).slice(11, 19);
    const diag = this._diagnoseStall(session, live, session.members.coordinator, nonStall, sinceTime, st);
    const sig = `${diag.caseId}:${diag.target}:${lastReal?.seq || 0}:${live.map((w) => `${w.name}:${w.state}:${w.last_post_seq || 0}`).join(",")}`;
    if (st.lastSig === sig) {
      if (st.alertCount >= 3) { if (++st.quietTicks >= 5) { clearInterval(this.stallTimers.get(swarmId)); this.stallTimers.delete(swarmId); } return null; }
      if (st.tick - st.lastAlertTick < 3) return null;
    } else Object.assign(st, { lastSig: sig, alertCount: 0, quietTicks: 0 });
    if (diag.markReping) st.repinged.add(diag.markReping);
    const res = this.postMessage(swarmId, { agent: "monitor", channel: diag.channel || "main", text: diag.text, kind: "stall" });
    Object.assign(st, { alertCount: st.alertCount + 1, lastAlertTick: st.tick, lastAlertSeq: res.post.seq });
    return { caseId: diag.caseId, post: res.post };
  }

  _diagnoseStall(session, live, coord, posts, sinceTime, st) {
    const coordRead = coord.read_seq || 0, wakes = (t, p) => this.board.doesPostWakeMember(session, t, p, { mentionsOnly: true });
    const hit = (caseId, target, text, extra) => ({ caseId, target, text, ...extra });
    const unanswered = new Map(), lastByAgent = new Map(), lastByCh = new Map(), unaddressed = [], unreadCoord = [];
    for (const p of posts) {
      lastByAgent.set(p.agent, p); lastByCh.set(p.channel, p);
      for (const w of live) if (!w.pure && !w.policyBlocked && p.seq > (w.last_post_seq || 0) && wakes(w, p)) unanswered.set(w.name, p);
      if (p.seq > coordRead && p.agent !== "coordinator" && p.agent !== "monitor") {
        if (wakes(coord, p)) unreadCoord.push(p);
        else if (!live.some((w) => wakes(w, p))) unaddressed.push(p);
      }
    }
    if (unaddressed.length) return hit("unaddressed", "coordinator", `@coordinator [stall] ${unaddressed.map((p) => `#${p.seq} (${p.agent} in #${p.channel})`).join(", ")} posted to nobody; everyone waiting since ${sinceTime}.`);
    if (unreadCoord.length) return hit("unread_coord", "coordinator", `@coordinator [stall] unread post(s) ${unreadCoord.map((p) => `#${p.seq}`).join(", ")}; all workers waiting since ${sinceTime}.`);
    const waitEdge = new Map();
    for (const w of live) {
      const own = lastByAgent.get(w.name);
      const targets = own && !/\[done\]/i.test(own.text) ? live.filter((o) => o.name !== w.name && wakes(o, own)).map((o) => o.name) : [];
      if (targets.length) waitEdge.set(w.name, { seq: own.seq, targets });
    }
    const findCycle = (cur, stk = []) => {
      const i = stk.indexOf(cur);
      if (i !== -1) return stk.slice(i);
      for (const nxt of waitEdge.get(cur)?.targets || []) { const c = findCycle(nxt, [...stk, cur]); if (c) return c; }
      return null;
    };
    for (const start of waitEdge.keys()) {
      const cyc = findCycle(start);
      if (cyc) return hit("chain", [...cyc].sort().join("<->"), `@coordinator [stall] chain deadlock: ${cyc.map((n) => `${n} (#${waitEdge.get(n).seq})`).join(" -> ")} -> ${cyc[0]}, waiting since ${sinceTime}.`);
    }
    for (const [wName, post] of unanswered) {
      const tag = `${wName}:${post.seq}`, w = session.members[wName];
      const repingCh = session.channels[post.channel] && !session.channels[post.channel].archived ? post.channel : "main";
      if (!st.repinged.has(tag)) return hit("reping", wName, `@${wName} [stall] #${post.seq} is for you.`, { markReping: tag, channel: repingCh });
      return hit("escalate", wName, `@coordinator [stall] worker "${wName}" did not respond to #${post.seq} after re-ping${w.lastError ? ` (lastError: ${w.lastError.code})` : ""}; consider codex_worker_control{action:"model"}, action:"reset_thread", or reassigning.`);
    }
    for (const ch of Object.values(session.channels)) {
      if (ch.name === "main" || ch.archived) continue;
      const subs = live.filter((w) => w.channels.includes(ch.name)), last = lastByCh.get(ch.name);
      if (subs.length >= 2 && last && !/\[done\]/i.test(last.text) && subs.every((w) => waitEdge.has(w.name))) {
        return hit("channel_chain", ch.name, `@coordinator [stall] channel #${ch.name} stalled (members: ${subs.map((w) => w.name).join(", ")}, last #${last.seq} at ${sinceTime}).`);
      }
    }
    return hit("idle", "coordinator", `@coordinator [stall] all ${live.length} live worker(s) waiting since ${sinceTime} (${live.map((w) => `${w.name}:${w.last_post_seq ? `#${w.last_post_seq}` : "—"}`).join(", ")}); waiting on next step or [done].`);
  }

  _assertCanManageMember(session, caller, targetName, { allowSelf = false } = {}) {
    const m = session.members[targetName];
    assert(m && !m.killed, `Live member "@${targetName}" not found.`);
    assert(caller === "coordinator" || (allowSelf && targetName === caller) || m.addedBy === caller, `Permission denied: @${caller} may only manage helpers it added (not @${targetName}).`);
    return m;
  }
  _resolveTargets(session, caller, name, { allowSelf = false } = {}) {
    const live = this._live(session);
    if (name === "all") {
      const list = caller === "coordinator" ? live : live.filter((m) => m.addedBy === caller);
      assert(list.length > 0, "No matching live workers.");
      return list;
    }
    if (session.members[name]) return [this._assertCanManageMember(session, caller, name, { allowSelf })];
    const group = live.filter((m) => m.group === name);
    assert(group.length > 0, `Live worker or group "@${name}" not found.`);
    return group.map((m) => this._assertCanManageMember(session, caller, m.name, { allowSelf }));
  }
  async close() {
    this.closed = true;
    for (const t of this.stallTimers.values()) clearInterval(t);
    this.stallTimers.clear();
    for (const ws of this.workers.values()) { ws.abort?.abort(); ws.active?.finish({ status: "interrupted", error: null }); }
    for (const waiters of this.coordWaiters.values()) for (const fn of [...waiters]) fn();
    this.coordWaiters.clear();
    this.slots.releaseAllLocal();
    try { this.board.flushAll?.(); } catch {}
    await Promise.allSettled([
      this.bridge.close(),
      this.appServer.close(),
      ...Object.values(this.drivers).map((d) => d.close()),
    ]);
    try { this.board.flushAll?.(); } catch {}
    try {
      if (typeof this.board.close === "function") this.board.close();
      else this.board.releaseOwnership?.();
    } catch {}
  }
}
