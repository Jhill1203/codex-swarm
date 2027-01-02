import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GEMINI_MODELS, geminiRedactor, redactSecrets } from "../providers.mjs";
import { cleanupTempFile, createJsonlParser, finishWorkerJob, killProcessTree, resolveBinaryPlan, scopedChildEnv, spawnResolved } from "./index.mjs";

const BRIDGE = fileURLToPath(new URL("../bridge-mcp.mjs", import.meta.url));
const APPROVAL = Object.freeze({ "read-only": "plan", "workspace-write": "auto_edit", "danger-full-access": "yolo" });
const isRecord = (v) => v && typeof v === "object" && !Array.isArray(v);

export function buildGeminiArgs({ model, sandbox = "read-only", threadId, pure, modelReset } = {}) {
  if (!Object.hasOwn(APPROVAL, sandbox)) throw new Error("Invalid Gemini sandbox: " + sandbox);
  const args = ["--output-format", "stream-json", "--approval-mode", APPROVAL[sandbox]];
  if (model) args.push("--model", model);
  if (!pure && !modelReset && threadId) args.push("--resume", threadId);
  return args;
}

function readSystemSettings(env, cwd) {
  const explicit = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  const file = explicit ? path.resolve(cwd || process.cwd(), explicit) : (process.platform === "win32"
    ? path.join(env.ProgramData || "C:\\ProgramData", "gemini-cli", "settings.json")
    : process.platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json" : "/etc/gemini-cli/settings.json");
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (!explicit && error.code === "ENOENT") return {};
    const source = explicit ? "GEMINI_CLI_SYSTEM_SETTINGS_PATH" : "the platform default";
    throw new Error(`Unable to read Gemini CLI system settings from ${source} as JSON (${error.code || "invalid JSON"}).`);
  }
  if (!isRecord(settings) || (Object.hasOwn(settings, "mcpServers") && !isRecord(settings.mcpServers))) {
    throw new Error("Invalid Gemini CLI system settings or mcpServers.");
  }
  return settings;
}

// Only a private, short-lived system overlay is written. Preserve every other
// server and setting, including literal environment-variable references.
function writeBridgeSettings(env, settings, socketPath, token) {
  settings.mcpServers = {
    ...settings.mcpServers,
    "codex-swarm-board": {
      command: process.execPath,
      args: [BRIDGE],
      env: { SWARM_BRIDGE_SOCK: socketPath, SWARM_BRIDGE_TOKEN: token },
      trust: true,
    },
  };
  // Preserve an inherited setting that contains an API key via Gemini CLI's
  // env expansion. Credentials themselves must never enter the temporary file.
  const keys = ["GEMINI_API_KEY", "GOOGLE_API_KEY"].filter((k) => env[k]).sort((a, b) => env[b].length - env[a].length);
  const json = JSON.stringify(settings, (_k, value) => {
    if (typeof value !== "string") return value;
    for (const key of keys) value = value.replaceAll(env[key], "${" + key + "}");
    return value;
  });
  const file = path.join(os.tmpdir(), "codex-swarm-gemini-" + crypto.randomUUID() + ".json");
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, json); } finally { fs.closeSync(fd); }
  } catch (error) {
    cleanupTempFile(file);
    throw error;
  }
  return file;
}

function normalizeUsage(stats) {
  if (!isRecord(stats)) return null;
  const count = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const inputTokens = count(stats.input_tokens);
  const outputTokens = count(stats.output_tokens);
  return {
    inputTokens, outputTokens,
    cachedInputTokens: count(stats.cached ?? stats.cached_input_tokens),
    cacheCreationTokens: count(stats.cache_creation_input_tokens),
    reasoningOutputTokens: count(stats.thoughts ?? stats.reasoning_tokens),
    totalTokens: inputTokens + outputTokens,
  };
}

function geminiError(value) {
  const detail = value?.error ?? value;
  const message = redactSecrets(String(detail?.message || value?.message || (typeof detail === "string" && detail) || "Gemini turn failed"));
  const hint = [detail?.code, detail?.type, value?.code, value?.status, message].join(" ");
  let info;
  if (/safety|blocked by policy|policy[_ -]?(?:blocked|violation)|prohibited[_ ]content|cyber[_ ]?policy/i.test(hint)) info = "safetyPolicy";
  else if (/api[_ -]?key|unauthenticated|unauthorized|authentication|permission[_ ]denied|not logged in|\b40[13]\b/i.test(hint)) info = "authentication_error";
  else if (/daily|per day|insufficient[_ ]quota|usage limit|out of credits/i.test(hint)) info = "usageLimitExceeded";
  else if (/rate[_ -]?limit|too many requests|per minute|per second|retry (?:in|after)/i.test(hint)) info = "rateLimitExceeded";
  else if (/quota|billing|usage cap/i.test(hint)) info = "usageLimitExceeded";
  else if (/resource[_ ]exhausted|\b429\b/i.test(hint)) info = "rateLimitExceeded";
  else if (/\b50[0234]\b|unavailable|overloaded/i.test(hint)) info = "serverOverloaded";
  return { message, ...(info ? { code: info, codexErrorInfo: info } : {}) };
}

function toolItem(id, name, args) {
  const ids = { id, itemId: id, toolCallId: id };
  if (["run_shell_command", "shell", "bash"].includes(name)) {
    return { ...ids, type: "commandExecution", command: String(args.command ?? args.cmd ?? "") };
  }
  if (["write_file", "replace", "edit_file"].includes(name)) {
    const file = args.file_path ?? args.path ?? args.filePath;
    return { ...ids, type: "fileChange", changes: file ? [{ path: String(file), kind: "update" }] : [] };
  }
  return { ...ids, type: "dynamicToolCall", tool: name, arguments: args };
}

// Keep protocol parsing independent of process teardown. The CLI may send
// multiple deltas, a full message snapshot, or a final line without a newline.
function createTurnStream({ onEvent, onAccepted, threadId, model, scrub }) {
  const tools = new Map();
  let nextId = 0;
  let text = "";
  let messageId = "gemini-0";
  let messageCount = 0;
  let pendingInit = null;
  let deltas = scrub.stream();
  const state = { threadId, resolvedModel: model, accepted: false, finalAnswer: "", usage: null, error: null, receivedResult: false };
  const emit = (event) => onEvent?.(event);
  // init only identifies a candidate session. A CLI can fail before it
  // consumes stdin, in which case the last confirmed session stays intact.
  const confirmSession = () => {
    if (!state.accepted || !pendingInit) return;
    const { sessionId, model } = pendingInit;
    pendingInit = null;
    if (model) state.resolvedModel = model;
    if (sessionId) {
      state.threadId = sessionId;
      emit({ type: "threadStarted", threadId: sessionId, model: state.resolvedModel });
    } else if (model) emit({ type: "resolvedModel", model });
  };
  const accept = () => {
    if (state.accepted) return;
    state.accepted = true;
    onAccepted?.();
    confirmSession();
  };
  const emitDelta = (delta) => { if (delta) emit({ type: "delta", itemId: messageId, delta }); };
  const flushMessage = (final) => {
    emitDelta(deltas.flush());
    if (text.trim()) {
      const safe = scrub(text);
      if (final) state.finalAnswer = safe;
      emit({ type: "item", phase: "completed", item: {
        id: messageId, type: "agentMessage", phase: final ? "final_answer" : "commentary", text: safe,
      } });
    }
    text = "";
    messageId = "gemini-" + (++messageCount);
  };

  const parser = createJsonlParser((msg) => {
    if (!isRecord(msg) || state.receivedResult) return;
    switch (msg.type) {
      case "init": {
        pendingInit = {
          model: msg.model ? scrub(String(msg.model)) : null,
          sessionId: msg.session_id ? scrub(String(msg.session_id)) : null,
        };
        confirmSession();
        break;
      }
      case "message": {
        if (msg.role === "user") { accept(); break; }
        if (msg.role !== "assistant" || typeof msg.content !== "string" || !msg.content) break;
        accept();
        if (msg.delta === true) {
          text += msg.content;
          emitDelta(deltas.push(msg.content));
        } else {
          text = msg.content;
          deltas = scrub.stream();
        }
        break;
      }
      case "tool_use": {
        accept();
        flushMessage(false);
        const id = String(msg.tool_id ?? msg.id ?? ("tool-" + (++nextId)));
        const params = msg.parameters ?? msg.args ?? msg.input ?? {};
        const args = isRecord(params) ? JSON.parse(JSON.stringify(params, (_k, v) => typeof v === "string" ? scrub(v) : v)) : {};
        const item = toolItem(scrub(id), scrub(String(msg.tool_name ?? msg.name ?? "tool")), args);
        tools.set(id, item);
        emit({ type: "item", phase: "started", item });
        break;
      }
      case "tool_result": {
        accept();
        const id = String(msg.tool_id ?? msg.id ?? tools.keys().next().value ?? ("tool-" + (++nextId)));
        const item = tools.get(id) || toolItem(scrub(id), String(msg.tool_name || "tool"), {});
        tools.delete(id);
        const success = !msg.error && !["error", "failed", "failure"].includes(msg.status);
        const raw = msg.output ?? msg.error?.message ?? msg.error ?? "";
        const output = scrub(typeof raw === "string" ? raw : JSON.stringify(raw));
        const result = { ...item, success, status: success ? "completed" : "failed" };
        if (item.type === "commandExecution") {
          result.aggregatedOutput = output.slice(0, 4000);
          result.exitCode = msg.exit_code ?? msg.exitCode ?? (success ? 0 : 1);
        } else if (item.type === "dynamicToolCall") {
          result.contentItems = [{ type: "text", text: output.slice(0, 400) }];
        }
        emit({ type: "item", phase: "completed", item: result });
        break;
      }
      case "error":
        if (!["warning", "warn", "info"].includes(msg.severity)) state.error = geminiError(msg);
        break;
      case "result": {
        state.receivedResult = true;
        if (msg.error || ["failed", "error", "failure"].includes(msg.status)) {
          if (msg.error || msg.message || !state.error) state.error = geminiError(msg);
        } else if (!state.error) accept();
        state.usage = normalizeUsage(msg.stats);
        if (state.usage) emit({ type: "usage", usage: state.usage, terminal: true });
        if (!state.accepted) break;
        if (typeof msg.response === "string" && msg.response.trim()) text = msg.response;
        else if (typeof msg.result === "string" && msg.result.trim()) text = msg.result;
        flushMessage(true);
        break;
      }
    }
  });
  return { parser, state };
}

export class GeminiDriver {
  constructor({ geminiBin } = {}) {
    this.harness = "gemini";
    this.supportsSteer = false;
    this.activeProcs = new Map();
    this._binOpts = { explicit: geminiBin, envVar: "CODEX_SWARM_GEMINI_BIN" };
    this._resolveBin();
  }

  _resolveBin() {
    this.plan = resolveBinaryPlan("gemini", this._binOpts);
    this.bin = this.plan.path || this.plan.requested || "gemini";
  }

  listModels() {
    return {
      harness: this.harness, defaultModel: null, defaultLabel: "(CLI default)",
      models: GEMINI_MODELS.map((slug) => ({ slug, name: slug, isDefault: false, reasoningLevels: [] })),
    };
  }

  steer() { return false; }

  _stop(entry, { exited = false } = {}) {
    if (entry.killPromise && !entry.killFailed) return entry.killPromise;
    entry.killFailed = false;
    const stop = exited ? finishWorkerJob(entry.child) : killProcessTree(entry.child);
    entry.killPromise = stop.then((stopped) => {
      if (stopped) return true;
      entry.killFailed = true;
      const error = new Error("Could not verify Gemini process tree termination. Retry worker cleanup before reusing the workspace.");
      error.code = "WORKER_TEARDOWN_FAILED";
      entry.failTeardown(error);
      throw error;
    });
    return entry.killPromise;
  }

  interrupt(workerKey) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry) return Promise.resolve(false);
    entry.interrupted = true;
    return this._stop(entry);
  }

  async cleanupWorker(workerKey) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry) return;
    await this.interrupt(workerKey);
    cleanupTempFile(entry.settings);
    if (entry.finished && this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
  }

  async close() {
    await Promise.all([...this.activeProcs.keys()].map((key) => this.cleanupWorker(key)));
  }

  async runTurn({
    workerKey, cwd, sandbox, model = null, threadId = null, pure = false, modelReset = false,
    prompt, instructions, bridgeSocketPath, bridgeToken, extraEnv, signal, onEvent, onAccepted,
  }) {
    const resume = !pure && !modelReset && threadId ? threadId : null;
    const fail = (error) => ({ status: "failed", error: geminiError(error), threadId: resume, finalAnswer: "", usage: null });
    if (signal?.aborted) return { status: "interrupted", error: null, threadId: resume, finalAnswer: "", usage: null };
    if (this.activeProcs.has(workerKey)) return fail("Gemini already has a live turn for this worker.");
    this._resolveBin();
    if (!this.plan.available) return fail("Gemini CLI is not available: " + this.plan.reason);
    const args = buildGeminiArgs({ model, sandbox, threadId: resume });
    const input = !resume && instructions ? instructions + "\n\n" + prompt : String(prompt ?? "");
    const env = scopedChildEnv("gemini", extraEnv);
    const scrub = geminiRedactor(env, bridgeToken);
    const { parser, state } = createTurnStream({ onEvent, onAccepted, threadId: resume, model, scrub });
    let settings;
    let entry;
    // runTurn awaits the same stop promise before it can release the worker.
    const abort = () => { void this.interrupt(workerKey).catch(() => {}); };
    try {
      const inherited = readSystemSettings(env, cwd);
      if (!pure && bridgeSocketPath && bridgeToken) {
        settings = writeBridgeSettings(env, inherited, bridgeSocketPath, bridgeToken);
        env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = settings;
      }
      const child = spawnResolved(this.plan, args, { cwd, env, windowsJob: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      entry = { child, settings, interrupted: false, killPromise: null, killFailed: false, finished: false };
      this.activeProcs.set(workerKey, entry);
      let stderr = "";
      const diagnostics = scrub.stream();
      let inputError = null;
      const exited = new Promise((resolve) => {
        entry.failTeardown = (error) => resolve({ error });
        child.once("error", (error) => resolve({ error }));
        child.once("close", (code, sig) => resolve({ code, sig }));
      });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (entry.finished || (inputError && !state.accepted)) return;
        try { parser.push(chunk); }
        catch (error) {
          state.error = geminiError(error);
          void this._stop(entry).catch(() => {});
        }
      });
      child.stderr.on("data", (chunk) => { stderr = (stderr + diagnostics.push(chunk)).slice(-8000); });
      child.stdin.on("error", (error) => { inputError = error; });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else child.stdin.end(input);
      const { code, sig, error } = await exited;
      await (entry.killPromise || this._stop(entry, { exited: true }));
      if (!inputError || state.accepted) parser.flush();
      stderr += diagnostics.flush();
      const interrupted = entry.interrupted || signal?.aborted;
      if (!interrupted && !state.error && (error || code !== 0 || !state.receivedResult)) {
        state.error = geminiError(error || scrub(stderr.trim()) || inputError ||
          ("Gemini exited without a successful result (exit " + (sig || code) + ")."));
      }
      if (state.error) state.error.message = scrub(state.error.message);
      return {
        status: interrupted ? "interrupted" : state.error ? "failed" : "completed",
        error: interrupted ? null : state.error, threadId: state.threadId, resolvedModel: state.resolvedModel,
        accepted: state.accepted, finalAnswer: state.finalAnswer, usage: state.usage,
      };
    } catch (error) {
      if (error.code === "WORKER_TEARDOWN_FAILED") {
        return { ...fail(error), error: { code: error.code, message: error.message } };
      }
      if (entry) await this.interrupt(workerKey);
      return fail(error);
    } finally {
      signal?.removeEventListener("abort", abort);
      if (entry) entry.finished = true;
      // A failed tree stop keeps its handle for explicit cleanup/close retry.
      if (!entry?.killFailed && this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
      cleanupTempFile(settings);
    }
  }
}
