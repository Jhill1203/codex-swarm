#!/usr/bin/env node
/**
 * Lightweight zero-dependency stdio MCP bridge for Claude Code workers.
 * Exposes post_message, read_board, and swarm tools and forwards calls over
 * the local Unix socket to SwarmRuntime's BoardBridge.
 */
import readline from "node:readline";
import { callBoardBridge } from "./board-bridge.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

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

const S = { type: "string" };
const B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });

const BRIDGE_TOOLS = [
  {
    name: "post_message",
    description: "Post to the shared swarm board. Tag @peer or @coordinator to wake them; prefix completion posts with [done].",
    inputSchema: { type: "object", properties: { text: S, channel: S }, required: ["text"] },
  },
  {
    name: "read_board",
    description: "Read board messages oldest-first, or set status=true for the live member cursor table.",
    inputSchema: {
      type: "object",
      properties: {
        since: I(0),
        seqs: { type: "array", items: I(1) },
        limit: I(1, 200),
        channel: S,
        status: B,
      },
    },
  },
  {
    name: "swarm",
    description: "Inspect status/models, manage channels, or add/model/kill your own helpers.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "models", "add", "model", "channel", "kill", "reset_thread"] },
        name: S,
        brief: S,
        fork: S,
        harness: { type: "string", enum: ["codex", "claude", "pi", "omp", "dsh"] },
        model: S,
        modelProvider: S,
        role: S,
        channel: S,
        topic: S,
        reason: S,
        all: B,
        discard: B,
        resetThread: B,
        n: I(1, 64),
        tasks: { type: "array", items: S, minItems: 1, maxItems: 64 },
        channels: { type: "array", items: S },
        workspace: { type: "string", enum: ["inherit", "worktree", "share"] },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
        sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
        op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"] },
        fromSeq: I(1),
      },
      required: ["action"],
    },
  },
];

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
