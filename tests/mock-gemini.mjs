#!/usr/bin/env node
/**
 * One headless Gemini CLI invocation. Only simulated tool events are emitted
 * for [[CMD:...]]. [[POST:...]] exercises the repository's actual MCP bridge.
 * Test logs contain flags, sizes and presence checks, never prompts or keys.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const value = (flag) => {
  const i = argv.indexOf(flag);
  return i < 0 ? null : argv[i + 1];
};
const model = value("--model") || "gemini-4-neon";
const resume = value("--resume");
const session = resume || `gemini-${randomUUID()}`;
const prompt = await text(process.stdin);
const eof = prompt.includes("[[EOF]]");
const emit = (event, last = false) => {
  process.stdout.write(JSON.stringify({ ...event, timestamp: new Date().toISOString() }) + (last && eof ? "" : "\n"));
};
const settingsPath = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || null;
const rawSettings = settingsPath && fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : "";
const settings = rawSettings ? JSON.parse(rawSettings.replace(/^\uFEFF/, "")) : {};
const bridge = settings.mcpServers?.["codex-swarm-board"];
const bridgePath = fileURLToPath(new URL("../server/bridge-mcp.mjs", import.meta.url));
const bridgeConfigured = Boolean(bridge && bridge.args?.some((arg) => path.resolve(arg) === bridgePath)
  && bridge.env?.SWARM_BRIDGE_SOCK && bridge.env?.SWARM_BRIDGE_TOKEN);
const envKeys = [
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN",
  "GEMINI_SYSTEM_MD", "SWARM_BRIDGE_SOCK", "SWARM_BRIDGE_TOKEN",
];
const secrets = envKeys.filter((key) => /KEY$|TOKEN$/.test(key)).map((key) => process.env[key]).filter(Boolean);
const containsKey = (s) => secrets.some((value) => s.includes(value));

function postToBoard(message) {
  if (!bridgeConfigured || path.resolve(bridge.command) !== process.execPath) throw new Error("Invalid bridge settings");
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock-gemini", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "post_message", arguments: { text: message } } },
  ];
  const proc = spawnSync(process.execPath, [bridgePath], {
    cwd: process.cwd(), env: { ...process.env, ...bridge.env }, windowsHide: true, timeout: 12_000, encoding: "utf8",
    input: requests.map((r) => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n") + "\n",
  });
  if (proc.error || proc.status !== 0) throw new Error("Bridge subprocess failed");
  const replies = proc.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const tools = replies.find((r) => r.id === 2)?.result?.tools;
  const posted = replies.find((r) => r.id === 3)?.result;
  if (!tools?.some((tool) => tool.name === "post_message") || !posted || posted.isError) throw new Error("Bridge call failed");
}

// A bounded, idle child lets teardown tests verify the process tree as well
// as the CLI process. It exits on parent pipe closure even on POSIX.
const helper = prompt.includes("[[HANG]]") ? spawn(process.execPath, [
  "-e", 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); setTimeout(() => process.exit(0), 30000);',
], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true }) : null;
if (process.env.MOCK_GEMINI_LOG) {
  const snapshot = {
    pid: process.pid, helperPid: helper?.pid ?? null,
    argv: argv.map((s) => containsKey(s) ? "[REDACTED]" : s), credentialInArgv: argv.some(containsKey),
    resume, session, model, approval: value("--approval-mode"), format: value("--output-format"),
    internet: process.env.CODEX_SWARM_ALLOW_INTERNET ?? null,
    promptBytes: Buffer.byteLength(prompt), hasTail: prompt.includes("GEMINI_ASSIGNMENT_TAIL"),
    hasInstructions: /You are @[\w-]+, (?:a|an) /.test(prompt) || prompt.includes("QA_INSTRUCTIONS"),
    hasNestedRule: prompt.includes("GEMINI_FIXTURE_RULE"),
    hasPeerNotes: prompt.includes("PEER_ONE") && prompt.includes("PEER_TWO"),
    env: Object.fromEntries(envKeys.map((key) => [key, Boolean(process.env[key])])),
    settingsPath, settingsFound: Boolean(rawSettings), bridgeConfigured, credentialInSettings: containsKey(rawSettings),
    keptSettings: settings.ui?.showLineNumbers === true && settings.mcpServers?.existing?.command === "qa-existing",
  };
  fs.appendFileSync(process.env.MOCK_GEMINI_LOG, JSON.stringify(snapshot) + "\n");
}

emit({ type: "init", session_id: session, model });
emit({ type: "message", role: "user", content: "USER_ECHO_MUST_NOT_BE_AN_ANSWER" });
const commands = [...prompt.matchAll(/\[\[CMD:([^\]]+)\]\]/g)];
for (const [index, match] of commands.entries()) {
  emit({ type: "tool_use", tool_name: "run_shell_command", tool_id: `shell-${index}`, parameters: { command: match[1] } });
}
if (helper) {
  await delay(30_000);
  helper.stdin.end();
}
if (prompt.includes("[[GATE]]")) {
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(process.env.MOCK_GEMINI_RELEASE)) {
    if (Date.now() > deadline) throw new Error("Mock release timed out");
    await delay(25);
  }
}
for (let i = commands.length - 1; i >= 0; i--) {
  emit({ type: "tool_result", tool_id: `shell-${i}`, status: "success", output: `output-${i}` });
}
const failure = /\[\[ERROR:(quota|rate|auth|policy)\]\]/.exec(prompt)?.[1];
if (failure) {
  const [code, message] = {
    quota: [429, "Daily quota exhausted. You have exceeded your daily quota for this model."],
    rate: [429, "Too many requests. Rate limit exceeded, please retry in 10s."],
    auth: [401, "API key not valid. Please pass a valid API key."],
    policy: [403, "Request blocked due to a safety policy violation."],
  }[failure];
  emit({ type: "error", severity: "error", code, message }, true);
  process.exitCode = 1;
} else {
  const post = /\[\[POST:([\s\S]*?)\]\]/.exec(prompt)?.[1];
  if (post) {
    emit({ type: "tool_use", tool_name: "post_message", tool_id: "post-1", parameters: { text: post } });
    postToBoard(post);
    emit({ type: "tool_result", tool_id: "post-1", status: "success", output: "Posted" });
  }
  const reply = /\[\[REPLY:([\s\S]*?)\]\]/.exec(prompt)?.[1] || "GEMINI_FINISHED";
  if (prompt.includes("[[FULL]]")) {
    emit({ type: "message", role: "assistant", content: reply });
  } else {
    const chars = Array.from(reply);
    const at = Math.floor(chars.length / 2);
    for (const part of [chars.slice(0, at), chars.slice(at)]) {
      emit({ type: "message", role: "assistant", content: part.join(""), delta: true });
    }
  }
  const alternate = prompt.includes("[[ALT_STATS]]");
  const stats = {
    input_tokens: 950, output_tokens: 250, total_tokens: 1200, cache_creation_input_tokens: 17,
    ...(alternate ? { cached_input_tokens: 310, reasoning_tokens: 63 } : { cached: 310, thoughts: 63 }),
  };
  emit({ type: "result", status: "success", stats }, true);
}
