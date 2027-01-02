/**
 * Single canonical, deterministic manifest for worker board/swarm tool schemas.
 * Generates the Codex app-server dynamicTools adapter, the Claude/DSH/Gemini/Grok stdio MCP
 * bridge adapter (bridge-mcp.mjs), and the Pi/OMP extension adapter (pi-board-ext.mjs)
 * from one source of truth with stable tool/key ordering to protect prompt-cache hit rates.
 */
import { HARNESSES } from "./drivers/index.mjs";
import { PROVIDERS } from "./providers.mjs";
import { MAX_CONCURRENT_LIMIT } from "./quota-tiers.mjs";

const S = Object.freeze({ type: "string" });
const B = Object.freeze({ type: "boolean" });
const I = (minimum, maximum) =>
  Object.freeze({ type: "integer", minimum, ...(maximum !== undefined ? { maximum } : {}) });

function deepFreeze(obj) {
  if (!obj || typeof obj !== "object" || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) deepFreeze(val);
  return obj;
}

const EFFORT_ENUM = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const SANDBOX_ENUM = Object.freeze(["read-only", "workspace-write", "danger-full-access"]);
const WORKSPACE_ENUM = Object.freeze(["inherit", "worktree", "share"]);
const SWARM_ACTION_ENUM = Object.freeze(["status", "models", "add", "model", "channel", "kill", "reset_thread"]);
const CHANNEL_OP_ENUM = Object.freeze(["create", "subscribe", "unsubscribe", "list", "archive"]);

// Pi and OMP also accept user-defined providers. Only the harness list is closed.
export const HARNESS_SCHEMA = Object.freeze({ type: "string", enum: HARNESSES });
export const MODEL_PROVIDER_SCHEMA = Object.freeze({
  type: "string",
  description: `Codex accepts ${Object.values(PROVIDERS).flatMap(({ id, aliases }) => [id, ...aliases]).join("|")}`,
});

// Use arrays throughout. Directory names can contain spaces and commas.
export const FILE_ACCESS_SCHEMA = deepFreeze({ type: "string", enum: ["read-only", "workspace-write", "full"] });
const DIRS = Object.freeze({ type: "array", items: S });
export const WORKER_ACCESS_FIELDS = Object.freeze({
  allowInternet: B, fileAccess: FILE_ACCESS_SCHEMA, allowFileAccess: B, extraDirs: DIRS, writableRoots: DIRS,
});
// Only the coordinator's title action sets defaults for future workers.
export const SWARM_ACCESS_FIELDS = Object.freeze({
  defaultAllowInternet: B, defaultFileAccess: FILE_ACCESS_SCHEMA, defaultExtraDirs: DIRS,
});

/**
 * Canonical, deterministic, compact worker tool specifications.
 * Order of tools and property keys is intentionally fixed to maximize prompt-cache reuse.
 */
export const WORKER_TOOL_SPECS = deepFreeze([
  {
    name: "post_message",
    label: "Post Board",
    description: "Post to board (@mention to wake; [done] when finished).",
    inputSchema: {
      type: "object",
      properties: {
        text: S,
        channel: S,
      },
      required: ["text"],
    },
  },
  {
    name: "read_board",
    label: "Read Board",
    description: "Read board oldest-first, or status=true for cursors.",
    inputSchema: {
      type: "object",
      properties: {
        since: I(0),
        beforeSeq: I(1),
        seqs: { type: "array", items: I(1) },
        limit: I(1, 200),
        channel: S,
        status: B,
        compact: B,
        full: B,
        summary: B,
        maxPostChars: I(1),
        maxTotalBytes: I(1),
        offsetBytes: I(0),
        maxBytes: I(1),
      },
    },
  },
  {
    name: "swarm",
    label: "Swarm",
    description: "Manage helpers, models and channels. Native CLI harnesses include grok and gemini. Codex providers include xai and gemini. Set access on add.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...SWARM_ACTION_ENUM] },
        name: S,
        brief: S,
        fork: S,
        harness: HARNESS_SCHEMA,
        model: S,
        modelProvider: MODEL_PROVIDER_SCHEMA,
        role: S,
        channel: S,
        topic: S,
        reason: S,
        all: B,
        compact: B,
        verbose: B,
        discard: B,
        resetThread: B,
        n: I(1, MAX_CONCURRENT_LIMIT),
        tasks: { type: "array", items: S, minItems: 1, maxItems: MAX_CONCURRENT_LIMIT },
        channels: { type: "array", items: S },
        workspace: { type: "string", enum: [...WORKSPACE_ENUM] },
        effort: { type: "string", enum: [...EFFORT_ENUM] },
        sandbox: { type: "string", enum: [...SANDBOX_ENUM] },
        ...WORKER_ACCESS_FIELDS,
        op: { type: "string", enum: [...CHANNEL_OP_ENUM] },
        fromSeq: I(1),
      },
      required: ["action"],
    },
  },
]);

const CODEX_DYNAMIC_TOOLS = Object.freeze(
  WORKER_TOOL_SPECS.map((spec) =>
    Object.freeze({
      type: "function",
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
    })
  )
);

const BRIDGE_MCP_TOOLS = Object.freeze(
  WORKER_TOOL_SPECS.map((spec) =>
    Object.freeze({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
    })
  )
);

const PI_EXTENSION_TOOLS = Object.freeze(
  WORKER_TOOL_SPECS.map((spec) =>
    Object.freeze({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.inputSchema,
    })
  )
);

/** Codex app-server v2 dynamicTools format: [{ type: "function", name, description, inputSchema }]. */
export function getCodexDynamicTools() {
  return CODEX_DYNAMIC_TOOLS;
}

/** Standard MCP tools/list format for bridge-mcp.mjs: [{ name, description, inputSchema }]. */
export function getBridgeMcpTools() {
  return BRIDGE_MCP_TOOLS;
}

/** Pi / Oh My Pi extension registration format for pi-board-ext.mjs: [{ name, label, description, parameters }]. */
export function getPiExtensionTools() {
  return PI_EXTENSION_TOOLS;
}
