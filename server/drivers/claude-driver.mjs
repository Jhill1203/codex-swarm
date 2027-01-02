import fs from "node:fs";
import os from "node:os";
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
  scopedChildEnv,
  spawnResolved,
  writeTempPromptFile,
} from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_MCP_PATH = path.resolve(__dirname, "..", "bridge-mcp.mjs");

const CLAUDE_MEM_READ_TOOLS = Object.freeze([
  "mcp__plugin_claude-mem_mcp-search__search",
  "mcp__plugin_claude-mem_mcp-search__timeline",
  "mcp__plugin_claude-mem_mcp-search__get_observations",
  "mcp__plugin_claude-mem_mcp-search__smart_search",
  "mcp__plugin_claude-mem_mcp-search__smart_outline",
  "mcp__plugin_claude-mem_mcp-search__smart_unfold",
  "mcp__plugin_claude-mem_mcp-search__work_state_read",
  "mcp__claude-mem__search",
  "mcp__claude-mem__timeline",
  "mcp__claude-mem__get_observations",
  "mcp__claude-mem__smart_search",
  "mcp__claude-mem__smart_outline",
  "mcp__claude-mem__smart_unfold",
  "mcp__claude-mem__work_state_read",
]);

function readLocalClaudeSettings() {
  try {
    const p = path.join(os.homedir(), ".claude", "settings.json");
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

// Preset slugs stay selectable, but none is reported as the default: the CLI/settings pick the real default.
const CLAUDE_MODELS = Object.freeze([
  { slug: "claude-opus-5-6", name: "Claude Opus 5.6", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isDefault: false, reasoningLevels: ["low", "medium", "high"] },
  { slug: "sonnet", name: "Sonnet alias", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "opus", name: "Opus alias", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "haiku", name: "Haiku alias", isDefault: false, reasoningLevels: ["low", "medium", "high"] },
]);

function normalizeClaudeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const rawInput = Number(u.input_tokens || 0);
  const cacheRead = Number(u.cache_read_input_tokens || 0);
  const cacheCreate = Number(u.cache_creation_input_tokens || 0);
  const inputTokens = rawInput + cacheRead + cacheCreate;
  const outputTokens = Number(u.output_tokens || 0);
  const reasoningOutputTokens = Number(u.output_tokens_details?.thinking_tokens || 0);
  return {
    inputTokens,
    cachedInputTokens: cacheRead,
    cacheCreationTokens: cacheCreate,
    outputTokens,
    reasoningOutputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function writeBridgeMcpConfig({ sessionDir, workerName, socketPath, token }) {
  const dir = path.join(sessionDir, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, `${workerName}.mcp.json`);
  const payload = {
    mcpServers: {
      swarm: {
        command: process.execPath,
        args: [BRIDGE_MCP_PATH],
        env: {
          SWARM_BRIDGE_SOCK: socketPath,
          SWARM_BRIDGE_TOKEN: token,
        },
      },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return cfgPath;
}

function buildClaudeArgs({
  sandbox,
  allowInternet,
  extraDirs,
  model,
  effort,
  pure,
  resumeSessionId,
  forkSession,
  instructions,
  instructionsFile,
  mcpConfigPath,
  hasAnthropicApiKey = Boolean(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY.trim()),
}) {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];

  // Sandbox / permission mapping
  for (const dir of extraDirs || []) args.push("--add-dir", dir);
  const denied = allowInternet === false ? ["WebFetch", "WebSearch"] : [];
  if (sandbox === "read-only") {
    // Use dontAsk + explicit read-only allowlist (plan mode blocks MCP board tools in Claude Code 2.1+).
    const allowed = ["Read", "Glob", "Grep", "LS"];
    if (allowInternet === true) allowed.push("WebFetch", "WebSearch");
    if (!pure && mcpConfigPath) {
      allowed.push("mcp__swarm__post_message", "mcp__swarm__read_board", "mcp__swarm__swarm");
    }
    if (!pure) {
      allowed.push(...CLAUDE_MEM_READ_TOOLS);
    }
    denied.unshift("Edit", "Write", "NotebookEdit", "MultiEdit", "Bash");
    args.push("--permission-mode", "dontAsk", "--allowedTools", allowed.join(","));
  } else if (sandbox === "danger-full-access") {
    args.push("--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions");
  } else {
    // workspace-write: allow edits + shell test/build execution without blocking headless -p runs.
    const allowed = ["Bash", "Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS"];
    if (allowInternet === true) allowed.push("WebFetch", "WebSearch");
    if (!pure && mcpConfigPath) {
      allowed.push("mcp__swarm__post_message", "mcp__swarm__read_board", "mcp__swarm__swarm");
    }
    if (!pure) {
      allowed.push(...CLAUDE_MEM_READ_TOOLS);
    }
    args.push("--permission-mode", "acceptEdits", "--allowedTools", allowed.join(","));
  }
  if (denied.length) args.push("--disallowedTools", denied.join(","));

  // Model & reasoning effort
  if (model) args.push("--model", String(model));
  const normEffort = normalizeEffortForHarness("claude", effort);
  if (normEffort) args.push("--effort", normEffort);

  // Pure zero-memory mode vs persistent collaborative session
  if (pure) {
    args.push("--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands");
    // --bare skips OAuth/keychain and requires ANTHROPIC_API_KEY; only add when API key is present.
    if (hasAnthropicApiKey) {
      args.push("--bare");
    }
  } else {
    if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
    if (resumeSessionId) {
      args.push("--resume", resumeSessionId);
      if (forkSession) args.push("--fork-session");
    }
  }

  if (instructionsFile) {
    args.push("--append-system-prompt-file", instructionsFile);
  } else if (instructions) {
    args.push("--append-system-prompt", instructions);
  }
  return args;
}

export class ClaudeDriver {
  constructor(opts = {}) {
    this.harness = "claude";
    this.supportsSteer = true;
    this._binOpts = { explicit: opts.claudeBin, envVar: "CLAUDE_BIN" };
    this.plan = resolveBinaryPlan("claude", this._binOpts);
    this.bin = this.plan.path || this.plan.requested || "claude";
    this.activeProcs = new Map(); // workerKey -> { child, settled }
  }

  /** Re-resolve lazily so installing claude.exe works without restarting the MCP server. */
  _ensurePlan() {
    if (!this.plan.available || (this.plan.path && !fs.existsSync(this.plan.path))) {
      this.plan = resolveBinaryPlan("claude", this._binOpts);
      this.bin = this.plan.path || this.plan.requested || "claude";
    }
    return this.plan;
  }

  listModels({ all = false } = {}) {
    const cfg = readLocalClaudeSettings();
    const configuredDefault = typeof cfg?.model === "string" && cfg.model.trim() ? cfg.model.trim() : null;
    const seen = new Set();
    const models = [];
    const pushModel = (m) => {
      if (!m?.slug || seen.has(m.slug)) return;
      seen.add(m.slug);
      models.push(m);
    };
    if (configuredDefault) {
      const preset = CLAUDE_MODELS.find((m) => m.slug === configuredDefault);
      pushModel({
        slug: configuredDefault,
        name: preset?.name || configuredDefault,
        isDefault: true,
        reasoningLevels: preset?.reasoningLevels || ["low", "medium", "high", "xhigh", "max"],
      });
    }
    const pickerOpts = Array.isArray(cfg?.modelPicker?.options) ? cfg.modelPicker.options : [];
    const pickerCap = all ? pickerOpts.length : 8;
    for (const opt of pickerOpts.slice(0, pickerCap)) {
      const slug = typeof opt?.model === "string" ? opt.model.trim() : "";
      if (!slug || ["opus", "sonnet", "haiku"].includes(slug)) continue;
      pushModel({
        slug,
        name: opt.label || slug,
        isDefault: configuredDefault === slug,
        reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
      });
    }
    for (const m of CLAUDE_MODELS) {
      pushModel({ ...m, isDefault: configuredDefault ? m.slug === configuredDefault : m.isDefault });
    }
    return {
      harness: "claude",
      defaultModel: configuredDefault || null,
      defaultLabel: configuredDefault || "(CLI default)",
      models,
    };
  }

  steer(workerKey, text) {
    const entry = this.activeProcs.get(workerKey);
    const stdin = entry?.child?.stdin;
    if (!entry || entry.settled || entry.stdinError || !stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      return Promise.resolve(false);
    }
    const frame = JSON.stringify({
      type: "user",
      message: { role: "user", content: String(text || "") },
    }) + "\n";
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        stdin.removeListener("error", onErr);
        stdin.removeListener("close", onClose);
        resolve(ok);
      };
      const onErr = () => { entry.stdinError = true; finish(false); };
      const onClose = () => finish(false);
      stdin.once("error", onErr);
      stdin.once("close", onClose);
      try {
        stdin.write(frame, "utf8", (err) => {
          if (err) {
            entry.stdinError = true;
            finish(false);
          } else {
            finish(!entry.settled && !entry.stdinError);
          }
        });
      } catch {
        entry.stdinError = true;
        finish(false);
      }
    });
  }

  interrupt(workerKey) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry || entry.settled) return false;
    entry.interrupted = true;
    if (!entry.killPromise) entry.killPromise = killProcessTree(entry.child, { graceMs: 1500 }).catch(() => false);
    return true;
  }

  cleanupWorker(workerKey, { sessionDir, workerName } = {}) {
    const entry = this.activeProcs.get(workerKey);
    this.interrupt(workerKey);
    if (sessionDir && workerName) {
      try { fs.unlinkSync(path.join(sessionDir, "bridge", `${workerName}.mcp.json`)); } catch {}
    }
    return entry?.killPromise || Promise.resolve(true);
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
    effort,
    pure,
    prompt,
    instructions,
    threadId,
    forkParentThreadId,
    bridgeSocketPath,
    bridgeToken,
    extraEnv,
    signal,
    onEvent,
  }) {
    const plan = this._ensurePlan();
    if (!plan.available) {
      return {
        status: "failed",
        error: { message: `Claude CLI is not available: ${plan.reason || "binary not found"}` },
        finalAnswer: "",
        threadId: threadId || null,
        resolvedModel: model || null,
        usage: null,
      };
    }
    const isFork = !pure && !threadId && Boolean(forkParentThreadId);
    const resumeSessionId = pure ? null : (threadId || forkParentThreadId || null);
    const mcpConfigPath = !pure && bridgeSocketPath && bridgeToken
      ? writeBridgeMcpConfig({ sessionDir, workerName, socketPath: bridgeSocketPath, token: bridgeToken })
      : null;

    const effectiveInstructions = (!resumeSessionId || isFork || pure) ? instructions : null;
    let instructionsFile = null;
    try {
      const forceFile = /^(1|true|yes)$/i.test(process.env.CLAUDE_USE_PROMPT_FILE || "");
      const unsafeForShell = describeLaunch(plan) === "cmd.exe" && effectiveInstructions && !isCmdSafeArg(effectiveInstructions);
      if (effectiveInstructions && (forceFile || unsafeForShell || String(effectiveInstructions).length > promptFileThreshold())) {
        try {
          instructionsFile = writeTempPromptFile(sessionDir, `claude-${workerName || "worker"}`, effectiveInstructions);
        } catch {
          instructionsFile = null;
        }
      }

      // Keep the 3 lightweight swarm MCP tools eagerly loaded so Claude never
      // invokes ToolSearch mid-session and busts prompt cache at high context.
      const childEnv = scopedChildEnv("claude", {
        ENABLE_TOOL_SEARCH: "false",
        ...(extraEnv && typeof extraEnv === "object" ? extraEnv : {}),
      });
      const hasAnthropicApiKey = Boolean(
        Object.entries(childEnv).some(([k, v]) => k.toUpperCase() === "ANTHROPIC_API_KEY" && typeof v === "string" && v.trim())
      );

      const args = buildClaudeArgs({
        sandbox,
        allowInternet,
        extraDirs,
        model,
        effort,
        pure,
        resumeSessionId,
        forkSession: isFork,
        instructions: effectiveInstructions,
        instructionsFile,
        mcpConfigPath,
        hasAnthropicApiKey,
      });

      let child;
      try {
        child = spawnResolved(plan, args, {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: childEnv,
        });
      } catch (err) {
        return {
          status: "failed",
          error: { message: `Failed to spawn claude (${plan.path}): ${err.message}` },
          finalAnswer: "",
          threadId: threadId || null,
          resolvedModel: model || null,
          usage: null,
        };
      }

      const entry = { child, settled: false, interrupted: false, stdinError: false, reapedAfterResult: false, killPromise: null, lingerTimer: null };
      child.stdin.on("error", () => { entry.stdinError = true; });
      this.activeProcs.set(workerKey, entry);

      let stderr = "";
      let finalSessionId = threadId || null;
      let resolvedModel = model || null;
      let finalAnswer = "";
      let lastAssistantText = "";
      let usage = null;
      let resultError = null;
      let sawResult = false;
      let toolSeq = 0;
      const toolCalls = new Map(); // tool_use id -> { id, name, input }

      const emit = (ev) => {
        try { onEvent?.(ev); } catch {}
      };

      const handleLine = (msg) => {
        if (!msg || typeof msg !== "object") return;

        if (msg.session_id && msg.session_id !== finalSessionId) {
          finalSessionId = msg.session_id;
          emit({ type: "threadStarted", threadId: finalSessionId, model: msg.model || resolvedModel });
        }

        if (msg.type === "system" && msg.subtype === "init") {
          if (msg.model) {
            resolvedModel = msg.model;
            emit({ type: "resolvedModel", model: resolvedModel });
          }
          return;
        }

        if (msg.type === "stream_event" && msg.event) {
          const ev = msg.event;
          if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
            emit({ type: "delta", itemId: `cb-${ev.index ?? 0}`, delta: ev.delta.text });
          }
          return;
        }

        if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
          const liveModel = msg.message.model;
          if (liveModel && liveModel !== "<synthetic>" && liveModel !== resolvedModel) {
            resolvedModel = liveModel;
            emit({ type: "resolvedModel", model: resolvedModel });
          }
          for (const block of msg.message.content) {
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              lastAssistantText = block.text;
              emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: block.text, phase: "commentary" } });
            } else if (block.type === "tool_use") {
              const rawId = block.id !== undefined && block.id !== null ? String(block.id) : null;
              const itemId = rawId || `claude-tool-${++toolSeq}`;
              if (rawId) toolCalls.set(rawId, { id: itemId, name: block.name, input: block.input || {} });
              const tname = String(block.name || "");
              if (tname === "Bash") {
                emit({
                  type: "item",
                  phase: "started",
                  item: { id: itemId, itemId, tool_use_id: itemId, type: "commandExecution", command: String(block.input?.command || "") },
                });
              } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tname)) {
                const fp = block.input?.file_path || block.input?.notebook_path || "";
                emit({
                  type: "item",
                  phase: "started",
                  item: { id: itemId, itemId, tool_use_id: itemId, type: "fileChange", status: "in_progress", changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: "" }] : [] },
                });
              } else {
                const displayTool = tname.startsWith("mcp__swarm__") ? tname.slice("mcp__swarm__".length) : tname;
                emit({
                  type: "item",
                  phase: "started",
                  item: { id: itemId, itemId, tool_use_id: itemId, type: "dynamicToolCall", tool: displayTool, arguments: block.input || {} },
                });
              }
            }
          }
          return;
        }

        if (msg.type === "user" && Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) {
            if (block.type !== "tool_result") continue;
            const rawId = block.tool_use_id !== undefined && block.tool_use_id !== null ? String(block.tool_use_id) : null;
            const call = rawId ? toolCalls.get(rawId) : null;
            if (!call) continue;
            toolCalls.delete(rawId);
            const itemId = call.id || rawId;
            const textOut = typeof block.content === "string"
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((c) => c?.text || "").join("\n")
                : "";
            const tname = String(call.name || "");
            if (tname === "Bash") {
              emit({
                type: "item",
                phase: "completed",
                item: {
                  id: itemId,
                  itemId,
                  tool_use_id: itemId,
                  type: "commandExecution",
                  command: String(call.input?.command || ""),
                  status: block.is_error ? "failed" : "completed",
                  exitCode: block.is_error ? 1 : 0,
                  aggregatedOutput: textOut,
                },
              });
            } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tname)) {
              const fp = call.input?.file_path || call.input?.notebook_path || "";
              emit({
                type: "item",
                phase: "completed",
                item: {
                  id: itemId,
                  itemId,
                  tool_use_id: itemId,
                  type: "fileChange",
                  status: block.is_error ? "failed" : "completed",
                  changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: textOut.slice(0, 2000) }] : [],
                },
              });
            } else if (tname.startsWith("mcp__swarm__")) {
              emit({
                type: "item",
                phase: "completed",
                item: {
                  id: itemId,
                  itemId,
                  tool_use_id: itemId,
                  type: "dynamicToolCall",
                  tool: tname.slice("mcp__swarm__".length),
                  arguments: call.input,
                  status: block.is_error ? "failed" : "completed",
                  success: !block.is_error,
                  contentItems: [{ type: "text", text: textOut.slice(0, 1000) }],
                },
              });
            } else {
              emit({
                type: "item",
                phase: "completed",
                item: {
                  id: itemId,
                  itemId,
                  tool_use_id: itemId,
                  type: "dynamicToolCall",
                  tool: tname,
                  arguments: call.input,
                  status: block.is_error ? "failed" : "completed",
                  success: !block.is_error,
                  contentItems: [{ type: "text", text: textOut.slice(0, 400) }],
                },
              });
            }
          }
          return;
        }

        if (msg.type === "result") {
          sawResult = true;
          if (msg.session_id) {
            finalSessionId = msg.session_id;
            emit({ type: "threadStarted", threadId: finalSessionId, model: resolvedModel });
          }
          const normUsage = normalizeClaudeUsage(msg.usage);
          if (normUsage) {
            usage = normUsage;
            emit({ type: "usage", usage: normUsage, terminal: true });
          }
          if (typeof msg.result === "string" && msg.result.trim()) {
            finalAnswer = msg.result;
            emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.result, phase: "final_answer" } });
          }
          if (msg.is_error || (msg.subtype && msg.subtype !== "success")) {
            const errMsg = (Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join("; ") : null)
              || (typeof msg.result === "string" && msg.result)
              || `Claude turn ended with subtype=${msg.subtype || "error"}`;
            resultError = { message: errMsg, code: msg.subtype || "claude_error" };
          }
          // Close stdin so persistent stream-json process exits cleanly once the turn finishes.
          try { child.stdin.end(); } catch {}
          // Safety net: if the CLI is still running and lingers after its result, reap the tree.
          if (child.exitCode === null && child.signalCode === null && !entry.settled && !entry.lingerTimer) {
            entry.lingerTimer = setTimeout(() => {
              if (!entry.settled && !entry.killPromise) {
                entry.reapedAfterResult = true;
                entry.killPromise = killProcessTree(child, { graceMs: 1000 }).catch(() => false);
              }
            }, 15_000);
            entry.lingerTimer.unref?.();
          }
        }
      };

      const parser = createJsonlParser(handleLine);

      const onAbort = () => this.interrupt(workerKey);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => parser.push(chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });

      // Send the initial user turn via stream-json stdin (keep stdin open until result for live steering!).
      try {
        child.stdin.write(JSON.stringify({
          type: "user",
          message: { role: "user", content: String(prompt || "") },
        }) + "\n");
      } catch {}

      return await new Promise((resolve) => {
        const finish = (res) => {
          if (entry.settled) return;
          entry.settled = true;
          clearTimeout(entry.lingerTimer);
          signal?.removeEventListener("abort", onAbort);
          if (this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
          resolve(res);
        };
        child.on("error", (err) => {
          finish({
            status: entry.interrupted || signal?.aborted ? "interrupted" : "failed",
            error: { message: `Failed to spawn claude (${this.bin}): ${err.message}` },
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
        });
        child.on("close", (code, sig) => {
          // Flush any trailing stdout line BEFORE evaluating result/error state.
          parser.flush();
          if (entry.interrupted || signal?.aborted) {
            finish({
              status: "interrupted",
              error: null,
              finalAnswer: finalAnswer || lastAssistantText,
              threadId: finalSessionId,
              resolvedModel,
              usage,
            });
            return;
          }
          if (resultError) {
            finish({
              status: "failed",
              error: resultError,
              finalAnswer: finalAnswer || lastAssistantText,
              threadId: finalSessionId,
              resolvedModel,
              usage,
            });
            return;
          }
          if (sawResult && (code === 0 || code === null || entry.reapedAfterResult)) {
            finish({
              status: "completed",
              error: null,
              finalAnswer: finalAnswer || lastAssistantText,
              threadId: finalSessionId,
              resolvedModel,
              usage,
            });
            return;
          }
          const msg = stderr.trim() || `claude exited with code ${code}${sig ? ` (${sig})` : ""}`;
          finish({
            status: "failed",
            error: { message: msg },
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
        });
      });
    } finally {
      cleanupTempFile(instructionsFile);
    }
  }

  async close() {
    const kills = [];
    for (const key of [...this.activeProcs.keys()]) {
      this.interrupt(key);
      const p = this.activeProcs.get(key)?.killPromise;
      if (p) kills.push(p);
    }
    await Promise.allSettled(kills);
    this.activeProcs.clear();
  }
}
