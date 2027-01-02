#!/usr/bin/env node
// One deterministic headless Grok process. Tool events are simulated except
// for [[POST:...]], which uses the bridge registered in the child's GROK_HOME.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const env = process.env;
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
const read = (file) => fs.readFileSync(file, "utf8");
const bridgePath = fileURLToPath(new URL("../server/bridge-mcp.mjs", import.meta.url));
const leafFile = env.MOCK_GROK_LEAF;
const childOptions = { windowsHide: true, stdio: "ignore" };

async function waitForFile(file, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error("Mock Grok gate timed out");
    await delay(25);
  }
}

// Leave no open pipes through which normal CLI exit could stop the leaf.
// The test has an independent release file and a bounded fallback for it.
async function tree() {
  if (process.platform !== "win32") {
    const leaf = spawn(process.execPath, [script, "--mock-leaf", String(process.pid)], childOptions);
    // Reap the leaf even under a container init that does not reap orphans.
    // Only the driver's group signal can stop it while the gate is closed.
    const reaped = once(leaf, "close");
    const finish = async () => { await reaped; process.exit(0); };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
    await waitForFile(leafFile);
    return JSON.parse(read(leafFile));
  }
  const middle = spawn(process.execPath, [script, "--mock-middle"], childOptions);
  const [code] = await once(middle, "close");
  if (code !== 0) throw new Error("Grok helper failed");
  await waitForFile(leafFile);
  return { middle: middle.pid, ...JSON.parse(read(leafFile)) };
}

// Read only the generated bridge keys. Never execute commands from a user's
// base config, and never copy the bridge credentials into the test log.
function bridgeFrom(raw) {
  // A multiline user string can contain a literal example of the header.
  const header = [...raw.matchAll(/^\s*\[mcp_servers\."codex-swarm-board"\]\s*$/gm)].at(-1);
  if (!header) return null;
  const table = raw.slice(header.index + header[0].length).split(/^\s*\[/m, 1)[0];
  const string = (key) => {
    const match = new RegExp(String.raw`\b${key}\b"?\s*=\s*("(?:[^"\\]|\\.)*")`).exec(table);
    return match && JSON.parse(match[1]);
  };
  const url = string("url");
  if (url) {
    const auth = string("Authorization");
    if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url) || !/^Bearer \S+$/.test(auth)
        || !/^\s*headers\s*=\s*\{\s*Authorization\s*=/m.test(table)) throw new Error("Invalid Grok loopback bridge");
    return { transport: "http", url, token: auth.slice("Bearer ".length) };
  }
  const command = string("command");
  const argv = /^\s*args\s*=\s*(\[[^\r\n]*\])/m.exec(table);
  const sock = string("SWARM_BRIDGE_SOCK");
  const token = string("SWARM_BRIDGE_TOKEN");
  if (!command || path.resolve(command) !== process.execPath || !argv || !sock || !token
      || path.resolve(JSON.parse(argv[1])[0]) !== bridgePath) throw new Error("Invalid Grok bridge config");
  return { transport: "stdio", sock, token };
}

async function post(message, bridge) {
  if (!bridge) throw new Error("Missing Grok bridge");
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock-grok", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "post_message", arguments: { text: message } } },
  ].map((r) => JSON.stringify({ jsonrpc: "2.0", ...r }));
  let replies = [];
  if (bridge.transport === "http") {
    const send = (body, headers = {}) => fetch(bridge.url, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/json", ...headers },
    });
    if ((await send(requests[2])).status !== 403) throw new Error("Unauthenticated Grok bridge request was not refused");
    for (const body of requests) {
      const response = await send(body, { Authorization: "Bearer " + bridge.token });
      if (!response.ok) throw new Error("Grok bridge HTTP request failed");
      if (response.status !== 202) replies.push(await response.json());
    }
  } else {
    const result = spawnSync(process.execPath, [bridgePath], {
      env: { ...env, SWARM_BRIDGE_SOCK: bridge.sock, SWARM_BRIDGE_TOKEN: bridge.token },
      windowsHide: true, encoding: "utf8", timeout: 15_000, input: requests.join("\n") + "\n",
    });
    if (result.error || result.status !== 0) throw new Error("Bridge subprocess failed");
    replies = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  }
  const tools = replies.find((r) => r.id === 2)?.result?.tools;
  const sent = replies.find((r) => r.id === 3)?.result;
  if (!tools?.some((tool) => tool.name === "post_message") || !sent || sent.isError) throw new Error("Grok bridge call failed");
}

async function run() {
  const promptFile = value("--prompt-file");
  if (!promptFile) throw new Error("Expected --prompt-file");
  const prompt = read(promptFile);
  const deadline = setTimeout(() => process.stdin.destroy(new Error("Missing EOF on Grok stdin")), 15_000);
  const stdin = await text(process.stdin).finally(() => clearTimeout(deadline));
  if (stdin.length) throw new Error("Expected EOF on Grok stdin");
  const model = value("--model") || "grok-4";
  const resume = value("--resume");
  const provisional = env.MOCK_GROK_REJECT_START === "1";
  const session = (provisional ? null : resume) || `grok-${randomUUID()}`;
  const grokHome = env.GROK_HOME || null;
  const configPath = grokHome && path.join(grokHome, "config.toml");
  const config = configPath ? read(configPath) : "";
  const bridge = bridgeFrom(config);
  const keys = [
    "XAI_API_KEY", "GROK_API_KEY", "OPENAI_API_KEY", "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN",
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "LOCAL_LLM_API_KEY",
  ];
  const containsKey = (s) => keys.some((k) => env[k] && s.includes(env[k]));
  const sensitiveArg = (s) => containsKey(s) || (bridge && s.includes(bridge.token));
  const descendants = prompt.includes("[[TREE]]") ? await tree() : null;
  if (env.MOCK_GROK_LOG) {
    fs.appendFileSync(env.MOCK_GROK_LOG, JSON.stringify({
      pid: process.pid, descendants, model, resume, session, promptFile, stdinBytes: Buffer.byteLength(stdin),
      grokHome, configPath, configOverride: env.GROK_CONFIG_PATH ?? null,
      bridge: Boolean(bridge), transport: bridge?.transport ?? null,
      keyInConfig: containsKey(config), keyInArgs: args.some(sensitiveArg),
      argv: args.map((a) => sensitiveArg(a) ? "[REDACTED]" : a),
      format: value("--output-format"), sandbox: value("--sandbox"), permission: value("--permission-mode"),
      internet: env.CODEX_SWARM_ALLOW_INTERNET ?? null, extraDirs: env.CODEX_SWARM_EXTRA_DIRS ?? null,
      env: Object.fromEntries(keys.map((k) => [k, Boolean(env[k])])),
      keySource: env.XAI_API_KEY?.startsWith("qa-primary-") ? "primary" : env.XAI_API_KEY?.startsWith("qa-fallback-") ? "fallback" : null,
      bytes: Buffer.byteLength(prompt), tail: prompt.includes("GROK_ASSIGNMENT_TAIL"),
      instructions: /^(?:You are @[\w-]+, (?:a|an) |QA_INSTRUCTIONS)/.test(prompt),
      queued: prompt.includes("GROK_QUEUED_UPDATE"),
    }) + "\n");
  }

  const camel = prompt.includes("[[CAMEL]]");
  // Headless input excludes cache reads and writes. ACP already counts both.
  const cache = prompt.includes("[[CACHE]]");
  const usage = cache
    ? { input_tokens: 210, cache_read_input_tokens: 41_000, cache_write_input_tokens: 7_000, output_tokens: 250 }
    : camel
      ? { inputTokens: 850, outputTokens: 250, cachedInputTokens: 310, cacheCreationTokens: 40, totalTokens: 1100 }
      : { input_tokens: 540, output_tokens: 250, cached_input_tokens: 310, total_tokens: 1100 };
  const emit = (event, terminal = false) => {
    process.stdout.write(JSON.stringify(event) + (terminal && prompt.includes("[[EOF]]") ? "" : "\n"));
  };
  emit({ type: "step_start", model, [camel ? "sessionId" : "session_id"]: session });
  if (provisional) {
    process.stderr.write("Process failed before accepting input");
    process.exitCode = 1;
    return;
  }
  if (prompt.includes("[[BUILD_STREAM]]")) {
    emit({ type: "tool_call", toolCall: { toolCallId: "build-1", toolName: "bash", rawInput: { command: "build" } } });
    emit({ type: "tool_call_update", toolCallId: "build-1", status: "in_progress" });
    emit({ type: "tool_call_update", toolCallId: "build-1", status: "completed", rawOutput: "ok" });
    emit({ type: "usage", usage: { inputTokens: 65, outputTokens: 7 } });
    emit({ type: "text", data: "Build complete" });
    emit({ type: "end", usage: { inputTokens: 80, outputTokens: 10 } }, true);
    return;
  }
  if (prompt.includes("[[TWO_STEPS]]")) {
    emit({ type: "step_finish", finish_reason: "tool_calls", usage: { input_tokens: 50, output_tokens: 5 } });
    emit({ type: "step_start", session_id: session, model });
  }
  const error = /\[\[ERROR:(quota|rate|auth|policy)\]\]/.exec(prompt)?.[1];
  if (error) {
    const [code, message] = {
      quota: [429, "Insufficient quota. Daily quota exhausted."],
      rate: [429, "Rate limit exceeded. Too many requests, retry in 5s."],
      auth: [401, "Unauthorized. Invalid API key."],
      policy: [403, "Request blocked by safety policy."],
    }[error];
    if (cache) {
      emit({ type: "usage", usage: { input_tokens: 10, output_tokens: 5 } });
      emit({ type: "error", usage: {}, error: { code, message, usage } }, true);
    } else if (error === "quota") emit({ type: "error", code, message, usage }, true);
    else emit({ type: "error", code, message }, true);
    process.exitCode = 1;
    return;
  }
  const commands = [...prompt.matchAll(/\[\[(CMD|run_terminal_cmd|run_terminal_command):([^\]]+)\]\]/g)];
  const ids = ["tool_id", "tool_call_id", "toolCallId", "call_id", "id"];
  const id = (i) => ({ [ids[i % ids.length]]: `shell-${i}` });
  for (const [i, [, name, command]] of commands.entries()) {
    emit({ type: "tool_use", ...id(i), tool_name: name === "CMD" ? "bash" : name, input: { command } });
  }
  if (prompt.includes("[[GATE]]")) await waitForFile(env.MOCK_GROK_RELEASE);
  for (let i = commands.length - 1; i >= 0; i--) {
    emit({ type: "tool_result", ...id(i), output: `result-${i}`, status: "success" });
  }
  const message = /\[\[POST:([\s\S]*?)\]\]/.exec(prompt)?.[1];
  if (message) {
    emit({ type: "tool_use", tool_name: "post_message", tool_id: "post-1", input: { text: message } });
    await post(message, bridge);
    emit({ type: "tool_result", tool_id: "post-1", output: "sent" });
  }
  if (prompt.includes("[[SPLIT]]")) {
    const reply = `before ${env.XAI_API_KEY} / ${bridge.token} after`;
    for (const char of reply) emit({ type: "text", text: char });
  } else {
    const reply = /\[\[REPLY:([\s\S]*?)\]\]/.exec(prompt)?.[1] || "GROK_FINISHED";
    const middle = Math.floor(reply.length / 2);
    emit({ type: "text", text: reply.slice(0, middle) });
    emit({ type: "text", [camel ? "content" : "text"]: reply.slice(middle) });
  }
  emit({ type: "step_finish", usage }, true);
}

if (args[0] === "--mock-leaf") {
  fs.writeFileSync(leafFile + ".tmp", JSON.stringify({ leaf: process.pid, parent: Number(args[1]) }));
  fs.renameSync(leafFile + ".tmp", leafFile);
  await waitForFile(leafFile + ".release", 90_000);
} else if (args[0] === "--mock-middle") {
  const leaf = spawn(process.execPath, [script, "--mock-leaf", String(process.pid)], { ...childOptions, detached: true });
  await once(leaf, "spawn");
  leaf.unref();
} else {
  await run();
}
