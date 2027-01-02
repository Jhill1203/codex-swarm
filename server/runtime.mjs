import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AppServerClient,
  assertThreadProvider,
  classifyTurnError,
  codexAccessConfig,
  isRoutingGroupModel,
  listLocalModels,
  normalizeModelSelection,
  resolveCodexEffort,
  resolvePureMode,
  runPureExecTurn,
  toSandboxPolicy,
} from "./app-server.mjs";
import { BoardBridge } from "./board-bridge.mjs";
import {
  BoardStore,
  isCloseoutPost,
  isCloseoutText,
  maskMarkdownCodeSpans,
  renderPostPreview,
  selectByteBudgetedPosts,
  utf8ByteLength,
  validateChannel,
  validateName,
} from "./board.mjs";
import {
  CrossSwarmBridge,
  ackOutboxSparse,
  batchPullAndFormatOutbox,
  formatFederationDigest,
  parseCrossSwarmMentions,
  readNativeSwarmSnapshot,
} from "./cross-swarm.mjs";
import { createDriver, detectHarnesses, HARNESS_META, HARNESSES, normalizeEffortForHarness, normalizeHarness } from "./drivers/index.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  MAX_CONCURRENT_LIMIT,
  setMaxConcurrent,
  setQuotaTier,
} from "./quota-tiers.mjs";
import {
  buildCodexProviderOptions,
  clampProviderEffort,
  providerRedactor,
  getProviderStatus,
  isKnownProvider,
  listProviderPresets,
  normalizeProviderId,
  parseProviderModel,
  redactSecrets,
  requireProviderReady,
  resolveProviderEnv,
} from "./providers.mjs";
import { getCustomRules } from "./rules.mjs";
import { CrossProcessSlotPool } from "./slot-lock.mjs";
import {
  checkDriveSelectionRequired,
  defaultStorageConfigPath,
  detectStorageDrives,
  resolveEffectiveDataDir,
  resolveEffectiveWorktreesDir,
  writeStorageConfig,
} from "./storage-config.mjs";
import { compressEventsFile, recordRuntimeTurnTelemetry } from "./telemetry.mjs";
import { getCodexDynamicTools } from "./worker-tools-manifest.mjs";
import {
  captureWorktreeStateFingerprint,
  createMergePreflight,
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
  staleMergePreview,
} from "./worktree.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const MAX_MERGE_PREVIEWS = 50;
const MAX_WAVE_BRIEF_BYTES = 64 * 1024;
const WAVE_NOTICE = Symbol("waveNotice");
const WAVE_PASSED = new Set(["passed", "done"]);
const WAVE_FAILED = new Set(["failed", "blocked", "killed"]);
const SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
const FILE_SANDBOX = Object.freeze({ "read-only": "read-only", "workspace-write": "workspace-write", full: "danger-full-access" });
const fileAccessOf = (sandbox) => sandbox === "danger-full-access" ? "full" : sandbox;
const isStreamingCli = (harness) => harness === "gemini" || harness === "grok";
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const WAKEUP_CONTEXT_MODES = new Set(["full", "triggers"]);
const RETRY_CAPS_MS = [3_000, 8_000, 18_000, 36_000, 72_000, 144_000];
const DEFAULT_EFFORT = "medium";
const HARNESS_DEFAULT_EFFORT = Object.freeze({ omp: "max" });
function defaultEffortForHarness(harness) { return HARNESS_DEFAULT_EFFORT[harness] || DEFAULT_EFFORT; }
const STARTUP_RITUAL_RE = /\bRTK\.md\b|mem-search|claude-mem/i;
const INTERACTIVE_CMD_RE = /\bpython3?\b[^\n]*\s-i\b|for\s+\w+\s+in\s+sys\.stdin\b|\bstty\s+-echo\b/i;
const RESUME_RETRY_PROMPT =
  "[System Auto-Retry] Your previous Codex turn was interrupted by a transient upstream error. " +
  "Continue from current workspace state and finish your assignment without repeating completed work.";
const PROVIDER_DEFAULT_MODEL = Object.freeze({ hf: "openai/gpt-oss-120b", gemini: "gemini-4-neon", xai: "grok-4" });
const MAX_DELTA_ITEMS = 16;
const MAX_DELTA_CHARS = 128 * 1024;
const WT_OVERVIEW_TTL_MS = 15_000;
const TRIGGER_SKIPPED_INDEX_MAX_BYTES = 1_500;
const AUTO_POST_PREVIEW_MAX_CHARS = 2_000;
const WORKER_COMPACT_MAX_POST_CHARS = 1_500;
const WORKER_COMPACT_MAX_TOTAL_BYTES = 8_000;
const HUGE_PROMPT_REPLAY_BYTES = 64 * 1024;
const PURE_LARGE_PROMPT_BYTES = 32 * 1024;
const RETRY_SUBSTANTIAL_TOKENS = 50_000;
const USAGE_KEYS = ["inputTokens", "cachedInputTokens", "cacheCreationTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"];
const LEADING_MENTION_TOKEN_RE = /^\s*@(?:(agy|native|codex|cs):)?(#?)([a-z0-9][a-z0-9_-]{0,31})[:,]?(?=\s|$)/i;

/** Normalize any usage shape (camelCase / snake_case) to camelCase numbers, or null. */
function normUsage(u) {
  if (!u || typeof u !== "object") return null;
  const n = (a, b, c) => Number(u[a] ?? u[b] ?? (c ? u[c] : undefined) ?? 0) || 0;
  const out = {
    inputTokens: n("inputTokens", "input_tokens"),
    cachedInputTokens: n("cachedInputTokens", "cached_input_tokens"),
    cacheCreationTokens: n("cacheCreationTokens", "cache_creation_tokens", "cache_creation_input_tokens"),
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
function finalTurnAnswer(active, reported = "") {
  const answer = reported || active.finalAnswer || active.lastAgentText || [...active.deltas].map(
    ([id, text]) => text + (active.deltaStreams?.get(id)?.flush() || ""),
  ).join("");
  return active.scrub ? active.scrub(answer) : answer;
}

function activeUsageDelta(active) {
  const usage = active?.turnUsage;
  const baseline = active?.baselineBefore;
  if (!usage) return null;
  return baseline && usage.inputTokens >= baseline.inputTokens && usage.outputTokens >= baseline.outputTokens
    ? subUsage(usage, baseline) : usage;
}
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

/**
 * Extract explicit leading @mentions from an autoPosted finalAnswer without ever reparsing
 * quoted prose or rewriting `@#main` into `@all`.
 */
function extractLeadingAutoRouting(rawText, fallbackTarget) {
  const trimmed = String(rawText || "").trim();
  let rest = trimmed;
  const targets = new Set();
  const nativeTargets = new Set();
  let nativeAll = false;
  let all = false;
  let matchedAny = false;
  while (true) {
    const m = LEADING_MENTION_TOKEN_RE.exec(rest);
    if (!m) break;
    const namespace = m[1]?.toLowerCase();
    const isHash = m[2] === "#";
    const tok = m[3].toLowerCase();
    if (isHash && tok === "main") break;
    rest = rest.slice(m[0].length);
    if (namespace) {
      if (!isHash && (namespace === "agy" || namespace === "native")) {
        matchedAny = true;
        if (tok === "all") nativeAll = true;
        else nativeTargets.add(tok);
      }
      continue;
    }
    matchedAny = true;
    if (!isHash && tok === "all") all = true;
    else targets.add(isHash ? `#${tok}` : tok);
  }
  if (!matchedAny) {
    const fb = fallbackTarget || "coordinator";
    return {
      text: `@${fb} ${trimmed}`,
      routing: { kind: "auto", wakeTargets: [fb], all: false, suppressProseMentions: true },
    };
  }
  return {
    text: trimmed,
    routing: {
      kind: "auto", wakeTargets: [...targets], all, suppressProseMentions: true,
      ...(nativeTargets.size ? { nativeTargets: [...nativeTargets] } : {}),
      ...(nativeAll ? { nativeAll: true } : {}),
    },
  };
}

// The same explicit targets count for outbox delivery and coordinator waits, even
// when the post's prose is inert. Native channels are not supported.
function hasExplicitNativeTarget(routing) {
  return Boolean(routing?.nativeAll
    || routing?.nativeTargets?.some((t) => typeof t === "string" && /^@?(?:(?:agy|native):)?[a-z0-9][a-z0-9_-]{0,31}$/i.test(t.trim()))
    || routing?.wakeTargets?.some((t) => typeof t === "string" && /^@?(?:agy|native):[a-z0-9][a-z0-9_-]{0,31}$/i.test(t.trim())));
}

// A worker may put its addressee(s) before the completion tag. Ignore code
// examples and require the very same tag boundary as board closeouts.
function isCompletionNotice(post) {
  if (isCloseoutPost(post)) return true;
  let rest = maskMarkdownCodeSpans(post.text);
  for (let m; (m = LEADING_MENTION_TOKEN_RE.exec(rest)); ) rest = rest.slice(m[0].length);
  return isCloseoutText(rest);
}

function formatTriggers(posts) {
  return formatPosts(posts.map((p) => p.autoPosted && p.text.length > AUTO_POST_PREVIEW_MAX_CHARS
    ? { ...p, text: renderPostPreview(p, { maxChars: AUTO_POST_PREVIEW_MAX_CHARS }).text }
    : p));
}

function buildSkippedIndex(skippedPosts, maxBytes = TRIGGER_SKIPPED_INDEX_MAX_BYTES) {
  if (!skippedPosts.length) return "";
  const header = `Skipped ${skippedPosts.length} unread post(s) — call read_board({ seqs: [...] }) if needed:`;
  const lines = [header];
  let usedBytes = utf8ByteLength(header);
  const omittedLine = (count) => `... (+${count} more unread post(s))`;
  for (let i = 0; i < skippedPosts.length; i++) {
    const p = skippedPosts[i];
    const flat = String(p.text || "").replace(/\s+/g, " ").trim();
    const firstLine = flat.slice(0, 96).replace(/[\uD800-\uDBFF]$/, "");
    const line = `- #${p.seq} [#${p.channel}] @${p.agent}: ${firstLine}${flat.length > firstLine.length ? "…" : ""}`;
    const remaining = skippedPosts.length - i - 1;
    const reserve = remaining ? utf8ByteLength(omittedLine(remaining)) + 1 : 0;
    const addBytes = utf8ByteLength(line) + 1;
    if (usedBytes + addBytes + reserve > maxBytes) {
      lines.push(omittedLine(remaining + 1));
      break;
    }
    lines.push(line);
    usedBytes += addBytes;
  }
  return lines.join("\n");
}

function validateWakeupContext(raw) {
  if (raw === undefined || raw === null) return raw;
  assert(typeof raw === "string" && WAKEUP_CONTEXT_MODES.has(raw), `Invalid wakeupContext "${raw}". Expected "full" or "triggers".`);
  return raw;
}

function validateAccess({ allowInternet, fileAccess, allowFileAccess, sandbox, extraDirs, writableRoots }) {
  assert(allowInternet == null || typeof allowInternet === "boolean", "allowInternet must be a boolean.");
  assert(allowFileAccess == null || typeof allowFileAccess === "boolean", "allowFileAccess must be a boolean.");
  assert(fileAccess == null || (typeof fileAccess === "string" && Object.hasOwn(FILE_SANDBOX, fileAccess)),
    'fileAccess must be "read-only", "workspace-write" or "full".');
  assert(sandbox == null || (typeof sandbox === "string" && Object.hasOwn(SANDBOX_RANK, sandbox)), `Invalid sandbox "${sandbox}".`);
  for (const [field, dirs] of Object.entries({ extraDirs, writableRoots })) {
    assert(dirs == null || (Array.isArray(dirs) && dirs.every((d) => typeof d === "string" && d.trim() && !/[\0\r\n]/.test(d))),
      `${field} must be an array of non-empty directory paths.`);
  }
}

function requestedFileAccess({ fileAccess, allowFileAccess, sandbox }) {
  return fileAccess ?? (allowFileAccess == null ? fileAccessOf(sandbox) : allowFileAccess ? "workspace-write" : "read-only");
}

function absoluteDirs(dirs, cwd) {
  const unique = new Map();
  for (const dir of dirs ?? []) {
    const absolute = path.resolve(cwd, dir);
    const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
    if (!unique.has(key)) unique.set(key, absolute);
  }
  return [...unique.values()];
}

// Store an effective policy with each worker. Editing defaults cannot change
// the permissions of an already running session or a queued writer.
function resolveAccess(args, defaults, cwd, mode, current = null) {
  const keepFile = current && args.fileAccess === undefined && args.allowFileAccess === undefined && args.sandbox === undefined;
  const keepDirs = current && args.extraDirs === undefined && args.writableRoots === undefined;
  const fileAccess = keepFile ? fileAccessOf(current.sandbox) : requestedFileAccess(args)
    ?? defaults.defaultFileAccess ?? (mode === "worktree" ? "workspace-write" : "read-only");
  const allowInternet = current && args.allowInternet === undefined
    ? current.allowInternet ?? null : args.allowInternet ?? defaults.defaultAllowInternet ?? null;
  const dirs = keepDirs ? current.extraDirs : args.extraDirs ?? args.writableRoots ?? defaults.defaultExtraDirs;
  return { fileAccess, sandbox: FILE_SANDBOX[fileAccess], allowInternet, extraDirs: absoluteDirs(dirs, cwd) };
}

function checkHelperAccess(parent, access) {
  assert(parent && !parent.killed, "Permission denied: only live workers can add helpers.");
  assert(SANDBOX_RANK[access.sandbox] <= SANDBOX_RANK[parent.sandbox],
    `Permission denied: @${parent.name} (${parent.sandbox}) cannot spawn "${access.sandbox}" helper.`);
  assert(access.allowInternet === false || parent.allowInternet === true || (parent.allowInternet == null && access.allowInternet == null),
    "Permission denied: a helper cannot enable internet access its parent was not granted.");
  const permitted = new Set((parent.extraDirs || []).map((d) => resolveCanonicalPath(d)));
  assert(access.extraDirs.every((d) => permitted.has(resolveCanonicalPath(d))),
    "Permission denied: a helper cannot add directories outside its parent's extraDirs.");
}

function validateGuardrailInt(val, name, min = 1_000) {
  if (val === undefined || val === null) return val;
  assert(Number.isInteger(val) && val >= min, `${name} must be an integer >= ${min} (or null to disable).`);
  return val;
}

export const WORKER_DYNAMIC_TOOLS = Object.freeze(
  getCodexDynamicTools().map((t) => (t.type ? t : { type: "function", ...t }))
);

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
  if (isStreamingCli(harness)) return harness + (pure ? "-pure" : "-stream");
  return pure ? "exec" : "app-server";
}

function buildWorkerInstructions(session, m, opts = {}) {
  const adder = m.addedBy || "coordinator";
  const harness = m.harness || "codex";
  const hLabel = HARNESS_META[harness]?.label || "Codex";
  const ws = m.workspace?.mode === "worktree"
    ? `Isolated Git worktree${m.autoWorktree ? " (auto-isolated)" : ""}: ${m.workspace.actualCwd} (branch: ${m.workspace.branch || "detached"}, base: ${m.workspace.baseCommit.slice(0, 8)}).`
    : `Shared workspace: ${m.workspace?.actualCwd || session.meta.cwd} (edit ONLY files assigned to you).`;
  const offline = m.allowInternet === false ? "\n- Do not access the internet, including through shell commands or tools." : "";
  if (m.pure) {
    return `You are @${m.name}, a clean zero-memory ${hLabel} worker in swarm "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox}
${ws}${offline}
- Start immediately; skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Deliver a complete, evidence-backed final answer citing exact file paths, commands run, and results.`;
  }
  const toolHint = isStreamingCli(harness)
    ? "Use the codex-swarm-board MCP server for post_message, read_board and swarm."
    : (harness === "claude" || harness === "dsh")
      ? "MCP tools: `mcp__swarm__post_message` (`post_message`), `mcp__swarm__read_board` (`read_board`), `mcp__swarm__swarm` (`swarm`)."
      : "Tools: `post_message`, `read_board`, `swarm` (status, models, channels, adding/killing/modelling your own helpers).";
  const roHint = m.sandbox === "read-only" && harness !== "codex" && harness !== "dsh"
    ? "\n- Read-only mode: Bash and file-editing tools are disabled; use your native file reading/search tools (Read/Glob/Grep) directly and do NOT call Bash."
    : "";
  const base = `You are @${m.name}, a ${hLabel} worker in Swarm "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox} | Channels: ${m.channels.map((c) => `#${c}`).join(", ")}
${ws}${offline}
${toolHint}${roHint}
- Start immediately; never post greetings and skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Tag ONLY the next peer (@peer) or @${adder} via \`post_message\`; prefix completion posts with \`[done]\`, then END your turn.
- Keep \`post_message\` concise (<= 25 lines): cite file paths/line ranges and verdict summaries; never paste full build logs or long file dumps to the board.
- Ending your turn parks you at zero cost until @mentioned again; never poll \`read_board\`. Cite posts by \`#seq\`.
- Helpers you add should report to @${m.name}; integrate their work and \`kill\` them before finishing.`;
  let workerRules = "";
  try {
    ({ workerRules } = getCustomRules({ rulesFile: opts.rulesFile }));
  } catch {}
  return workerRules ? `${base}\n\n## Custom Worker Rules (from AGENTS.local.md)\n${workerRules}` : base;
}

const waveWorkerName = (worker) => typeof worker === "string" ? worker : worker.workerName ?? worker.name;

// The registry can contain an explicit in-progress receipt or just a roster
// entry. Preserve the original task key and never replace a terminal receipt.
function* openWaveAssignments(wave) {
  const reported = new Set();
  for (const receipt of wave.receipts) {
    reported.add(receipt.workerName);
    if (receipt.status === "pending" || receipt.status === "working") yield receipt;
  }
  for (const worker of wave.workers) {
    const workerName = waveWorkerName(worker);
    if (!reported.has(workerName)) yield { workerName, taskId: worker.taskId ?? null };
  }
}

function wavePostSignal(post) {
  if (!post || post.kind === "brief") return null;
  let rest = maskMarkdownCodeSpans(post.text);
  for (let m; (m = LEADING_MENTION_TOKEN_RE.exec(rest)); ) rest = rest.slice(m[0].length);
  const tag = /^\s*\[([a-z_-]+)\](?=\s|$)/i.exec(rest)?.[1]?.toLowerCase() || post.kind;
  if (["blocked", "blocker", "policy", "quota"].includes(tag)) return "blocked";
  if (["failed", "failure", "error"].includes(tag)) return "failed";
  if (["decision", "needs-decision", "decision-needed", "needs_decision"].includes(tag)) return "decision";
  return null;
}

function waveFailure(member) {
  if (member?.killed || member?.state === "killed") return "killed";
  if (member?.policyBlocked || member?.state === "blocked") return "blocked";
  if (!member || member.retrying || member.state === "working") return null;
  if (["policy_blocked", "hard_quota", "rate_limit"].includes(member.lastError?.kind)) return "blocked";
  return member.lastError || member.state === "failed" || member.state === "stopped" ? "failed" : null;
}

function resolveWaveBrief(session, cwd, ref) {
  if (ref == null) return "";
  assert(typeof ref === "string" && ref.trim(), "briefRef must be a relative file path or #seq.");
  if (ref.startsWith("#")) {
    const seq = Number(ref.slice(1));
    assert(/^#\d+$/.test(ref) && Number.isSafeInteger(seq) && seq > 0, "Invalid briefRef. Expected #<seq>.");
    const post = session?.posts.find((p) => p.seq === seq);
    assert(post, `Board post ${ref} not found for briefRef.`);
    return post.text;
  }
  assert(!ref.includes("\0") && !path.win32.parse(ref).root && !ref.split(/[\\/]/).some((p) => p.trimEnd() === ".."),
    "briefRef must be a workspace-relative path inside cwd without traversal.");
  const root = fs.realpathSync(cwd);
  const file = fs.realpathSync(path.resolve(root, ref));
  const rel = path.relative(root, file);
  assert(rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep), "briefRef must resolve strictly inside cwd.");
  // Check before opening (in particular, never block on a FIFO), then check
  // the descriptor and cap the actual read even if the file grows.
  const before = fs.statSync(file);
  assert(before.isFile(), "briefRef must be a regular file.");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    assert(stat.dev === before.dev && stat.ino === before.ino, "briefRef changed while being opened.");
    assert(stat.isFile() && stat.size <= MAX_WAVE_BRIEF_BYTES, "briefRef must be a regular file no larger than 64 KB.");
    const buf = Buffer.alloc(MAX_WAVE_BRIEF_BYTES + 1);
    let size = 0;
    while (size < buf.length) {
      const n = fs.readSync(fd, buf, size, buf.length - size, null);
      if (!n) break;
      size += n;
    }
    assert(size <= MAX_WAVE_BRIEF_BYTES, "briefRef must be no larger than 64 KB.");
    return buf.toString("utf8", 0, size);
  } finally { fs.closeSync(fd); }
}

// Resolve aliases within each layer before the worker overrides wave defaults.
function normalizeWaveAccess({ fileAccess, allowFileAccess, sandbox, ...spec }) {
  const access = { fileAccess, allowFileAccess, sandbox };
  validateAccess(access);
  if (fileAccess !== undefined || allowFileAccess !== undefined || sandbox !== undefined) {
    spec.fileAccess = requestedFileAccess(access);
  }
  return spec;
}

function prepareWaveWorkers(workers, defaults, cwd) {
  assert(Array.isArray(workers) && workers.length, "A wave requires at least one worker.");
  assert(defaults && typeof defaults === "object" && !Array.isArray(defaults), "defaults must be an object.");
  const waveDefaults = normalizeWaveAccess(defaults);
  const names = new Set(), owners = new Map();
  return workers.map((worker) => {
    const spec = typeof worker === "string" ? { name: worker } : worker;
    const name = validateName(spec?.name ?? spec?.workerName);
    assert(!names.has(name), `Duplicate wave worker "@${name}".`);
    names.add(name);
    const args = { ...waveDefaults, ...normalizeWaveAccess(spec), name, cwd };
    assert(args.n === undefined && args.tasks === undefined, "Each wave entry must describe exactly one worker.");
    assert(args.role == null || (typeof args.role === "string" && args.role.trim()), `Invalid role for @${name}.`);
    if (args.files != null) {
      assert(Array.isArray(args.files), `files for @${name} must be an array.`);
      for (const file of args.files) {
        assert(typeof file === "string" && file.trim() && !file.includes("\0"), `Invalid file for @${name}.`);
        const full = resolveCanonicalPath(path.resolve(cwd, file.replace(/\\/g, "/")));
        const key = process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
        const owner = owners.get(key);
        assert(!owner || owner === name, `Overlapping file "${file}" declared by @${owner} and @${name}.`);
        owners.set(key, name);
      }
    }
    return args;
  });
}

// worktree.mjs takes a dataDir and appends "worktrees". For an arbitrary
// directory name, give Git a short-lived alias. Git registers the real path,
// and only paths under the configured root are kept in member records.
function managedWorktreeStorage(boardDir, root) {
  if (path.basename(root) === "worktrees") return { dataDir: path.dirname(root) };
  if (root !== path.parse(root).root) fs.mkdirSync(root, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(boardDir, ".wt-"));
  const alias = path.join(dataDir, "worktrees");
  try {
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    fs.rmdirSync(dataDir);
    throw error;
  }
  return {
    dataDir,
    resolve(workspace) {
      for (const key of ["worktreeRoot", "actualCwd"]) {
        workspace[key] = path.join(root, path.relative(alias, workspace[key]));
      }
    },
    close() {
      try { fs.unlinkSync(alias); fs.rmdirSync(dataDir); } catch { /* never recurse into a junction */ }
    },
  };
}

// Keep the creation guard common to title changes, implicit adds and launches.
// BoardStore itself remains usable for offline readers and maintenance.
class RuntimeBoard extends BoardStore {
  constructor(dataDir, { normalizeOnLoad, storage }) {
    super(dataDir, { normalizeOnLoad });
    this.storage = storage;
  }

  createOrRenameSwarm(opts = {}) {
    const creating = opts.newSwarm
      ? !this.sessions.has(opts.swarmId)
      : opts.swarmId == null && !this.getActiveSwarmId(opts.contextId);
    if (creating) {
      const gate = checkDriveSelectionRequired(this.storage);
      if (gate.required) throw Object.assign(new Error(gate.message), {
        code: "STORAGE_DRIVE_SELECTION_REQUIRED", storageGate: gate,
      });
    }
    return super.createOrRenameSwarm(opts);
  }

  recordWaveReceipt(swarmId, opts) {
    swarmId ??= this.getActiveSwarmId();
    const receipt = super.recordWaveReceipt(swarmId, opts);
    this.emit("wave", { swarmId, waveId: opts.waveId, receipt });
    return receipt;
  }

  syncSwarmFromDisk(swarmId) {
    const revision = this.getStateRev(swarmId);
    const posts = super.syncSwarmFromDisk(swarmId);
    // Store sync emits new posts itself, but a receipt-only or member-only
    // disk update must also re-evaluate parked barriers.
    if (this.getStateRev(swarmId) !== revision) this.emit("wave", { swarmId });
    return posts;
  }
}

export class SwarmRuntime {
  constructor(dataDir, opts = {}) {
    this.pluginRoot = path.resolve(opts.pluginRoot || PLUGIN_ROOT);
    this.storageConfigPath = path.resolve(opts.storageConfigPath || defaultStorageConfigPath(this.pluginRoot));
    const defaultDir = path.join(this.pluginRoot, ".data");
    const explicit = opts.cliDataDir || opts.explicitDataDir;
    const supplied = dataDir && path.resolve(dataDir);
    const storage = { pluginRoot: this.pluginRoot, configPath: this.storageConfigPath };
    const selected = resolveEffectiveDataDir(storage);
    // Preserve positional overrides. A launcher can also pass its resolved
    // env/config path and signal that it did not receive an explicit CLI flag.
    const resolvedByLauncher = (opts.explicitDataDir === false || opts.cliDataDir === null)
      && supplied && !path.relative(supplied, selected.dataDir);
    this.cliDataDir = null;
    if (typeof explicit === "string" && explicit) this.cliDataDir = path.resolve(explicit);
    else if (explicit === true) this.cliDataDir = supplied || defaultDir;
    else if (supplied && path.relative(defaultDir, supplied) && !resolvedByLauncher) this.cliDataDir = supplied;
    this._storage = { ...storage, cliDataDir: this.cliDataDir };
    this.dataDir = this.cliDataDir || selected.dataDir;
    this.cliMode = Boolean(opts.cliMode);
    this.rulesFile = opts.rulesFile ? path.resolve(opts.rulesFile) : null;
    this.board = new RuntimeBoard(this.dataDir, { normalizeOnLoad: !this.cliMode, storage: this._storage });
    this.slots = new CrossProcessSlotPool(this.dataDir);
    this.crossSwarm = opts.crossSwarm || new CrossSwarmBridge({ appDataDir: opts.appDataDir });
    const clientOptions = { codexBin: opts.codexBin, codexHome: opts.codexHome, onToolCall: (p) => this._handleDynamicToolCall(p) };
    this.appServer = opts.appServer || new AppServerClient({ ...clientOptions, envProvider: () => this._providerSpawnEnv() });
    // A warm process cannot shed inherited credentials. Dedicated lazy clients
    // keep these routes isolated without recycling a peer's active turn.
    this.geminiAppServer = opts.geminiAppServer || opts.appServer || new AppServerClient({ ...clientOptions, modelProvider: "gemini" });
    this.xaiAppServer = opts.xaiAppServer || opts.appServer || new AppServerClient({ ...clientOptions, modelProvider: "xai" });
    this._appServers = new Set([this.appServer, this.geminiAppServer, this.xaiAppServer]);
    this._authRefreshes = new Map();
    for (const client of this._appServers) client.onToolCall ??= clientOptions.onToolCall;
    this.bridge = new BoardBridge({
      onToolCall: (req) => this._handleWorkerToolCall(req.swarmId, req.workerName, req.tool, req.arguments),
    });
    this.drivers = {};
    this.binOverrides = {};
    for (const h of HARNESSES) {
      this.binOverrides[`${h}Bin`] = opts[`${h}Bin`] || null;
      if (h !== "codex") this.drivers[h] = opts[`${h}Driver`] || createDriver(h, this.binOverrides);
    }
    Object.assign(this, {
      threadIndex: new Map(), workers: new Map(), coordWaiters: new Map(),
      _mergePreviews: new Map(),
      stallState: new Map(), stallTimers: new Map(), closed: false, _cachedModels: null,
      _wtOverview: new Map(), _wtOverviewRev: new Map(), _nativeRev: new Map(), _harnessModels: new Map(), _modelsByHarnessCache: null,
      _modelsRev: 0, _doneCompressed: new Set(), _hungWarned: new Set(),
    });
    for (const s of this.board.sessions.values()) {
      for (const m of Object.values(s.members)) if (m.threadId) this.threadIndex.set(m.threadId, { swarmId: s.swarmId, name: m.name });
      this._reconcileWaveAssignments(s);
    }
    this._bindEvents();
  }

  get worktreesDir() {
    return resolveEffectiveWorktreesDir({ dataDir: this.dataDir, pluginRoot: this.pluginRoot, configPath: this.storageConfigPath });
  }

  getStorageStatus() {
    const effective = resolveEffectiveDataDir(this._storage);
    const drives = detectStorageDrives();
    const gate = checkDriveSelectionRequired({ ...this._storage, drives });
    return {
      effective, worktreesDir: this.worktreesDir, drives, config: effective.config,
      driveSelectionRequired: gate.required, gate,
    };
  }

  setStorageConfig({ drive, dataDir, worktreesDir, allowSystemDrive } = {}) {
    writeStorageConfig({ drive, dataDir, worktreesDir, allowSystemDrive }, this._storage);
    // A live board, slot pool, transcripts and worker leases must move together.
    const status = this.getStorageStatus();
    const nextDataDir = status.effective.dataDir;
    const restartRequired = Boolean(path.relative(this.dataDir, nextDataDir));
    const location = `New worktrees use ${status.worktreesDir} immediately.`;
    return {
      ...status, activeDataDir: this.dataDir, nextDataDir, restartRequired,
      message: restartRequired
        ? `${location} Migrate existing data while idle before restarting to load the new dataDir.`
        : `${location} The active dataDir is unchanged.`,
    };
  }

  switchSwarm(swarmId) {
    return this.board.setActiveSwarm(swarmId);
  }

  _ws(swarmId, name) {
    const key = workerKey(swarmId, name);
    let ws = this.workers.get(key);
    if (!ws) this.workers.set(key, (ws = {
      active: null, starting: null, refreshingAuth: false, wakeups: new Set(), initialPrompt: null, initialBriefSeq: 0, undelivered: null, lockRetry: null, queuedAt: null,
      stopping: null, stopPure: null, killing: false, teardownError: null,
      loop: null, abort: null, modelReset: false, pureConsumed: false, breakerNotified: false, lastInterruptedSeq: 0,
    }));
    return ws;
  }

  _appServerFor(provider) {
    if (provider === "xai") return this.xaiAppServer;
    return provider === "gemini" ? this.geminiAppServer : this.appServer;
  }

  /** Credentials for providers sharing the default app-server. */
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
    assert(!provider || isKnownProvider(provider), `Unknown modelProvider "${provider}" (supported: hf, gemini, xai, ollama, lmstudio, local).`);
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
      if (session && ((!post.routing?.suppressProseMentions && post.kind !== "brief") || hasExplicitNativeTarget(post.routing))) {
        try {
          const out = this.crossSwarm.enqueueOutbound(session.dir, {
            codexSeq: post.seq, fromAgent: post.agent, channel: post.channel,
            text: post.text, kind: post.kind, origin: post.origin || null, routing: post.routing || null, requireLinked: true,
          });
          if (out?.queued && out.entries?.length) {
            this._bumpNativeRev(swarmId);
            if (this._lastRouting) this._lastRouting.nativeOutboxQueued = (this._lastRouting.nativeOutboxQueued || 0) + out.entries.length;
          }
        } catch {}
      }
      if (post.kind !== "stall") this._ensureStallTimer(swarmId);
      if (post.kind !== "brief") this._routePost(swarmId, post);
      if (post.agent === "coordinator" || isCloseoutPost(post)) this._maybeCompressOnDone(swarmId);
    });
    for (const client of this._appServers) this._bindAppServerEvents(client);
  }

  _bindAppServerEvents(client) {
    // App-server events are correlated by (client, procGeneration, threadId, turnId) and only ever touch
    // persistent Codex app-server actives (never pure exec or external-harness turns).
    const activeFor = (p, meta, turnId = p?.turnId) => {
      const a = this._activeFor(p?.threadId);
      if (!a || a.kind !== "appserver" || a.client !== client) return null;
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
        const a = activeFor(p, meta);
        if (!a && this._activeFor(p.threadId)?.kind === "appserver") return; // stale generation or turn
        // A completion can arrive before the turn/start response binds its ID.
        const ended = p.turnId ? a?.earlyCompletions.has(p.turnId) : a?.earlyCompletions.size > 0;
        this._applyThreadUsage(ref.swarmId, ref.name, p.threadId, t, a, { terminal: ended || p.terminal === true });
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
        if (!turnId || !a || a.kind !== "appserver" || a.client !== client) return;
        if (meta?.procGeneration != null && a.procGeneration != null && meta.procGeneration !== a.procGeneration) return;
        const observedEffort = p?.turn?.effort ?? p?.turn?.reasoningEffort ?? null;
        const payload = { status: p?.turn?.status || "completed", error: p?.turn?.error || null, ...(observedEffort ? { observedEffort } : {}) };
        if (!a.turnId) { a.earlyCompletions.set(turnId, payload); return; } // turn/start response not yet seen
        if (turnId !== a.turnId) return; // stale completion from an older turn
        a.finish(payload);
      },
      exit: ({ reason, procGeneration, teardownError } = {}) => {
        const error = teardownError || { message: `codex app-server disconnected (${reason})`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
        for (const ws of this.workers.values()) {
          const a = ws.active;
          if (!a || a.kind !== "appserver" || a.client !== client) continue;
          if (procGeneration != null && a.procGeneration != null && a.procGeneration !== procGeneration) continue;
          a.finish({ status: "failed", error });
        }
      },
    };
    for (const [ev, fn] of Object.entries(listeners)) client.on(ev, fn);
  }

  _appendDelta(a, id, delta, now = nowIso()) {
    const m = this._memberOf(a);
    if (!a.scrub && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.XAI_API_KEY || process.env.GROK_API_KEY)) {
      a.scrub = providerRedactor(process.env);
    }
    if (a.scrub) {
      a.deltaStreams ??= new Map();
      let stream = a.deltaStreams.get(id);
      if (!stream) a.deltaStreams.set(id, stream = a.scrub.stream());
      delta = stream.push(delta);
    }
    let next = (a.deltas.get(id) || "") + delta;
    if (next.length > MAX_DELTA_CHARS) next = next.slice(-MAX_DELTA_CHARS);
    a.deltas.delete(id); a.deltas.set(id, next); a.lastItemId = id;
    while (a.deltas.size > MAX_DELTA_ITEMS) {
      const oldest = a.deltas.keys().next().value;
      a.deltaStreams?.delete(oldest);
      a.deltas.delete(oldest);
    }
    const line = next.trim().split(/\r?\n/).at(-1)?.slice(0, 110);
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

  /** Check optional per-turn token guardrail (off by default; warnings strictly off-board). */
  _checkTokenGuardrail(active, m, turnDelta) {
    if (!active || active.finished || !m || !turnDelta) return;
    const cap = Number(active.maxTurnTokens || 0);
    if (!Number.isFinite(cap) || cap <= 0) return;
    const used = (turnDelta.inputTokens || 0) + (turnDelta.outputTokens || 0);
    if (!active.tokenWarned && used >= Math.floor(cap * 0.8)) {
      active.tokenWarned = true;
      const msg = `Turn token guardrail warning: ${used.toLocaleString()} / ${cap.toLocaleString()} tokens (>=80%).`;
      this.board.appendTranscript(active.swarmId, active.name, { type: "guardrail_warn", kind: "max_turn_tokens", usedTokens: used, maxTurnTokens: cap, message: msg });
      this.board.updateMember(active.swarmId, active.name, { lastActivity: msg.slice(0, 110) }, { immediate: false });
    }
    if (!active.guardrailTriggered && used >= cap) {
      active.guardrailTriggered = "max_turn_tokens";
      const msg = `Turn token guardrail reached (${used.toLocaleString()} >= ${cap.toLocaleString()} tokens); interrupting turn.`;
      this.board.appendTranscript(active.swarmId, active.name, { type: "guardrail_stop", kind: "max_turn_tokens", usedTokens: used, maxTurnTokens: cap, message: msg });
      void this._interruptActive(active.swarmId, m).catch(() => {});
    }
  }

  /** Fold a cumulative per-thread token total into lifetime member.usage without double counting. */
  _applyThreadUsage(swarmId, name, threadId, total, active = null, { terminal = false } = {}) {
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
    if (active) {
      active.turnUsage = t;
      if (!terminal) this._checkTokenGuardrail(active, m, activeUsageDelta(active));
    }
    this.board.updateMember(swarmId, name, {
      usage, usageReported: true, usageComplete: true, usageTurnBaseline: { threadId, total: t },
    }, { immediate: false });
  }

  /** Final totals still count toward usage, but the turn has already ended. */
  _applyTurnUsage(active, usage, { terminal = false } = {}) {
    const m = this._memberOf(active);
    const u = normUsage(usage);
    if (!m || !u) return;
    const prev = active.lastTurnUsage;
    const reset = prev && (u.inputTokens < prev.inputTokens || u.outputTokens < prev.outputTokens);
    const inc = reset ? u : subUsage(u, prev);
    active.lastTurnUsage = u;
    active.turnUsage = u;
    if (terminal) active.usageFinal = true;
    if (!active.usageFinal) this._checkTokenGuardrail(active, m, u);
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

  setTitle({ swarmId, contextId = null, title, cwd, newSwarm = false, preserveActive = false, quotaTier, defaultHarness, defaultModel, defaultModelProvider, defaultEffort, defaultPure, defaultAllowInternet, defaultFileAccess, defaultExtraDirs, planPath, maxPeerWakes, wakeupContext, maxTurnTokens, maxTurnDurationMs }) {
    assert(typeof title === "string" && title.trim(), "title is required.");
    assert(!defaultEffort || EFFORT_LEVELS.has(defaultEffort), `Invalid defaultEffort "${defaultEffort}".`);
    assert(defaultPure === undefined || typeof defaultPure === "boolean", "defaultPure must be a boolean.");
    validateAccess({ allowInternet: defaultAllowInternet, fileAccess: defaultFileAccess, extraDirs: defaultExtraDirs });
    assert(maxPeerWakes === undefined || maxPeerWakes === null || (Number.isInteger(maxPeerWakes) && maxPeerWakes >= 1 && maxPeerWakes <= 50), "maxPeerWakes must be an integer 1..50 (or null to use the env default).");
    validateWakeupContext(wakeupContext);
    validateGuardrailInt(maxTurnTokens, "maxTurnTokens", 1_000);
    validateGuardrailInt(maxTurnDurationMs, "maxTurnDurationMs", 1_000);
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
    // Provider: `hf/...` prefix on defaultModel wins; else explicit defaultModelProvider; a new defaultModel without
    // prefix/explicit provider keeps the existing provider only for non-codex harnesses (codex resets to default).
    let nextModel = harnessChanged ? null : undefined;
    let nextProvider = harnessChanged ? null : undefined;
    if (defaultModel !== undefined || defaultModelProvider !== undefined) {
      const inherit = createNew || harnessChanged ? null : (existing?.meta?.defaultModelProvider ?? null);
      const r = this._resolveModelProvider(effectiveDefaultHarness, defaultModel, defaultModelProvider,
        { inheritProvider: defaultModel !== undefined && effectiveDefaultHarness === "codex" ? null : inherit });
      if (defaultModel !== undefined) nextModel = r.model;
      else if (effectiveDefaultHarness === "codex" && existing && !createNew && (r.modelProvider || null) !== inherit) nextModel = null;
      nextProvider = r.modelProvider;
    }
    const session = this.board.createOrRenameSwarm({
      swarmId, contextId, title, cwd, newSwarm: createNew, quotaTier,
      ...(preserveActive === true && existing && !createNew ? { preserveActive: true } : {}),
      ...(defaultAllowInternet !== undefined ? { defaultAllowInternet } : {}),
      ...(defaultFileAccess !== undefined ? { defaultFileAccess } : {}),
      ...(defaultExtraDirs !== undefined ? { defaultExtraDirs: absoluteDirs(defaultExtraDirs, cwd || existing?.meta.cwd || process.cwd()) } : {}),
      ...(normHarness !== undefined ? { defaultHarness: normHarness } : {}),
      defaultModel: nextModel,
      ...(nextProvider !== undefined ? { defaultModelProvider: nextProvider } : {}),
      ...(maxPeerWakes !== undefined ? { maxPeerWakes } : {}),
      ...(wakeupContext !== undefined ? { wakeupContext } : {}),
      ...(maxTurnTokens !== undefined ? { maxTurnTokens } : {}),
      ...(maxTurnDurationMs !== undefined ? { maxTurnDurationMs } : {}),
      ...(nextDefaultEffort !== undefined ? { defaultEffort: nextDefaultEffort } : {}),
      ...(defaultPure !== undefined ? { defaultPure } : {}),
      planPath,
    });
    return session.meta;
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
    const harnesses = this.getHarnesses({ fresh });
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
      if (h !== "codex") return { ...remember(await this.drivers[h].listModels({ all, ...(modelProvider ? { modelProvider } : {}) })), harnesses };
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
    if (post.agent === "coordinator" || /^(?:agy|native):/i.test(post.agent)) return false;
    if (!hasExplicitNativeTarget(post.routing)) {
      if (post.kind === "brief" || post.routing?.suppressProseMentions) return false;
      const m = parseCrossSwarmMentions(post.text);
      if (!m.toNative.length && !m.toNativeAll) return false;
    }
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

  getNativeSwarmStatus(swarmId, { maxPosts = 100, compact, includePosts, maxPostChars, maxTotalBytes, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return {
      swarmId: session.swarmId,
      ...this.crossSwarm.getStatus(session.dir, {
        maxPosts,
        ...(compact !== undefined ? { compact: Boolean(compact) } : {}),
        ...(includePosts !== undefined ? { includePosts: Boolean(includePosts) } : {}),
        ...(maxPostChars !== undefined ? { maxPostChars } : {}),
        ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      }),
    };
  }

  syncNativeSwarm(swarmId, { limit, mirrorAll, channel, useCoordinatorAgent = false, compact, maxMirrorChars, maxPostChars, maxTotalBytes, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (channel !== undefined && channel !== null && String(channel).trim() !== "") {
      const ch = String(channel).trim().replace(/^#+/, "").toLowerCase();
      assert(session.channels[ch] && !session.channels[ch].archived, `Channel "#${ch}" does not exist or is archived.`);
    }
    const res = this.crossSwarm.syncInbound(
      session.dir,
      ({ agent, channel: ch, text, kind, origin, routing }) => this.postMessage(session.swarmId, { agent, channel: ch, text, kind, origin, routing }),
      {
        limit, mirrorAll, channel, useCoordinatorAgent: Boolean(useCoordinatorAgent),
        ...(compact !== undefined ? { compact: Boolean(compact) } : {}),
        ...(maxMirrorChars !== undefined ? { maxMirrorChars } : {}),
        ...(maxPostChars !== undefined ? { maxPostChars } : {}),
        ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      },
    );
    this._bumpNativeRev(session.swarmId);
    return { swarmId: session.swarmId, ...res };
  }

  pullNativeOutbox(swarmId, { afterId = 0, includeAcked = false, limit = 50, compact, full, ids, maxPostChars, maxTotalBytes, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return {
      swarmId: session.swarmId,
      ...this.crossSwarm.pullOutbox(session.dir, {
        afterId, includeAcked: Boolean(includeAcked), limit,
        ...(ids !== undefined ? { ids } : {}),
        ...(full !== undefined ? { full: Boolean(full) } : {}),
        ...(compact !== undefined ? { compact: Boolean(compact) } : {}),
        ...(maxPostChars !== undefined ? { maxPostChars } : {}),
        ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      }),
    };
  }

  ackNativeOutbox(swarmId, { upToId, ids, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const res = this.crossSwarm.ackOutbox(session.dir, { upToId, ids });
    this._bumpNativeRev(session.swarmId);
    return { swarmId: session.swarmId, ...res };
  }

  _outboxResult(session, result) {
    const link = this.crossSwarm.getLink(session.dir);
    const digest = formatFederationDigest({
      linked: Boolean(link), link, hasMore: result.hasMore,
      pendingOutboxCount: result.pendingOutboxCount ?? result.totalPending,
    });
    return { swarmId: session.swarmId, ...result, digest };
  }

  batchPullNativeOutbox(swarmId, { contextId = null, ...opts } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return this._outboxResult(session, batchPullAndFormatOutbox(session.dir, opts));
  }

  ackNativeOutboxSparse(swarmId, { contextId = null, ...opts } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const result = ackOutboxSparse(session.dir, opts);
    this._bumpNativeRev(session.swarmId);
    return this._outboxResult(session, result);
  }

  /** Dashboard model catalog grouped by harness (cached; never spawns blocking probes on the poll path). */
  getModelsByHarness() {
    const now = Date.now();
    const ready = new Set(getProviderStatus().filter((p) => p.configured).map((p) => p.id));
    const availability = [...ready].join(",");
    if (this._modelsByHarnessCache?.availability === availability && now - this._modelsByHarnessCache.at < 30_000) return this._modelsByHarnessCache.value;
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
    const codex = norm("codex", this.getCachedModels()).filter((m) => !m.preset);
    const seen = new Set(codex.map((m) => m.slug));
    for (const p of listProviderPresets()) {
      if (seen.has(p.slug)) continue;
      codex.push({
        slug: p.slug, displayName: p.displayName, description: p.description, isDefault: false, isGroup: false,
        reasoningLevels: p.supportedReasoningEfforts || [], harness: "codex", modelProvider: p.modelProvider, preset: true,
        ...(ready.has(p.modelProvider) ? {} : { available: false }),
      });
    }
    const value = { codex };
    for (const h of ["claude", "dsh", "gemini", "grok"]) {
      try { value[h] = norm(h, this._harnessModels.get(h)?.models || this.drivers[h]?.listModels?.({ all: false })?.models); } catch { value[h] = []; }
    }
    for (const h of ["pi", "omp"]) {
      const cached = this._harnessModels.get(h);
      if (cached) value[h] = norm(h, cached.models);
      this._maybeProbeHarnessModels(h);
    }
    this._modelsByHarnessCache = { at: now, availability, value };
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

  getGlobalFleet({ includeKilled = false } = {}) {
    const fleet = [], fleetKilled = [];
    const alerts = [];
    for (const s of this.board.sessions.values()) {
      for (const m of Object.values(s.members)) {
        const killed = m.killed || m.state === "killed";
        if (m.role === "coordinator" || (killed && !includeKilled)) continue;
        const queued = !killed && this.isWorkerQueued(s.swarmId, m.name);
        if (killed || m.state === "working" || m.retrying || queued) {
          (killed ? fleetKilled : fleet).push({
            swarmId: s.swarmId, swarmTitle: s.meta.title, name: m.name, state: m.state,
            ...(killed ? { killed: true, killedAt: m.killedAt ?? null } : {}),
            harness: m.harness || "codex", modelProvider: m.modelProvider || null, policyBlocked: Boolean(m.policyBlocked),
            model: m.model, resolvedModel: m.resolvedModel, effort: m.effort, sandbox: m.sandbox,
            fileAccess: m.fileAccess ?? fileAccessOf(m.sandbox), allowInternet: m.allowInternet ?? null, extraDirs: [...(m.extraDirs || [])],
            pure: Boolean(m.pure), autoWorktree: Boolean(m.autoWorktree), workspace: m.workspace,
            turns: m.turns || 0, retrying: Boolean(m.retrying), retryCount: m.retryCount || 0,
            nextRetryAt: m.nextRetryAt || null, queued, queueReason: m.queueReason || this.slots.queueReasonFor(workerKey(s.swarmId, m.name)),
            lastActivity: m.lastActivity, lastProgressAt: m.lastProgressAt, lastError: m.lastError,
            usage: m.usage, usageReported: Boolean(m.usageReported),
          });
        }
        if (!killed && m.lastError) {
          alerts.push({
            swarmId: s.swarmId, swarmTitle: s.meta.title, name: m.name, kind: "error",
            message: m.lastError.message || m.lastError.code, timestamp: m.lastError.at || s.meta.updatedAt,
          });
        }
      }
    }
    alerts.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    return { fleet, alerts: alerts.slice(0, 30), ...(includeKilled ? { fleetKilled, fleetKilledCount: fleetKilled.length } : {}) };
  }

  getGlobalFleetKilled() {
    return this.getGlobalFleet({ includeKilled: true }).fleetKilled;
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
        if (!this._workerBusy(s.swarmId, m)) continue;
        if (m.workspace?.mode === "worktree" && m.workspace.worktreeRoot) {
          if (!path.relative(resolveCanonicalPath(m.workspace.worktreeRoot), canonicalRoot)) return true;
          continue;
        }
        const mCwd = m.workspace?.actualCwd || s.meta.cwd;
        if (!mCwd) continue;
        const id = getGitCheckoutIdentity(mCwd);
        const mRoot = id.topLevel || id.canonicalPath;
        if (!path.relative(mRoot, canonicalRoot)) return true;
      }
    }
    return false;
  }

  launchWave({
    swarmId, contextId = null, requestId = null, title = "", cwd, briefRef = null, brief = "",
    workers, requiredRoles = [], defaults = {},
  } = {}) {
    let session = swarmId == null
      ? this.board.selectSwarm({ contextId }).session
      : this.board.resolveSwarm(swarmId, { contextId });
    const result = (wave, deduplicated) => ({
      swarmId: session.swarmId, waveId: wave.waveId, deduplicated, cursor: wave.cursor,
      workers: wave.workers, digest: this.board.buildWaveDigest(session.swarmId, wave.waveId),
    });
    if (requestId !== null) {
      assert(typeof requestId === "string" && requestId.trim(), "requestId must be a non-empty string.");
      // A retry must also work after the source file was removed or the
      // original workers finished. registerWave checks the disk registry too.
      const prior = session && this.board.listWaves(session.swarmId).find((w) => w.requestId === requestId);
      if (prior) return result(prior, true);
    }
    assert(typeof title === "string" && typeof brief === "string", "Wave title and brief must be strings.");
    const baseCwd = path.resolve(cwd || session?.meta.cwd || process.cwd());
    assert(fs.statSync(baseCwd).isDirectory(), "Wave cwd must be a directory.");
    const specs = prepareWaveWorkers(workers, defaults, baseCwd);
    const roster = specs.map(({ name, role = null, taskId = null, files }) => ({
      name, role, taskId, ...(files ? { files } : {}),
    }));
    assert(Array.isArray(requiredRoles) && requiredRoles.every((role) => typeof role === "string" && role.trim()
      && roster.some((w) => (w.role || w.name) === role)), "Every required role must have a wave worker.");
    const shared = resolveWaveBrief(session, baseCwd, briefRef);
    for (const spec of specs) {
      assert([spec.brief, spec.task].every((part) => part == null || typeof part === "string"), `Invalid brief for @${spec.name}.`);
      const assignment = [shared, brief, spec.brief, spec.task].filter(Boolean).join("\n\n");
      assert(assignment.trim(), `A brief or task is required for @${spec.name}.`);
      spec.brief = [assignment, spec.files?.length && `Assigned files: ${spec.files.join(", ")}`].filter(Boolean).join("\n\n");
    }
    if (!session) {
      const meta = this.setTitle({ title: title.trim() || "Swarm", contextId, cwd: baseCwd, newSwarm: true });
      session = this.board.resolveSwarm(meta.swarmId);
    }
    const id = session.swarmId;
    for (const spec of specs) this._planAddWorkers(id, "coordinator", spec, { validateOnly: true });
    const { wave, deduplicated } = this.board.registerWave(id, {
      waveId: `wave-${crypto.randomUUID()}`, requestId, title, briefRef, requiredRoles, workers: roster,
      taskIds: roster.map((w) => w.taskId).filter((v) => v !== null), cursor: session.head,
    });
    if (deduplicated) return result(wave, true);
    try {
      for (const spec of specs) {
        // Keep the resolved text in the worker prompt only. Neither the
        // registry nor the board needs a copy per worker.
        spec[WAVE_NOTICE] = `Wave ${wave.waveId}${briefRef ? ` (brief: ${briefRef})` : ""}`;
        this.addWorkers(id, "coordinator", spec);
      }
    } catch (error) {
      // If Git or another resource fails mid-launch, release the barrier for
      // unstarted workers and keep the persisted request idempotent.
      for (const { name, taskId } of roster) {
        if (!session.members[name]) this.board.recordWaveReceipt(id, {
          waveId: wave.waveId, workerName: name, taskId, status: "failed", errorCode: "WAVE_LAUNCH_FAILED",
        });
      }
      throw Object.assign(error, { swarmId: id, waveId: wave.waveId });
    }
    return result(wave, false);
  }

  addWorkers(swarmId, caller, args = {}) {
    const plan = this._planAddWorkers(swarmId, caller, args);
    const workspaces = [];
    const storage = plan.wsMode === "worktree" ? managedWorktreeStorage(this.dataDir, this.worktreesDir) : null;
    try {
      for (const s of plan.specs) workspaces.push(storage
        ? createWorktree({ dataDir: storage.dataDir, swarmId: plan.session.swarmId, name: s.name, baseCwd: plan.baseCwd })
        : { mode: "inherit", actualCwd: plan.baseCwd, ...(plan.serializeDir ? { serializeDir: plan.serializeDir } : {}) });
      if (storage?.resolve) workspaces.forEach(storage.resolve);
    } catch (err) {
      for (const ws of workspaces) if (ws.mode === "worktree") try { removeWorktree(ws, { discard: true }); } catch {}
      throw err;
    } finally { storage?.close?.(); }
    return this._commitAddWorkers(plan, workspaces);
  }

  /** Non-blocking variant used by MCP/worker tools: Git worktrees are created with async git spawns. */
  async addWorkersAsync(swarmId, caller, args = {}) {
    const plan = this._planAddWorkers(swarmId, caller, args);
    const workspaces = [];
    const storage = plan.wsMode === "worktree" ? managedWorktreeStorage(this.dataDir, this.worktreesDir) : null;
    const rollback = async () => {
      for (const ws of workspaces) if (ws.mode === "worktree") await removeWorktreeAsync(ws, { discard: true }).catch(() => {});
    };
    try {
      for (const s of plan.specs) workspaces.push(storage
        ? await createWorktreeAsync({ dataDir: storage.dataDir, swarmId: plan.session.swarmId, name: s.name, baseCwd: plan.baseCwd })
        : { mode: "inherit", actualCwd: plan.baseCwd, ...(plan.serializeDir ? { serializeDir: plan.serializeDir } : {}) });
      if (storage?.resolve) workspaces.forEach(storage.resolve);
      return this._commitAddWorkers(plan, workspaces);
    } catch (err) {
      await rollback();
      throw err;
    } finally { storage?.close?.(); }
  }

  _planAddWorkers(swarmId, caller, args = {}, { validateOnly = false } = {}) {
    const {
      name, brief, n, tasks, fork, channels, workspace = "inherit", cwd, harness, model, effort, sandbox, role,
      pure: explicitPure, allowSharedCheckout = false, contextId = null, profile = null, modelProvider: explicitProvider,
      wakeupContext, maxTurnTokens, maxTurnDurationMs,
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
    validateAccess(args);
    validateWakeupContext(wakeupContext);
    validateGuardrailInt(maxTurnTokens, "maxTurnTokens", 1_000);
    validateGuardrailInt(maxTurnDurationMs, "maxTurnDurationMs", 1_000);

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
    const baseCwd = path.resolve(cwd || (caller !== "coordinator" ? callerMember?.workspace?.actualCwd : null) || session.meta.cwd);
    // A coordinator can set a broader default after restricting this worker.
    // Keep implicit helper permissions within the parent grant. Explicit
    // requests still go through checkHelperAccess before any workspace work.
    const defaultFile = session.meta.defaultFileAccess;
    const defaults = caller === "coordinator" ? session.meta : {
      defaultFileAccess: defaultFile && SANDBOX_RANK[FILE_SANDBOX[defaultFile]] > SANDBOX_RANK[callerMember?.sandbox]
        ? fileAccessOf(callerMember.sandbox) : defaultFile,
      defaultAllowInternet: callerMember?.allowInternet,
      defaultExtraDirs: callerMember?.extraDirs,
    };
    const access = resolveAccess(args, defaults, baseCwd, wsMode);
    const effectiveSandbox = access.sandbox;
    if (caller !== "coordinator") checkHelperAccess(callerMember, access);

    const forkSource = fork ? session.members[fork] : null;
    if (fork) {
      assert(fork !== "coordinator", "Cannot fork coordinator (only worker sessions can be forked). Reference #seq posts instead.");
      assert(effectiveHarness !== "dsh" && !isStreamingCli(effectiveHarness), `Harness "${effectiveHarness}" does not support session fork; add a fresh worker and reference #seq posts instead.`);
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
      assert((forkSource.modelProvider || null) === (modelProvider || null)
        && (forkSource.threadModelProvider === undefined || forkSource.threadModelProvider === (modelProvider || null)),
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
    if (validateOnly) return;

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
      effectiveHarness, forkSource, resolvedModel, modelProvider, resolvedEffort, access, pure, allowSharedCheckout,
      forkParentThreadId: forkSource?.threadId || null,
      waveNotice: args[WAVE_NOTICE],
      wakeupContext, maxTurnTokens, maxTurnDurationMs,
    };
  }

  _commitAddWorkers(plan, workspaces) {
    const {
      session, caller, specs, autoWorktree, checkoutRoot, postChannel, extraCh, role,
      effectiveHarness, forkSource, resolvedModel, modelProvider, resolvedEffort, access, pure, allowSharedCheckout,
      wakeupContext, maxTurnTokens, maxTurnDurationMs,
    } = plan;
    assert(this.board.sessions.get(session.swarmId) === session, `Swarm "${session.swarmId}" was deleted while adding workers.`);
    if (caller !== "coordinator") checkHelperAccess(session.members[caller], access);
    for (const s of specs) assert(!session.members[s.name], `Member "@${s.name}" already exists (killed names cannot be reused).`);

    if (autoWorktree) {
      this.board.appendPost(session.swarmId, {
        agent: "coordinator", channel: postChannel, kind: "system",
        text: `Concurrent writers detected in ${checkoutRoot}. Automatically isolated ${specs.map((s) => `@${s.name}`).join(", ")} in managed Git worktree(s).`,
        routing: { kind: "monitor", wakeTargets: [], all: false, suppressProseMentions: true },
      });
    }
    const briefPosts = specs.map((s) => this.board.appendPost(session.swarmId, {
      agent: caller, channel: postChannel, text: `@${s.name} ${plan.waveNotice || s.brief}`, kind: "brief",
      routing: { kind: "normal", wakeTargets: [s.name], all: false, suppressProseMentions: true },
    }));
    const batchHead = briefPosts.at(-1).seq;
    const created = specs.map((s, i) => {
      const rec = this.board.addMemberRecord(session.swarmId, {
        name: s.name, label: role || null, group: s.group, harness: effectiveHarness, addedBy: caller, forkParent: forkSource?.name || null,
        model: resolvedModel, modelProvider: modelProvider || null, effort: resolvedEffort, ...access, extraDirs: [...access.extraDirs],
        pure, backend: backendFor(effectiveHarness, pure), autoWorktree, allowSharedCheckout,
        channels: ["main", ...extraCh], workspace: workspaces[i], read_seq: batchHead,
        // Store overrides only. A missing override follows future swarm settings.
        wakeupContext: wakeupContext ?? null, maxTurnTokens, maxTurnDurationMs,
      });
      const ws = this._ws(session.swarmId, rec.name);
      if (forkSource && effectiveHarness === "codex") {
        // Pin the source selected before asynchronous workspace preparation.
        this.board.updateMember(session.swarmId, rec.name, {
          forkParentThreadId: plan.forkParentThreadId, forkParentProvider: modelProvider || null,
        });
      }
      ws.initialBriefSeq = briefPosts[i].seq;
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

  _assertModelIdle(session, m, action) {
    const ws = this.workers.get(workerKey(session.swarmId, m.name));
    if (ws?.teardownError) throw ws.teardownError;
    const busy = m.retrying ? "retrying" : (ws?.refreshingAuth || ws?.starting) && !ws.active ? "starting"
      : ws?.active || m.state === "working" ? "working" : null;
    assert(!busy, `Cannot ${action} @${m.name} while it is ${busy}. Interrupt it first.`);
  }

  setWorkerAccess(swarmId, caller, args = {}) {
    assert(caller === "coordinator", "Permission denied: only the coordinator can change worker access.");
    const session = this.board.resolveSwarm(swarmId, { contextId: args.contextId ?? null });
    validateAccess(args);
    assert(args.name && args.name !== "coordinator", "A worker name is required to change access.");
    const targets = this._resolveTargets(session, caller, args.name);
    const updated = [], skippedNoop = [];
    // Validate the entire selection before dropping any resumable sessions.
    const changes = [];
    for (const m of targets) {
      this._assertModelIdle(session, m, "change access for");
      const key = workerKey(session.swarmId, m.name), ws = this.workers.get(key);
      assert(!ws?.killing && !ws?.stopping && !ws?.loop && !this.isWorkerQueued(session.swarmId, m.name)
        && !this.slots.localActive.has(key), `Cannot change access for @${m.name} while queued or active.`);
      const cwd = m.workspace?.actualCwd || session.meta.cwd;
      const access = resolveAccess(args, session.meta, cwd, m.workspace?.mode, m);
      if (access.sandbox === m.sandbox && access.allowInternet === (m.allowInternet ?? null)
          && JSON.stringify(access.extraDirs) === JSON.stringify(m.extraDirs || [])) {
        skippedNoop.push(m.name);
        continue;
      }
      let workspace = m.workspace;
      if (!isWriteSandbox(m.sandbox) && isWriteSandbox(access.sandbox) && !m.allowSharedCheckout && workspace?.mode !== "worktree") {
        const checkout = getGitCheckoutIdentity(cwd);
        assert(!this._hasActiveWriterConflict(checkout.topLevel || checkout.canonicalPath),
          `Cannot grant write access to @${m.name} while another writer owns this checkout.`);
        if (!checkout.isGit || !checkout.hasHead) workspace = { ...workspace, serializeDir: resolveCanonicalPath(cwd) };
      } else if (!isWriteSandbox(access.sandbox) && workspace?.serializeDir) {
        workspace = { ...workspace, serializeDir: null };
      }
      changes.push({ m, ws, access, workspace });
    }
    for (const { m, ws, access, workspace } of changes) {
      this.bridge.revokeWorker(session.swarmId, m.name);
      this._dropThread(session, m, { reason: "Worker access changed" });
      if (ws) ws.modelReset = false;
      this.board.updateMember(session.swarmId, m.name, { ...access, workspace, resolvedModel: null });
      updated.push(m.name);
    }
    if (updated.length) this._invalidateWorktreeOverview(session.swarmId);
    return { swarmId: session.swarmId, updated, skippedNoop };
  }

  switchModel(swarmId, caller, { name, model, modelProvider, effort, reason, resetThread = false, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(effort == null || effort === "" || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    const targetName = name || (caller !== "coordinator" ? caller : null);
    assert(targetName, "name is required for action='model'.");
    const targets = this._resolveTargets(session, caller, targetName, { allowSelf: true });
    for (const m of targets) {
      assert(!m.pure, `Worker @${m.name} is pure zero-memory (--ephemeral) and cannot hot-swap/resume. Add a new worker instead.`);
      this._assertModelIdle(session, m, "switch model of");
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
      const hasHistory = h === "codex" && Boolean(m.threadId || m.forkParent);
      if (providerChanged && hasHistory) {
        assert(resetThread,
          `Switching @${m.name} from provider ${m.modelProvider || "openai"} to ${nextProvider || "openai"} cannot reuse its existing thread. Pass resetThread=true or use action="reset_thread" with model/modelProvider.`);
      }
      if (h === "codex") requireProviderReady(nextProvider);
      return { m, h, nextProvider, providerChanged, normalized, modelChanged, dropThread: hasHistory && resetThread };
    });
    let lastNormalized;
    const skippedNoop = [];
    for (const { m, h, nextProvider, providerChanged, normalized, modelChanged, dropThread } of plans) {
      lastNormalized = normalized;
      const hadError = Boolean(m.lastError), ws = this._ws(session.swarmId, m.name);
      const nextModel = modelChanged ? normalized : m.model;
      const nextEffort = effort !== undefined ? (effort || null) : m.effort;
      const curModelNorm = m.model || null;
      const nextModelNorm = nextModel || null;
      const curEffortNorm = m.effort || null;
      const nextEffortNorm = nextEffort || null;
      const sameModelAndProvider = curModelNorm === nextModelNorm && (m.modelProvider || null) === (nextProvider || null);
      const sameEffort = curEffortNorm === nextEffortNorm;
      const isNoop = sameModelAndProvider && sameEffort && !hadError && !resetThread && !providerChanged;
      if (isNoop) {
        skippedNoop.push(m.name);
        continue;
      }
      if (dropThread) {
        this._dropThread(session, m, { reason: reason || (providerChanged ? "provider switch" : "model reset") });
        ws.modelReset = false;
      }
      const patch = {
        lastError: null, ...(modelChanged ? { model: normalized } : {}), ...(effort !== undefined ? { effort: effort || null } : {}),
        ...(providerChanged ? { modelProvider: nextProvider, resolvedModel: null } : {}),
      };
      this.board.updateMember(session.swarmId, m.name, patch);
      // Avoid unnecessary cold thread/resume or process restart when effective (model, modelProvider) is unchanged on Codex
      // (Codex applies effort per turn/start) or when already dropped on cross-provider reset.
      const needsModelReset = !dropThread && !(providerChanged && h === "codex") && (!sameModelAndProvider || (h !== "codex" && !sameEffort) || hadError || resetThread);
      if (needsModelReset) {
        ws.modelReset = true;
        // A streaming CLI model change starts a new session. Forget the old
        // id now, including across restarts or an unsuccessful first launch.
        if (isStreamingCli(h) && m.threadId && m.state !== "working") {
          this._dropThread(session, m, { reason: reason || HARNESS_META[h].label + " model change" });
        }
      }
      if (m.name !== caller && !m.policyBlocked && (hadError || ws.wakeups.size > 0)) {
        const nextM = modelChanged ? normalized : m.model;
        const nextE = effort !== undefined ? (effort || null) : m.effort;
        const notice = `[System] Model config updated (${nextProvider ? `${nextProvider}/` : ""}${nextM || "default"}${nextE ? `/${nextE}` : ""})${reason ? ` (${reason})` : ""}. Resume your unfinished work from where you left off.`;
        ws.initialPrompt = [ws.initialPrompt, notice].filter(Boolean).join("\n\n");
        ws.queuedAt = nowIso();
        this._scheduleWorker(session.swarmId, m.name);
      }
    }
    return {
      swarmId: session.swarmId, updated: targets.map((m) => m.name), model: plans.some((p) => p.modelChanged) ? lastNormalized : undefined,
      modelProvider: plans.length ? plans.at(-1).nextProvider : undefined, effort: effort !== undefined ? (effort || null) : undefined,
      threadReset: plans.filter((p) => p.dropThread).map((p) => p.m.name),
      ...(skippedNoop.length ? { skippedNoop } : {}),
    };
  }

  /** Forget a member's session thread (best-effort delete) without touching worktree/board/transcript/channels. */
  _dropThread(session, m, { reason = null } = {}) {
    const old = m.threadId;
    const h = m.harness || "codex";
    if (old) {
      this.threadIndex.delete(old);
      const hasForkChildren = Object.values(session.members).some((c) => c.forkParent === m.name && !c.killed && !c.threadId);
      const client = this._appServerFor(m.threadModelProvider ?? m.modelProvider);
      if (h === "codex" && !m.pure && !hasForkChildren && (client.ready || client.loadedThreads.has(old))) {
        void client.deleteThread(old).catch(() => {});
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
      forkParentThreadId: null, forkParentProvider: null,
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
      this._assertModelIdle(session, m, "reset");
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
      if (h === "codex") requireProviderReady(nextProvider);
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

  async _stopCodexTurn(active) {
    const { name, swarmId, threadId } = active;
    const client = active.client || this._appServerFor(active.modelProvider);
    await active.startSettled;
    if (!active.finished && active.turnId) {
      const reply = await client.interruptTurn({ threadId, turnId: active.turnId });
      if (reply === false || reply?.success === false) throw new Error(`Codex refused to interrupt @${name}.`);
      // A successful interrupt RPC only acknowledges the request. The worker
      // can still have an open command and write to the checkout.
      let timer;
      try {
        await Promise.race([
          active.done,
          new Promise((resolve) => { timer = setTimeout(resolve, 3000); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    if (active.finished) {
      const result = await active.done;
      if (result?.error?.code === "WORKER_TEARDOWN_FAILED") throw result.error;
      return;
    }
    // No confirmed end (or a timed-out start whose turn id is unknown).
    // Never recycle a shared app-server out from under another live worker.
    if (this._hasOtherActiveCodexTurn(swarmId, name, client) || typeof client.close !== "function") {
      throw new Error(`Cannot verify the end of @${name}'s Codex turn while the client is shared or unavailable.`);
    }
    const closed = await client.close({ permanent: false });
    if (closed === false || closed?.success === false) throw new Error("Codex client teardown could not be verified.");
    active.finish({ status: "interrupted", error: null });
  }

  async _interruptActive(swarmId, m, { dropQueued = false } = {}) {
    const key = workerKey(swarmId, m.name);
    const ws = this.workers.get(key);
    const wasQueued = dropQueued && Boolean(ws?.initialPrompt || ws?.wakeups.size || ws?.starting || ws?.abort);
    // An explicit interrupt also cancels pending admission and any unaccepted
    // input from before the interrupt. A later post can start fresh work.
    if (ws && dropQueued) {
      ws.initialPrompt = null;
      ws.initialBriefSeq = 0;
      ws.undelivered = null;
      ws.lockRetry = null;
      ws.wakeups.clear();
      ws.queuedAt = null;
    }
    const active = ws?.active;
    if (active?.finished) {
      if (ws.stopping) await ws.stopping;
      return false;
    }
    ws?.abort?.abort();
    if (!active) {
      // Admission or lock backoff may have no running dispatch to finalize.
      // Kill remains provisional until killWorkers confirms teardown.
      if (wasQueued && !ws.killing && !m.killed) {
        this._recordWaveTerminal(swarmId, m.name, { outcome: "paused", terminalReason: "interrupted" });
      }
      return false;
    }
    const h = m.harness || "codex";
    if (h === "codex" && m.pure && ws.stopPure) {
      await ws.stopPure();
    } else if (active.kind === "appserver") {
      if (!ws.stopping) {
        ws.stopping = this._stopCodexTurn(active).catch((error) => {
          ws.teardownError = error;
          if (!ws.killing && !m.killed && !this.closed) this.board.updateMember(swarmId, m.name, {
            lastError: { code: "WORKER_TEARDOWN_FAILED", message: redactSecrets(error.message), retryable: false, at: nowIso() },
            lastActivity: "Codex cleanup failed. Writer lease retained. Retry kill.",
          });
          throw error;
        }).finally(() => { ws.stopping = null; });
      }
      // An ordinary interrupt can be requested by the pending start's caller.
      // The dispatch still holds the slot until the actual turn has stopped.
      if (!active.turnId && !ws.killing) void ws.stopping.catch(() => {});
      else await ws.stopping;
    } else if (this.drivers[h]) {
      if (!ws.stopping) {
        ws.stopping = Promise.resolve().then(() => this.drivers[h].interrupt(key)).then((stopped) => {
          if (isStreamingCli(h) && stopped === false) throw new Error(HARNESS_META[h].label + " process tree termination could not be verified.");
        }).catch((error) => {
          ws.teardownError = error;
          throw error;
        }).finally(() => { ws.stopping = null; });
      }
      await ws.stopping;
    } else {
      active.finish({ status: "interrupted", error: null });
    }
    return true;
  }

  async interruptWorker(swarmId, caller, { name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId }), interrupted = [];
    for (const m of this._resolveTargets(session, caller, name, { allowSelf: false })) {
      const ws = this._ws(session.swarmId, m.name);
      ws.lastInterruptedSeq = Math.max(ws.lastInterruptedSeq || 0, session.head || 0);
      if (await this._interruptActive(session.swarmId, m, { dropQueued: true })) interrupted.push(m.name);
    }
    return { swarmId: session.swarmId, interrupted };
  }

  /** Whether a member's managed worktree still matches its last integrated snapshot (fail-closed). */
  _worktreeMatchesIntegratedSnapshot(m) {
    if (!m?.worktreeIntegratedAt || !m?.worktreeIntegratedFingerprint || m.workspace?.mode !== "worktree") return false;
    try {
      const current = captureWorktreeStateFingerprint(m, {
        strategy: m.worktreeIntegratedStrategy || "patch",
        includeUntracked: true,
      });
      return Boolean(current?.fingerprint && current.fingerprint === m.worktreeIntegratedFingerprint);
    } catch {
      return false;
    }
  }

  /** Whether a member's managed worktree was integrated with no edits or turns since (safe to discard). */
  _worktreeSafeToDiscard(m) {
    return Boolean(m?.worktreeIntegratedAt && m.state !== "working" && !m.retrying) && this._worktreeMatchesIntegratedSnapshot(m);
  }

  async killWorkers(swarmId, caller, { name, contextId = null, discard = false, skipCompress = false } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(name, "name is required for action='kill'.");
    const targets = this._resolveTargets(session, caller, name, { allowSelf: false }), killed = [], orphans = new Set(), retainedWorktrees = [];
    for (const m of targets) {
      // Restored members may have no in-memory worker yet. Their provisional
      // killed state must also be hidden from barriers until teardown returns.
      const key = workerKey(session.swarmId, m.name), ws = this._ws(session.swarmId, m.name);
      const idleIntegratedBeforeKill = Boolean(m?.worktreeIntegratedAt && m?.worktreeIntegratedFingerprint && m.state !== "working" && !m.retrying);
      const loopPromise = ws.loop;
      const h = m.harness || "codex";
      this.board.updateMember(session.swarmId, m.name, { killed: true, state: "killed", killedAt: nowIso(), retrying: false, nextRetryAt: null, queueReason: null });
      ws.killing = true;
      ws.modelReset = false;
      this.bridge.revokeWorker(session.swarmId, m.name);
      try {
        await this._interruptActive(session.swarmId, m, { dropQueued: true });
        if (ws.active && ws.active.kind !== "appserver") ws.active.finish({ status: "interrupted", error: null });
        if (h !== "codex" && this.drivers[h]) {
          const stopped = await this.drivers[h].cleanupWorker?.(key, { sessionDir: session.dir, workerName: m.name });
          if (stopped === false) throw new Error(`Unable to verify process tree termination for @${m.name}.`);
        }
        if (ws.stopPure) await ws.stopPure();
        if (h === "codex" || isStreamingCli(h) || m.pure) await loopPromise;
        if (h === "codex" && !m.pure && ws.teardownError) {
          const stopped = await this._appServerFor(m.modelProvider).finishTeardown?.();
          if (stopped === false) throw new Error("Codex client teardown could not be verified.");
        }
        await this._tryDeleteThreadTree(session.swarmId, m);
        ws.stopPure = null;
        ws.teardownError = null;
      } catch (error) {
        // Keep the slot and make the worker addressable for a cleanup retry.
        ws.teardownError = error;
        this.board.updateMember(session.swarmId, m.name, {
          killed: false, killedAt: null, state: ws.active ? "working" : "waiting",
          lastError: { code: "WORKER_TEARDOWN_FAILED", message: redactSecrets(error.message), retryable: false, at: nowIso() },
          lastActivity: "Worker cleanup failed. Writer lease retained. Retry kill.",
        });
        throw error;
      } finally {
        ws.killing = false;
      }
      this.slots.release(key);
      this._recordWaveTerminal(session.swarmId, m.name, { outcome: "killed" });
      if (m.workspace?.mode === "worktree") {
        // Wait briefly for child processes / turn loop to release CWD handles before removing worktrees on Windows.
        if (loopPromise) {
          await Promise.race([
            Promise.allSettled([loopPromise]),
            new Promise((resolve) => { const t = setTimeout(resolve, 2_500); t.unref?.(); }),
          ]);
        }
        try {
          const safeDiscard = !discard && idleIntegratedBeforeKill && this._worktreeMatchesIntegratedSnapshot(m);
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
    for (const [key, value] of this._mergePreviews) if (value.swarmId === id) this._mergePreviews.delete(key);
    this._nativeRev.delete(id);
    this._doneCompressed.delete(id);
    for (const wk of [...this._hungWarned]) if (wk.startsWith(`${id}:`)) this._hungWarned.delete(wk);
    // Only wipe the swarm's worktree root when explicitly discarding; otherwise retained (unintegrated) work survives.
    const swarmWtDir = path.join(this.dataDir, "worktrees", id);
    if (discard) {
      await this.pruneWorktrees(id, { force: true }).catch(() => {});
      await fs.promises.rm(swarmWtDir, { recursive: true, force: true }).catch(() => {});
    } else if (!retainedWorktrees.length) {
      await fs.promises.rmdir(swarmWtDir).catch(() => {});
    }
    this._wtOverview.delete(id);
    this._wtOverviewRev.delete(id);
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
    const client = this._appServerFor(member.threadModelProvider ?? member.modelProvider);
    if ((member.harness || "codex") === "codex" && (client.ready || client.loadedThreads?.has(tid))) {
      const reply = await client.deleteThread(tid);
      if (reply === false || reply?.success === false || reply?.deleted === false) throw new Error("Codex thread deletion could not be verified.");
    }
    this.threadIndex.delete(tid);
    this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
    const parent = member.forkParent ? session.members[member.forkParent] : null;
    if (parent?.threadPendingDelete && parent.threadId) await this._tryDeleteThreadTree(swarmId, parent);
  }

  postMessage(swarmId, { agent = "coordinator", channel, text, kind = "post", autoPosted = false, origin = null, routing = null, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const targetCh = channel || (agent !== "coordinator" && session.members[agent] ? defaultCh(session, session.members[agent]) : "main");
    let effectiveRouting = routing;
    if (!effectiveRouting && agent === "coordinator" && kind === "post" && isCloseoutText(text)) {
      // Explicit closeout envelope so incidental prose @handles never wake parked workers or block doneAt.
      effectiveRouting = { kind: "done", wakeTargets: [], all: false, suppressProseMentions: true };
    }
    const routeStats = { woken: [], steered: [], queued: [], skippedPure: [], skippedPolicy: [], circuitBroken: [], nativeOutboxQueued: 0 };
    this._lastRouting = routeStats;
    try {
      const post = this.board.appendPost(session.swarmId, {
        agent, channel: targetCh, text, kind, autoPosted,
        ...(origin ? { origin } : {}),
        ...(effectiveRouting ? { routing: effectiveRouting } : {}),
      });
      return { swarmId: session.swarmId, post, ...routeStats };
    } finally { this._lastRouting = null; }
  }

  readBoard(swarmId, opts = {}) {
    const id = this.board.resolveSwarm(swarmId, { contextId: opts.contextId }).swarmId;
    return opts.status ? this.board.getStatusTable(id) : this.board.readPosts(id, opts);
  }

  _waitForWave(session, { waveId, until = "settled", requiredRoles, quorumCount, since, mentions_only = true, updateCursor = true }, waitMs) {
    const { swarmId } = session;
    const start = this.board.getWave(swarmId, waveId);
    if (!start) throw Object.assign(new Error(`Wave "${waveId}" not found.`), { code: "WAVE_NOT_FOUND" });
    since ??= start.cursor;
    requiredRoles ??= start.requiredRoles;
    assert(Number.isInteger(since) && since >= 0, "since must be a non-negative integer.");
    assert(["settled", "quorum", "decision"].includes(until), "until must be settled, quorum or decision.");
    assert(Array.isArray(requiredRoles) && requiredRoles.every((v) => typeof v === "string" && v.trim()), "Invalid requiredRoles.");
    const roles = new Map(start.workers.map((w) => {
      const name = waveWorkerName(w);
      return [name, w.role || session.members[name]?.label || name];
    }));
    const assignedRoles = new Set(roles.values());
    quorumCount ??= Math.floor(roles.size / 2) + 1;
    if (until === "quorum") assert(Number.isInteger(quorumCount) && quorumCount > 0 && quorumCount <= roles.size,
      "quorumCount must be between 1 and the wave worker count.");

    // Read each new post at most once. Ordinary mentions contribute evidence
    // to the result, but only an actionable signal can release a pending wait.
    let index = 0, blocker = null, decision = false;
    const messages = [];
    const evaluate = () => {
      const wave = this.board.getWave(swarmId, waveId);
      while (index < session.posts.length) {
        const post = session.posts[index++];
        if (post.seq <= Math.max(since, start.cursor) || post.kind === "brief") continue;
        const monitor = post.agent === "monitor" && (post.text.includes(waveId)
          || [...roles.keys()].some((name) => post.text.includes(`worker "${name}"`)));
        if (!monitor && !roles.has(post.agent)) continue;
        const signal = wavePostSignal(post);
        if (signal || this.board.doesPostWakeMember(session, "coordinator", post, { mentionsOnly: mentions_only })
            || this._doesPostNeedNativeRelay(session, post)) messages.push(post);
        if (WAVE_FAILED.has(signal)) blocker ??= signal;
        if (signal === "decision") decision = true;
      }

      // The digest deliberately truncates receipts. Always use the complete
      // registry to decide quorum, failures and coverage of required roles.
      const passed = new Set(), covered = new Set();
      const failure = (name, status) => requiredRoles.includes(roles.get(name)) ? "required_role_failed" : status;
      for (const r of wave.receipts) {
        if (WAVE_FAILED.has(r.status)) return failure(r.workerName, r.status);
        if (WAVE_PASSED.has(r.status)) {
          passed.add(r.workerName);
          covered.add(roles.get(r.workerName));
        }
        if (r.verdict) decision = true;
      }
      for (const name of roles.keys()) {
        if (passed.has(name) || this.workers.get(workerKey(swarmId, name))?.killing) continue;
        const status = waveFailure(session.members[name]);
        if (status) return failure(name, status);
      }
      if (blocker) return blocker;
      if (requiredRoles.some((role) => !assignedRoles.has(role))) return "required_role_failed";
      const rolesMet = requiredRoles.every((role) => covered.has(role));
      if (until === "quorum") return rolesMet && passed.size >= quorumCount ? "quorum" : null;
      if (until === "decision" && (decision || (requiredRoles.length && rolesMet))) return "decision";
      if (rolesMet && passed.size === roles.size && this.board.buildWaveDigest(swarmId, waveId).pending === 0) return until;
      return null;
    };
    const reply = (reason) => {
      const last = messages.at(-1)?.seq;
      if (updateCursor && !this.cliMode && last > (session.members.coordinator.read_seq || 0)) {
        this.board.updateMember(swarmId, "coordinator", { read_seq: last });
      }
      return {
        swarmId, waveId, barrierMet: reason === until, reason, timedOut: reason === "timeout",
        digest: this.board.buildWaveDigest(swarmId, waveId), messages, head: session.head,
      };
    };
    const ready = evaluate();
    if (ready) return Promise.resolve(reply(ready));
    if (!this.cliMode) {
      this.board.updateMember(swarmId, "coordinator", { state: "waiting", parked_on: { mode: "wave", waveId, until, since } });
      this._ensureStallTimer(swarmId);
    }
    return new Promise((resolve, reject) => {
      const waiters = this.coordWaiters.get(swarmId) || new Set();
      this.coordWaiters.set(swarmId, waiters);
      let settled = false, queued = false, watcher;
      const finish = (reason, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const event of ["post", "member", "wave"]) this.board.off(event, onChange);
        waiters.delete(cancel);
        if (!waiters.size) this.coordWaiters.delete(swarmId);
        try { watcher?.close(); } catch {}
        if (error) return reject(error);
        try { resolve(reply(reason)); } catch (err) { reject(err); }
      };
      const cancel = () => finish("timeout");
      const onChange = (event) => {
        if (settled || queued || event.swarmId !== swarmId || (event.waveId && event.waveId !== waveId)) return;
        if (event.member && (!roles.has(event.member.name) || (event.member.state === "working" && !event.member.policyBlocked))) return;
        if (event.post && !roles.has(event.post.agent) && event.post.agent !== "monitor") return;
        // Coalesce member/auto-post/receipt writes from one terminal turn.
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (settled) return;
          try {
            const reason = evaluate();
            if (reason) finish(reason);
          } catch (err) { finish(null, err); }
        });
      };
      const timer = setTimeout(cancel, waitMs);
      waiters.add(cancel);
      for (const event of ["post", "member", "wave"]) this.board.on(event, onChange);
      if (this.cliMode) {
        const sync = () => {
          if (settled) return;
          try { this.board.syncSwarmFromDisk(swarmId); } catch {}
        };
        try {
          watcher = fs.watch(session.dir, sync);
          watcher.on("error", () => {});
        } catch {}
        sync();
      }
    });
  }

  waitForBoard(swarmId, opts = {}) {
    const { since, mentions_only = true, timeoutSec = 120, maxTimeoutSec = 145, contextId = null, updateCursor = true } = opts;
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (this.cliMode) this.board.syncSwarmFromDisk?.(session.swarmId);
    const waitMs = Math.max(1, Math.min(Number(timeoutSec) || 120, Math.max(1, Number(maxTimeoutSec) || 145))) * 1000;
    if (opts.waveId != null) return this._waitForWave(session, opts, waitMs);
    assert(Number.isInteger(since) && since >= 0, "since must be a non-negative integer.");
    const wakesCoord = (p) => this.board.doesPostWakeMember(session, "coordinator", p, { mentionsOnly: mentions_only })
      || this._doesPostNeedNativeRelay(session, p);
    const reply = (timedOut, messages) => {
      const coord = session.members.coordinator;
      if (updateCursor && !this.cliMode && messages.length && messages.at(-1).seq > (coord.read_seq || 0)) this.board.updateMember(session.swarmId, "coordinator", { read_seq: messages.at(-1).seq });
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
    if (isCloseoutPost(post)) return;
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
        if (this.closed || w.killed || post.seq <= ws.lastInterruptedSeq) return;
        ws.wakeups.add(post.seq);
        if (!ws.queuedAt) ws.queuedAt = nowIso();
        this._scheduleWorker(swarmId, w.name);
      };
      const h = w.harness || "codex";
      const driver = h === "codex" ? null : this.drivers[h];
      const driverSupportsSteer = h === "codex" || (typeof driver?.steer === "function" && driver.supportsSteer !== false);
      const canSteer = driverSupportsSteer && !w.pure && w.state === "working" && !w.retrying && !ws.modelReset
        && ws.active && !ws.active.finished && !ws.abort?.signal.aborted && (h !== "codex" || Boolean(ws.active.turnId));
      if (!canSteer && isPeerPost) {
        // Only actual idle/queued peer wakeups count toward the ping-pong breaker (live steers on steer-capable drivers are free).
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
        const wakeupMode = w.wakeupContext ?? session.meta.wakeupContext ?? "full";
        const steerBody = wakeupMode === "triggers" ? formatTriggers([post]) : formatPosts([post]);
        const steerText = `[Board update]\n${steerBody}`;
        const steerActive = ws.active;
        const steerGen = steerActive.procGeneration;
        const steerTurnId = steerActive.turnId;
        const seq = post.seq;
        const markRead = () => {
          const curM = this.board.sessions.get(swarmId)?.members[w.name];
          if (!curM || curM.killed || this.closed) return;
          // A successful external steer is itself the delivery acknowledgement,
          // even if the process finishes before its write callback runs.
          if (h === "codex" && (ws.active !== steerActive || ws.active.turnId !== steerTurnId || ws.active.procGeneration !== steerGen)) {
            return enqueue();
          }
          if (seq > (curM.read_seq || 0) || seq > (curM.deliveredSeq || 0)) {
            this.board.updateMember(swarmId, w.name, {
              read_seq: Math.max(curM.read_seq || 0, seq), deliveredSeq: Math.max(curM.deliveredSeq || 0, seq),
            }, { immediate: false });
          }
        };
        try {
          const receipt = h === "codex"
            ? this._appServerFor(steerActive.modelProvider).steerTurn({ threadId: w.threadId, expectedTurnId: steerTurnId, text: steerText })
            : driver.steer(workerKey(swarmId, w.name), steerText);
          void Promise.resolve(receipt).then(
            (ok) => (h === "codex" || ok ? markRead() : enqueue()), enqueue
          ).catch(() => {}); // A metadata write failure cannot undo a successful steer.
        } catch { enqueue(); }
      } else {
        const stats = this.slots.stats();
        const wasBusy = stats.active >= stats.max || Boolean(ws.loop);
        enqueue();
        (wasBusy ? this._lastRouting?.queued : this._lastRouting?.woken)?.push(w.name);
      }
    }
    // Breaker alerts are posted AFTER routing with explicit monitor routing envelope so _routePost cannot recurse.
    for (const { w, channel } of breakerAlerts) {
      this._postMonitor(swarmId, {
        channel, kind: "stall",
        text: `@coordinator [stall] peer ping-pong circuit breaker tripped for worker "${w.name}" (${maxPeerWakes} consecutive idle peer wakeups without coordinator input, triggered by #${post.seq} from "${post.agent}"). Further peer wakeups are dropped until a coordinator post addresses it.`,
        routing: { kind: "monitor", wakeTargets: ["coordinator"], all: false, suppressProseMentions: true },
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
    if (this.closed || ws.loop || ws.teardownError || ws.killing) return;
    ws.loop = (async () => {
      while (!this.closed) {
        const session = this.board.sessions.get(swarmId), m = session?.members[name];
        if (!m || m.killed || ws.teardownError || ws.killing || (!ws.initialPrompt && !ws.wakeups.size)) return;
        const outcome = await this._executeTurnWithRetry(swarmId, name, ws);
        if (outcome === "lock_backoff") {
          // A queued kill waits for this loop before it can finalize a receipt.
          if (this.closed || !this.isWorkerQueued(swarmId, name)) return;
          ws.abort = new AbortController();
          try { await abortableSleep(2_000, ws.abort.signal); }
          finally { ws.abort = null; }
          continue;
        }
        if (outcome === "aborted") return;
      }
    })().finally(() => { ws.loop = null; if (!this.closed && this.isWorkerQueued(swarmId, name)) this._scheduleWorker(swarmId, name); });
  }

  _hasOtherActiveCodexTurn(swarmId, excludeName, client) {
    const excludeKey = workerKey(swarmId, excludeName);
    for (const [k, ws] of this.workers.entries()) {
      if (k === excludeKey) continue;
      if (ws.starting?.client === client || (ws.active?.kind === "appserver" && ws.active.client === client)) return true;
    }
    return false;
  }

  _idleAuthRefresh(swarmId, member, client) {
    // All starts sharing this client must wait for an in-flight recycle.
    // Fresh thread/start calls already check auth in AppServerClient.
    const pending = this._authRefreshes.get(client);
    if (pending) return pending;
    if (member.modelProvider || !(member.threadId || member.forkParent) || !client.refreshIfAuthChanged
        || this._hasOtherActiveCodexTurn(swarmId, member.name, client)) return null;
    const refresh = Promise.resolve().then(() => client.refreshIfAuthChanged());
    this._authRefreshes.set(client, refresh);
    return refresh;
  }

  async _acquireWorkerSlot(session, member, signal) {
    const { swarmId } = session, { name } = member;
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    const checkout = getGitCheckoutIdentity(cwd);
    const slotMeta = {
      swarmId, name, isWriter: isWriteSandbox(member.sandbox), allowSharedCheckout: Boolean(member.allowSharedCheckout),
      checkoutRoot: member.workspace?.mode === "worktree"
        ? resolveCanonicalPath(member.workspace.worktreeRoot || cwd)
        : (checkout.topLevel || checkout.canonicalPath),
      serializeDir: member.workspace?.serializeDir || null,
    };
    for (let lockAttempt = 0; ; lockAttempt++) {
      signal.throwIfAborted();
      try {
        await this.slots.acquire(workerKey(swarmId, name), signal, slotMeta);
        return;
      } catch (err) {
        if (signal.aborted || !isLockTimeout(err) || lockAttempt >= 6) throw err;
        this.board.updateMember(swarmId, name, { queueReason: "lock_timeout" }, { immediate: false });
        await abortableSleep(250 * (lockAttempt + 1), signal);
      }
    }
  }

  _takeWorkerPrompt(session, member, ws) {
    // An unaccepted prompt is dormant, so a terminal spawn failure does not
    // reschedule itself. A deliberate wake can recover it even after read_board.
    const resume = ws.lockRetry?.resumeThreadId && ws.lockRetry.resumeThreadId === member.threadId
      && ws.lockRetry.original === ws.initialPrompt;
    const intro = [ws.undelivered?.intro, resume ? RESUME_RETRY_PROMPT : ws.initialPrompt].filter(Boolean).join("\n\n");
    const briefSeq = ws.initialBriefSeq || ws.undelivered?.briefSeq || 0;
    const triggers = new Set(ws.undelivered?.triggers);
    for (const seq of ws.wakeups) triggers.add(seq);
    const name = member.name;
    const prevRead = member.read_seq || 0;
    const unread = triggers.size
      ? session.posts.filter((p) => p.agent !== name && (triggers.has(p.seq) || (p.seq > prevRead && this.board.isPostVisibleTo(session, name, p))))
      : [];
    const triggerPosts = unread.filter((p) => triggers.has(p.seq));
    const header = `New board message(s) for @${name}:\n\n`;
    const fullBlock = unread.length ? header + formatPosts(unread) : "";
    const raw = [intro, fullBlock].filter(Boolean).join("\n\n");
    let prompt = raw;
    if (triggerPosts.length && (member.wakeupContext ?? session.meta.wakeupContext) === "triggers") {
      const index = buildSkippedIndex(unread.filter((p) => !triggers.has(p.seq)));
      prompt = [intro, header + formatTriggers(triggerPosts), index].filter(Boolean).join("\n\n");
    }

    // A short resume is valid only on the accepted thread. Keep the full
    // assignment available if this attempt is rejected and the thread resets.
    ws.undelivered = prompt ? { intro: resume ? ws.initialPrompt : intro, briefSeq, triggers } : null;
    ws.lockRetry = null;
    ws.initialPrompt = null;
    ws.initialBriefSeq = 0;
    ws.wakeups.clear();
    ws.queuedAt = null;
    return {
      prompt, rawBytes: utf8ByteLength(raw), renderedBytes: utf8ByteLength(prompt),
      readThrough: unread.at(-1)?.seq || 0,
      deliveredThrough: Math.max(briefSeq, triggerPosts.at(-1)?.seq || 0),
    };
  }

  _postMonitor(swarmId, post) {
    // A failed notification must not undo delivery or prevent finalization.
    try { return this.postMessage(swarmId, { ...post, agent: "monitor" }); }
    catch { return null; }
  }

  _reconcileWaveAssignments(session) {
    // Only the recovering runtime may settle lost work. CLI readers and
    // swarms owned by a live process have not lost their in-memory queues.
    if (!session.loadNormalized || session.ownerState === "self" || session.ownerState === "other" || session.corruptFiles.has("members.json")) return;
    for (const wave of Object.values(session.waves)) {
      for (const assignment of openWaveAssignments(wave)) {
        const name = assignment.workerName, member = session.members[name];
        const status = waveFailure(member) || "failed";
        if (member && status !== "killed" && this._workerBusy(session.swarmId, member)) continue;
        const errorCode = status === "killed" ? "killed" : member?.lastError?.code || "interrupted";
        this._saveWaveTerminal(session, wave, assignment, status, errorCode);
      }
    }
  }

  _saveWaveTerminal(session, wave, assignment, status, errorCode, seq = session.head) {
    const { swarmId } = session, { workerName, taskId } = assignment;
    try {
      this.board.recordWaveReceipt(swarmId, {
        waveId: wave.waveId, workerName, taskId, status, seq: Math.max(seq, assignment.seq ?? 0), errorCode,
      });
    } catch (error) {
      this._postMonitor(swarmId, {
        kind: "system", text: `@coordinator [error] Failed to save ${wave.waveId} receipt for @${workerName}: ${redactSecrets(error.message)}`,
        routing: { kind: "monitor", wakeTargets: ["coordinator"], all: false, suppressProseMentions: true },
      });
    }
  }

  _recordWaveTerminal(swarmId, name, terminal) {
    const session = this.board.sessions.get(swarmId);
    const member = session?.members[name];
    if (!member) return;
    for (const wave of Object.values(session.waves)) {
      if (!wave.workers.some((w) => waveWorkerName(w) === name)) continue;
      const post = member.last_post_seq > wave.cursor ? session.posts.findLast((p) => p.seq === member.last_post_seq) : null;
      let status, errorCode = null;
      if (terminal.outcome === "killed") {
        status = "killed";
        errorCode = "killed";
      } else if (terminal.terminalReason === "interrupted") {
        status = "failed";
        errorCode = "interrupted";
      } else if (terminal.outcome === "succeeded") {
        const signal = wavePostSignal(post);
        status = WAVE_FAILED.has(signal) ? signal : post && isCompletionNotice(post) ? "done" : "passed";
      } else if (terminal.outcome === "failed") {
        status = waveFailure(member) || "failed";
        errorCode = member.lastError?.code || terminal.errorKind;
      } else if (terminal.errorKind?.startsWith("max_turn_")) {
        status = "blocked";
        errorCode = terminal.errorKind;
      } else continue;
      for (const assignment of openWaveAssignments(wave)) {
        if (assignment.workerName === name) this._saveWaveTerminal(session, wave, assignment, status, errorCode, post?.seq);
      }
    }
  }

  async _executeTurnWithRetry(swarmId, name, ws) {
    const key = workerKey(swarmId, name);
    const maxRetries = ws.lockRetry?.remaining ?? envInt("CODEX_SWARM_MAX_RETRIES", 3, 0, 6);
    let remainingRetries = maxRetries;
    const idlePatch = { state: "waiting", retrying: false, nextRetryAt: null, queueReason: null };
    const dispatchId = `dsp-${crypto.randomBytes(6).toString("hex")}`;
    const turnStartedAt = nowIso();
    if (!ws.initialPrompt && !ws.wakeups.size) return "done";
    const current = () => this.board.sessions.get(swarmId)?.members[name];
    const controller = new AbortController();
    ws.abort = controller;
    const { signal } = controller;
    const canceled = () => {
      const m = current();
      return signal.aborted || this.closed || !m || m.killed;
    };
    const queuedAt = ws.queuedAt;
    let dispatch = null;
    let acceptedThreadId = null;
    let terminal = { outcome: "paused", terminalReason: "interrupted" };
    let firstSlotGrantedAt = null;
    let hadProgress = false;
    let firstProgressAt = null;
    let commandCount = 0;
    let startupRitualCount = 0;
    let interactiveHangSuspected = false;
    let turnUsageDelta = null;
    let totalRawPromptBytes = 0;
    let totalRenderedPromptBytes = 0;
    let requestedEffort = null;
    let sentEffort = null;
    let observedEffort = null;
    let lastGuardrailTriggered = null;
    const attemptsLog = [];
    let memberSnapshot = current();

    const recordDispatch = () => {
      const { outcome, errorKind = null, policyBlocked = false, errorMessage = null, terminalReason } = terminal;
      const sess = this.board.sessions.get(swarmId);
      const curM = sess?.members[name] || memberSnapshot;
      if (!curM) return;
      const eff = curM.effort || requestedEffort || defaultEffortForHarness(curM.harness || "codex");
      recordRuntimeTurnTelemetry(this.dataDir, {
        swarmId,
        contextId: sess?.meta?.contextId || null,
        workerName: name,
        turn: curM.turns || 1,
        threadId: curM.threadId || null,
        dispatchId,
        attempt: Math.max(1, attemptsLog.length),
        attempts: attemptsLog,
        terminalReason: terminalReason || outcome,
        harness: curM.harness || "codex",
        backend: curM.backend || backendFor(curM.harness || "codex", curM.pure),
        pure: Boolean(curM.pure),
        model: curM.resolvedModel || curM.model || null,
        modelProvider: curM.modelProvider || null,
        effort: eff,
        requestedEffort: requestedEffort || eff,
        sentEffort: sentEffort || eff,
        observedEffort: observedEffort || null,
        sandbox: curM.sandbox,
        worktree: curM.workspace?.mode === "worktree",
        autoWorktree: Boolean(curM.autoWorktree),
        allowSharedCheckout: Boolean(curM.allowSharedCheckout),
        outcome,
        errorKind,
        errorMessage,
        policyBlocked: Boolean(policyBlocked),
        retryCount: Math.max(0, attemptsLog.length - 1),
        queuedAt,
        startedAt: turnStartedAt,
        slotGrantedAt: firstSlotGrantedAt,
        firstProgressAt,
        finishedAt: nowIso(),
        promptBytes: totalRenderedPromptBytes,
        renderedPromptBytes: totalRenderedPromptBytes,
        rawPromptBytes: totalRawPromptBytes,
        cacheCreationTokens: turnUsageDelta?.cacheCreationTokens || 0,
        commandCount,
        startupRitualCount,
        interactiveHangSuspected,
        peerWakeStreak: curM.peerWakeStreak || 0,
        usage: turnUsageDelta,
        usageIsDelta: true,
        cumulativeUsage: curM.usage || null,
        usageComplete: Boolean(curM.usageComplete || turnUsageDelta),
        transcriptFile: sess ? this.board.transcriptFilePath?.(swarmId, name) : null,
        compress: false,
      });
    };

    const canResume = (m) => !m.pure && acceptedThreadId && m.threadId === acceptedThreadId;
    const retryPrompt = (m) => canResume(m) && (hadProgress || dispatch.renderedBytes > HUGE_PROMPT_REPLAY_BYTES)
      ? RESUME_RETRY_PROMPT : dispatch.prompt;
    try {
      for (let attempt = 0; ; attempt++) {
        if (canceled()) return "aborted";
        const session = this.board.sessions.get(swarmId);
        try {
          // Pop nothing until admission succeeds. The same signal covers lock
          // contention, driver startup, the turn, and every retry sleep.
          await this._acquireWorkerSlot(session, current(), signal);
        } catch (err) {
          if (canceled()) return "aborted";
          if (!isLockTimeout(err)) throw err;
          if (dispatch) {
            // The retry entered admission with an already consumed queue.
            // Preserve newer wakes and the remaining retry limit across backoff.
            const held = ws.undelivered;
            if (held) {
              for (const seq of held.triggers) ws.wakeups.add(seq);
              ws.initialBriefSeq = held.briefSeq;
              ws.undelivered = null;
            }
            ws.lockRetry = {
              remaining: remainingRetries, original: dispatch.prompt,
              resumeThreadId: !held && retryPrompt(current()) === RESUME_RETRY_PROMPT ? acceptedThreadId : null,
            };
            ws.initialPrompt = [held ? held.intro : dispatch.prompt, ws.initialPrompt].filter(Boolean).join("\n\n") || null;
            ws.queuedAt ||= nowIso();
          }
          terminal = { outcome: "paused", errorKind: "lock_timeout", terminalReason: "lock_timeout" };
          return "lock_backoff";
        }

        const attemptStartedAt = nowIso();
        firstSlotGrantedAt ||= attemptStartedAt;
        let durationTimer = null, durationWarnTimer = null;
        let out, prompt;
        let accepted = false, accepting = true;
        try {
          if (canceled()) return "aborted";
          const m = current();
          const h = m.harness || "codex";
          const provider = m.modelProvider || null;
          const client = h === "codex" && !m.pure ? this._appServerFor(provider) : null;
          memberSnapshot = m;
          if (!dispatch) {
            dispatch = this._takeWorkerPrompt(session, m, ws);
            if (!dispatch.prompt) return "done";
            if (m.worktreeIntegratedAt || m.worktreeIntegratedFingerprint) {
              this.board.updateMember(swarmId, name, { worktreeIntegratedAt: null, worktreeIntegratedFingerprint: null, worktreeIntegratedStrategy: null }, { immediate: false });
            }
            for (const wk of this._hungWarned) if (wk.startsWith(`${key}:`)) this._hungWarned.delete(wk);
          }
          prompt = attempt === 0 ? dispatch.prompt : retryPrompt(m);
          const stepBytes = utf8ByteLength(prompt);
          totalRenderedPromptBytes += stepBytes;
          totalRawPromptBytes += attempt === 0 ? dispatch.rawBytes : stepBytes;

          const maxDurMs = Number(m.maxTurnDurationMs ?? session.meta.maxTurnDurationMs ?? 0);
          if (Number.isFinite(maxDurMs) && maxDurMs >= 1_000) {
            durationWarnTimer = setTimeout(() => {
              const cur = this.board.sessions.get(swarmId)?.members[name];
              if (!cur || cur.killed || this.closed) return;
              const msg = `Turn duration guardrail warning: >=80% of ${(maxDurMs / 1000).toFixed(1)}s budget elapsed.`;
              this.board.appendTranscript(swarmId, name, { type: "guardrail_warn", kind: "max_turn_duration_ms", maxTurnDurationMs: maxDurMs, message: msg });
              this.board.updateMember(swarmId, name, { lastActivity: msg.slice(0, 110) }, { immediate: false });
            }, Math.max(200, Math.floor(maxDurMs * 0.8)));
            durationWarnTimer.unref?.();
            durationTimer = setTimeout(() => {
              const a = ws.active;
              if (a) a.guardrailTriggered = "max_turn_duration_ms";
              lastGuardrailTriggered = "max_turn_duration_ms";
              const cur = this.board.sessions.get(swarmId)?.members[name];
              if (!cur || cur.killed || this.closed) return;
              const msg = `Turn duration guardrail reached (${(maxDurMs / 1000).toFixed(1)}s); interrupting turn.`;
              this.board.appendTranscript(swarmId, name, { type: "guardrail_stop", kind: "max_turn_duration_ms", maxTurnDurationMs: maxDurMs, message: msg });
              void this._interruptActive(swarmId, cur).catch(() => {});
            }, maxDurMs);
            durationTimer.unref?.();
          }

          const onAccepted = () => {
            if (accepted || !accepting || canceled()) return;
            accepted = true;
            ws.undelivered = null;
            const cur = current();
            const patch = {};
            if (dispatch.readThrough > (cur.read_seq || 0)) patch.read_seq = dispatch.readThrough;
            if (dispatch.deliveredThrough > (cur.deliveredSeq || 0)) patch.deliveredSeq = dispatch.deliveredThrough;
            if (Object.keys(patch).length) this.board.updateMember(swarmId, name, patch, { immediate: false });
          };

          requestedEffort = m.effort || defaultEffortForHarness(h);
          const opts = { onAccepted, maxTurnTokens: m.maxTurnTokens ?? session.meta.maxTurnTokens ?? null };
          const refresh = client && this._idleAuthRefresh(swarmId, m, client);
          if (refresh) {
            ws.refreshingAuth = true;
            try { await refresh; }
            finally {
              ws.refreshingAuth = false;
              if (this._authRefreshes.get(client) === refresh) this._authRefreshes.delete(client);
            }
            signal.throwIfAborted();
          }
          // Reserve the client synchronously as we leave the idle gate, before
          // ensureEnv or any thread RPC can yield to another dispatch.
          ws.starting = { provider, client };
          if (h !== "codex") out = await this._runExternalHarnessTurn(session, m, ws, prompt, opts);
          else if (m.pure) out = await this._runPureTurn(session, m, ws, prompt, opts);
          else out = await this._runSingleTurn(session, m, ws, prompt, opts);
        } catch (err) {
          out = { status: "failed", error: err };
        } finally {
          accepting = false;
          clearTimeout(durationWarnTimer);
          clearTimeout(durationTimer);
          // A driver can report usage and then reject, or be interrupted
          // before it returns a result. Capture the active delta exactly once.
          const active = ws.active;
          if (accepted) acceptedThreadId = active?.threadId || null;
          sentEffort = out?.sentEffort || sentEffort;
          observedEffort = out?.observedEffort || observedEffort;
          lastGuardrailTriggered ||= out?.guardrailTriggered || active?.guardrailTriggered || null;
          firstProgressAt ||= out?.firstProgressAt || active?.firstProgressAt || null;
          commandCount += out?.commandCount ?? active?.commandCount ?? 0;
          startupRitualCount += out?.startupRitualCount ?? active?.startupRitualCount ?? 0;
          interactiveHangSuspected ||= Boolean(out?.interactiveHangSuspected || active?.interactiveHangSuspected);
          hadProgress ||= Boolean(out?.progressItems || active?.progressItems);
          turnUsageDelta = addUsage(turnUsageDelta, out?.usageDelta ?? activeUsageDelta(active));
          if (ws.stopping) {
            try { await ws.stopping; } catch (error) { ws.teardownError = error; }
          }
          if (out?.error?.code === "WORKER_TEARDOWN_FAILED") {
            ws.teardownError = Object.assign(new Error(out.error.message), { code: out.error.code });
          }
          if (!ws.teardownError) ws.stopPure = null;
          ws.active = null;
          ws.starting = null;
          if (!this.closed && !ws.killing && !ws.teardownError) this.slots.release(key);
        }

        if (ws.teardownError) {
          const message = redactSecrets(ws.teardownError.message);
          terminal = { outcome: "failed", terminalReason: "teardown_failed", errorKind: "teardown_failed", errorMessage: message };
          if (current() && !current().killed) this.board.updateMember(swarmId, name, {
            ...idlePatch, lastError: { code: "WORKER_TEARDOWN_FAILED", message, retryable: false, at: nowIso() },
            lastActivity: "Worker cleanup failed. Writer lease retained. Retry kill.",
          });
          return "aborted";
        }

        // In particular, an interrupt followed by a rejected thread/start
        // must not be classified as a transient startup failure and retried.
        if (canceled()) out = { status: "interrupted", error: null };
        const cls = out.status === "completed" || out.status === "interrupted" ? null : classifyTurnError(out.error);
        attemptsLog.push({
          attempt: attempt + 1,
          strategy: attempt === 0 ? "initial" : (prompt === RESUME_RETRY_PROMPT ? "resume_retry" : "replay"),
          errorKind: out.status === "completed" ? null : (out.status === "interrupted" ? (lastGuardrailTriggered || "interrupted") : (cls?.kind || cls?.code || "failed")),
          startedAt: attemptStartedAt, finishedAt: nowIso(),
        });
        const fresh = current();
        if (!fresh || fresh.killed || this.closed) return "aborted";
        if (fresh.workspace?.mode === "worktree") this._invalidateWorktreeOverview(swarmId);
        if (out.status === "completed") {
          this.board.updateMember(swarmId, name, {
            ...idlePatch, retryCount: 0, lastError: null, policyBlocked: false,
            parked_on: { mode: "mentions", since: fresh.read_seq || 0 },
          });
          terminal = { outcome: "succeeded", terminalReason: "completed" };
          if (!out.postedDuringTurn && out.finalAnswer?.trim()) {
            const autoEnv = extractLeadingAutoRouting(out.finalAnswer, fresh.addedBy || "coordinator");
            try { this.postMessage(swarmId, { agent: name, ...autoEnv, autoPosted: true }); } catch {}
          }
          return "done";
        }
        if (out.status === "interrupted") {
          terminal = { outcome: "paused", errorKind: lastGuardrailTriggered, terminalReason: lastGuardrailTriggered || "interrupted" };
          if (lastGuardrailTriggered) this.board.updateMember(swarmId, name, {
            ...idlePatch, lastActivity: `Stopped by ${lastGuardrailTriggered} guardrail.`,
          });
          return "aborted";
        }

        // A thread id alone says nothing about whether this prompt reached it.
        // Allow at most one expensive replay if we cannot resume the same turn.
        const expensive = (fresh.pure && dispatch.renderedBytes > PURE_LARGE_PROMPT_BYTES)
          || (!canResume(fresh) && (dispatch.renderedBytes > HUGE_PROMPT_REPLAY_BYTES || turnUsageDelta?.inputTokens >= RETRY_SUBSTANTIAL_TOKENS));
        const effectiveMaxRetries = expensive ? Math.min(maxRetries, 1) : maxRetries;
        if (cls.retryable && attempt < effectiveMaxRetries) {
          remainingRetries = effectiveMaxRetries - attempt - 1;
          const delayMs = retryDelayMs(attempt + 1);
          this.board.updateMember(swarmId, name, {
            state: "waiting", retrying: true, retryCount: attempt + 1, nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
            lastActivity: `Retrying (${attempt + 1}/${effectiveMaxRetries}, ${cls.kind}): ${cls.message.slice(0, 100)}`,
          });
          this.board.appendTranscript(swarmId, name, { type: "retry", code: cls.code, attempt: attempt + 1, maxRetries: effectiveMaxRetries, message: `${cls.message} (${delayMs}ms)` });
          await abortableSleep(delayMs, signal);
          continue;
        }
        terminal = {
          outcome: "failed", policyBlocked: cls.kind === "policy_blocked", errorKind: cls.kind || cls.code,
          terminalReason: cls.kind || cls.code || "failed", errorMessage: cls.message,
        };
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
            const wakeTargets = fresh.addedBy && fresh.addedBy !== "coordinator" ? ["coordinator", fresh.addedBy] : ["coordinator"];
            const targetMention = wakeTargets.map((t) => `@${t}`).join(" ");
            this._postMonitor(swarmId, {
              channel: defaultCh(session, fresh), kind: "system",
              text: `${targetMention} [policy] worker "${name}" was blocked by ${cls.code || "cyberPolicy"}: ${cls.message.slice(0, 220)}. Auto-reping and peer wakeups are paused; recover with codex_worker_control{action:"reset_thread", name:"${name}"} (optionally changing model/modelProvider) before re-assigning.`,
              routing: { kind: "monitor", wakeTargets, all: false, suppressProseMentions: true },
            });
          }
          return "done";
        }
        this.board.updateMember(swarmId, name, { ...idlePatch, lastError: errRecord, lastActivity: `Failed (${cls.kind}): ${cls.message.slice(0, 120)}` });
        this.board.appendTranscript(swarmId, name, { type: "error", code: cls.code, kind: cls.kind, message: cls.message });
        const errRecipient = fresh.addedBy || "coordinator";
        this._postMonitor(swarmId, {
          channel: defaultCh(session, fresh), kind: "system",
          text: `@${errRecipient} [error] worker "${name}" turn failed (${cls.code}/${cls.kind}): ${cls.message.slice(0, 220)}.${fresh.pure ? "" : ` Switch model with codex_worker_control{action:"model"}, reset with action:"reset_thread", or re-ping to retry.`}`,
          routing: { kind: "monitor", wakeTargets: [errRecipient], all: false, suppressProseMentions: true },
        });
        return "done";
      }
    } catch (err) {
      if (canceled()) return "aborted";
      const failure = classifyTurnError(err);
      terminal = { outcome: "failed", terminalReason: "dispatch_error", errorKind: failure.kind, errorMessage: failure.message };
      try {
        this.board.updateMember(swarmId, name, {
          ...idlePatch, lastError: { ...failure, at: nowIso() }, lastActivity: `Dispatch failed: ${failure.message.slice(0, 120)}`,
        });
      } catch {}
      return firstSlotGrantedAt ? "done" : "lock_backoff";
    } finally {
      ws.abort = null;
      const m = current();
      if (m?.killed || memberSnapshot?.killed) terminal = { outcome: "killed", terminalReason: "killed" };
      else if (this.closed || !m) terminal = { outcome: "paused", terminalReason: this.closed ? "runtime_closed" : "session_deleted" };
      if (m && !m.killed && (m.retrying || m.state === "working" || m.queueReason || m.nextRetryAt)) {
        try { this.board.updateMember(swarmId, name, idlePatch); } catch {}
      }
      // Kill is tentative until teardown succeeds and the lease is released.
      if (terminal.outcome !== "killed") this._recordWaveTerminal(swarmId, name, terminal);
      if (firstSlotGrantedAt) recordDispatch();
    }
  }

  async _runExternalHarnessTurn(session, member, ws, text, opts = {}) {
    const swarmId = session.swarmId;
    const name = member.name;
    const harness = member.harness || "codex";
    const driver = this.drivers[harness];
    assert(driver, `Unsupported harness "${harness}".`);
    const isCanceled = () => Boolean(this.closed || ws.abort?.signal?.aborted || !this.board.sessions.get(swarmId)?.members[name] || this.board.sessions.get(swarmId)?.members[name]?.killed);
    if (isCanceled()) return { status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" };

    const key = workerKey(swarmId, name);
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const hLabel = HARNESS_META[harness]?.label || harness;

    let bridgeSocketPath = null;
    let bridgeToken = null;
    if (!member.pure) {
      bridgeSocketPath = await this.bridge.ensureStarted();
      if (isCanceled()) return { status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" };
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

    const reqEffort = member.effort || defaultEffortForHarness(harness);
    const normSentEffort = normalizeEffortForHarness(harness, reqEffort);
    const startedAt = nowIso();
    const active = {
      kind: "external",
      swarmId, name, harness, threadId: member.threadId || null, turnId: `${harness}-${Date.now()}`,
      scrub: isStreamingCli(harness) ? providerRedactor(process.env, bridgeToken) : null,
      maxTurnTokens: opts.maxTurnTokens ?? null, tokenWarned: false, guardrailTriggered: null,
      postedDuringTurn: false, progressItems: 0, commandCount: 0, startupRitualCount: 0,
      interactiveHangSuspected: false, activeCommands: new Map(), startedAt, lastProgressAt: startedAt,
      firstProgressAt: null, turnUsage: null, lastTurnUsage: null,
      deltas: new Map(), lastItemId: null, finalAnswer: "", lastAgentText: "",
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    const bindSession = (threadId, model) => {
      if (!member.pure) {
        if (active.threadId && active.threadId !== threadId) this.threadIndex.delete(active.threadId);
        this.threadIndex.set(threadId, { swarmId, name });
      }
      active.threadId = threadId;
      this.board.updateMember(swarmId, name, { threadId, ...(model ? { resolvedModel: model } : {}) });
    };
    let sessionConfirmed = !isStreamingCli(harness);
    let pendingSession = null;
    const accept = () => {
      if (ws.active !== active || isCanceled()) return;
      if (!sessionConfirmed) {
        sessionConfirmed = true;
        if (pendingSession) bindSession(pendingSession.threadId, pendingSession.model);
        pendingSession = null;
      }
      opts.onAccepted?.();
    };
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
      fileAccess: member.fileAccess ?? fileAccessOf(member.sandbox),
      allowInternet: member.allowInternet ?? null,
      extraDirs: member.extraDirs || [],
      model: member.model || null,
      modelProvider: member.modelProvider || null,
      effort: reqEffort,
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
      onAccepted: accept,
      onEvent: (ev) => {
        if (ws.active !== active) return;
        // Pi/OMP can announce the session during get_state, before sending the
        // prompt. Only a turn acknowledgement or actual output proves delivery.
        if (ev.type === "turnStarted" || ev.type === "turnAccepted" || ev.type === "item"
          || (ev.type === "delta" && ev.delta) || (ev.type === "usage" && (!isStreamingCli(harness) || !ev.terminal) && !usageIsZero(normUsage(ev.usage)))) {
          accept();
        }
        if (ev.type === "threadStarted" && ev.threadId) {
          if (sessionConfirmed) bindSession(ev.threadId, ev.model);
          else pendingSession = ev;
        } else if (ev.type === "resolvedModel" && ev.model && sessionConfirmed) {
          this.board.updateMember(swarmId, name, { resolvedModel: ev.model });
        } else if (ev.type === "delta" && typeof ev.delta === "string") {
          const now = nowIso();
          if (!active.firstProgressAt) active.firstProgressAt = now;
          this._appendDelta(active, ev.itemId || "_default", ev.delta, now);
        } else if (ev.type === "usage" && ev.usage) {
          this._applyTurnUsage(active, ev.usage, ev);
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });

    if (res.accepted === true || res.status === "completed") accept();
    if (sessionConfirmed && res.threadId && res.threadId !== active.threadId) {
      bindSession(res.threadId, res.resolvedModel);
    } else if (sessionConfirmed && res.resolvedModel && res.resolvedModel !== member.resolvedModel) {
      this.board.updateMember(swarmId, name, { resolvedModel: res.resolvedModel });
    }
    if (res.usage) this._applyTurnUsage(active, res.usage, { terminal: true });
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
      sentEffort: res.sentEffort ?? normSentEffort ?? null,
      observedEffort: res.observedEffort ?? null,
      guardrailTriggered: active.guardrailTriggered || null,
      finalAnswer: finalTurnAnswer(active, res.finalAnswer),
    };
  }

  async _runPureTurn(session, member, ws, text, opts = {}) {
    const swarmId = session.swarmId, name = member.name, cwd = member.workspace?.actualCwd || session.meta.cwd;
    if (this.closed || ws.abort?.signal?.aborted || member.killed) {
      return { status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" };
    }
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const fullPrompt = `${instructions}\n\n${text}`;
    const checkoutId = getGitCheckoutIdentity(cwd);
    const provider = member.modelProvider || null;
    requireProviderReady(provider);
    const providerEnv = provider ? resolveProviderEnv(provider).env : null;
    const reqEffort = member.effort || DEFAULT_EFFORT;
    const resolvedEffort = resolveCodexEffort(reqEffort, member.model || null, {
      codexHome: this.appServer.codexHome || null,
      modelProvider: provider,
    });
    const effort = provider ? clampProviderEffort(resolvedEffort, provider) : resolvedEffort;
    const startedAt = nowIso();
    const active = {
      kind: "pure",
      swarmId, name, threadId: null, turnId: null,
      maxTurnTokens: opts.maxTurnTokens ?? null, tokenWarned: false, guardrailTriggered: null,
      postedDuringTurn: false, progressItems: 0,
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
      allowInternet: member.allowInternet,
      extraDirs: member.extraDirs,
      model: member.model || null,
      modelProvider: provider,
      providerEnv,
      effort,
      prompt: fullPrompt,
      skipGitRepoCheck: !checkoutId.isGit,
      signal: ws.abort?.signal,
      onSpawn: (stop) => { ws.stopPure = stop; },
      onEvent: (ev) => {
        if (ev.type === "turnStarted" || ev.type === "item" || ev.type === "usage") opts.onAccepted?.();
        if (ev.type === "threadStarted" && ev.threadId) {
          this.board.updateMember(swarmId, name, { threadId: ev.threadId });
        } else if (ev.type === "usage" && ev.usage) {
          this._applyTurnUsage(active, ev.usage, ev);
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });
    if (res.status === "completed") opts.onAccepted?.();
    if (res.usage) this._applyTurnUsage(active, res.usage, { terminal: true });
    const usageDelta = active.turnUsage || normUsage(res.usage);
    return {
      ...res,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: usageDelta,
      usageDelta,
      sentEffort: res.sentEffort ?? effort ?? null,
      observedEffort: res.observedEffort ?? null,
      guardrailTriggered: active.guardrailTriggered || null,
    };
  }

  async _runSingleTurn(session, member, ws, text, opts = {}) {
    const swarmId = session.swarmId, name = member.name, cwd = member.workspace?.actualCwd || session.meta.cwd;
    const isCanceled = () => {
      const curM = this.board.sessions.get(swarmId)?.members[name];
      return Boolean(this.closed || ws.abort?.signal?.aborted || !curM || curM.killed);
    };
    const abortEarly = () => ({ status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" });
    if (isCanceled()) return abortEarly();

    const provider = ws.starting ? ws.starting.provider : member.modelProvider || null;
    const client = ws.starting?.client || this._appServerFor(provider);
    const originalThread = member.threadId || null;
    const fork = !originalThread && member.forkParent ? {
      name: member.forkParent, threadId: member.forkParentThreadId, provider: member.forkParentProvider,
    } : null;
    const assertTarget = (expectedThread, result = null) => {
      const cur = this.board.sessions.get(swarmId)?.members[name];
      assert(cur && (cur.modelProvider || null) === provider && (cur.threadId || null) === expectedThread
        && this._appServerFor(provider) === client && client.acceptsProvider?.(provider) !== false,
        `Worker @${name} changed thread or provider client during startup. Reset the thread before retrying.`);
      if (result) assertThreadProvider(provider, result);
      if (fork) {
        const parent = session.members[fork.name];
        assert(cur.forkParent === fork.name && fork.threadId && parent && !parent.killed && !parent.pure
          && (parent.harness || "codex") === "codex" && parent.threadId === fork.threadId
          && fork.provider === provider && (parent.modelProvider || null) === provider
          && (parent.threadModelProvider === undefined || parent.threadModelProvider === provider),
          `Fork source @${fork.name} changed thread or provider. Use resetThread=true or action="reset_thread" for @${name}.`);
      }
    };
    requireProviderReady(provider);
    const provOpts = provider ? buildCodexProviderOptions(provider) : null;
    const config = codexAccessConfig(member, provOpts?.config);
    if (typeof client.ensureEnv === "function") {
      await client.ensureEnv(provOpts?.childEnv || {}, { modelProvider: provider, canRestart: !this._hasOtherActiveCodexTurn(swarmId, name, client) });
      if (isCanceled()) return abortEarly();
    }
    assertTarget(originalThread);
    let threadId = originalThread;
    if (threadId && member.threadModelProvider !== undefined && (member.threadModelProvider || null) !== (provider || null)) {
      throw new Error(`Worker @${name} thread belongs to provider ${member.threadModelProvider || "openai"}, cannot reuse with provider ${provider || "openai"}. Use action="reset_thread" first.`);
    }
    const genBeforeOpen = client.procGeneration ?? null;
    let procGeneration = genBeforeOpen;
    if (!threadId) {
      const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
      const opened = fork
        ? await client.forkThread({
            threadId: fork.threadId, cwd, sandbox: member.sandbox,
            model: member.model, modelProvider: provOpts?.modelProvider || null, config,
            developerInstructions: instructions,
          })
        : await client.startThread({
            cwd, sandbox: member.sandbox, model: member.model,
            modelProvider: provOpts?.modelProvider || null, config,
            developerInstructions: instructions, dynamicTools: WORKER_DYNAMIC_TOOLS,
          });
      assertTarget(null, opened);
      assert(opened.threadId && opened.threadId !== fork?.threadId, "Codex did not return a new worker thread.");
      threadId = opened.threadId;
      procGeneration = opened.procGeneration ?? client.procGeneration ?? null;
      if (client.procGeneration != null && procGeneration != null && client.procGeneration !== procGeneration) {
        throw new Error("codex app-server restarted during thread startup; retrying.");
      }
      this.threadIndex.set(threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, {
        threadId, threadModelProvider: provider || null, resolvedModel: opened.model || member.model || null,
      });
      if (isCanceled()) return abortEarly();
    } else if (!client.loadedThreads.has(threadId) || ws.modelReset) {
      const swapModel = ws.modelReset
        ? (member.model || (provider ? (PROVIDER_DEFAULT_MODEL[provider] || null) : (this._localModels().defaultModel || null)))
        : member.model;
      const resumed = await client.resumeThread({
        threadId, cwd, sandbox: member.sandbox, model: swapModel,
        modelProvider: provOpts?.modelProvider || null, config,
        forceModelSwap: ws.modelReset,
      });
      assertTarget(threadId, resumed);
      assert(!resumed.threadId || resumed.threadId === threadId, "Codex resumed a different worker thread.");
      procGeneration = resumed.procGeneration ?? client.procGeneration ?? null;
      if (client.procGeneration != null && procGeneration != null && client.procGeneration !== procGeneration) {
        throw new Error("codex app-server restarted during thread resume; retrying.");
      }
      ws.modelReset = false;
      if (resumed.model) this.board.updateMember(swarmId, name, { resolvedModel: resumed.model });
      if (isCanceled()) return abortEarly();
    } else {
      procGeneration = client.procGeneration ?? procGeneration;
    }

    const cur = this.board.sessions.get(swarmId)?.members[name];
    if (isCanceled()) return abortEarly();

    const baselineBefore = cur.usageTurnBaseline?.threadId === threadId && cur.usageTurnBaseline?.total
      ? normUsage(cur.usageTurnBaseline.total)
      : (!cur.usageTurnBaseline && cur.threadId === threadId && cur.usageReported ? normUsage(cur.usage) : null);
    let resolveDone, resolveStart;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const startSettled = new Promise((r) => { resolveStart = r; });
    const startedAt = nowIso();
    const active = {
      kind: "appserver", modelProvider: provider, client, startSettled, done: donePromise,
      scrub: provider === "gemini" || provider === "xai" ? providerRedactor(process.env) : null,
      procGeneration: procGeneration ?? client.procGeneration ?? null,
      swarmId, name, threadId, turnId: null, earlyCompletions: new Map(),
      baselineBefore, maxTurnTokens: opts.maxTurnTokens ?? null, tokenWarned: false, guardrailTriggered: null,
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

    // Resolve effort once per provider and clamp custom providers LAST.
    const reqEffort = cur.effort || DEFAULT_EFFORT;
    const resolvedEffort = resolveCodexEffort(reqEffort, cur.model || null, {
      codexHome: client.codexHome || null,
      modelProvider: provider,
    });
    const effort = provider ? clampProviderEffort(resolvedEffort, provider) : resolvedEffort;

    let started = {};
    try {
      assertTarget(threadId);
      started = await client.startTurn({
        threadId, text, model: cur.model || null, modelProvider: provider, effort,
        sandboxPolicy: toSandboxPolicy(cur.sandbox, cwd, cur),
      });
    } catch (err) {
      if (!isCanceled()) throw err;
      // An RPC timeout does not prove that the server rejected turn/start.
      // The pending stop verifies client teardown when no turn ID was bound.
    } finally {
      active.turnId = started?.turnId || null;
      resolveStart();
    }
    const early = active.earlyCompletions.get(active.turnId);
    active.earlyCompletions.clear();
    const genChangedAfterStart = client.procGeneration != null && active.procGeneration != null && client.procGeneration !== active.procGeneration;
    if (early) active.finish(early);
    if (genChangedAfterStart && !isCanceled()) {
      active.finish({ status: "failed", error: { message: "codex app-server restarted during turn/start", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } });
    } else if (!isCanceled() && (!active.finished || early)) {
      assert(active.turnId, "turn/start returned no turn id.");
      opts.onAccepted?.();
    }

    const completed = await donePromise;
    const usageDelta = activeUsageDelta(active);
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
      sentEffort: started.sentEffort ?? effort ?? null,
      observedEffort: completed.observedEffort ?? started.observedEffort ?? null,
      guardrailTriggered: active.guardrailTriggered || null,
      finalAnswer: finalTurnAnswer(active),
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
      if (active.scrub) item = { ...item, text: active.scrub(item.text) };
      active.lastAgentText = item.text;
      if (item.phase === "final_answer") active.finalAnswer = item.text;
      const deltaKey = item.id || "_default";
      active.deltas.delete(deltaKey);
      active.deltaStreams?.delete(deltaKey);
      if (active.lastItemId === deltaKey) active.lastItemId = null;
      log({ type: "agentMessage", text: item.text, phase: item.phase || null });
      nextActivity = item.text.trim().split(/\r?\n/)[0].slice(0, 110);
    } else if (item.type === "commandExecution") {
      const cmd = String(item.command || "");
      const cmdIdHint = item.id ?? item.itemId ?? item.callId ?? item.tool_use_id ?? item.toolCallId ?? null;
      if (phase === "started") {
        active.commandCount++;
        const cmdId = cmdIdHint || `cmd-${active.commandCount}`;
        const interactive = INTERACTIVE_CMD_RE.test(cmd);
        if (active.commandCount <= 5 && STARTUP_RITUAL_RE.test(cmd)) active.startupRitualCount++;
        if (interactive) active.interactiveHangSuspected = true;
        active.activeCommands?.set(cmdId, { command: cmd, startedAt: Date.now(), interactive });
      } else if (phase === "completed") {
        if (cmdIdHint && active.activeCommands?.has(cmdIdHint)) active.activeCommands.delete(cmdIdHint);
        else if (!cmdIdHint && active.activeCommands?.size) active.activeCommands.delete(active.activeCommands.keys().next().value);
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

  _readBoardForWorker(swarmId, workerName, args = {}) {
    for (const key of ["maxTotalBytes", "maxPostChars", "maxBytes", "offsetBytes"]) {
      if (args[key] == null) continue;
      const min = key === "offsetBytes" ? 0 : 1;
      assert(Number.isSafeInteger(args[key]) && args[key] >= min, `${key} must be an integer >= ${min}.`);
    }
    const jsonBytes = (obj) => utf8ByteLength(JSON.stringify(obj));
    if (args.status) {
      const st = this.board.getStatusTable(swarmId);
      const status = !args.compact ? st : {
        swarmId: st.swarmId, head: st.head,
        ...(st.doneAt ? { doneAt: st.doneAt } : {}),
        members: st.members.map((m) => ({
          name: m.name, state: m.retrying ? "retrying" : m.state, read: m.read_seq || 0, post: m.last_post_seq || 0,
        })),
      };
      if (args.maxTotalBytes != null && jsonBytes(status) > args.maxTotalBytes) {
        throw new RangeError("maxTotalBytes is too small for the status table. Use compact or increase maxTotalBytes.");
      }
      return status;
    }

    const hasSeqs = Array.isArray(args.seqs);
    const windowed = args.maxBytes != null || args.offsetBytes > 0;
    const summary = Boolean(args.summary && !windowed);
    const full = Boolean(args.full);
    const totalCap = args.maxTotalBytes ?? (summary || (args.compact && !full) ? WORKER_COMPACT_MAX_TOTAL_BYTES : null);
    const maxPostChars = summary ? (args.maxPostChars ?? 120)
      : full ? null : (args.maxPostChars ?? (args.compact ? WORKER_COMPACT_MAX_POST_CHARS : null));
    const raw = this.readBoard(swarmId, {
      viewer: workerName, since: args.since, beforeSeq: args.beforeSeq, seqs: args.seqs,
      limit: args.limit, channel: args.channel, updateCursor: false,
    });

    // Measure the exact item projection returned below, including continuation
    // fields. Byte windows and summaries use the same selector as normal reads.
    const project = (p) => {
      if (summary) return { seq: p.seq, ch: p.channel, from: p.agent, summary: p.text };
      if (!args.compact) return p;
      return {
        seq: p.seq, ch: p.channel, from: p.agent, text: p.text,
        ...(windowed || p.truncated ? { truncated: p.truncated, totalBytes: p.totalBytes, nextOffsetBytes: p.nextOffsetBytes } : {}),
        ...(windowed ? { offsetBytes: p.offsetBytes, returnedBytes: p.returnedBytes } : {}),
      };
    };
    let page = raw;
    if (summary || windowed || args.compact || full || maxPostChars != null || totalCap != null) {
      const direction = !hasSeqs && args.since != null ? "forward" : "backward";
      // The shared selector budgets the messages array. Reserve the envelope
      // as well, then account for any cursor fields added by a cut.
      const base = { swarmId: raw.swarmId, head: raw.head, messages: [], hasMore: false };
      let arrayCap = totalCap == null ? null : totalCap - (jsonBytes(base) - 2);
      for (;;) {
        if (arrayCap != null && arrayCap < 2) throw new RangeError("maxTotalBytes is too small for a board page.");
        const selected = selectByteBudgetedPosts(raw.messages, {
          direction, summary, full, maxPostChars, maxTotalBytes: arrayCap,
          offsetBytes: args.offsetBytes ?? 0, maxBytes: args.maxBytes ?? null, serializeItem: project,
        });
        const beforeSeq = selected.beforeSeq ?? raw.beforeSeq;
        page = {
          ...base,
          messages: selected.posts.map(project),
          hasMore: Boolean(raw.hasMore || selected.droppedSeqs.length || (windowed && selected.truncatedCount)),
          ...(!summary && !windowed && selected.truncatedCount ? { truncatedCount: selected.truncatedCount } : {}),
          ...(direction === "forward" && selected.nextSince != null ? { nextSince: selected.nextSince } : {}),
          ...(beforeSeq != null ? { beforeSeq } : {}),
        };
        if (totalCap == null) break;
        const over = jsonBytes(page) - totalCap;
        if (over <= 0) break;
        arrayCap -= over;
      }
    }

    // An explicit lookup, channel history or newest-first cut is not evidence
    // that earlier unseen posts were read. Commit only after selection succeeds.
    if (!hasSeqs && args.beforeSeq == null && page.beforeSeq == null && (!args.channel || args.channel === "*")) {
      const reader = this.board.sessions.get(raw.swarmId)?.members[workerName];
      const through = page.messages.at(-1)?.seq;
      if (reader && through > (reader.read_seq || 0)) {
        this.board.updateMember(raw.swarmId, workerName, { read_seq: through }, { immediate: false });
      }
    }
    return page;
  }

  _getStatusForWorker(swarmId, { compact = false, verbose = false } = {}) {
    if (!compact || verbose) return this.getStatus(swarmId);
    const session = this.board.resolveSwarm(swarmId);
    const table = this.board.getStatusTable(session.swarmId);
    return {
      swarmId: session.swarmId,
      head: table.head,
      ...(session.meta.doneAt ? { doneAt: session.meta.doneAt } : {}),
      members: table.members.map((m) => ({
        name: m.name,
        state: m.retrying ? "retrying" : (this.isWorkerQueued(session.swarmId, m.name) ? `${m.state}:queued` : m.state),
        read: m.read_seq || 0,
        post: m.last_post_seq || 0,
      })),
    };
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
      if (tool === "read_board") return ok(this._readBoardForWorker(swarmId, name, args));
      if (tool === "swarm") {
        const handlers = {
          status: () => this._getStatusForWorker(swarmId, { compact: Boolean(args.compact), verbose: Boolean(args.verbose) }),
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
    const fingerprints = report.integratedFingerprints && typeof report.integratedFingerprints === "object" ? report.integratedFingerprints : null;
    const ts = nowIso();
    for (const m of members) {
      if (!integratedNames.has(m.name) || !session.members[m.name] || session.members[m.name].killed) continue;
      const fp = fingerprints ? fingerprints[m.name] : null;
      if (fingerprints && !fp?.fingerprint) {
        // Newer worktree edits exist beyond the integrated snapshot; never bypass kill retention.
        if (session.members[m.name].worktreeIntegratedAt || session.members[m.name].worktreeIntegratedFingerprint) {
          this.board.updateMember(session.swarmId, m.name, { worktreeIntegratedAt: null, worktreeIntegratedFingerprint: null, worktreeIntegratedStrategy: null });
        }
        continue;
      }
      this.board.updateMember(session.swarmId, m.name, {
        worktreeIntegratedAt: ts,
        worktreeIntegratedFingerprint: fp?.fingerprint || null,
        worktreeIntegratedStrategy: fp?.strategy || report.strategy || "patch",
      });
    }
    this._invalidateWorktreeOverview(session.swarmId);
  }
  runMergeCheck(swarmId, { workers, contextId = null } = {}) { return mergeCheck(this._worktreeMembers(this.board.resolveSwarm(swarmId, { contextId }), workers)); }
  async runMergeCheckAsync(swarmId, { workers, contextId = null } = {}) {
    return mergeCheckAsync(this._worktreeMembers(this.board.resolveSwarm(swarmId, { contextId }), workers));
  }
  _workerBusy(swarmId, member) {
    const ws = this.workers.get(workerKey(swarmId, member.name));
    return member.state === "working" || member.retrying || ws?.active || ws?.refreshingAuth || ws?.starting || ws?.stopping || ws?.killing
      || ws?.teardownError || this.isWorkerQueued(swarmId, member.name);
  }

  _busyAuthor(swarmId, member) {
    return this._workerBusy(swarmId, member)
      || (member.workspace?.worktreeRoot && this.slots.findActiveWriterConflict(resolveCanonicalPath(member.workspace.worktreeRoot)));
  }

  preflightIntegrate(swarmId, { workers, strategy = "patch", includeUntracked = true, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const members = this._worktreeMembers(session, workers);
    const authors = members.map((m) => this._busyAuthor(session.swarmId, m) ? { ...m, active: true } : m);
    const preview = createMergePreflight(session.meta.cwd, authors, { strategy, includeUntracked });
    if (preview.ok && preview.previewId) {
      this._mergePreviews.delete(preview.previewId);
      this._mergePreviews.set(preview.previewId, { swarmId: session.swarmId, names: members.map((m) => m.name), preview });
      if (this._mergePreviews.size > MAX_MERGE_PREVIEWS) this._mergePreviews.delete(this._mergePreviews.keys().next().value);
    }
    // Keep full fingerprints private and out of the coordinator's context.
    const { workerFingerprints, fingerprint, ...summary } = preview;
    return summary;
  }

  _verifiedIntegration(session, { previewId, workers, strategy, includeUntracked }) {
    const cached = this._mergePreviews.get(previewId);
    if (!cached || cached.swarmId !== session.swarmId) throw staleMergePreview("Unknown or expired previewId for this swarm.");
    const { preview, names } = cached;
    if (strategy !== undefined && strategy !== preview.strategy) throw staleMergePreview("Integration strategy changed.");
    if (includeUntracked !== undefined && includeUntracked !== preview.includeUntracked) throw staleMergePreview("includeUntracked changed.");
    if (workers != null && (!Array.isArray(workers) || workers.length !== names.length
        || workers.some((name, i) => name !== names[i]))) throw staleMergePreview("Worker selection or order changed.");
    const members = names.map((name) => {
      const member = session.members[name];
      if (!member || member.killed) throw staleMergePreview(`Worker @${name} is no longer live.`);
      if (this._busyAuthor(session.swarmId, member)) throw staleMergePreview(`Worker @${name} is working or queued.`);
      return member;
    });
    // Recheck runtime leases after Git inspection, immediately before applying
    // the verified plan. Worktree code owns both verification and the bytes.
    const assertIdle = (targetRoot) => {
      if (this._hasActiveWriterConflict(targetRoot)) throw staleMergePreview("The target checkout has a live writer.");
      for (const member of members) {
        if (member !== session.members[member.name] || member.killed || this._busyAuthor(session.swarmId, member)) {
          throw staleMergePreview(`Worker @${member.name} is no longer idle.`);
        }
      }
    };
    return { members, strategy: preview.strategy, includeUntracked: preview.includeUntracked, previewId, previewMeta: preview, assertIdle };
  }

  integrateWorktrees(swarmId, opts = {}) {
    const { workers, dryRun = false, contextId = null } = opts;
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const selection = opts.previewId != null
      ? this._verifiedIntegration(session, opts)
      : { members: this._worktreeMembers(session, workers), strategy: opts.strategy, includeUntracked: opts.includeUntracked };
    const report = integrateWorktrees({ baseCwd: session.meta.cwd, dryRun, ...selection });
    this._markIntegratedMembers(session, selection.members, report, dryRun, selection.includeUntracked);
    return report;
  }
  runIntegrate(swarmId, opts = {}) {
    return this.integrateWorktrees(swarmId, opts);
  }
  async runIntegrateAsync(swarmId, opts = {}) {
    // Do not yield to worker scheduling between verifying the preview and
    // applying its inputs. Ordinary integrations retain their async Git path.
    if (opts.previewId != null) return this.integrateWorktrees(swarmId, opts);
    const { workers, dryRun = false, includeUntracked = true, strategy = "patch", contextId = null } = opts;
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
    // A swarm can span several previous storage selections. Outside the
    // board's private worktrees directory, visit only recorded, retired
    // workers. A custom root may contain unrelated projects or other swarms.
    const defaultRoot = path.join(this.dataDir, "worktrees");
    for (const s of session ? [session] : this.board.sessions.values()) {
      for (const m of Object.values(s.members)) {
        const ws = m.workspace, root = ws?.worktreeRoot;
        if (!m.killed || ws?.mode !== "worktree" || !root
            || !path.relative(path.join(defaultRoot, s.swarmId, m.name), root)) continue;
        const dir = path.dirname(root);
        if (path.basename(dir) !== s.swarmId || path.basename(root) !== m.name) continue;
        const entry = { swarmId: s.swarmId, name: m.name, worktreeRoot: root, branch: ws.branch || null };
        try {
          const info = await fs.promises.lstat(root).catch((err) => {
            if (err.code !== "ENOENT") throw err;
          });
          if (!info?.isDirectory()) continue;
          const real = resolveCanonicalPath(root);
          if (activeWorktreeRoots.some((p) => !path.relative(resolveCanonicalPath(p), real))
              || this.slots.findActiveWriterConflict(real)) continue;
          const result = await removeWorktreeAsync(ws, { discard: Boolean(force) });
          if (result.removed) {
            report.removed.push({ ...entry, discarded: Boolean(force) });
            await fs.promises.rmdir(path.join(dir, ".trash")).catch(() => {});
            await fs.promises.rmdir(dir).catch(() => {});
          } else if (result.retained) {
            report.retained.push({ ...entry, reason: result.reason, dirty: result.dirty, commitsAhead: result.commitsAhead });
          }
        } catch (error) {
          report.ok = false;
          report.errors.push({ ...entry, error: error.message });
        }
      }
    }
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
          const res = this._postMonitor(swarmId, {
            channel: defaultCh(session, w), kind: "stall",
            text: `@coordinator [warn] worker "${w.name}" has an unclosed interactive-looking command open for ${Math.max(0, Math.round(elapsed / 1000))}s: \`${String(cmd.command || "").slice(0, 120)}\`. Inspect with app_read_worker or stop via codex_worker_control{action:"interrupt", name:"${w.name}"}.`,
            routing: { kind: "monitor", wakeTargets: ["coordinator"], all: false, suppressProseMentions: true },
          });
          if (!res) return null;
          this._hungWarned.add(warnKey);
          return { caseId: "hung_interactive", post: res.post };
        }
      }
      const lastProgIso = a.lastProgressAt || w.lastProgressAt || a.startedAt || null;
      const lastProgMs = Date.parse(lastProgIso || 0) || now;
      const silentMs = now - lastProgMs;
      if (silentMs >= silenceWarnMs) {
        const warnKey = `${swarmId}:${w.name}:${turn}:silence:${lastProgIso || "start"}`;
        if (this._hungWarned.has(warnKey)) continue;
        const unclosed = a.activeCommands?.size ? [...a.activeCommands.values()].at(-1) : null;
        const cmdNote = unclosed ? ` (unclosed command: \`${String(unclosed.command || "").slice(0, 100)}\`)` : "";
        const res = this._postMonitor(swarmId, {
          channel: defaultCh(session, w), kind: "stall",
          text: `@coordinator [warn] worker "${w.name}" has been working with no progress for ${Math.max(1, Math.round(silentMs / 60_000))}m${cmdNote}. Inspect or stop via codex_worker_control{action:"interrupt", name:"${w.name}"}.`,
          routing: { kind: "monitor", wakeTargets: ["coordinator"], all: false, suppressProseMentions: true },
        });
        if (!res) return null;
        this._hungWarned.add(warnKey);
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
    const res = this._postMonitor(swarmId, {
      channel: diag.channel || "main",
      text: diag.text,
      kind: "stall",
      routing: { kind: "monitor", wakeTargets: [diag.caseId === "reping" ? diag.target : "coordinator"], all: false, suppressProseMentions: true },
    });
    if (!res) return null;
    if (diag.markReping) st.repinged.add(diag.markReping);
    Object.assign(st, { alertCount: st.alertCount + 1, lastAlertTick: st.tick, lastAlertSeq: res.post.seq });
    return { caseId: diag.caseId, post: res.post };
  }

  _canAutoRepingWorker(session, w, post) {
    if (!w || w.pure || w.policyBlocked || w.killed) return false;
    // Never auto-reping a worker sitting on a non-retryable terminal failure (hard_quota, invalid_request, permanent).
    if (w.lastError && w.lastError.retryable === false) return false;
    const ws = this.workers.get(workerKey(session.swarmId, w.name));
    // Never auto-reping on a post older than an explicit coordinator interrupt or when peer circuit breaker is tripped.
    if (ws?.lastInterruptedSeq && post.seq <= ws.lastInterruptedSeq) return false;
    if (ws?.breakerNotified && post.agent !== "coordinator" && post.agent !== "agy:coordinator") return false;
    // Exclude brief/system/monitor/closeout/FYI-done posts from spurious worker re-pings.
    if (post.kind === "brief" || post.kind === "system" || post.kind === "stall" || isCloseoutPost(post)) return false;
    if (post.agent === "monitor") return false;
    if (post.agent !== "coordinator" && post.agent !== "agy:coordinator" && isCompletionNotice(post)) return false;
    // If the worker already accepted & delivered a turn for this seq and completed without error, do not re-ping.
    const delivered = Math.max(w.deliveredSeq || 0, 0);
    if (delivered >= post.seq && !w.lastError) return false;
    return true;
  }

  _diagnoseStall(session, live, coord, posts, sinceTime, st) {
    const coordRead = coord.read_seq || 0, wakes = (t, p) => this.board.doesPostWakeMember(session, t, p, { mentionsOnly: true });
    const hit = (caseId, target, text, extra) => ({ caseId, target, text, ...extra });
    const unanswered = new Map(), lastByAgent = new Map(), lastByCh = new Map(), unaddressed = [], unreadCoord = [];
    for (const p of posts) {
      if (isCloseoutPost(p)) continue;
      lastByAgent.set(p.agent, p); lastByCh.set(p.channel, p);
      for (const w of live) {
        if (p.seq > (w.last_post_seq || 0) && wakes(w, p) && this._canAutoRepingWorker(session, w, p)) {
          unanswered.set(w.name, p);
        }
      }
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
      const targets = own && !isCompletionNotice(own) ? live.filter((o) => o.name !== w.name && wakes(o, own)).map((o) => o.name) : [];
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
      return hit("escalate", "coordinator", `@coordinator [stall] worker "${wName}" did not respond to #${post.seq} after re-ping${w.lastError ? ` (lastError: ${w.lastError.code})` : ""}; consider codex_worker_control{action:"model"}, action:"reset_thread", or reassigning.`);
    }
    for (const ch of Object.values(session.channels)) {
      if (ch.name === "main" || ch.archived) continue;
      const subs = live.filter((w) => w.channels.includes(ch.name)), last = lastByCh.get(ch.name);
      if (subs.length >= 2 && last && !isCompletionNotice(last) && subs.every((w) => waitEdge.has(w.name))) {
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
    this._mergePreviews.clear();
    for (const t of this.stallTimers.values()) clearInterval(t);
    this.stallTimers.clear();
    for (const ws of this.workers.values()) {
      ws.abort?.abort();
      if (ws.active && ws.active.kind !== "appserver") ws.active.finish({ status: "interrupted", error: null });
    }
    for (const waiters of this.coordWaiters.values()) for (const fn of [...waiters]) fn();
    this.coordWaiters.clear();
    try { this.board.flushAll?.(); } catch {}
    const stopped = await Promise.allSettled([
      this.bridge.close(),
      ...[...this.workers.values()].filter((ws) => ws.stopPure).map((ws) => ws.stopPure()),
      ...[...this._appServers].map((client) => client.close()),
      ...Object.values(this.drivers).map((d) => d.close()),
    ]);
    const failed = stopped.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    if (stopped.some((result) => result.value === false || result.value?.success === false)) throw new Error("Worker client shutdown could not be verified.");
    for (const ws of this.workers.values()) {
      if (ws.active?.kind === "appserver") ws.active.finish({ status: "interrupted", error: null });
    }
    this.slots.releaseAllLocal();
    try { this.board.flushAll?.(); } catch {}
    try {
      if (typeof this.board.close === "function") this.board.close();
      else this.board.releaseOwnership?.();
    } catch {}
  }
}
