import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const BRIDGE_IDLE_TIMEOUT_MS = 30_000;

/**
 * Local Unix-socket (or Windows named-pipe) NDJSON RPC bridge so non-Codex
 * worker harnesses (Claude Code via stdio MCP, Pi & OMP via -e extension)
 * invoke SwarmRuntime's exact same post_message / read_board / swarm handlers
 * with per-worker token authentication and ACL enforcement.
 */
export class BoardBridge {
  constructor({ onToolCall, idleTimeoutMs = BRIDGE_IDLE_TIMEOUT_MS } = {}) {
    this.onToolCall = onToolCall || null;
    this.idleTimeoutMs = Number.isInteger(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : BRIDGE_IDLE_TIMEOUT_MS;
    this.tokens = new Map(); // token -> { swarmId, workerName }
    this.workerTokens = new Map(); // `${swarmId}:${workerName}` -> token
    this.sockets = new Set();
    this.server = null;
    this.socketPath = null;
    this._starting = null;
  }

  async ensureStarted() {
    if (this.server && this.socketPath) return this.socketPath;
    if (this._starting) return this._starting;
    this._starting = this.#start().finally(() => { this._starting = null; });
    return this._starting;
  }

  async #start() {
    const id = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    const sockPath = process.platform === "win32"
      ? `\\\\.\\pipe\\codex-swarm-bridge-${id}`
      : path.join(os.tmpdir(), `cs-br-${id}.sock`);
    if (process.platform !== "win32") {
      try { fs.unlinkSync(sockPath); } catch {}
    }
    const server = net.createServer((conn) => this.#handleConnection(conn));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      try { fs.chmodSync(sockPath, 0o600); } catch {}
    }
    server.unref?.();
    this.server = server;
    this.socketPath = sockPath;
    return sockPath;
  }

  issueToken(swarmId, workerName) {
    const key = `${swarmId}:${workerName}`;
    const existing = this.workerTokens.get(key);
    if (existing) return existing;
    const token = crypto.randomBytes(24).toString("hex");
    this.tokens.set(token, { swarmId, workerName });
    this.workerTokens.set(key, token);
    return token;
  }

  revokeWorker(swarmId, workerName) {
    const key = `${swarmId}:${workerName}`;
    const token = this.workerTokens.get(key);
    if (token) {
      this.tokens.delete(token);
      this.workerTokens.delete(key);
    }
  }

  revokeSwarm(swarmId) {
    const prefix = `${swarmId}:`;
    for (const [key, token] of [...this.workerTokens.entries()]) {
      if (key.startsWith(prefix)) {
        this.workerTokens.delete(key);
        this.tokens.delete(token);
      }
    }
  }

  #handleConnection(conn) {
    let buf = "";
    let handled = false;
    let destroyTimer = null;
    this.sockets.add(conn);
    conn.once("close", () => {
      if (destroyTimer) { clearTimeout(destroyTimer); destroyTimer = null; }
      this.sockets.delete(conn);
    });
    const scheduleDestroy = (delayMs = 1_000) => {
      if (destroyTimer || conn.destroyed) return;
      destroyTimer = setTimeout(() => {
        destroyTimer = null;
        try { conn.destroy(); } catch {}
      }, delayMs);
      destroyTimer.unref?.();
    };
    const send = (obj) => {
      try {
        if (!conn.destroyed) {
          // Keep wire envelope minimal & deterministic ({ success, text } only; never leak internal metadata).
          const wire = {
            success: obj?.success !== false,
            text: typeof obj === "string" ? obj : String(obj?.text ?? JSON.stringify(obj ?? {})),
          };
          conn.end(JSON.stringify(wire) + "\n");
        }
      } catch {}
    };
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    // Idle timeout: hung or silent clients cannot leak sockets. The timer is re-armed by any
    // socket activity; while a tool call is in flight the socket is idle by design, so only
    // destroy idle sockets that have not yet delivered a complete request line.
    conn.setTimeout(this.idleTimeoutMs, () => {
      if (!handled) {
        handled = true;
        try { conn.end(JSON.stringify({ success: false, text: `Bridge request idle timeout (${this.idleTimeoutMs}ms).` }) + "\n"); } catch {}
        scheduleDestroy(1_000);
      } else if (conn.writableEnded) {
        try { conn.destroy(); } catch {}
      }
    });
    conn.on("data", (chunk) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > 4 * 1024 * 1024) {
        handled = true;
        conn.pause();
        send({ success: false, text: "Bridge payload too large." });
        scheduleDestroy(500);
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      handled = true;
      const line = buf.slice(0, nl).trim();
      void this.#dispatchLine(line).then(send, (err) => {
        send({ success: false, text: `Bridge error: ${err?.message || String(err)}` });
      });
    });
  }

  async #dispatchLine(line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return { success: false, text: "Invalid JSON request." };
    }
    const auth = typeof req?.token === "string" ? this.tokens.get(req.token) : null;
    if (!auth) return { success: false, text: "Unauthorized or revoked worker bridge token." };
    if (typeof this.onToolCall !== "function") {
      return { success: false, text: "Bridge handler is not attached." };
    }
    const tool = typeof req.tool === "string" ? req.tool : "";
    const args = req.arguments && typeof req.arguments === "object" ? req.arguments : {};
    return this.onToolCall({
      swarmId: auth.swarmId,
      workerName: auth.workerName,
      tool,
      arguments: args,
    });
  }

  async close() {
    if (this._starting) {
      try { await this._starting; } catch {}
    }
    this.tokens.clear();
    this.workerTokens.clear();
    const srv = this.server;
    const sock = this.socketPath;
    this.server = null;
    this.socketPath = null;
    if (srv) {
      const closed = new Promise((resolve) => {
        try { srv.close(() => resolve()); } catch { resolve(); }
      });
      // Drain: half-close active sockets, then hard-destroy any that linger so close() always resolves.
      for (const s of this.sockets) { try { s.end(); } catch {} }
      const killer = setTimeout(() => {
        for (const s of this.sockets) { try { s.destroy(); } catch {} }
      }, 250);
      killer.unref?.();
      await closed;
      clearTimeout(killer);
    }
    for (const s of this.sockets) { try { s.destroy(); } catch {} }
    this.sockets.clear();
    if (sock && process.platform !== "win32") {
      try { fs.unlinkSync(sock); } catch {}
    }
  }
}

/**
 * Helper used by bridge-mcp.mjs and pi-board-ext.mjs to invoke a board tool
 * over the local Unix socket / named pipe.
 */
export function callBoardBridge({ socketPath, token, tool, arguments: args = {}, timeoutMs = 30_000 }) {
  return new Promise((resolve, reject) => {
    if (!socketPath || !token) {
      reject(new Error("SWARM_BRIDGE_SOCK and SWARM_BRIDGE_TOKEN are required."));
      return;
    }
    const conn = net.createConnection(socketPath);
    let buf = "";
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { conn.destroy(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`Board bridge timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    conn.setEncoding("utf8");
    conn.on("error", (err) => finish(err));
    conn.on("connect", () => {
      conn.write(JSON.stringify({ token, tool, arguments: args }) + "\n");
    });
    conn.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        finish(null, JSON.parse(buf.slice(0, nl)));
      } catch (err) {
        finish(err);
      }
    });
    conn.on("end", () => {
      if (!done) {
        if (buf.trim()) {
          try { finish(null, JSON.parse(buf.trim())); return; } catch {}
        }
        finish(new Error("Board bridge closed without response."));
      }
    });
  });
}
