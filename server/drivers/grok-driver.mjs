import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { callBoardBridge } from "../board-bridge.mjs";
import { GROK_MODELS, providerRedactor } from "../providers.mjs";
import { PLUGIN_VERSION } from "../version.mjs";
import { cleanupTempFile, createJsonlParser, createStreamingDriver, normalizeCliUsage } from "./index.mjs";

const BRIDGE = fileURLToPath(new URL("../bridge-mcp.mjs", import.meta.url));
const BOARD = "codex-swarm-board";

function grokProfile({ sandbox = "read-only", fileAccess, allowInternet }) {
  const access = fileAccess ?? (sandbox === "danger-full-access" ? "full" : sandbox);
  if (!["read-only", "workspace-write", "full"].includes(access)) throw new Error("Invalid Grok file access.");
  // No Grok profile gives unrestricted writes with isolated networking.
  // Keep an explicit offline request inside the stricter profile.
  return access === "read-only" ? "read-only"
    : access === "full" && allowInternet !== false ? "off"
      : allowInternet === true ? "workspace" : "strict";
}

export function buildGrokArgs(options = {}) {
  const { model, allowInternet, threadId, pure, modelReset, promptFile, sandboxProfile, bridge } = options;
  const profile = grokProfile(options);
  const permission = profile === "off" ? "bypassPermissions" : profile === "read-only" ? "plan" : "acceptEdits";
  const args = ["--output-format", "streaming-json", "--sandbox", sandboxProfile || profile, "--permission-mode", permission];
  if (promptFile) args.push("--prompt-file", promptFile);
  // Non-interactive Grok cancels tools that would require confirmation.
  if (bridge && profile !== "off") args.push("--allow", "MCPTool(" + BOARD + "__*)");
  if (allowInternet === false) args.push("--disable-web-search");
  if (model) args.push("--model", model);
  if (!pure && !modelReset && threadId) args.push("--resume", threadId);
  return args;
}

function configError() {
  return new Error("Unable to merge Grok config.toml safely. Check the TOML syntax and mcp_servers tables.");
}

function credentialError() {
  return new Error("Grok configuration contains a credential. Supply the API key through the environment only.");
}

// Preserve unknown TOML settings verbatim. Find complete records first so a
// header in a multiline string, comment or array can never delete a section.
function* tomlRecords(source) {
  let start = 0, quote = "", comment = false;
  const stack = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (comment) {
      if (ch !== "\n") continue;
      comment = false;
    } else if (quote) {
      if (ch === "\\" && quote[0] === '"') { i++; continue; }
      if (source.startsWith(quote, i)) {
        i += quote.length - 1;
        if (quote.length === 3) {
          // Four or five quotes end a multiline string with literal quotes.
          for (let n = 0; n < 2 && source[i + 1] === ch; n++) i++;
        }
        quote = "";
      } else if (ch === "\n" && quote.length === 1) throw configError();
      continue;
    } else if (ch === "#") comment = true;
    else if (ch === "'" || ch === '"') {
      quote = source.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
    } else if (ch === "[" || ch === "{") stack.push(ch === "[" ? "]" : "}");
    else if ((ch === "]" || ch === "}") && stack.pop() !== ch) throw configError();
    if (ch === "\n" && !stack.length) {
      yield source.slice(start, i + 1);
      start = i + 1;
    }
  }
  if (quote || stack.length) throw configError();
  if (start < source.length) yield source.slice(start);
}

function readKey(line) {
  const keys = [];
  let rest = line.trimStart();
  while (true) {
    const key = /^(?:[A-Za-z0-9_-]+|'[^'\r\n]*'|"(?:\\.|[^"\\\r\n])*")/.exec(rest)?.[0];
    if (!key) throw configError();
    try {
      keys.push(key[0] === '"' ? JSON.parse(key) : key[0] === "'" ? key.slice(1, -1) : key);
    } catch { throw configError(); }
    rest = rest.slice(key.length).trimStart();
    if (!rest.startsWith(".")) return { keys, rest };
    rest = rest.slice(1).trimStart();
  }
}

function withoutBoardServer(source) {
  const retained = [];
  let section = [];
  for (const record of tomlRecords(source)) {
    const line = record.trim();
    if (!line || line.startsWith("#")) { retained.push(record); continue; }
    let fields;
    if (line.startsWith("[")) {
      const array = line.startsWith("[[");
      const { keys, rest } = readKey(line.slice(array ? 2 : 1));
      if (!(array ? /^\]\]\s*(?:#.*)?$/ : /^\]\s*(?:#.*)?$/).test(rest)) throw configError();
      fields = section = keys;
      if (array && fields[0] === "mcp_servers" && fields.length === 1) throw configError();
    } else {
      const { keys, rest } = readKey(line);
      const value = rest.slice(1).trimStart();
      if (!rest.startsWith("=") || !value || value.startsWith("#")) throw configError();
      if (/^[a-z]/i.test(value) && !/^(?:true|false|inf|nan)\s*(?:#.*)?$/.test(value)) throw configError();
      fields = [...section, ...keys];
      // An inline table cannot be extended with a later [table] header.
      if (fields[0] === "mcp_servers" && fields.length === 1) throw configError();
      if ((fields[0] !== "mcp_servers" || fields[1] !== BOARD)
          && /^(?:(?:grok|xai)[_-])?api[_-]?key$/i.test(fields.at(-1))
          && !/^(['"])(?:\$\{[A-Za-z_][A-Za-z0-9_]*\})?\1\s*(?:#.*)?$/.test(value)) throw credentialError();
    }
    if (fields[0] !== "mcp_servers" || fields[1] !== BOARD) retained.push(record);
  }
  return retained.join("");
}

function readConfig(file, label, optional = false) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw new Error("Unable to read " + label + " (" + (error.code || "invalid UTF-8") + ").");
  }
}

function checkCredentials(source, env) {
  // Check both environments in case the winning key hid another credential.
  if (providerRedactor(env)(source) !== source || providerRedactor(process.env)(source) !== source
      || /\bxai-[A-Za-z0-9_-]{24,}/.test(source)) throw credentialError();
}

function checkOverlay(cwd, env) {
  // These are allowlisted overlays. Never promote their contents to the
  // trusted home config, where an ignored command could become executable.
  const inline = env.GROK_CONFIG?.trim();
  const file = env.GROK_CONFIG_PATH;
  if (!inline && !file) return;
  const source = inline || readConfig(path.resolve(cwd, file), "GROK_CONFIG_PATH");
  if (inline || file.endsWith(".json")) {
    let value;
    try { value = JSON.parse(source); } catch {}
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid Grok JSON object in " + (inline ? "GROK_CONFIG" : "GROK_CONFIG_PATH") + ".");
    }
  } else {
    withoutBoardServer(source); // Validate the configured TOML without changing it.
  }
  checkCredentials(source, env);
}

function bridgeConfig({ bridgeSocketPath, bridgeToken }, relay) {
  const q = JSON.stringify;
  const header = '\n[mcp_servers."' + BOARD + '"]\n';
  if (relay) return header + "url = " + q(relay.url) + "\nheaders = { Authorization = " + q("Bearer " + bridgeToken) + " }\n";
  return header + [
    "command = " + q(process.execPath), "args = [" + q(BRIDGE) + "]",
    "env = { SWARM_BRIDGE_SOCK = " + q(bridgeSocketPath) + ", SWARM_BRIDGE_TOKEN = " + q(bridgeToken) + " }", "",
  ].join("\n");
}

// Linux read-only/strict deny connect() even to Unix sockets in child
// processes. Grok's built-in HTTP MCP client can reach a loopback endpoint
// without granting any network access to shell tools or MCP subprocesses.
async function startBoardRelay({ bridgeSocketPath, bridgeToken }) {
  // The manifest imports the driver registry, so load it after initialization.
  const { getBridgeMcpTools } = await import("../worker-tools-manifest.mjs");
  const tools = getBridgeMcpTools();
  const server = http.createServer(async (req, res) => {
    if (req.headers.host !== "127.0.0.1:" + server.address()?.port || req.headers.origin
        || req.headers.authorization !== "Bearer " + bridgeToken || req.url !== "/mcp") {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const { jsonrpc, id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (jsonrpc !== "2.0" || typeof method !== "string") { res.writeHead(400).end(); return; }
      if (id == null) { res.writeHead(202).end(); return; }
      const reply = { jsonrpc, id };
      if (method === "initialize") {
        reply.result = {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} }, serverInfo: { name: "swarm", version: PLUGIN_VERSION },
        };
      } else if (method === "ping") reply.result = {};
      else if (method === "tools/list") reply.result = { tools };
      else if (method === "tools/call" && tools.some((tool) => tool.name === params?.name)) {
        const result = await callBoardBridge({
          socketPath: bridgeSocketPath, token: bridgeToken, tool: params.name, arguments: params.arguments,
        }).catch(() => ({ success: false, text: "Board Bridge unavailable." }));
        reply.result = { content: [{ type: "text", text: result.text }], isError: !result.success };
      } else reply.error = { code: -32601, message: "Method not found" };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port + "/mcp",
    close() { server.close(); server.closeAllConnections(); },
  };
}

function writePrivate(file, text) {
  fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
}

// Grok 1.0.122 parses --add-dir but rejects additionalDirectories during
// session creation. Use sandbox.toml grants, also covering the session link.
function prepareSandbox(dir, profile, writable, bridge) {
  if (profile === "off") return profile;
  const readable = bridge && profile === "strict" && process.platform === "darwin"
    ? [path.dirname(BRIDGE), path.dirname(process.execPath)] : [];
  if (!writable.length && !readable.length) return profile;
  // Grok treats trailing /* or /** as a grant to the parent directory.
  if ([...writable, ...readable].some((p) => /[*?\[]/.test(p) || p.trim() !== p)) {
    throw new Error("Grok sandbox grants require literal directory paths without glob characters or surrounding whitespace.");
  }
  const name = "codex-swarm-" + profile;
  writePrivate(path.join(dir, "sandbox.toml"), [
    "[profiles." + name + "]", "extends = " + JSON.stringify(profile),
    "read_only = " + JSON.stringify(readable), "read_write = " + JSON.stringify(writable), "",
  ].join("\n"));
  return name;
}

async function prepareLaunch(options, env, input) {
  const { pure, bridgeSocketPath, bridgeToken, extraDirs } = options;
  const cwd = options.cwd || process.cwd();
  const bridge = Boolean(!pure && bridgeSocketPath && bridgeToken);
  const profile = grokProfile(options);
  // read-only already reads everywhere, and off has unrestricted writes.
  const writable = profile === "strict" || profile === "workspace"
    ? (extraDirs || []).map((dir) => path.resolve(cwd, dir)) : [];
  checkOverlay(cwd, env);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-swarm-grok-"));
  const promptFile = path.join(dir, "prompt.txt");
  const configFile = path.join(dir, "config.toml");
  let cleaned = false, relay;
  const cleanup = () => {
    if (cleaned) return;
    relay?.close();
    cleanupTempFile(promptFile);
    cleanupTempFile(configFile);
    // Remove only this turn's private home. rm removes directory symlinks
    // and Windows junctions themselves, leaving the session store intact.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
    cleaned = true;
  };
  try {
    writePrivate(promptFile, input);
    if (bridge || writable.length) {
      const userHome = env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || os.homedir();
      const home = path.resolve(cwd, env.GROK_HOME || path.join(userHome, ".grok"));
      const source = readConfig(path.join(home, "config.toml"), "the default Grok config.toml", true);
      const preserved = withoutBoardServer(source ?? "");
      checkCredentials(preserved, env);
      // Retain local policy and trust decisions without copying auth.json.
      for (const file of ["managed_config.toml", "requirements.toml", "trusted_folders.toml"]) {
        const policy = readConfig(path.join(home, file), file, true);
        if (policy === null) continue;
        checkCredentials(policy, env);
        writePrivate(path.join(dir, file), policy);
      }
      if (!pure) {
        const sessions = path.join(home, "sessions");
        fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
        fs.symlinkSync(sessions, path.join(dir, "sessions"), process.platform === "win32" ? "junction" : "dir");
        if (process.platform !== "win32" && profile !== "off") writable.push(sessions);
      }
      if (bridge && process.platform === "linux" && (profile === "strict" || profile === "read-only")) {
        relay = await startBoardRelay(options);
        // Keep the per-worker authorization header off configured proxies.
        const noProxy = [env.NO_PROXY, env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");
        env.NO_PROXY = env.no_proxy = noProxy;
      }
      writePrivate(configFile, preserved + (bridge ? bridgeConfig(options, relay) : ""));
      env.GROK_HOME = dir;
    }
    const sandboxProfile = prepareSandbox(dir, profile, writable, bridge);
    const args = buildGrokArgs({ ...options, promptFile, sandboxProfile, bridge });
    return { args, cleanup, watchSessions: true };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// Headless input_tokens excludes both cache buckets. The shared usage shape
// (also used by ACP inputTokens) already includes them in the prompt total.
function normalizeGrokUsage(raw) {
  // An empty terminal object carries no counters to replace earlier usage.
  if (!raw || !Object.keys(raw).length) return null;
  const usage = normalizeCliUsage(raw);
  if (usage && raw.input_tokens != null) {
    usage.inputTokens += usage.cachedInputTokens + usage.cacheCreationTokens;
    usage.totalTokens = Math.max(usage.totalTokens, usage.inputTokens + usage.outputTokens);
  }
  return usage;
}

// Translate both the step protocol and Grok Build's ACP-style streaming-json
// into the same provisional-session, tool and accounting events as Gemini.
function createGrokParser(emit) {
  let pendingFinish = null, total = null, sessionId = null, model = null;
  function addUsage(raw) {
    const usage = normalizeGrokUsage(raw);
    if (!usage) return;
    if (!total) total = usage;
    else for (const [key, value] of Object.entries(usage)) total[key] += value;
  }
  function terminalUsage(msg) {
    // Build's end and error counters cover the whole turn.
    total = normalizeGrokUsage(msg.usage) ?? normalizeGrokUsage(msg.error?.usage) ?? total;
  }
  function toolEvent(msg, completed) {
    const call = msg.toolCall || msg.tool_call || msg;
    const result = msg.toolResult || msg.tool_result || msg;
    const id = toolId(call) ?? toolId(result) ?? toolId(msg);
    const name = call.toolName ?? call.tool_name ?? call.name ?? call.tool ?? call.title;
    let args = call.rawInput ?? call.input ?? call.parameters ?? call.args ?? call.arguments ?? {};
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = { command: args }; }
    }
    const shell = result.rawOutput?.type === "Bash" ? result.rawOutput : null;
    const exitCode = result.exit_code ?? result.exitCode ?? shell?.exit_code;
    const failed = result.success === false || result.is_error || result.isError
      || shell?.timed_out || (exitCode != null && Number(exitCode) !== 0);
    emit({
      type: completed ? "tool_result" : "tool_use", tool_id: id, tool_name: name, parameters: args,
      status: failed ? "failed" : result.status, error: result.error, exit_code: exitCode,
      output: shell?.output_for_prompt ?? result.rawOutput ?? result.output ?? result.result ?? result.content ?? result.text,
    });
  }
  function toolId(event) {
    return event.toolCallId ?? event.tool_call_id ?? event.tool_id ?? event.toolId
      ?? event.call_id ?? event.callId ?? event.tool_use_id ?? event.toolUseId ?? event.id;
  }
  const parser = createJsonlParser((msg) => {
    if (!msg || typeof msg !== "object") return;
    const currentId = msg.session_id ?? msg.sessionId ?? msg.sessionID;
    if ((currentId && currentId !== sessionId) || (msg.model && msg.model !== model)) {
      sessionId = currentId || sessionId;
      model = msg.model || model;
      emit({ type: "init", session_id: sessionId, model });
    }
    switch (msg.type) {
      case "step_start":
        pendingFinish = null;
        break;
      case "text": {
        const content = msg.text ?? msg.data ?? msg.content ?? msg.delta;
        if (typeof content === "string") emit({ type: "message", role: "assistant", content, delta: msg.delta !== false });
        break;
      }
      case "tool_use":
      case "tool_call":
        toolEvent(msg, false);
        if (msg.toolResult || msg.tool_result) toolEvent(msg, true);
        break;
      case "tool_call_update":
        // ACP also sends status:null for a title/description change. Keep
        // the original call open until the actual terminal update arrives.
        if (msg.status == null || ["pending", "in_progress", "running"].includes(msg.status)) break;
        // Fall through to a terminal tool event.
      case "tool_result":
        toolEvent(msg, true);
        break;
      case "usage":
        addUsage(msg.usage);
        break;
      case "step_finish":
      case "end": {
        const reason = msg.finishReason ?? msg.finish_reason ?? msg.stopReason ?? msg.stop_reason ?? msg.status;
        if (msg.type === "end") terminalUsage(msg);
        else addUsage(msg.usage ?? msg.error?.usage);
        if (["tool-calls", "tool_calls", "tool_use", "continue"].includes(reason)) break;
        const failed = msg.error || ["error", "failure", "failed", "refusal", "cancelled"].includes(reason);
        pendingFinish = {
          type: "result", status: failed ? "failed" : "success",
          error: msg.error || (reason === "refusal" ? "Blocked by policy" : null),
          message: msg.message, result: msg.result ?? msg.response,
        };
        break;
      }
      case "error":
        terminalUsage(msg);
        emit(msg);
        break;
    }
  });
  return {
    push(chunk) { parser.push(chunk); },
    flush() {
      parser.flush();
      if (pendingFinish) emit({ ...pendingFinish, stats: total });
      else if (total) emit({ type: "result", status: "failed", stats: total });
    },
  };
}

export const GrokDriver = createStreamingDriver({
  harness: "grok", label: "Grok", models: GROK_MODELS, prepareLaunch, parserFactory: createGrokParser,
});
