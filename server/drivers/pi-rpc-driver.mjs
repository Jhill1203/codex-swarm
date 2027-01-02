import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupTempFile,
  createJsonlParser,
  describeLaunch,
  isCmdSafeArg,
  killProcessTree,
  normalizeEffortForHarness,
  promptFileThreshold,
  resolveBinaryPlan,
  accessEnv,
  scopedChildEnv,
  spawnResolved,
  writeTempPromptFile,
} from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PI_BOARD_EXT_PATH = path.resolve(__dirname, "pi-board-ext.mjs");

const MODELS_CACHE_TTL_MS = 30_000;
const MODELS_ERROR_TTL_MS = 5_000;
// Fallback when only legacy `agent_end` is observed (no explicit settle event ever seen from this process).
const LEGACY_SETTLE_GRACE_MS = 750;
// Safety net when the process is known to emit settle events but this one never arrived.
const MODERN_SETTLE_SAFETY_MS = 30_000;

function normalizePiUsage(u) {
  if (!u || typeof u !== "object") return null;
  const rawInput = Number(u.input || u.inputTokens || 0);
  const cacheRead = Number(u.cacheRead || u.cachedInputTokens || 0);
  const cacheWrite = Number(u.cacheWrite || u.cacheCreationTokens || u.cache_creation_input_tokens || 0);
  const inputTokens = rawInput + cacheRead + cacheWrite;
  const outputTokens = Number(u.output || u.outputTokens || 0);
  const totalTokens = Number(u.totalTokens || (inputTokens + outputTokens));
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return null;
  return {
    inputTokens,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    outputTokens,
    reasoningOutputTokens: Number(u.reasoningOutputTokens || 0),
    totalTokens,
  };
}

function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/** Combine `modelProvider` + `model` unless the model is already qualified with that provider (or alias). */
export function qualifyModel(model, modelProvider) {
  const m = typeof model === "string" ? model.trim() : "";
  const p = typeof modelProvider === "string" ? modelProvider.trim() : "";
  if (!m) return "";
  if (!p) return m;
  const pLower = p.toLowerCase();
  const mLower = m.toLowerCase();
  if (mLower.startsWith(`${pLower}/`)) return m;
  if ((pLower === "hf" || pLower === "huggingface") && mLower.startsWith("huggingface/")) {
    return `${p}/${m.slice("huggingface/".length)}`;
  }
  if ((pLower === "hf" || pLower === "huggingface") && mLower.startsWith("hf/")) {
    return `${p}/${m.slice("hf/".length)}`;
  }
  return `${p}/${m}`;
}

/**
 * Clone an OMP session file into a fresh path and rewrite any first-line session header id/sessionId
 * so the forked session cannot collide with the parent by either file path or session ID.
 */
function cloneOmpSessionFile(parentFile, forkedFile) {
  const raw = fs.readFileSync(parentFile, "utf8");
  const nl = raw.indexOf("\n");
  const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
  const rest = nl >= 0 ? raw.slice(nl) : "";
  try {
    const header = JSON.parse(firstLine);
    if (header && typeof header === "object") {
      const freshId = crypto.randomUUID();
      let changed = false;
      if (typeof header.sessionId === "string") { header.sessionId = freshId; changed = true; }
      if (header.type === "session" && typeof header.id === "string") { header.id = freshId; changed = true; }
      if (changed) {
        header.parentSession = parentFile;
        fs.writeFileSync(forkedFile, JSON.stringify(header) + rest, { encoding: "utf8", mode: 0o600 });
        return;
      }
    }
  } catch {}
  fs.copyFileSync(parentFile, forkedFile);
}

function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function hashEnvEntries(extraEnv) {
  if (!extraEnv || typeof extraEnv !== "object") return "";
  const entries = Object.entries(extraEnv)
    .filter(([k]) => typeof k === "string" && k)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return "";
  return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function findSessionFileById(dir, id) {
  if (!dir || !id) return null;
  const walk = (d, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isFile() && e.name.includes(id) && /\.jsonl?$/i.test(e.name)) return p;
    }
    if (depth > 0) {
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const hit = walk(path.join(d, e.name), depth - 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(dir, 2);
}

function buildPiRpcArgs({
  harness,
  sessionDir,
  sandbox,
  model,
  modelProvider,
  effort,
  pure,
  resumeSession,
  forkSession,
  instructions,
  instructionsFile,
  hasBridge,
}) {
  const isOmp = harness === "omp";
  const args = isOmp ? ["--mode=rpc", "--no-ui"] : ["--mode", "rpc"];

  // Sandbox / tool restriction
  if (sandbox === "read-only") {
    if (isOmp) {
      args.push("--tools=read,grep,glob");
    } else {
      // Collaborative read-only Pi workers still need the board tools to talk to the swarm.
      const tools = ["read", "grep", "find", "ls"];
      if (!pure && hasBridge) tools.push("post_message", "read_board", "swarm");
      args.push("--tools", tools.join(","));
    }
  }

  // Model & thinking level
  const qualified = qualifyModel(model, modelProvider);
  if (qualified) {
    if (isOmp) args.push(`--model=${qualified}`);
    else args.push("--model", qualified);
  }
  const thinking = normalizeEffortForHarness(harness, effort);
  if (thinking) {
    if (isOmp) args.push(`--thinking=${thinking}`);
    else args.push("--thinking", thinking);
  }

  // Pure zero-memory mode vs persistent collaborative session
  if (pure) {
    if (isOmp) {
      args.push("--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-pty");
    } else {
      args.push("--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-approve");
    }
  } else {
    if (sessionDir) {
      fs.mkdirSync(sessionDir, { recursive: true });
      if (isOmp) args.push(`--session-dir=${sessionDir}`);
      else args.push("--session-dir", sessionDir);
    }
    if (hasBridge) {
      // Load ONLY our board bridge extension to avoid noisy interactive extensions in headless RPC mode.
      args.push("--no-extensions", "-e", PI_BOARD_EXT_PATH);
    } else {
      args.push("--no-extensions");
    }
    if (resumeSession) {
      if (isOmp) {
        args.push(`--resume=${resumeSession}`);
      } else if (forkSession) {
        args.push("--fork", resumeSession);
      } else {
        args.push("--session", resumeSession);
      }
    }
  }

  const promptValue = instructionsFile || instructions;
  if (promptValue) {
    if (isOmp) args.push(`--append-system-prompt=${promptValue}`);
    else args.push("--append-system-prompt", promptValue);
  }

  return args;
}

class RpcWorkerProc {
  constructor({ harness, plan, args, cwd, env, tempFiles = [] }) {
    this.harness = harness;
    this.plan = plan;
    this.args = args;
    this.cwd = cwd;
    this.stderr = "";
    this.reqSeq = 0;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.onNotification = null;
    this.onClosed = null;
    this.closed = false;
    this.quarantined = false;
    this.settleProtocol = false; // true once this process has shown explicit settle events
    this.killPromise = null;
    this.tempFiles = tempFiles;
    this._resolveReady = null;
    this.readyPromise = new Promise((resolve) => {
      let readyTimer = null;
      this._resolveReady = () => {
        if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
        resolve();
      };
      if (harness === "omp") {
        readyTimer = setTimeout(this._resolveReady, 8000);
        readyTimer.unref?.();
      } else {
        this._resolveReady();
      }
    });

    try {
      this.child = spawnResolved(plan, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });
    } catch (err) {
      this.child = null;
      this.spawnError = err;
      this.closed = true;
      this.#cleanupTemp();
      this._resolveReady?.();
      return;
    }
    this.child.stdin.on("error", () => {});
    this.parser = createJsonlParser((msg) => this.#handleMessage(msg));
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => this.parser.push(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
      if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000);
    });
    this.child.on("close", (code, sig) => {
      // Flush trailing stdout BEFORE failing pending requests so a final response is not lost.
      try { this.parser.flush(); } catch {}
      this.closed = true;
      this._resolveReady?.();
      const err = new Error(`${this.harness} rpc exited (${code ?? sig ?? "closed"})${this.stderr.trim() ? `: ${this.stderr.trim().slice(0, 300)}` : ""}`);
      this.#rejectAll(err);
      this.#cleanupTemp();
      try { this.onClosed?.(); } catch {}
      try { this.onNotification?.({ type: "_exit", code, signal: sig, stderr: this.stderr }); } catch {}
    });
    this.child.on("error", (err) => {
      this.closed = true;
      this._resolveReady?.();
      this.#rejectAll(err);
      this.#cleanupTemp();
      try { this.onClosed?.(); } catch {}
      try { this.onNotification?.({ type: "_exit", error: err, stderr: this.stderr }); } catch {}
    });
  }

  #cleanupTemp() {
    for (const f of this.tempFiles.splice(0)) cleanupTempFile(f);
  }

  #rejectAll(err) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  get usable() {
    return !this.closed && !this.quarantined && Boolean(this.child);
  }

  #handleMessage(msg) {
    if (msg.type === "ready") {
      if (this.harness === "omp" && (msg.protocolVersion !== undefined || Array.isArray(msg.supportedProtocolVersions))) {
        this.settleProtocol = true;
      }
      this._resolveReady?.();
      return;
    }
    if (msg.type === "response" && msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      try { p.onResponse?.(msg); } catch {}
      p.resolve(msg);
      return;
    }
    try { this.onNotification?.(msg); } catch {}
  }

  nextId() {
    return `r${++this.reqSeq}`;
  }

  /** `opts.id` lets callers reserve the request id BEFORE sending; `opts.quarantine=false` keeps the proc on timeout. */
  request(payload, timeoutMs = 15_000, opts = {}) {
    const stdin = this.child?.stdin;
    if (this.closed || this.quarantined || !stdin || stdin.destroyed || !stdin.writable) {
      const detail = this.spawnError?.message || this.stderr.trim().slice(0, 300);
      return Promise.reject(new Error(`${this.harness} rpc process is closed${detail ? `: ${detail}` : "."}`));
    }
    const id = opts.id || this.nextId();
    const quarantine = opts.quarantine !== false;
    const onResponse = typeof opts.onResponse === "function" ? opts.onResponse : null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`${this.harness} rpc "${payload.type}" timed out after ${timeoutMs}ms`);
        err.code = "RPC_TIMEOUT";
        if (quarantine) {
          // An unresponsive process is never reused.
          this.quarantined = true;
          void this.close();
        }
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, onResponse });
      try {
        stdin.write(JSON.stringify({ id, ...payload }) + "\n", (err) => {
          if (!err) return;
          if (this.pending.delete(id)) {
            clearTimeout(timer);
            reject(err);
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.quarantined = true;
    if (this.killPromise) return this.killPromise;
    this.closed = true;
    this._resolveReady?.();
    this.#rejectAll(new Error(`${this.harness} rpc closed`));
    if (!this.child) {
      this.#cleanupTemp();
      return Promise.resolve(true);
    }
    try { this.child.stdin.end(); } catch {}
    this.killPromise = killProcessTree(this.child, { graceMs: 1500, signal: "SIGTERM" })
      .catch(() => false)
      .finally(() => this.#cleanupTemp());
    try { this.onClosed?.(); } catch {}
    return this.killPromise;
  }
}

/**
 * Shared JSONL RPC driver powering BOTH Pi (`pi --mode rpc`) and
 * Oh My Pi (`omp --mode=rpc --no-ui`) workers.
 */
export class PiRpcDriver {
  constructor(harness, opts = {}) {
    if (harness !== "pi" && harness !== "omp") throw new Error(`Unsupported PiRpcDriver harness "${harness}".`);
    this.harness = harness;
    this.supportsSteer = true;
    this._binOpts = {
      explicit: harness === "omp" ? opts.ompBin : opts.piBin,
      envVar: harness === "omp" ? "OMP_BIN" : "PI_BIN",
    };
    this.plan = resolveBinaryPlan(harness, this._binOpts);
    this.bin = this.plan.path || this.plan.requested || harness;
    this.procs = new Map(); // workerKey -> RpcWorkerProc
    this.activeTurns = new Map(); // workerKey -> { proc, finish, aborted, ... }
    this._modelsCache = null;
    this._modelsInflight = null;
  }

  /** Re-resolve lazily so installing pi/omp later works without restarting the MCP server. */
  _ensurePlan() {
    if (!this.plan.available || (this.plan.path && !fs.existsSync(this.plan.path))) {
      this.plan = resolveBinaryPlan(this.harness, this._binOpts);
      this.bin = this.plan.path || this.plan.requested || this.harness;
    }
    return this.plan;
  }

  _probeModels() {
    const plan = this._ensurePlan();
    const key = `${plan.available ? "1" : "0"}:${plan.path || plan.requested || ""}`;
    const now = Date.now();
    const c = this._modelsCache;
    if (c && c.key === key && now - c.at < (c.value.error ? MODELS_ERROR_TTL_MS : MODELS_CACHE_TTL_MS)) return Promise.resolve(c.value);
    if (this._modelsInflight && this._modelsInflight.key === key) return this._modelsInflight.promise;
    const promise = (async () => {
      const value = await this._runModelsProbe(plan);
      this._modelsCache = { key, at: Date.now(), value };
      return value;
    })().finally(() => {
      if (this._modelsInflight?.promise === promise) this._modelsInflight = null;
    });
    this._modelsInflight = { key, promise };
    return promise;
  }

  async _runModelsProbe(plan) {
    if (!plan.available) return { defModelObj: null, rawModels: [], error: `${this.harness} CLI is not available: ${plan.reason || "binary not found"}` };
    const args = this.harness === "omp"
      ? ["--mode=rpc", "--no-ui", "--no-session", "--no-extensions"]
      : ["--mode", "rpc", "--no-session", "--no-extensions"];
    const proc = new RpcWorkerProc({ harness: this.harness, plan, args, cwd: process.cwd(), env: scopedChildEnv(this.harness) });
    try {
      await proc.readyPromise;
      const errors = [];
      const [stateRes, modelsRes] = await Promise.all([
        proc.request({ type: "get_state" }, 8_000).catch((e) => { errors.push(`get_state: ${e.message}`); return null; }),
        proc.request({ type: "get_available_models" }, 8_000).catch((e) => { errors.push(`get_available_models: ${e.message}`); return null; }),
      ]);
      let defModelObj = stateRes?.data?.model || null;
      if (typeof defModelObj === "string") {
        const i = defModelObj.indexOf("/");
        defModelObj = i > 0 ? { provider: defModelObj.slice(0, i), id: defModelObj.slice(i + 1) } : { provider: null, id: defModelObj };
      }
      let rawModels = [];
      let error = null;
      if (modelsRes && modelsRes.success === false) {
        error = `get_available_models failed: ${modelsRes.error || "unknown error"}`;
      } else if (modelsRes) {
        rawModels = Array.isArray(modelsRes.data?.models) ? modelsRes.data.models : [];
      } else {
        error = errors.find((e) => e.startsWith("get_available_models")) || `${this.harness} did not return a model list`;
      }
      return { defModelObj, rawModels, error };
    } catch (err) {
      return { defModelObj: null, rawModels: [], error: err.message };
    } finally {
      void proc.close();
    }
  }

  async listModels({ all = false, modelProvider = null } = {}) {
    const probe = await this._probeModels();
    const defModelObj = probe.defModelObj;
    const defModel = defModelObj?.provider && defModelObj?.id
      ? `${defModelObj.provider}/${defModelObj.id}`
      : (defModelObj?.id || null);
    const normFilterProvider = typeof modelProvider === "string" && modelProvider.trim()
      ? (["huggingface", "hugging-face"].includes(modelProvider.trim().toLowerCase()) ? "hf" : modelProvider.trim().toLowerCase())
      : null;
    const matchesFilter = (p) => {
      if (!normFilterProvider) return true;
      const lower = String(p || "").trim().toLowerCase();
      if (normFilterProvider === "hf") return lower === "hf" || lower === "huggingface" || lower === "hugging-face";
      return lower === normFilterProvider;
    };
    // isDefault must match provider + id exactly (ids collide across providers, e.g. gpt-oss on hf vs ollama).
    const idCount = new Map();
    for (const m of probe.rawModels) idCount.set(m.id, (idCount.get(m.id) || 0) + 1);
    const isDefaultModel = (m) => {
      if (!defModelObj?.id || m.id !== defModelObj.id) return false;
      if (defModelObj.provider) return (m.provider || null) === defModelObj.provider;
      return idCount.get(m.id) === 1;
    };
    const allModels = probe.rawModels
      .filter((m) => matchesFilter(m.provider))
      .map((m) => {
        const slug = m.provider ? `${m.provider}/${m.id}` : m.id;
        return {
          slug,
          id: m.id,
          provider: m.provider || null,
          name: m.name || m.id,
          isDefault: isDefaultModel(m),
          reasoningLevels: m.reasoning ? ["low", "medium", "high", "xhigh", "max"] : [],
        };
      });
    let models = allModels;
    if (!all && allModels.length > 25) {
      const defProv = defModelObj?.provider || null;
      const isGptOss = (m) => /gpt-oss/i.test(m.slug);
      const isHf = (m) => /^(hf|huggingface)$/i.test(m.provider || "");
      const isLocal = (m) => /^(ollama|lmstudio|lm-studio|local)/i.test(m.provider || "");
      const interesting = /claude|gpt|gemini|deepseek|o3|o4|qwen|llama/i;
      const picked = [];
      const seen = new Set();
      const add = (m) => {
        if (seen.has(m.slug)) return;
        seen.add(m.slug);
        picked.push(m);
      };
      for (const m of allModels) if (m.isDefault) add(m);
      for (const m of allModels) if (isGptOss(m)) add(m);
      if (normFilterProvider) {
        for (const m of allModels) if (picked.length < 48) add(m);
      } else {
        let hfCount = 0;
        for (const m of allModels) { if (isHf(m) && hfCount < 12) { add(m); hfCount++; } }
        let localCount = 0;
        for (const m of allModels) { if (isLocal(m) && localCount < 10) { add(m); localCount++; } }
        let n = 0;
        for (const m of allModels) {
          if (defProv && m.provider === defProv && n < 12) { add(m); n++; }
        }
        const perProvider = new Map();
        for (const m of allModels) {
          if (seen.has(m.slug) || !interesting.test(m.slug)) continue;
          const c = perProvider.get(m.provider) || 0;
          if (c >= 4) continue;
          perProvider.set(m.provider, c + 1);
          add(m);
        }
      }
      models = picked.slice(0, 48);
    }
    const result = {
      harness: this.harness,
      ...(normFilterProvider ? { modelProvider: normFilterProvider } : {}),
      defaultModel: defModel,
      models,
      totalAvailable: allModels.length,
    };
    if (probe.error) result.error = probe.error;
    return result;
  }

  async steer(workerKey, text) {
    const active = this.activeTurns.get(workerKey);
    if (!active?.proc || !active.proc.usable) return false;
    try {
      const res = await active.proc.request({ type: "steer", message: String(text || "") }, 5_000, { quarantine: false });
      return Boolean(res?.success);
    } catch {
      return false;
    }
  }

  async interrupt(workerKey) {
    const active = this.activeTurns.get(workerKey);
    const proc = active?.proc || this.procs.get(workerKey);
    if (active) active.aborted = true; // also covers aborts that arrive while the process is still starting
    if (!proc || !proc.usable) return Boolean(active);
    if (active && !active.forceTimer) {
      active.forceTimer = setTimeout(() => {
        if (this.activeTurns.get(workerKey) === active) {
          void proc.close();
          active.finish({ status: "interrupted", error: null });
        }
      }, 1500);
      active.forceTimer.unref?.();
    }
    try {
      await proc.request({ type: "abort" }, 3_000);
    } catch {}
    return true;
  }

  resetWorkerProcess(workerKey) {
    const proc = this.procs.get(workerKey);
    if (proc) {
      this.procs.delete(workerKey);
      return proc.close();
    }
    return Promise.resolve(true);
  }

  cleanupWorker(workerKey) {
    const active = this.activeTurns.get(workerKey);
    const activeProc = active?.proc || null;
    if (active) {
      active.aborted = true;
      active.finish({ status: "interrupted", error: null });
    }
    const kills = [];
    const mappedProc = this.procs.get(workerKey);
    if (mappedProc) {
      this.procs.delete(workerKey);
      kills.push(mappedProc.close());
    }
    if (activeProc && activeProc !== mappedProc) {
      kills.push(activeProc.close());
    }
    return kills.length ? Promise.allSettled(kills).then(() => true) : Promise.resolve(true);
  }

  async _ensureProc({
    workerKey,
    sessionDir,
    workerName,
    cwd,
    sandbox,
    model,
    modelProvider,
    effort,
    pure,
    threadId,
    forkParentThreadId,
    modelReset,
    instructions,
    bridgeSocketPath,
    bridgeToken,
    extraEnv,
  }) {
    const desiredModel = qualifyModel(model, modelProvider) || null;
    const desiredThinking = normalizeEffortForHarness(this.harness, effort) || null;
    const desiredEnvSig = hashEnvEntries(extraEnv);
    const existing = this.procs.get(workerKey);
    if (pure) {
      this.resetWorkerProcess(workerKey);
    } else if (modelReset && existing && existing.usable) {
      const cfg = existing.launchConfig;
      const sameCwd = !cwd || !cfg?.cwd || samePath(cfg.cwd, cwd);
      const sameSandbox = (cfg?.sandbox || null) === (sandbox || null);
      const sameThinking = (cfg?.thinking || null) === desiredThinking;
      const sameEnv = (cfg?.envSig || "") === desiredEnvSig;
      const sameSession = (!threadId && !cfg?.threadId)
        || (Boolean(threadId) && Boolean(cfg?.threadId) && (samePath(cfg.threadId, threadId) || cfg.threadId === threadId));
      const modelMatches = desiredModel === null
        ? cfg?.model === null
        : Boolean(
            (cfg?.model && cfg.model.toLowerCase() === desiredModel.toLowerCase())
            || (cfg?.resolvedModel && cfg.resolvedModel.toLowerCase() === desiredModel.toLowerCase())
          );
      // Avoid cold-restarting a warm Pi/OMP RPC process on an equivalent no-op model/effort swap.
      if (!(sameCwd && sameSandbox && sameThinking && sameEnv && sameSession && modelMatches)) {
        this.resetWorkerProcess(workerKey);
      }
    } else if (modelReset) {
      this.resetWorkerProcess(workerKey);
    }
    const reusable = this.procs.get(workerKey);
    if (reusable && reusable.usable) return { proc: reusable, fresh: false, forkParentRef: null };
    if (reusable) this.procs.delete(workerKey);

    const plan = this._ensurePlan();
    if (!plan.available) throw new Error(`${this.harness} CLI is not available: ${plan.reason || "binary not found"}`);

    let resumeSession = null;
    let forkSession = false;
    let forkParentRef = null;
    if (!pure) {
      if (threadId) {
        resumeSession = threadId;
      } else if (forkParentThreadId) {
        forkParentRef = forkParentThreadId;
        if (this.harness === "omp") {
          // OMP has no native fork: clone the parent's session file so the fork never mutates parent history.
          let parentFile = fs.existsSync(forkParentThreadId) ? forkParentThreadId : findSessionFileById(sessionDir, forkParentThreadId);
          if (!parentFile) {
            throw new Error(`Cannot fork OMP session "${forkParentThreadId}": parent session file was not found (refusing to resume and mutate the parent).`);
          }
          fs.mkdirSync(sessionDir, { recursive: true });
          const forkedFile = path.join(sessionDir, `fork-${workerName}-${crypto.randomBytes(4).toString("hex")}.jsonl`);
          cloneOmpSessionFile(parentFile, forkedFile);
          resumeSession = forkedFile;
          forkParentRef = parentFile;
        } else {
          resumeSession = forkParentThreadId;
          forkSession = true;
        }
      }
    }

    const hasBridge = !pure && Boolean(bridgeSocketPath && bridgeToken);
    const env = scopedChildEnv(this.harness, {
      ...(extraEnv && typeof extraEnv === "object" ? extraEnv : {}),
      ...(hasBridge ? { SWARM_BRIDGE_SOCK: bridgeSocketPath, SWARM_BRIDGE_TOKEN: bridgeToken } : {}),
    });

    // Huge instructions go through a private temp file (Windows CreateProcess / cmd.exe argv limits).
    const tempFiles = [];
    let instructionsFile = null;
    if (instructions) {
      const unsafeForShell = describeLaunch(plan) === "cmd.exe" && !isCmdSafeArg(instructions);
      if (unsafeForShell || String(instructions).length > promptFileThreshold()) {
        instructionsFile = writeTempPromptFile(sessionDir || process.cwd(), `${this.harness}-${workerName || "worker"}`, instructions);
        tempFiles.push(instructionsFile);
      }
    }

    let proc;
    try {
      const args = buildPiRpcArgs({
        harness: this.harness,
        sessionDir: pure ? null : sessionDir,
        sandbox,
        model,
        modelProvider,
        effort,
        pure,
        resumeSession,
        forkSession,
        instructions,
        instructionsFile,
        hasBridge,
      });
      proc = new RpcWorkerProc({ harness: this.harness, plan, args, cwd, env, tempFiles });
    } catch (err) {
      for (const f of tempFiles) cleanupTempFile(f);
      throw err;
    }
    if (proc.spawnError) throw new Error(`Failed to spawn ${this.harness} (${plan.path}): ${proc.spawnError.message}`);
    proc.launchConfig = {
      model: desiredModel,
      resolvedModel: desiredModel,
      thinking: desiredThinking,
      sandbox: sandbox || null,
      cwd: cwd ? path.resolve(cwd) : null,
      threadId: resumeSession || null,
      envSig: desiredEnvSig,
    };
    proc.onClosed = () => {
      if (this.procs.get(workerKey) === proc) this.procs.delete(workerKey);
    };
    if (!pure) this.procs.set(workerKey, proc);
    await proc.readyPromise;
    return { proc, fresh: true, forkParentRef };
  }

  async runTurn({
    workerKey,
    sessionDir,
    workerName,
    cwd,
    sandbox,
    allowInternet,
    extraDirs,
    model,
    modelProvider,
    effort,
    pure,
    prompt,
    instructions,
    threadId,
    forkParentThreadId,
    modelReset,
    bridgeSocketPath,
    bridgeToken,
    extraEnv,
    signal,
    onEvent,
  }) {
    const harnessSessionDir = path.join(sessionDir, `sessions-${this.harness}`);
    const emit = (ev) => {
      try { onEvent?.(ev); } catch {}
    };

    let finalSessionRef = threadId || null;
    let resolvedModel = qualifyModel(model, modelProvider) || null;
    let finalAnswer = "";
    let lastAssistantText = "";
    let usage = null;
    let stepUsageCounted = false;
    let turnError = null;
    const activeTools = new Map();

    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    let finished = false;
    const active = {
      proc: null,
      aborted: false,
      promptId: null,
      sawAgentActivity: false,
      agentEnded: false,
      forceTimer: null,
      settleTimer: null,
      finish: (res) => {
        if (finished) return;
        finished = true;
        clearTimeout(active.forceTimer);
        clearTimeout(active.settleTimer);
        resolveDone(res);
      },
    };
    const aborted = () => active.aborted || Boolean(signal?.aborted);

    // Link abort BEFORE startup so an abort during process boot is never lost.
    const onAbort = () => { active.aborted = true; void this.interrupt(workerKey); };
    if (signal?.aborted) active.aborted = true;
    else signal?.addEventListener("abort", onAbort, { once: true });
    this.activeTurns.set(workerKey, active);

    const cleanup = (proc) => {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(active.forceTimer);
      clearTimeout(active.settleTimer);
      if (this.activeTurns.get(workerKey) === active) this.activeTurns.delete(workerKey);
      if (proc && proc.onNotification) proc.onNotification = null;
    };
    const result = (status, error = null) => ({
      status,
      error,
      finalAnswer: finalAnswer || lastAssistantText,
      threadId: finalSessionRef,
      resolvedModel,
      usage,
    });

    let proc = null;
    try {
      if (aborted()) {
        cleanup(null);
        return result("interrupted");
      }
      let fresh = false;
      let forkParentRef = null;
      try {
        ({ proc, fresh, forkParentRef } = await this._ensureProc({
          workerKey,
          sessionDir: harnessSessionDir,
          workerName,
          cwd,
          sandbox,
          model,
          modelProvider,
          effort,
          pure,
          threadId,
          forkParentThreadId,
          modelReset,
          instructions,
          bridgeSocketPath,
          bridgeToken,
          extraEnv: { ...extraEnv, ...accessEnv({ allowInternet, extraDirs }) },
        }));
      } catch (err) {
        cleanup(null);
        return result(aborted() ? "interrupted" : "failed", aborted() ? null : { message: err.message });
      }
      active.proc = proc;
      if (aborted()) {
        if (pure || fresh) {
          this.procs.delete(workerKey);
          void proc.close();
        }
        cleanup(proc);
        return result("interrupted");
      }

      // Fetch live state to capture sessionFile / sessionId & active model (and verify forks).
      try {
        const st = await proc.request({ type: "get_state" }, 8_000);
        if (st?.success && st.data) {
          const ref = st.data.sessionFile || st.data.sessionId || null;
          if (fresh && forkParentRef && !threadId) {
            const sameFile = samePath(st.data.sessionFile, forkParentRef) || samePath(ref, forkParentRef);
            const sameId = Boolean(st.data.sessionId) && (st.data.sessionId === forkParentThreadId || st.data.sessionId === forkParentRef);
            if (sameFile || sameId || ref === forkParentThreadId) {
              void proc.close();
              this.procs.delete(workerKey);
              cleanup(proc);
              return result("failed", { message: `${this.harness} fork did not produce a distinct session (still bound to parent ${forkParentThreadId}); refusing to mutate the parent.` });
            }
          }
          if (ref && ref !== finalSessionRef) {
            finalSessionRef = ref;
            emit({ type: "threadStarted", threadId: finalSessionRef });
          }
          if (proc.launchConfig && finalSessionRef) proc.launchConfig.threadId = finalSessionRef;
          const mObj = st.data.model;
          if (mObj?.id) {
            resolvedModel = mObj.provider ? `${mObj.provider}/${mObj.id}` : mObj.id;
            if (proc.launchConfig) proc.launchConfig.resolvedModel = resolvedModel;
            emit({ type: "resolvedModel", model: resolvedModel });
          }
          if (proc.launchConfig && typeof st.data.thinkingLevel === "string" && st.data.thinkingLevel.trim()) {
            proc.launchConfig.thinking = normalizeEffortForHarness(this.harness, st.data.thinkingLevel);
          }
        }
      } catch (err) {
        // A hung or dead process is quarantined, never reused.
        void proc.close();
        this.procs.delete(workerKey);
        cleanup(proc);
        return result(aborted() ? "interrupted" : "failed", aborted() ? null : { message: `${this.harness} get_state failed: ${err.message}` });
      }
      if (aborted()) {
        if (pure) void proc.close();
        cleanup(proc);
        return result("interrupted");
      }

      const addUsage = (delta) => {
        if (!delta) return;
        if (!usage) {
          usage = { ...delta };
        } else {
          usage = {
            inputTokens: usage.inputTokens + delta.inputTokens,
            cachedInputTokens: usage.cachedInputTokens + delta.cachedInputTokens,
            cacheCreationTokens: (usage.cacheCreationTokens || 0) + (delta.cacheCreationTokens || 0),
            outputTokens: usage.outputTokens + delta.outputTokens,
            reasoningOutputTokens: usage.reasoningOutputTokens + delta.reasoningOutputTokens,
            totalTokens: usage.totalTokens + delta.totalTokens,
          };
        }
        emit({ type: "usage", usage });
      };
      let toolSeq = 0;

      // Settle this turn exactly once (active.finish is idempotent).
      const settle = (override = null) => {
        if (finished) return;
        if (override) return active.finish(override);
        if (aborted()) return active.finish({ status: "interrupted", error: null });
        if (turnError) return active.finish({ status: "failed", error: turnError });
        active.finish({ status: "completed", error: null });
      };
      const noteActivity = () => {
        active.sawAgentActivity = true;
        if (active.settleTimer) {
          clearTimeout(active.settleTimer);
          active.settleTimer = null;
        }
      };
      const armLegacySettle = () => {
        clearTimeout(active.settleTimer);
        const ms = proc.settleProtocol ? MODERN_SETTLE_SAFETY_MS : LEGACY_SETTLE_GRACE_MS;
        active.settleTimer = setTimeout(() => settle(), ms);
        active.settleTimer.unref?.();
      };

      proc.onNotification = (msg) => {
        if (finished) return;

        if (msg.type === "_exit") {
          if (this.procs.get(workerKey) === proc) this.procs.delete(workerKey);
          if (aborted()) {
            settle({ status: "interrupted", error: null });
          } else {
            const detail = msg.error?.message || msg.stderr?.trim() || `${this.harness} rpc disconnected (code=${msg.code ?? "null"})`;
            settle({ status: "failed", error: { message: detail } });
          }
          return;
        }

        if (msg.type === "message_update" && msg.assistantMessageEvent) {
          noteActivity();
          const ae = msg.assistantMessageEvent;
          if (ae.type === "text_delta" && typeof ae.delta === "string") {
            emit({ type: "delta", itemId: `pi-${ae.contentIndex ?? 0}`, delta: ae.delta });
          } else if (ae.type === "text_end" && typeof ae.content === "string" && ae.content.trim()) {
            lastAssistantText = ae.content;
          }
          return;
        }

        if (msg.type === "agent_start" || msg.type === "turn_start" || msg.type === "message_start"
          || msg.type === "auto_retry_start" || msg.type === "auto_compaction_start" || msg.type === "compaction_start") {
          noteActivity();
          if (msg.type === "turn_start") stepUsageCounted = false;
          return;
        }

        // OMP prompt_result MUST be checked BEFORE generic sessionSettled checks so stale IDs and
        // error/aborted statuses are handled accurately.
        if (msg.type === "prompt_result") {
          const evtId = msg.id ?? msg.requestId ?? msg.promptId;
          if (evtId !== undefined && evtId !== null && active.promptId && evtId !== active.promptId) return;
          proc.settleProtocol = true;
          if (msg.aborted === true || msg.status === "aborted") {
            active.aborted = true;
            settle({ status: "interrupted", error: null });
            return;
          }
          if (msg.agentInvoked === false || msg.disposition === "handled") {
            settle();
            return;
          }
          if (msg.status && msg.status !== "completed" && msg.status !== "ok") {
            const errDetail = typeof msg.error === "string" ? msg.error : msg.error?.message;
            if (aborted()) settle({ status: "interrupted", error: null });
            else settle({ status: "failed", error: turnError || { message: errDetail || `${this.harness} prompt_result status=${msg.status}` } });
            return;
          }
          if (msg.sessionSettled === false) return; // explicitly deferred to a later session_settled event
          settle();
          return;
        }

        // Modern Pi (`agent_settled`) and OMP (`session_settled` / `sessionSettled`).
        if (msg.type === "agent_settled" || msg.type === "session_settled" || msg.type === "sessionSettled" || msg.sessionSettled === true) {
          const evtId = msg.id ?? msg.requestId ?? msg.promptId;
          if (evtId !== undefined && evtId !== null && active.promptId && evtId !== active.promptId) return;
          const idMatched = evtId !== undefined && evtId !== null && Boolean(active.promptId) && evtId === active.promptId;
          proc.settleProtocol = true;
          const handled = msg.disposition === "handled" || msg.agentInvoked === false;
          // Ignore stale settle events that belong to a previous turn (nothing of ours has happened yet).
          if (!idMatched && !active.sawAgentActivity && !handled && !active.promptAccepted) return;
          if (msg.aborted === true || msg.status === "aborted") active.aborted = true;
          if (msg.error && !turnError) {
            const errMsg = typeof msg.error === "string" ? msg.error : (msg.error.message || `${this.harness} error`);
            turnError = { message: errMsg, code: `${this.harness}_error` };
          }
          settle();
          return;
        }

        if (msg.type === "tool_execution_start") {
          noteActivity();
          const toolName = String(msg.toolName || msg.name || "");
          const args = msg.args || msg.arguments || {};
          const rawId = msg.toolCallId ?? msg.callId ?? msg.id ?? null;
          const itemId = rawId !== null && rawId !== "" ? String(rawId) : `${this.harness}-tool-${++toolSeq}`;
          const key = rawId !== null && rawId !== "" ? String(rawId) : toolName;
          activeTools.set(key, { id: itemId, toolName, args });
          if (toolName === "bash") {
            emit({ type: "item", phase: "started", item: { id: itemId, itemId, toolCallId: itemId, type: "commandExecution", command: String(args.command || "") } });
          } else if (/^(edit|write|ast_edit)$/i.test(toolName)) {
            const fp = args.path || args.file || "";
            emit({
              type: "item",
              phase: "started",
              item: { id: itemId, itemId, toolCallId: itemId, type: "fileChange", status: "in_progress", changes: fp ? [{ path: fp, kind: toolName.toLowerCase(), diff: "" }] : [] },
            });
          } else {
            emit({ type: "item", phase: "started", item: { id: itemId, itemId, toolCallId: itemId, type: "dynamicToolCall", tool: toolName, arguments: args } });
          }
          return;
        }

        if (msg.type === "tool_execution_end") {
          noteActivity();
          const rawId = msg.toolCallId ?? msg.callId ?? msg.id ?? null;
          const key = rawId !== null && rawId !== "" ? String(rawId) : String(msg.toolName || msg.name || "");
          const call = activeTools.get(key) || { id: rawId !== null && rawId !== "" ? String(rawId) : null, toolName: String(msg.toolName || msg.name || ""), args: {} };
          activeTools.delete(key);
          const itemId = call.id || (rawId !== null && rawId !== "" ? String(rawId) : null);
          const idFields = itemId ? { id: itemId, itemId, toolCallId: itemId } : {};
          const toolName = call.toolName;
          const isErr = Boolean(msg.isError);
          const outText = typeof msg.result === "string"
            ? msg.result
            : Array.isArray(msg.result?.content)
              ? msg.result.content.map((c) => c?.text || "").join("\n")
              : JSON.stringify(msg.result ?? "");
          if (toolName === "bash") {
            emit({
              type: "item",
              phase: "completed",
              item: {
                ...idFields,
                type: "commandExecution",
                command: String(call.args?.command || ""),
                status: isErr ? "failed" : "completed",
                exitCode: isErr ? 1 : 0,
                aggregatedOutput: outText,
              },
            });
          } else if (/^(edit|write|ast_edit)$/i.test(toolName)) {
            const fp = call.args?.path || call.args?.file || "";
            emit({
              type: "item",
              phase: "completed",
              item: {
                ...idFields,
                type: "fileChange",
                status: isErr ? "failed" : "completed",
                changes: fp ? [{ path: fp, kind: toolName.toLowerCase(), diff: outText.slice(0, 2000) }] : [],
              },
            });
          } else if (["post_message", "read_board", "swarm"].includes(toolName)) {
            emit({
              type: "item",
              phase: "completed",
              item: {
                ...idFields,
                type: "dynamicToolCall",
                tool: toolName,
                arguments: call.args,
                status: isErr ? "failed" : "completed",
                success: !isErr,
                contentItems: [{ type: "text", text: outText.slice(0, 1000) }],
              },
            });
          } else {
            emit({
              type: "item",
              phase: "completed",
              item: {
                ...idFields,
                type: "dynamicToolCall",
                tool: toolName,
                arguments: call.args,
                status: isErr ? "failed" : "completed",
                success: !isErr,
                contentItems: [{ type: "text", text: outText.slice(0, 400) }],
              },
            });
          }
          return;
        }

        if ((msg.type === "message_end" || msg.type === "turn_end") && msg.message?.role === "assistant") {
          noteActivity();
          const m = msg.message;
          const normUsage = normalizePiUsage(m.usage);
          if (msg.type === "message_end") {
            if (normUsage) {
              addUsage(normUsage);
              stepUsageCounted = true;
            }
          } else {
            if (normUsage && !stepUsageCounted) addUsage(normUsage);
            stepUsageCounted = false;
          }
          const txt = extractMessageText(m);
          if (txt.trim()) {
            lastAssistantText = txt;
            finalAnswer = txt;
            if (msg.type === "message_end") {
              emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: txt, phase: "final_answer" } });
            }
          }
          if (m.stopReason === "error") {
            turnError = { message: String(m.errorMessage || `${this.harness} model error`), code: `${this.harness}_error` };
          } else if (m.stopReason === "aborted") {
            active.aborted = true;
          } else if (["stop", "toolUse", "length"].includes(m.stopReason)) {
            turnError = null; // a later successful message means an auto-retry recovered
          }
          return;
        }

        if (msg.type === "agent_end") {
          active.agentEnded = true;
          if (!finalAnswer && Array.isArray(msg.messages)) {
            const lastAsst = [...msg.messages].reverse().find((m) => m?.role === "assistant");
            if (lastAsst) {
              const txt = extractMessageText(lastAsst);
              if (txt.trim()) finalAnswer = txt;
              if (lastAsst.stopReason === "error" && !turnError) {
                turnError = { message: String(lastAsst.errorMessage || `${this.harness} model error`), code: `${this.harness}_error` };
              }
              const u = normalizePiUsage(lastAsst.usage);
              if (u && !usage) {
                usage = u;
                emit({ type: "usage", usage: u });
              }
            }
          }
          if (aborted()) {
            settle();
          } else {
            // Legacy fallback: wait briefly for an explicit settle event (retry/compaction may follow).
            armLegacySettle();
          }
          return;
        }
      };

      // Reserve the prompt request id BEFORE sending so early prompt_result events can be matched.
      active.promptId = proc.nextId();
      try {
        const promptRes = await proc.request(
          { type: "prompt", message: String(prompt || "") },
          15_000,
          { id: active.promptId, onResponse: () => { active.promptAccepted = true; } }
        );
        active.promptAccepted = true;
        if (!promptRes?.success) {
          settle({ status: "failed", error: { message: promptRes?.error || `${this.harness} prompt rejected` } });
        } else if (promptRes.agentInvoked === false || promptRes.data?.agentInvoked === false
          || promptRes.disposition === "handled" || promptRes.data?.disposition === "handled"
          || promptRes.sessionSettled === true || promptRes.data?.sessionSettled === true) {
          // Prompt was handled without invoking the agent (e.g. extension command): nothing else will settle it.
          settle();
        }
      } catch (err) {
        if (err?.code === "RPC_TIMEOUT") this.procs.delete(workerKey);
        settle({
          status: aborted() ? "interrupted" : "failed",
          error: aborted() ? null : { message: err.message },
        });
      }

      const completed = await donePromise;
      cleanup(proc);

      if (pure) {
        void proc.close();
      } else if (completed.status === "failed" && !proc.usable) {
        this.procs.delete(workerKey);
      } else if (proc.usable && !finalSessionRef) {
        try {
          const st = await proc.request({ type: "get_state" }, 4_000);
          const ref = st?.data?.sessionFile || st?.data?.sessionId || null;
          if (ref) {
            finalSessionRef = ref;
            emit({ type: "threadStarted", threadId: finalSessionRef });
          }
        } catch {}
      }

      return {
        status: completed.status || "failed",
        error: completed.error || null,
        finalAnswer: finalAnswer || lastAssistantText,
        threadId: finalSessionRef,
        resolvedModel,
        usage,
      };
    } finally {
      cleanup(proc);
    }
  }

  async close() {
    for (const key of [...this.activeTurns.keys()]) {
      const a = this.activeTurns.get(key);
      a.aborted = true;
      a.finish({ status: "interrupted", error: null });
    }
    this.activeTurns.clear();
    const closing = [];
    for (const proc of this.procs.values()) closing.push(proc.close());
    this.procs.clear();
    await Promise.allSettled(closing);
  }
}
