#!/usr/bin/env node
/**
 * Lightweight zero-dependency stdio MCP bridge for Claude Code workers.
 * Exposes post_message, read_board, and swarm tools and forwards calls over
 * the local Unix socket to SwarmRuntime's BoardBridge.
 */
import readline from "node:readline";
import { callBoardBridge } from "./board-bridge.mjs";
import { PLUGIN_VERSION } from "./version.mjs";
import { getBridgeMcpTools } from "./worker-tools-manifest.mjs";

// Newest first. Unsupported client versions are answered with our newest supported version.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DRAIN_TIMEOUT_MS = 10_000;

function negotiateProtocolVersion(requested) {
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : SUPPORTED_PROTOCOL_VERSIONS[0];
}

const SOCKET_PATH = process.env.SWARM_BRIDGE_SOCK || "";
const TOKEN = process.env.SWARM_BRIDGE_TOKEN || "";

const BRIDGE_TOOLS = getBridgeMcpTools();

process.stdout.on("error", () => {});

function send(msg) {
  try {
    if (!process.stdout.destroyed && !process.stdout.writableEnded) {
      process.stdout.write(JSON.stringify(msg) + "\n");
    }
  } catch {}
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: "swarm", version: PLUGIN_VERSION },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: BRIDGE_TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const tool = params?.name || "";
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const res = await callBoardBridge({ socketPath: SOCKET_PATH, token: TOKEN, tool, arguments: args });
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(res?.text ?? "") }],
          isError: !res?.success,
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
          isError: true,
        },
      });
    }
    return;
  }
  if (id !== undefined && id !== null) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const inflight = new Set();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const p = Promise.resolve()
    .then(() => handleRequest(msg))
    .catch((err) => {
      if (msg?.id !== undefined && msg?.id !== null) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `Internal error: ${err?.message || String(err)}` } });
      }
    })
    .finally(() => inflight.delete(p));
  inflight.add(p);
});
// EOF on stdin: drain pending async tools/call replies (bounded) before exiting so no reply is lost.
rl.on("close", async () => {
  if (inflight.size) {
    let timer;
    await Promise.race([
      Promise.allSettled([...inflight]),
      new Promise((resolve) => { timer = setTimeout(resolve, DRAIN_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
  }
  const exitNow = () => process.exit(0);
  if (process.stdout.destroyed || process.stdout.writableEnded) return exitNow();
  const guard = setTimeout(exitNow, 250);
  guard.unref?.();
  try {
    process.stdout.write("", () => { clearTimeout(guard); exitNow(); });
  } catch {
    clearTimeout(guard);
    exitNow();
  }
});
