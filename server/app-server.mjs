import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { finishWorkerJob, killProcessTree, scopedChildEnv, spawnResolved } from "./drivers/index.mjs";
import {
  buildCodexPureProviderArgs, clampProviderEffort, providerRedactor, getProviderStatus,
  listProviderPresets, matchesThreadProvider, normalizeProviderId, redactSecrets, resolveProviderEnv,
} from "./providers.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const HOME = os.homedir();
const IS_WIN = process.platform === "win32";
const BIN_DIRS = [path.join(HOME, ".npm-global/bin"), path.join(HOME, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
const MODEL_ALIASES = new Map(Object.entries({
  "auto/gpt-6.3-astra": ["group/gpt-6.3-astra", "group/astra6.3", "group/astra-6.3", "auto/astra6.3", "auto/astra-6.3", "astra6.3-group", "gpt-6.3-astra-group"],
  "auto/gpt-6.2-sol": ["group/gpt-6.2-sol", "group/sol6.2", "auto/sol6.2"],
  "auto/gpt-6.1-sol": ["group/gpt-6.1-sol", "auto/sol6.1"],
  "auto/gpt-6.1-terra": ["group/gpt-6.1-terra", "auto/terra6.1"],
  "auto/gpt-6-astra": ["group/gpt-6-astra", "group/astra6", "auto/astra6"],
  "gpt-6.3-astra": ["astra6.3", "astra-6.3"],
}).flatMap(([target, keys]) => keys.map((k) => [k, target])));

export const PURE_CODEX_FLAGS = Object.freeze([
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--disable", "hooks",
  "--disable", "memories",
  "--disable", "plugins",
]);

const POLICY_CODES = new Set(["cyberPolicy", "cyber_policy"]);
const POLICY_RE = /\bcyber[\s_-]?policy\b/i;
const HARD_QUOTA_CODES = new Set(["usageLimitExceeded", "insufficientQuota"]);
const HARD_QUOTA_RE = /you['’]ve hit your usage limit|usage cap reached|insufficient_quota|try again at\s+\S|purchase more credits|out of credits|credit balance is too low|billing.*(?:limit|disabled|required)/i;
const RATE_LIMIT_CODES = new Set(["rateLimitExceeded"]);
const TRANSIENT_CODES = new Set(["serverOverloaded", "flexUnavailable", "internalServerError", "policyCapacityUnavailable"]);
const HTTP_KEYS = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"]);
const ROUTING_FAILURE_RE = /routing[\s\w-]*fail(?:ed|ure)|route\s+(?:failed|unavailable)|no available (?:routes?|providers?|accounts?)|failed to route/i;
const OPT_OUT_NOTIFICATIONS = [
  "mcpServer/startupStatus/updated", "hook/started", "hook/completed",
  "turn/moderationMetadata", "thread/readState/changed", "deprecationNotice", "remoteControl/status/changed",
];

const omitEmpty = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && v !== ""));
export const childEnv = (extra = {}) => ({
  ...process.env,
  PATH: [...new Set([...BIN_DIRS, "/usr/bin", "/bin", ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean))].join(path.delimiter),
  ...extra,
});

const isFile = (p) => { try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; } };

/** Candidate native codex.exe locations inside an npm global prefix (Windows vendor layouts). */
function npmVendorCodexCandidates(npmRoots) {
  if (!IS_WIN) return [];
  const arches = process.arch === "arm64"
    ? [["codex-win32-arm64", "aarch64-pc-windows-msvc"], ["codex-win32-x64", "x86_64-pc-windows-msvc"]]
    : [["codex-win32-x64", "x86_64-pc-windows-msvc"]];
  const out = [];
  for (const root of npmRoots.filter(Boolean)) {
    const pkg = path.join(root, "node_modules", "@openai", "codex");
    for (const [sub, triple] of arches) {
      out.push(
        path.join(pkg, "node_modules", "@openai", sub, "vendor", triple, "bin", "codex.exe"),
        path.join(pkg, "node_modules", "@openai", sub, "vendor", triple, "codex", "codex.exe"),
        path.join(pkg, "vendor", triple, "bin", "codex.exe"),
        path.join(pkg, "vendor", triple, "codex", "codex.exe"),
      );
    }
  }
  return out;
}

function defaultNpmRoots() {
  return [
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null,
    IS_WIN ? path.join(HOME, "AppData", "Roaming", "npm") : null,
    process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX || null,
  ];
}

function computeCodexBin(envBin) {
  if (envBin) {
    if (isFile(envBin)) {
      // An npm shim (codex.cmd / extensionless sh script) cannot be spawned without a shell on Windows;
      // resolve it to the vendored native codex.exe next to it when possible.
      if (IS_WIN && !/\.(exe|com)$/i.test(envBin)) {
        const native = npmVendorCodexCandidates([path.dirname(envBin)]).find(isFile);
        if (native) return native;
      }
      return envBin;
    }
  }
  const vendor = npmVendorCodexCandidates(defaultNpmRoots()).find(isFile);
  if (vendor) return vendor;
  const hit = BIN_DIRS.map((d) => path.join(d, IS_WIN ? "codex.exe" : "codex")).find(isFile);
  if (hit) return hit;
  const which = spawnSync(IS_WIN ? "where.exe" : "which", ["codex"], { encoding: "utf8", env: childEnv(), windowsHide: true, timeout: 5_000 });
  const lines = which.status === 0 ? String(which.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  if (!IS_WIN) return lines[0] || "codex";
  const exe = lines.find((l) => /\.(exe|com)$/i.test(l) && isFile(l));
  if (exe) return exe;
  // Only npm shims on PATH: map their directory to the vendored native binary.
  for (const shim of lines) {
    const native = npmVendorCodexCandidates([path.dirname(shim)]).find(isFile);
    if (native) return native;
  }
  // Never return extensionless/.cmd shims (spawn without shell would fail); let libuv resolve codex.exe.
  return "codex";
}

let _codexBinCache = null;
/**
 * Shared Codex binary resolution: CODEX_BIN -> npm vendored codex.exe (%APPDATA%\npm\node_modules\@openai\codex\...)
 * -> BIN_DIRS -> where.exe/which (preferring .exe over extensionless / .cmd shims). Memoized per CODEX_BIN+PATH.
 */
export function resolveCodexBin({ fresh = false } = {}) {
  const envBin = (process.env.CODEX_BIN || "").trim() || null;
  const key = `${envBin || ""}|${process.env.PATH || ""}|${process.env.APPDATA || ""}`;
  if (!fresh && _codexBinCache?.key === key && (_codexBinCache.value === "codex" || isFile(_codexBinCache.value))) return _codexBinCache.value;
  const value = computeCodexBin(envBin);
  _codexBinCache = { key, value };
  return value;
}

// Remote providers with their own credentials never share a warm process.
function isolatedProvider(id, env = {}) {
  const provider = normalizeProviderId(id);
  if (provider === "xai" || provider === "gemini") return provider;
  if (id == null) {
    if (env.XAI_API_KEY || env.GROK_API_KEY) return "xai";
    if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return "gemini";
  }
  return null;
}

/** Child env for codex processes, honoring an explicit CODEX_HOME and per-provider secret env (never logged). */
export function codexChildEnv({ codexHome = null, providerEnv = null, modelProvider = null } = {}) {
  const extra = {
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
    ...(providerEnv && typeof providerEnv === "object" ? providerEnv : {}),
  };
  const isolated = isolatedProvider(modelProvider, extra);
  if (isolated) {
    return scopedChildEnv(isolated, { PATH: childEnv().PATH, ...resolveProviderEnv(isolated).env, ...extra });
  }
  const env = childEnv(extra);
  for (const key of Object.keys(env)) if (/^(?:GEMINI|GOOGLE|XAI|GROK)_API_KEY$/i.test(key)) delete env[key];
  return env;
}

export function isRoutingGroupModel(model) {
  if (typeof model !== "string") return false;
  return /^(?:auto|group)\//i.test(model.trim());
}

export function envPureDefault() {
  const raw = process.env.CODEX_SWARM_PURE;
  if (raw === undefined) return false;
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}

export function resolvePureMode({ explicit, swarm } = {}) {
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== "boolean") throw new Error("pure must be a boolean.");
    return explicit;
  }
  if (typeof swarm?.defaultPure === "boolean") return swarm.defaultPure;
  return envPureDefault();
}

/** Detect account changes using file metadata only. */
export function getCodexAuthFingerprint(codexHome) {
  const home = codexHome || process.env.CODEX_HOME || path.join(HOME, ".codex");
  try {
    const { mtimeMs, size } = fs.statSync(path.join(home, "auth.json"));
    return `${mtimeMs}:${size}`;
  } catch { return null; }
}

function isUnauthorized(error) {
  const rpc = error?.rpcError;
  const data = rpc?.data ?? error?.data;
  const info = data?.codexErrorInfo ?? error?.codexErrorInfo;
  const details = info && typeof info === "object" ? Object.values(info) : [info];
  return [error, error?.response, rpc, data, ...details].some((e) =>
    [e, e?.code, e?.status, e?.statusCode, e?.httpStatusCode, e?.message, e?.additionalDetails]
      .some((v) => v === 401 || (typeof v === "string" && /\b401\b|\bunauthorized\b/i.test(v))));
}

function accountChangedError() {
  return Object.assign(new Error("codex app-server recycled for Codex account change"), { code: "CODEX_AUTH_CHANGED" });
}

export function listLocalModels({ codexHome } = {}) {
  const home = codexHome || process.env.CODEX_HOME || path.join(HOME, ".codex");
  let defaultModel = null;
  let catalogFile = null;
  try {
    for (const raw of fs.readFileSync(path.join(home, "config.toml"), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[")) break;
      const m = line.match(/^(model|model_catalog_json)\s*=\s*"([^"]+)"/);
      if (m?.[1] === "model") defaultModel = m[2].trim();
      else if (m?.[1] === "model_catalog_json") catalogFile = m[2].trim();
    }
  } catch { /* missing or unreadable config.toml */ }

  const defaultCatalog = fs.existsSync(path.join(home, "magpie-desktop-models.json"))
    ? path.join(home, "magpie-desktop-models.json")
    : path.join(home, "models_cache.json");
  const catalogPath = catalogFile ? catalogFile.replace(/^~(?=\/|$)/, HOME) : defaultCatalog;
  const models = [];
  const seen = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    for (const m of Array.isArray(raw?.models) ? raw.models : []) {
      const slug = typeof m?.slug === "string" ? m.slug.trim() : "";
      if (!slug || m.visibility === "hide" || seen.has(slug)) continue;
      seen.add(slug);
      const displayName = String(m.display_name || slug).trim();
      const description = String(m.description || "").trim();
      const reasoningLevels = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
        .map((r) => (typeof r === "string" ? r : r?.effort)).filter(Boolean);
      models.push({
        slug, displayName, description,
        isGroup: /^(?:auto|group)\//.test(slug) || /routing group/i.test(`${displayName} ${description}`),
        isDefault: defaultModel === slug,
        reasoningLevels,
      });
    }
  } catch { /* missing or malformed catalog */ }
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({
      slug: defaultModel, displayName: defaultModel, description: "Default Codex model",
      isGroup: /^(?:auto|group)\//.test(defaultModel), isDefault: true, reasoningLevels: [],
    });
  }
  models.sort((a, b) => (a.isGroup !== b.isGroup ? (a.isGroup ? -1 : 1) : a.slug === "auto/gpt-6.3-astra" ? -1 : b.slug === "auto/gpt-6.3-astra" ? 1 : 0));
  return { defaultModel, catalogPath: fs.existsSync(catalogPath) ? catalogPath : null, models };
}

export function normalizeModelSelection(model, { codexHome } = {}) {
  const trimmed = model == null ? "" : String(model).trim();
  if (!trimmed) return null;
  const { models } = listLocalModels({ codexHome });
  const lower = trimmed.toLowerCase();
  const exact = models.find((m) => m.slug === trimmed) || models.find((m) => m.slug.toLowerCase() === lower);
  if (exact) return exact.slug;
  const alias = MODEL_ALIASES.get(lower);
  if (alias) return models.find((m) => m.slug.toLowerCase() === alias.toLowerCase())?.slug || alias;
  return [...MODEL_ALIASES.values()].find((slug) => slug === lower) || trimmed;
}

function cleanDiagnosticText(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/Under-development features enabled:/i.test(line))
    .join("\n")
    .trim();
}

/**
 * Structured error classifier combining codexErrorInfo + hard-quota fail-fast.
 * Hard quota exhaustion (usageLimitExceeded / usage cap reached / insufficient_quota) NEVER retries.
 */
export function classifyTurnError(turnError) {
  const cls = classifyTurnErrorInner(turnError);
  const safeMsg = redactSecrets(cls.message);
  if (!turnError || typeof turnError !== "object") return { ...cls, message: safeMsg };
  // Preserve structured RPC error codes/details (JSON-RPC code, data) for diagnostics.
  const rpc = turnError.rpcError && typeof turnError.rpcError === "object" ? turnError.rpcError : null;
  const rpcCode = rpc?.code ?? (typeof turnError.rpcCode === "number" ? turnError.rpcCode : null);
  let details = turnError.additionalDetails ?? rpc?.data ?? null;
  if (details != null && typeof details !== "string") { try { details = JSON.stringify(details); } catch { details = String(details); } }
  const safeDetails = details ? redactSecrets(String(details)).slice(0, 500) : null;
  return {
    ...cls,
    message: safeMsg,
    ...(rpcCode != null ? { rpcCode } : {}),
    ...(safeDetails ? { details: safeDetails } : {}),
  };
}

function classifyTurnErrorInner(turnError) {
  const rawMessage = typeof turnError === "string"
    ? turnError
    : String(turnError?.message || turnError?.additionalDetails || "Turn failed");
  const message = cleanDiagnosticText(rawMessage) || rawMessage;
  const hay = `${message} ${turnError?.additionalDetails || ""}`;
  let info = turnError && typeof turnError === "object" ? turnError.codexErrorInfo : null;
  if (info == null && turnError && typeof turnError === "object") info = turnError.rpcError?.data?.codexErrorInfo ?? null;

  if (info === "safetyPolicy") return { retryable: false, kind: "policy_blocked", code: info, message };
  // Safety/cyber policy refusals are deterministic for a given thread: never retry, require reset_thread.
  if ((typeof info === "string" && POLICY_CODES.has(info)) ||
      (info && typeof info === "object" && Object.keys(info).some((k) => POLICY_CODES.has(k))) ||
      POLICY_RE.test(hay)) {
    return { retryable: false, kind: "policy_blocked", code: "cyberPolicy", message };
  }
  // Hard quota always fails fast (0 short retries), even if wrapped in 429 or text.
  if (HARD_QUOTA_RE.test(hay)) {
    return { retryable: false, kind: "hard_quota", code: typeof info === "string" ? info : "hard_quota", message };
  }
  if (typeof info === "string" && info !== "other") {
    if (HARD_QUOTA_CODES.has(info)) return { retryable: false, kind: "hard_quota", code: info, message };
    if (RATE_LIMIT_CODES.has(info)) return { retryable: true, kind: "rate_limit", code: info, message };
    if (TRANSIENT_CODES.has(info)) return { retryable: true, kind: "transient", code: info, message };
    return { retryable: false, kind: "permanent", code: info, message };
  }
  if (info && typeof info === "object") {
    const key = Object.keys(info)[0] || "unknown";
    if (!HTTP_KEYS.has(key)) return { retryable: false, kind: "permanent", code: key, message };
    const status = info[key]?.httpStatusCode ?? null;
    const code = status != null ? `${key}:${status}` : key;
    if (status === 429) return { retryable: true, kind: "rate_limit", code, message };
    if (status == null || status === 408 || status >= 500) return { retryable: true, kind: "transient", code, message };
    return { retryable: false, kind: "permanent", code, message };
  }
  if (/invalid (?:cli|argument|parameter|request)|unknown (?:flag|option)|permission denied|unauthorized|authentication_error|invalid_api_key|not logged in|please log in/i.test(hay)) {
    return { retryable: false, kind: "permanent", code: "invalid_request", message };
  }
  if (/rate[\s_-]*limit|too\s*many\s*requests|\b429\b/i.test(hay)) {
    return { retryable: true, kind: "rate_limit", code: "rate_limit", message };
  }
  if (ROUTING_FAILURE_RE.test(hay)) {
    return { retryable: true, kind: "routing_unavailable", code: "routing_unavailable", message };
  }
  if (/overloaded|temporar(?:y|ily)|timeout|timed?\s*out|econnreset|etimedout|eai_again|socket\s*hang\s*up|stream\s*disconnected|couldn['’]t compact|remote compact.*\beof\b|\bunexpected eof\b|\b50[0234]\b|\b529\b/i.test(hay)) {
    return { retryable: true, kind: "transient", code: "upstream_transient", message };
  }
  return { retryable: false, kind: "permanent", code: "other", message };
}

export function codexAccessConfig({ allowInternet, extraDirs } = {}, config = null) {
  if (allowInternet == null && !extraDirs?.length) return config;
  return {
    ...config,
    ...(allowInternet == null ? {} : { web_search: allowInternet ? "live" : "disabled" }),
    sandbox_workspace_write: {
      ...config?.sandbox_workspace_write,
      ...(allowInternet == null ? {} : { network_access: allowInternet }),
      ...(extraDirs?.length ? { writable_roots: [...extraDirs] } : {}),
    },
  };
}

export function toSandboxPolicy(sandboxMode, cwd = null, { allowInternet, extraDirs } = {}) {
  if (sandboxMode === "danger-full-access") return { type: "dangerFullAccess" };
  const networkAccess = allowInternet === true;
  if (sandboxMode === "workspace-write") {
    const roots = [...(cwd ? [path.resolve(cwd)] : []), ...(extraDirs || [])];
    return { type: "workspaceWrite", writableRoots: [...new Set(roots)], networkAccess };
  }
  return { type: "readOnly", networkAccess };
}

export function resolveCodexEffort(effort, model, { codexHome, modelProvider = null } = {}) {
  const desired = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!desired) return effort;
  const provider = normalizeProviderId(modelProvider);
  if (provider) {
    // Custom providers bypass the local OpenAI catalog
    // so slug collisions can never convert "high" back to "max"; provider clamp applies LAST.
    return clampProviderEffort(desired, provider);
  }
  const { defaultModel, models } = listLocalModels({ codexHome });
  const target = model || defaultModel;
  const rec = target ? models.find((m) => m.slug === target || m.slug.toLowerCase() === String(target).toLowerCase()) : null;
  const supported = Array.isArray(rec?.reasoningLevels) ? rec.reasoningLevels : [];
  if (!supported.length || supported.includes(desired)) return desired;
  const fallbacks = {
    medium: ["high", "low", "max"],
    xhigh: ["max", "high", "ultra"],
    ultra: ["max", "high", "persistent"],
    persistent: ["ultra", "max", "high"],
    low: ["medium", "high"],
    high: ["max", "medium", "low"],
  }[desired] || [];
  for (const cand of fallbacks) {
    if (supported.includes(cand)) return cand;
  }
  return supported[0];
}

// An abort signal, a kill request and close() can all arrive together. Share
// one tree stop and keep the handle available for retry if verification fails.
function codexTreeStop(child) {
  let pending;
  return () => pending ??= killProcessTree(child, { signal: "SIGTERM" }).then((stopped) => {
    if (stopped) return;
    pending = null;
    const error = new Error("Could not verify Codex process tree termination. Retry cleanup before reusing the workspace.");
    error.code = "WORKER_TEARDOWN_FAILED";
    throw error;
  });
}

export function buildPureExecArgs({
  cwd, sandbox = "read-only", model = null, effort = null, skipGitRepoCheck = false, addDirs = [],
  allowInternet, extraDirs,
  modelProvider = null, providerArgs = null, codexHome = null,
}) {
  // The final agent_message is already in JSONL. An output file would persist
  // the original, unredacted response before we could filter it.
  const args = ["exec", ...PURE_CODEX_FLAGS, "--json", "-C", cwd];
  // Provider config is passed as repeated `-c` TOML overrides (still honored under --ignore-user-config);
  // secrets are passed ONLY through the child env (env_key), never argv.
  const pArgs = Array.isArray(providerArgs) ? providerArgs : (modelProvider ? buildCodexPureProviderArgs(modelProvider) : []);
  args.push(...pArgs);
  const access = codexAccessConfig({ allowInternet, extraDirs });
  if (access?.web_search) args.push("-c", `web_search=${JSON.stringify(access.web_search)}`);
  for (const [key, value] of Object.entries(access?.sandbox_workspace_write || {})) {
    args.push("-c", `sandbox_workspace_write.${key}=${JSON.stringify(value)}`);
  }
  if (sandbox) args.push("-s", sandbox);
  if (model) args.push("-m", model);
  const provider = normalizeProviderId(modelProvider);
  const resolvedEffort = effort ? (provider ? clampProviderEffort(effort, provider) : effort) : effort;
  if (resolvedEffort) args.push("-c", `model_reasoning_effort=${resolvedEffort}`);
  for (const d of Array.isArray(addDirs) ? addDirs : []) {
    if (d) args.push("--add-dir", d);
  }
  if (skipGitRepoCheck) args.push("--skip-git-repo-check");
  args.push("-");
  return args;
}

/**
 * Run a single clean zero-memory Codex exec turn using the official pure flags.
 * Streams normalized events directly into callbacks so pure workers share transcript,
 * live status, usage, and telemetry with persistent app-server workers.
 */
export async function runPureExecTurn({
  codexBin = null, cwd, sandbox = "read-only", model = null, effort = null,
  allowInternet, extraDirs,
  prompt, skipGitRepoCheck = false, addDirs = [], signal = null,
  onEvent = null, onSpawn = null, modelProvider = null, codexHome = null, providerArgs = null, providerEnv = null,
}) {
  const bin = codexBin || resolveCodexBin();
  const provider = modelProvider ? normalizeProviderId(modelProvider) : null;
  const sentEffort = effort ? (provider ? clampProviderEffort(effort, provider) : effort) : null;
  const args = buildPureExecArgs({ cwd, sandbox, model, effort: sentEffort, skipGitRepoCheck, addDirs, allowInternet, extraDirs, modelProvider: provider, providerArgs, codexHome });
  const secretEnv = providerEnv || (provider ? resolveProviderEnv(provider).env : null);
  const env = codexChildEnv({ codexHome: codexHome || process.env.CODEX_HOME || null, providerEnv: secretEnv, modelProvider: provider });
  const scrub = providerRedactor(env);
  const diagnostics = scrub.stream();

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnResolved(bin, args, {
        cwd, env, windowsJob: true,
        stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      });
    } catch (err) {
      return resolve({
        status: "failed",
        error: { message: err?.message || String(err), ...(err?.code ? { code: err.code } : {}) },
        threadId: null, usage: null, progressItems: 0, finalAnswer: "", postedDuringTurn: false,
        sentEffort, observedEffort: null,
      });
    }
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let stderrTail = "";
    let threadId = null;
    let usage = null;
    let progressItems = 0;
    let finalAnswer = "";
    let lastAgentText = "";
    let terminalError = null;
    let terminalErrorInfo = null;
    let errors = [];
    let aborted = false;

    const stop = codexTreeStop(child);
    onSpawn?.(stop);
    let stopping = null;
    const onAbort = () => {
      aborted = true;
      stopping = stop();
      stopping.catch((error) => resolve({ status: "failed", error, threadId, usage, progressItems,
        finalAnswer: "", postedDuringTurn: false, sentEffort, observedEffort: null }));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try { ev = JSON.parse(trimmed, isolatedProvider(provider) ? (_k, v) => scrub(v) : undefined); } catch { return; }
      if (!ev?.type) return;
      if (ev.type === "thread.started" && ev.thread_id) {
        threadId = ev.thread_id;
        onEvent?.({ type: "threadStarted", threadId });
      } else if (ev.type === "turn.started") {
        onEvent?.({ type: "turnStarted", threadId });
      } else if (ev.type === "turn.completed") {
        if (ev.usage) {
          usage = {
            inputTokens: Number(ev.usage.input_tokens || 0),
            cachedInputTokens: Number(ev.usage.cached_input_tokens || 0),
            cacheCreationTokens: Number(ev.usage.cache_creation_input_tokens ?? ev.usage.cache_creation_tokens ?? 0),
            outputTokens: Number(ev.usage.output_tokens || 0),
            reasoningOutputTokens: Number(ev.usage.reasoning_output_tokens || 0),
            totalTokens: Number(ev.usage.input_tokens || 0) + Number(ev.usage.output_tokens || 0),
          };
          onEvent?.({ type: "usage", usage, terminal: true });
        }
      } else if (ev.type === "turn.failed") {
        const msg = ev.error?.message || (typeof ev.error === "string" ? ev.error : ev.message) || "Turn failed";
        terminalError = cleanDiagnosticText(msg) || msg;
        if (ev.error && typeof ev.error === "object" && ev.error.codexErrorInfo) terminalErrorInfo = ev.error.codexErrorInfo;
      } else if (ev.type === "error") {
        const msg = cleanDiagnosticText(ev.message || ev.error?.message || "");
        if (msg && !msg.includes("is ignoring")) errors.push(msg);
      } else if ((ev.type === "item.started" || ev.type === "item.completed") && ev.item) {
        const item = ev.item;
        const phase = ev.type === "item.started" ? "started" : "completed";
        if (item.type === "error") {
          const msg = cleanDiagnosticText(item.message || "");
          if (msg && !msg.includes("is ignoring")) errors.push(msg);
          return;
        }
        if (phase === "completed") progressItems++;
        if (item.type === "command_execution") {
          onEvent?.({
            type: "item", phase,
            item: {
              id: item.id || null,
              type: "commandExecution",
              command: item.command || item.cmd || "",
              status: item.status || (phase === "completed" ? "completed" : "inProgress"),
              exitCode: item.exit_code ?? item.exitCode ?? null,
              aggregatedOutput: item.aggregated_output || "",
            },
          });
        } else if (item.type === "file_change") {
          onEvent?.({ type: "item", phase, item: { id: item.id || null, type: "fileChange", status: item.status || "completed", changes: item.changes || [] } });
        } else if (item.type === "agent_message" && phase === "completed" && typeof item.text === "string") {
          lastAgentText = item.text;
          if (item.phase === "final_answer") finalAnswer = item.text;
          onEvent?.({ type: "item", phase, item: { id: item.id || null, type: "agentMessage", text: item.text, phase: item.phase || null } });
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) consumeLine(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + diagnostics.push(chunk)).slice(-4096);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);

    let spawnErr = null;
    child.on("error", (err) => { spawnErr = err; });
    child.once("close", async (code, sig) => {
      signal?.removeEventListener("abort", onAbort);
      if (stopping) {
        try { await stopping; } catch { return; } // onAbort has already reported the failure.
      } else if (!await finishWorkerJob(child)) {
        const error = { code: "WORKER_TEARDOWN_FAILED", message: "Could not verify pure Codex process tree termination." };
        return resolve({ status: "failed", error, threadId, usage, progressItems, finalAnswer: "", postedDuringTurn: false, sentEffort });
      }
      pending += decoder.end();
      if (pending.trim()) consumeLine(pending);
      stderrTail += diagnostics.flush();
      const answer = scrub(finalAnswer || lastAgentText);
      if (aborted || sig) {
        return resolve({ status: "interrupted", error: null, threadId, usage, progressItems, finalAnswer: answer, postedDuringTurn: false, sentEffort, observedEffort: null });
      }
      const ok = !spawnErr && code === 0 && !terminalError && Boolean(answer.trim());
      if (ok) {
        return resolve({ status: "completed", error: null, threadId, usage, progressItems, finalAnswer: answer, postedDuringTurn: false, sentEffort, observedEffort: null });
      }
      const errMsg = spawnErr?.message || terminalError || errors.at(-1) ||
        cleanDiagnosticText(stderrTail).split(/\r?\n/).at(-1) ||
        `Pure codex exec exited with code ${code ?? -1}`;
      resolve({ status: "failed", error: { message: scrub(errMsg), ...(terminalErrorInfo ? { codexErrorInfo: terminalErrorInfo } : {}) }, threadId, usage, progressItems, finalAnswer: answer, postedDuringTurn: false, sentEffort, observedEffort: null });
    });
  });
}

// Custom-provider ownership must be asserted by the server in both places.
// Never fill a missing field from the request or trust a normalized wrapper
// that disagrees with its underlying RPC response.
export function assertThreadProvider(requested, result) {
  const raw = result?.raw ?? result;
  const reports = [result?.modelProvider, raw?.modelProvider, raw?.thread?.modelProvider];
  if (result !== raw && result?.thread) reports.push(result.thread.modelProvider);
  const custom = normalizeProviderId(requested);
  if (reports.some((reported) => (custom && typeof reported !== "string") || !matchesThreadProvider(requested, reported))) {
    throw new Error("Codex returned a different model provider or omitted provider ownership for the thread.");
  }
  if (raw?.thread?.id && result?.threadId && raw.thread.id !== result.threadId) {
    throw new Error("Codex returned conflicting thread identifiers.");
  }
}

export class AppServerClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.onToolCall = opts.onToolCall ?? null;
    this.codexBin = opts.codexBin ?? null;
    this.codexHome = opts.codexHome ?? null;
    this.disableApps = opts.disableApps ?? true;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    // Optional () => env object merged into the app-server child env at each spawn (provider secrets; never logged).
    this.envProvider = typeof opts.envProvider === "function" ? opts.envProvider : null;
    this._isolatedProvider = isolatedProvider(opts.modelProvider);
    this.procGeneration = 0;
    this._extraEnv = {}; this._spawnEnvKeys = new Map(); this._modelCache = new Map();
    this.proc = null; this._rl = null; this.ready = false;
    this.loadedThreads = new Set(); this._threadOwnership = new Map(); this.stderrTail = [];
    this._starting = null; this._closed = false; this._nextId = 1; this._pending = new Map();
    this._retiring = new Map();
    this._authFingerprint = null;
    this._refreshing = null;
    this._rateLimitCache = null;
    this._activeTurns = new Map();
    this._turnStarts = new Set();
    this.on("turn/started", (p, { procGeneration = this.procGeneration } = {}) => {
      const id = p?.turn?.id || p?.turnId;
      if (procGeneration === this.procGeneration && p?.threadId && id) this._activeTurns.set(p.threadId, id);
    });
    this.on("turn/completed", (p, { procGeneration = this.procGeneration } = {}) => {
      const id = p?.turn?.id || p?.turnId;
      if (procGeneration !== this.procGeneration || !p?.threadId || !id) return;
      if (this._activeTurns.get(p.threadId) === id) this._activeTurns.delete(p.threadId);
      // A very short turn can finish before turn/start returns its ID.
      for (const start of this._turnStarts) if (start.threadId === p.threadId) start.completed.add(id);
    });
  }

  hasActiveTurns() {
    if (this._turnStarts.size || this._activeTurns.size) return true;
    for (const p of this._pending.values()) if (p.method === "turn/start") return true;
    return false;
  }

  _detachProc(proc = this.proc) {
    if (proc && this.proc !== proc) return null;
    const prev = { proc: this.proc, rl: this._rl };
    this.proc = null; this._rl = null; this.ready = false; this.loadedThreads.clear(); this._threadOwnership.clear();
    this._activeTurns.clear();
    this._turnStarts.clear();
    this._modelCache.clear();
    this._rateLimitCache = null;
    this._authFingerprint = null;
    return prev;
  }

  async _cleanupProc(proc, rl) {
    try { rl?.close(); } catch {}
    if (!proc) return;
    let stop = this._retiring.get(proc);
    if (!stop) this._retiring.set(proc, stop = codexTreeStop(proc));
    await stop();
    this._retiring.delete(proc);
    try { proc?.stdout?.destroy?.(); proc?.stderr?.destroy?.(); proc?.unref?.(); } catch {}
  }

  async finishTeardown() {
    await Promise.all([...this._retiring.keys()].map((proc) => this._cleanupProc(proc)));
  }

  _secretEnv() {
    if (this._isolatedProvider) return { ...resolveProviderEnv(this._isolatedProvider).env, ...this._extraEnv };
    let provided = {};
    try { provided = this.envProvider ? (this.envProvider() || {}) : {}; } catch { provided = {}; }
    return { ...provided, ...this._extraEnv };
  }

  acceptsProvider(modelProvider) {
    return this._isolatedProvider === isolatedProvider(modelProvider);
  }

  /**
   * Ensure the persistent app-server child env contains the given provider env (e.g. HF_TOKEN).
   * If the running process lacks it, it is recycled when `canRestart` (no live Codex turns), else throws.
   */
  async ensureEnv(env = {}, { canRestart = false, modelProvider = undefined } = {}) {
    const isolated = modelProvider === undefined
      ? isolatedProvider(null, env || {}) || this._isolatedProvider
      : isolatedProvider(modelProvider);
    const entries = Object.entries(env || {}).filter(([k, v]) => k && typeof v === "string" && v);
    if (!entries.length && !isolated && !this._isolatedProvider) return { restarted: false };
    if (this._refreshing) await this._refreshing;
    if (this._starting) await this._starting.catch(() => {});
    const stale = this.proc && (isolated !== this._isolatedProvider
      || entries.some(([k, v]) => this._spawnEnvKeys.get(k) !== v)
      || (isolated && !entries.length && this._spawnEnvKeys.size > 0));
    if (stale && !canRestart) {
      const err = new Error("Codex app-server provider credentials changed. Retry once other Codex workers are idle.");
      err.code = "PROVIDER_ENV_STALE";
      throw err;
    }
    if (isolated || this._isolatedProvider) this._extraEnv = {};
    this._isolatedProvider = isolated;
    for (const [k, v] of entries) this._extraEnv[k] = v;
    if (!stale) return { restarted: false };
    await this._recycleProc(new Error("codex app-server recycled for provider credentials"));
    return { restarted: true };
  }

  // Keep the provider environment, but retire all state owned by this child.
  async _recycleProc(error) {
    const prev = this._detachProc();
    for (const p of this._pending.values()) p.reject(error);
    this._pending.clear();
    if (prev) await this._cleanupProc(prev.proc, prev.rl);
  }

  /** Share a single restart across readers. Leave a changed fingerprint pending while busy. */
  async refreshIfAuthChanged({ force = false } = {}) {
    if (this._starting && !this._refreshing) await this._starting;
    if (this._refreshing) return this._refreshing;
    if (this._closed || !this.proc || this.hasActiveTurns()) return false;
    // Do not tear down a worker between a thread RPC and its ownership check.
    for (const p of this._pending.values()) if (p.method.startsWith("thread/")) return false;
    const home = this._spawnEnvKeys.get("CODEX_HOME") || this.codexHome;
    if (force !== true && getCodexAuthFingerprint(home) === this._authFingerprint) return false;
    const refresh = this._recycleProc(accountChangedError()).then(async () => {
      if (this._refreshing !== refresh) return false; // close() during teardown
      await this.ensureReady();
      return true;
    }).finally(() => { if (this._refreshing === refresh) this._refreshing = null; });
    this._refreshing = refresh;
    return refresh;
  }

  async ensureReady() {
    if (this._closed) throw new Error("AppServerClient is closed");
    if (this._retiring.size) await this.finishTeardown();
    if (this.ready && this.proc) return;
    if (this._starting) return this._starting;
    this._starting = (async () => {
      try {
        await this._spawnAndHandshake(this.disableApps);
      } catch (err) {
        if (this._closed || !this.disableApps || !/--disable|unexpected argument|unknown option/i.test(`${err.message} ${this.stderrTail.join(" ")}`)) throw err;
        this.disableApps = false;
        await this._spawnAndHandshake(false);
      }
    })().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _spawnAndHandshake(disableApps) {
    if (this._closed) throw new Error("AppServerClient is closed");
    const args = ["app-server", "--stdio", ...(disableApps ? ["--disable", "apps"] : [])];
    const secretEnv = this._secretEnv();
    const gen = ++this.procGeneration;
    const env = codexChildEnv({ codexHome: this.codexHome || null, providerEnv: secretEnv, modelProvider: this._isolatedProvider });
    const fingerprint = getCodexAuthFingerprint(env.CODEX_HOME);
    const scrub = providerRedactor(env);
    const reviver = this._isolatedProvider ? (_k, v) => scrub(v) : undefined;
    const proc = spawnResolved(this.codexBin || resolveCodexBin(), args, {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsJob: true,
      env,
    });
    this._spawnEnvKeys = new Map(Object.entries(secretEnv).filter(([, v]) => typeof v === "string"));
    const rl = readline.createInterface({ input: proc.stdout });
    this.proc = proc;
    this._authFingerprint = fingerprint;
    this._rl = rl;
    this.stderrTail = [];
    proc.stdin.on("error", () => {});
    const diagnostics = scrub.stream();
    const appendDiagnostic = (text) => {
      if (this.proc !== proc) return;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) { this.stderrTail.push(line.trim()); if (this.stderrTail.length > 30) this.stderrTail.shift(); }
      }
    };
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => appendDiagnostic(diagnostics.push(chunk)));
    proc.stderr.on("end", () => appendDiagnostic(diagnostics.flush()));
    const deltaStreams = new Map();
    const finishDelta = (id) => {
      const pending = deltaStreams.get(id);
      if (!pending) return;
      deltaStreams.delete(id);
      const delta = pending.stream.flush();
      if (delta) this._handleMessage({ method: "item/agentMessage/delta", params: { ...pending.ref, delta } }, gen);
    };
    rl.on("line", (line) => {
      if (this.proc !== proc || !line.trim()) return;
      try {
        const msg = JSON.parse(line, reviver);
        const p = msg?.params;
        if (reviver && p?.threadId) {
          if (msg.method === "item/agentMessage/delta" && typeof p.delta === "string") {
            const id = JSON.stringify([p.threadId, p.itemId]);
            let pending = deltaStreams.get(id);
            if (!pending) {
              const ref = { threadId: p.threadId, turnId: p.turnId, itemId: p.itemId };
              deltaStreams.set(id, pending = { ref, stream: scrub.stream() });
            }
            p.delta = pending.stream.push(p.delta);
            if (!p.delta) return;
          } else if (msg.method === "item/completed") {
            finishDelta(JSON.stringify([p.threadId, p.itemId || p.item?.id]));
          } else if (msg.method === "turn/completed") {
            const turnId = p.turn?.id || p.turnId;
            for (const [id, { ref }] of deltaStreams) {
              if (ref.threadId === p.threadId && (!turnId || !ref.turnId || ref.turnId === turnId)) finishDelta(id);
            }
          }
        }
        this._handleMessage(msg, gen);
      } catch {}
    });
    const onDisconnect = async (reason) => {
      if (!this._detachProc(proc)) return;
      const pending = [...this._pending.values()];
      this._pending.clear();
      const stderrTail = [...this.stderrTail];
      const tail = stderrTail.slice(-3).join(" | ");
      let teardownError;
      try { await this._cleanupProc(proc, rl); }
      catch (error) { teardownError = error; }
      const err = teardownError || new Error(`codex app-server exited (${reason})${tail ? `: ${tail}` : ""}`);
      for (const p of pending) p.reject(err);
      if (!this._closed) this.emit("exit", { reason, stderrTail, procGeneration: gen, teardownError });
    };
    proc.on("error", (err) => onDisconnect(err.message));
    proc.on("exit", (code, signal) => onDisconnect(signal ? `signal=${signal}` : `code=${code}`));
    try {
      await this._rawRequest("initialize", {
        clientInfo: { name: "codex-swarm", version: PLUGIN_VERSION },
        capabilities: { experimentalApi: true, optOutNotificationMethods: OPT_OUT_NOTIFICATIONS },
      }, 15_000);
      if (this._closed || this.proc !== proc) throw new Error("AppServerClient closed during startup");
      this._send({ jsonrpc: "2.0", method: "initialized", params: {} });
      this.ready = true;
    } catch (err) {
      if (this._detachProc(proc)) await this._cleanupProc(proc, rl);
      throw err;
    }
  }

  _send(obj) {
    if (!this.proc?.stdin?.writable) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + "\n"); return true; } catch { return false; }
  }

  _rawRequest(method, params, timeoutMs) {
    if (this._closed) return Promise.reject(new Error("AppServerClient is closed"));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Disconnect takes ownership of pending requests until it has
        // verified process-tree shutdown. A timer cannot settle them early.
        if (this._pending.delete(id)) reject(new Error(`RPC timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this._pending.set(id, { method, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      if (!this._send({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(new Error(`codex app-server stdin is not writable for ${method}`));
      }
    });
  }

  async _handleToolCall(id, params) {
    try {
      const res = this.onToolCall ? await this.onToolCall(params) : { text: "No tool handler", success: false };
      const contentItems = Array.isArray(res?.contentItems)
        ? res.contentItems
        : [{ type: "inputText", text: typeof res === "string" ? res : String(res?.text ?? JSON.stringify(res ?? {})) }];
      this._send({ jsonrpc: "2.0", id, result: { contentItems, success: res?.success !== false } });
    } catch (err) {
      this._send({ jsonrpc: "2.0", id, result: { contentItems: [{ type: "inputText", text: `Error: ${err?.message || String(err)}` }], success: false } });
    }
  }

  _handleMessage(msg, procGeneration = this.procGeneration) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id != null && typeof msg.method === "string") {
      if (msg.method === "item/tool/call") void this._handleToolCall(msg.id, msg.params);
      else this._send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported server request: ${msg.method}` } });
      return;
    }
    if (msg.id != null) {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      if (!msg.error) return p.resolve(msg.result);
      const err = Object.assign(new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`), { rpcError: msg.error, code: msg.error.code });
      return p.reject(err);
    }
    if (typeof msg.method === "string") {
      const meta = { procGeneration };
      this.emit("notification", msg, meta);
      if (msg.method !== "error" || this.listenerCount("error") > 0) this.emit(msg.method, msg.params, meta);
    }
  }

  async request(method, params = {}, timeoutMs = this.requestTimeoutMs, beforeSend = null) {
    await this.ensureReady();
    beforeSend?.();
    return this._rawRequest(method, params, timeoutMs);
  }

  async _openThread(method, params, { optionalKeys = [] } = {}) {
    const clean = omitEmpty(params);
    const isolated = isolatedProvider(clean.modelProvider);
    if (isolated) {
      clean.modelProvider = isolated;
      if (isolated !== this._isolatedProvider) {
        await this.ensureEnv(resolveProviderEnv(isolated).env, { modelProvider: isolated, canRestart: !this.loadedThreads.size });
      }
    }
    let res;
    try {
      res = await this.request(method, clean);
    } catch (err) {
      // Older app-servers may reject newer optional params (e.g. excludeTurns): retry once without them.
      const present = optionalKeys.filter((k) => Object.hasOwn(clean, k));
      const looksUnsupported = /unknown field|unexpected (?:field|argument)|invalid params|deserializ/i.test(String(err?.message || "")) || err?.code === -32602;
      if (!present.length || !looksUnsupported) throw err;
      for (const k of present) delete clean[k];
      res = await this.request(method, clean);
    }
    const threadId = res?.thread?.id || res?.threadId;
    const modelProvider = res?.modelProvider ?? res?.thread?.modelProvider ?? null;
    try {
      assertThreadProvider(params.modelProvider, { modelProvider: res?.modelProvider, thread: res?.thread, threadId: res?.threadId });
      if (!this.acceptsProvider(modelProvider)) throw new Error("Codex returned a thread for a different provider client.");
      if (!threadId || (method === "thread/resume" && params.threadId !== threadId)
          || (method === "thread/fork" && params.threadId === threadId)) {
        throw new Error("Codex did not return the expected worker thread.");
      }
    } catch (error) {
      if (method === "thread/resume") {
        this.loadedThreads.delete(params.threadId);
        this._threadOwnership.delete(params.threadId);
      }
      throw error;
    }
    this.loadedThreads.add(threadId);
    this._threadOwnership.set(threadId, { modelProvider, thread: { id: threadId, modelProvider: res.thread?.modelProvider } });
    return {
      threadId, model: res.model || params.model || null, modelProvider,
      reasoningEffort: res.reasoningEffort ?? null, sandbox: res.sandbox, procGeneration: this.procGeneration, raw: res,
    };
  }

  async startThread({ cwd, sandbox = "read-only", model = null, modelProvider = null, developerInstructions = null, dynamicTools = null, approvalPolicy = "never", config = null, ephemeral = false } = {}) {
    await this.refreshIfAuthChanged();
    return this._openThread("thread/start", { cwd, sandbox, approvalPolicy, model, modelProvider, developerInstructions, dynamicTools, config, ...(ephemeral ? { ephemeral: true } : {}) });
  }
  forkThread({ threadId, cwd = null, sandbox = null, model = null, modelProvider = null, config = null, developerInstructions = null, approvalPolicy = "never", excludeTurns = true }) {
    return this._openThread("thread/fork", {
      threadId, cwd, sandbox, model, modelProvider, config, developerInstructions, approvalPolicy, ...(excludeTurns ? { excludeTurns: true } : {}),
    }, { optionalKeys: ["excludeTurns"] });
  }
  async resumeThread({ threadId, cwd = null, sandbox = null, model = null, modelProvider = null, config = null, developerInstructions = null, approvalPolicy = "never", forceModelSwap = false, excludeTurns = true }) {
    if (this.loadedThreads.has(threadId) && !forceModelSwap) {
      const ownership = this._threadOwnership.get(threadId);
      assertThreadProvider(modelProvider, ownership);
      return { threadId, ...ownership, reused: true, procGeneration: this.procGeneration };
    }
    return {
      ...(await this._openThread("thread/resume", {
        threadId, cwd, sandbox, model, modelProvider, config, developerInstructions, approvalPolicy, ...(excludeTurns ? { excludeTurns: true } : {}),
      }, { optionalKeys: ["excludeTurns"] })),
      reused: false,
    };
  }
  async deleteThread(threadId) {
    const res = await this.request("thread/delete", { threadId }, 15_000);
    if (res === false || res?.success === false || res?.deleted === false) {
      throw new Error("Codex thread deletion could not be verified.");
    }
    this.loadedThreads.delete(threadId);
    this._threadOwnership.delete(threadId);
    return res;
  }
  async startTurn({ threadId, text, input = null, model = null, modelProvider = null, effort = null, sandboxPolicy = null, approvalPolicy = null }) {
    const provider = normalizeProviderId(modelProvider);
    const ownership = this._threadOwnership.get(threadId);
    assertThreadProvider(provider, ownership);
    const resolvedEffort = effort
      ? resolveCodexEffort(effort, model, { codexHome: this.codexHome, modelProvider: provider })
      : effort;
    const params = omitEmpty({ threadId, input: input || [{ type: "text", text }], model, effort: resolvedEffort, sandboxPolicy, approvalPolicy });
    const start = { threadId, completed: new Set() };
    this._turnStarts.add(start);
    let res;
    try {
      res = await this.request("turn/start", params, this.requestTimeoutMs, () => {
        // ensureReady can reconnect between validation and sending the prompt.
        if (this._threadOwnership.get(threadId) !== ownership || !this.acceptsProvider(provider)) {
          throw new Error("Codex thread ownership changed before turn/start. Resume the thread before retrying.");
        }
      });
      const turn = res.turn;
      if (this._turnStarts.has(start) && turn?.id && !start.completed.has(turn.id)
          && !["completed", "failed", "interrupted"].includes(turn.status)) {
        this._activeTurns.set(threadId, turn.id);
      }
    } finally {
      this._turnStarts.delete(start);
    }
    return {
      turnId: res.turn?.id,
      turn: res.turn,
      sentEffort: resolvedEffort ?? null,
      observedEffort: res.turn?.effort ?? res.turn?.reasoningEffort ?? res.effort ?? res.reasoningEffort ?? null,
    };
  }
  steerTurn({ threadId, expectedTurnId, text, input = null }) {
    return this.request("turn/steer", { threadId, expectedTurnId, input: input || [{ type: "text", text }] });
  }
  interruptTurn({ threadId, turnId }) {
    return this.request("turn/interrupt", { threadId, turnId }, 15_000);
  }

  async _listLiveModels({ all, codexHome, modelProvider = null, fresh }) {
    const cacheKey = `${codexHome || ""}|${all ? 1 : 0}|${modelProvider || "default"}`;
    const hit = this._modelCache.get(cacheKey);
    if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.models;
    const out = [];
    let cursor = null, proc = this.proc;
    for (let page = 0; page < 5; page++) {
      const live = await this.request("model/list", { includeHidden: Boolean(all), limit: 100, ...(cursor ? { cursor } : {}) }, 10_000);
      if (proc && this.proc !== proc) throw accountChangedError();
      proc = this.proc;
      out.push(...(Array.isArray(live?.data) ? live.data : []));
      cursor = live?.nextCursor || null;
      if (!cursor) break;
    }
    this._modelCache.set(cacheKey, { at: Date.now(), models: out });
    return out;
  }

  async _recoverAuthRead(error, proc) {
    if (this._closed) return false;
    // A concurrent refresh can interrupt this read or finish before its reply.
    if (error?.code === "CODEX_AUTH_CHANGED") {
      if (this._refreshing) await this._refreshing;
      return Boolean(this.proc);
    }
    if (!isUnauthorized(error) || this.hasActiveTurns()) return false;
    if (!proc || proc === this.proc) await this.refreshIfAuthChanged({ force: true });
    else if (this._refreshing) await this._refreshing;
    return true;
  }

  _readRateLimits() {
    // Only coalesce simultaneous reads. Each subsequent poll still sees fresh usage.
    if (!this._rateLimitCache) {
      const proc = this.proc;
      const pending = this.request("account/rateLimits/read", {}, 3_000)
        .then((result) => {
          if (proc && this.proc !== proc) throw accountChangedError();
          return result?.rateLimits ?? null;
        })
        .finally(() => { if (this._rateLimitCache === pending) this._rateLimitCache = null; });
      this._rateLimitCache = pending;
    }
    return this._rateLimitCache;
  }

  async readRateLimits() {
    await this.refreshIfAuthChanged();
    const proc = this.proc;
    try { return await this._readRateLimits(); }
    catch (err) {
      if (!await this._recoverAuthRead(err, proc)) throw err;
      return this._readRateLimits();
    }
  }

  async listModels({ all = false, codexHome = this.codexHome, modelProvider = null, fresh = false, includePresets = true } = {}) {
    const provider = modelProvider ? normalizeProviderId(modelProvider) : null;
    const presetRows = () => listProviderPresets()
      .filter((p) => !provider || p.modelProvider === provider)
      .map((p) => ({
        slug: p.slug, displayName: p.displayName, description: p.description, isGroup: false, isDefault: false,
        reasoningLevels: p.supportedReasoningEfforts || [], modelProvider: p.modelProvider, preset: true,
      }));
    if (provider) {
      // Custom providers: Codex model/list only reports the built-in catalog; expose curated presets.
      return { defaultModel: null, modelProvider: provider, models: presetRows(), rateLimits: null, quotaNote: null };
    }
    await this.refreshIfAuthChanged();
    // Retry the whole live catalog once, including pagination, so quota and
    // models cannot come from different accounts after a 401 on either RPC.
    let liveModels, rateLimits = null, quotaNote = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const proc = this.proc;
      try {
        liveModels = await this._listLiveModels({ all, codexHome, fresh: fresh || attempt > 0 });
        // A cache hit can resolve just as another caller replaces the child.
        if (proc && this.proc !== proc) throw accountChangedError();
      } catch (err) {
        if (!attempt && await this._recoverAuthRead(err, proc)) continue;
        liveModels = []; // Fall back to the local catalog.
      }
      const rateProc = this.proc;
      try { rateLimits = await this._readRateLimits(); }
      catch (err) {
        if (!attempt && await this._recoverAuthRead(err, rateProc)) continue;
        const firstLine = String(err.message || "unavailable").split(/\r?\n/)[0].slice(0, 120);
        quotaNote = `rateLimits unavailable (${firstLine})`;
      }
      break;
    }
    const local = listLocalModels({ codexHome });
    const bySlug = new Map(local.models.map((m) => [m.slug, { ...m }]));
    for (const m of liveModels) {
      const slug = m?.model || m?.id;
      if (typeof slug !== "string" || !slug) continue;
      const levels = Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts.map((e) => e?.reasoningEffort).filter(Boolean) : [];
      const cur = bySlug.get(slug);
      bySlug.set(slug, {
        slug, displayName: cur?.displayName || m.displayName || slug, description: cur?.description || m.description || "",
        isGroup: cur?.isGroup ?? /^(?:auto|group)\//.test(slug),
        isDefault: local.defaultModel ? local.defaultModel === slug : Boolean(m.isDefault),
        reasoningLevels: levels.length ? levels : (cur?.reasoningLevels || []),
      });
    }
    if (includePresets) {
      const ready = new Set(getProviderStatus().filter((p) => p.configured).map((p) => p.id));
      for (const p of presetRows()) if (ready.has(p.modelProvider) && !bySlug.has(p.slug)) bySlug.set(p.slug, p);
    }
    return { defaultModel: local.defaultModel, models: [...bySlug.values()], rateLimits, quotaNote };
  }

  async close({ permanent = true } = {}) {
    if (permanent) this._closed = true;
    this._refreshing = null;
    const prev = this._detachProc();
    this._extraEnv = {};
    this._spawnEnvKeys.clear();
    for (const p of this._pending.values()) p.reject(new Error("AppServerClient closed"));
    this._pending.clear();
    await Promise.all([this.finishTeardown(), prev && this._cleanupProc(prev.proc, prev.rl)]);
  }
}
