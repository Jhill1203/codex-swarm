import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createJsonlParser,
  killProcessTree,
  normalizeEffortForHarness,
  resolveBinaryPlan,
  accessEnv,
  scopedChildEnv,
  spawnResolved,
} from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_MCP_PATH = path.resolve(__dirname, "..", "bridge-mcp.mjs");

const API_KEY_PROVIDER = "deepseek-official";
const ACCOUNT_PROVIDER = "deepseek-account";
const DEFAULT_MODEL = "deepseek-flash";

const DSH_MODELS = Object.freeze([
  { slug: "deepseek-flash", name: "DeepSeek Flash", isDefault: true, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "deepseek-v4-flash", name: "DeepSeek V4 Flash", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro", isDefault: false, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
]);

const NATIVE_PROVIDERS = new Set([API_KEY_PROVIDER, ACCOUNT_PROVIDER]);
const EFFORT_ORDER = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const STANDARD_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

function unquote(s) {
  return String(s ?? "").trim().replace(/^["']|["']$/g, "").trim();
}

function yamlTruthy(v) {
  const s = unquote(v).toLowerCase();
  return !["false", "no", "off", "null", "~", "0"].includes(s);
}

/** `[low, high]` -> ["low","high"] */
function parseInlineList(body) {
  return String(body).split(",").map((s) => unquote(s).toLowerCase()).filter(Boolean);
}

/** `{ low: true, high: false, max: { budget: 4000 } }` -> ["low", "max"] */
function parseInlineMap(body) {
  const out = [];
  let depth = 0;
  let start = 0;
  const parts = [];
  const s = String(body);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  for (const part of parts) {
    const m = part.match(/^\s*["']?([A-Za-z0-9_-]+)["']?\s*(?::\s*(.*))?$/);
    if (!m) continue;
    if (m[2] === undefined || yamlTruthy(m[2])) out.push(m[1].toLowerCase());
  }
  return out;
}

function addEffortEntry(model, content) {
  if (/^-\s+/.test(content)) {
    const item = content.replace(/^-\s+/, "");
    const kv = item.match(/^["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.*)$/);
    if (kv) {
      if (yamlTruthy(kv[2])) model.reasoningEfforts.push(kv[1].toLowerCase());
    } else if (unquote(item)) {
      model.reasoningEfforts.push(unquote(item).toLowerCase());
    }
    return;
  }
  const m = content.match(/^["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.*)$/);
  if (m && yamlTruthy(m[2])) model.reasoningEfforts.push(m[1].toLowerCase());
}

/** Levels advertised for a custom model (true/boolean-only => standard levels; false/none => []). */
function customReasoningLevels(c) {
  if (!c) return [];
  if (Array.isArray(c.reasoningEfforts) && c.reasoningEfforts.length) return [...new Set(c.reasoningEfforts)];
  return c.reasoningAny ? [...STANDARD_EFFORTS] : [];
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseAgentDefaultModel(lines) {
  const start = lines.findIndex((line) => /^\s*(?:-\s*)?id:\s*["']?agent-default-model["']?\s*(?:#.*)?$/.test(line));
  if (start < 0) return null;
  const baseIndent = (lines[start].match(/^(\s*)/) || ["", ""])[1].length;
  const readKey = (line, key) => {
    const m = line.match(new RegExp(`(?:^|[{,\\s])["']?${key}["']?\\s*:\\s*["']?([^\\s"',}#]+)["']?`));
    return m ? m[1] : null;
  };
  let provider = null, model = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (i > start) {
      const indent = (line.match(/^(\s*)/) || ["", ""])[1].length;
      if (indent < baseIndent) break;
      if (indent === baseIndent && (/^-(?:\s|$)/.test(trimmed) || /^id:/.test(trimmed))) break;
    }
    const content = stripYamlComment(line);
    provider ??= readKey(content, "provider");
    model ??= readKey(content, "model");
    if (provider && model) break;
  }
  return (provider || model) ? { provider: provider || null, model: model || null } : null;
}

function parseLlmPiAiModels(lines) {
  const customModels = [];
  const start = lines.findIndex((line) => /^\s*(?:-\s*)?id:\s*["']?llm-pi-ai["']?\s*(?:#.*)?$/.test(line));
  if (start < 0) return customModels;
  const baseIndent = (lines[start].match(/^(\s*)/) || ["", ""])[1].length;
  let curProvider = null;
  let inProviders = false;
  let providersIndent = -1;
  let providerIndent = -1;
  let inModels = false;
  let modelsIndent = -1;
  let curModel = null;
  let effortsIndent = -1;
  let effortsChildIndent = -1;
  const flushModel = () => {
    if (curModel && curProvider) customModels.push({ provider: curProvider, ...curModel });
    curModel = null;
    effortsIndent = -1;
    effortsChildIndent = -1;
  };
  for (let i = start + 1; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = (rawLine.match(/^(\s*)/) || ["", ""])[1].length;
    if (indent < baseIndent) break;
    if (indent === baseIndent && (/^-(?:\s|$)/.test(trimmed) || /^id:/.test(trimmed))) break;
    const line = stripYamlComment(rawLine).trimEnd();
    const content = line.trim();
    if (!content) continue;
    if (!inProviders) {
      if (/^providers:\s*$/.test(content)) {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }
    if (indent <= providersIndent) {
      flushModel();
      inProviders = false;
      inModels = false;
      curProvider = null;
      continue;
    }
    if (providerIndent < 0 || indent === providerIndent) {
      const provMatch = content.match(/^([A-Za-z0-9_-]+):\s*$/);
      if (provMatch) {
        flushModel();
        providerIndent = indent;
        curProvider = provMatch[1];
        inModels = false;
        modelsIndent = -1;
        continue;
      }
    }
    if (!curProvider) continue;
    if (indent > providerIndent && /^models:\s*$/.test(content)) {
      flushModel();
      inModels = true;
      modelsIndent = indent;
      continue;
    }
    if (inModels) {
      if (indent <= modelsIndent) {
        flushModel();
        inModels = false;
        continue;
      }
      if (effortsIndent >= 0) {
        const isItem = /^-\s+/.test(content) && !/^-\s+id:/.test(content);
        if (indent > effortsIndent || (indent === effortsIndent && isItem)) {
          if (effortsChildIndent < 0) effortsChildIndent = indent;
          // Only read direct entries of reasoningEfforts (skip nested keys like thinkingBudget under a level).
          if (curModel && indent === effortsChildIndent) addEffortEntry(curModel, content);
          continue;
        }
        effortsIndent = -1;
        effortsChildIndent = -1;
      }
      const idMatch = content.match(/^-\s+id:\s*["']?([^\s"']+)["']?$/);
      if (idMatch) {
        flushModel();
        curModel = { id: idMatch[1], name: idMatch[1], reasoningEfforts: [], reasoningAny: false };
        continue;
      }
      if (!curModel) continue;
      const nameMatch = content.match(/^name:\s*["']?(.+?)["']?\s*$/);
      if (nameMatch) { curModel.name = nameMatch[1]; continue; }
      const reMatch = content.match(/^reasoningEfforts:\s*(.*)$/);
      if (reMatch) {
        const val = reMatch[1].trim();
        if (val === "") {
          effortsIndent = indent;
        } else if (val.startsWith("[")) {
          const close = val.lastIndexOf("]");
          curModel.reasoningEfforts = parseInlineList(val.slice(1, close >= 0 ? close : undefined));
        } else if (val.startsWith("{")) {
          const close = val.lastIndexOf("}");
          curModel.reasoningEfforts = parseInlineMap(val.slice(1, close >= 0 ? close : undefined));
        } else if (yamlTruthy(val)) {
          curModel.reasoningAny = true;
        }
      }
    }
  }
  flushModel();
  return customModels;
}

export function readHeadlessProfileInfo() {
  const result = { default: null, customModels: [] };
  try {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    const p = path.join(dshHome, "profiles", "headless", "cordis.patch.yml");
    if (!fs.existsSync(p)) return result;
    const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
    result.default = parseAgentDefaultModel(lines);
    result.customModels = parseLlmPiAiModels(lines);
  } catch {}
  return result;
}

export function readHeadlessProfileDefault() {
  return readHeadlessProfileInfo().default;
}

/**
 * Pick the effort level to emit for a provider/model. Native DeepSeek providers accept any normalized level;
 * custom models only get a level they actually advertise (closest lower, else closest higher).
 */
function resolveEffortForModel(provider, model, profileInfo, effort) {
  if (!effort) return null;
  if (NATIVE_PROVIDERS.has(provider)) return effort;
  const custom = profileInfo?.customModels?.find((m) => m.provider === provider && m.id === model);
  const levels = customReasoningLevels(custom);
  if (!levels.length) return null;
  if (levels.includes(effort)) return effort;
  const rank = (l) => EFFORT_ORDER.indexOf(l);
  const want = rank(effort);
  const sorted = levels.filter((l) => rank(l) >= 0).sort((a, b) => rank(a) - rank(b));
  if (!sorted.length) return null;
  const lower = sorted.filter((l) => rank(l) <= want);
  return lower.length ? lower[lower.length - 1] : sorted[0];
}

function resolveDefaultProvider() {
  if (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim()) {
    return API_KEY_PROVIDER;
  }
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  if (fs.existsSync(path.join(dshHome, ".credentials.yaml"))) {
    return ACCOUNT_PROVIDER;
  }
  return API_KEY_PROVIDER;
}

function canonicalProviderId(p) {
  const s = typeof p === "string" ? p.trim() : "";
  if (!s) return "";
  const lower = s.toLowerCase();
  return lower === "huggingface" || lower === "hugging-face" ? "hf" : s;
}

/**
 * Split a raw model slug into { provider, model }.
 * - explicitProvider (e.g. "hf") wins and keeps provider-native slugs intact ("openai/gpt-oss-120b:cerebras").
 * - "hf/..." / "huggingface/..." shorthand => { provider: "hf", model: rest }.
 * - otherwise "provider/model" splits on the first slash (e.g. "openai/gpt-5").
 */
export function splitProviderModel(rawModel, profileInfo = null, explicitProvider = null) {
  const info = profileInfo || readHeadlessProfileInfo();
  const profileDef = info.default;
  const defaultProvider = profileDef?.provider || resolveDefaultProvider();
  const defaultModel = profileDef?.model || DEFAULT_MODEL;
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  const explicit = canonicalProviderId(explicitProvider);
  if (explicit) {
    let model = trimmed;
    if (model) {
      const lower = model.toLowerCase();
      const prefixes = [`${explicit.toLowerCase()}/`];
      if (explicit === "hf") prefixes.push("hf:", "huggingface/", "huggingface:");
      for (const pre of prefixes) {
        if (lower.startsWith(pre) && model.length > pre.length) { model = model.slice(pre.length); break; }
      }
    } else {
      model = profileDef?.provider === explicit && profileDef?.model ? profileDef.model : DEFAULT_MODEL;
    }
    return { provider: explicit, model };
  }
  if (!trimmed) return { provider: defaultProvider, model: defaultModel };
  const hfColon = trimmed.match(/^(?:hf|huggingface):(.+)$/i);
  if (hfColon) return { provider: "hf", model: hfColon[1] };
  // Preserve provider-native slugs containing "/" (e.g. openai/gpt-oss-120b) when declared under defaultProvider.
  if (info.customModels?.some((m) => m.provider === defaultProvider && m.id === trimmed)) {
    return { provider: defaultProvider, model: trimmed };
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const head = trimmed.slice(0, slash);
    const rest = trimmed.slice(slash + 1);
    if (/^(hf|huggingface)$/i.test(head)) return { provider: "hf", model: rest };
    return { provider: head, model: rest };
  }
  const isBuiltInModel = DSH_MODELS.some((m) => m.slug === trimmed);
  return { provider: isBuiltInModel ? resolveDefaultProvider() : defaultProvider, model: trimmed };
}

function accumulateDshUsage(prev, raw) {
  if (!raw || typeof raw !== "object") return prev;
  const inputTokens = Number(raw.inputTokens || 0);
  const cachedInputTokens = Number(raw.cacheReadTokens || 0);
  const cacheCreationTokens = Number(raw.cacheWriteTokens || raw.cacheCreationTokens || raw.cache_creation_input_tokens || 0);
  const outputTokens = Number(raw.outputTokens || 0);
  const reasoningOutputTokens = Number(raw.reasoningTokens || 0);
  const totalTokens = Number(raw.totalTokens || (inputTokens + outputTokens));
  if (!prev) {
    return { inputTokens, cachedInputTokens, cacheCreationTokens, outputTokens, reasoningOutputTokens, totalTokens };
  }
  return {
    inputTokens: prev.inputTokens + inputTokens,
    cachedInputTokens: prev.cachedInputTokens + cachedInputTokens,
    cacheCreationTokens: (prev.cacheCreationTokens || 0) + cacheCreationTokens,
    outputTokens: prev.outputTokens + outputTokens,
    reasoningOutputTokens: prev.reasoningOutputTokens + reasoningOutputTokens,
    totalTokens: prev.totalTokens + totalTokens,
  };
}

function writeDshPatchOverlay({
  sessionDir,
  workerName,
  model,
  modelProvider,
  effort,
  pure,
  bridgeSocketPath,
  bridgeToken,
}) {
  const dir = path.join(sessionDir, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const patchPath = path.join(dir, `${workerName}.dsh-patch.yml`);

  const entries = [];
  const profileInfo = readHeadlessProfileInfo();
  const pm = splitProviderModel(model, profileInfo, modelProvider);
  const rawEffort = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  const requestedEffort = rawEffort && rawEffort !== "default" && rawEffort !== "off"
    ? normalizeEffortForHarness("dsh", rawEffort)
    : null;
  const explicitEffort = resolveEffortForModel(pm.provider, pm.model, profileInfo, requestedEffort);
  const canUseEffort = Boolean(explicitEffort);

  if (pm.provider === ACCOUNT_PROVIDER) {
    // dsh-headless disables local account/credentials plugins by default; re-enable them when using DeepSeek Account login.
    entries.push(
      { id: "authorization", disabled: false },
      { id: "deepseek-account", disabled: false },
      { id: "credentials", disabled: false }
    );
  } else if (pm.provider !== API_KEY_PROVIDER) {
    // Custom providers (e.g. bailian via llm-pi-ai) may store their API key in ~/.dsh/.credentials.yaml.
    entries.push({ id: "credentials", disabled: false });
  }
  const matchesProfileDefault = Boolean(
    profileInfo.default
    && profileInfo.default.provider === pm.provider
    && profileInfo.default.model === pm.model
  );
  if (model || modelProvider || canUseEffort || (pm.provider !== API_KEY_PROVIDER && !matchesProfileDefault)) {
    const cfg = { provider: pm.provider, model: pm.model };
    if (canUseEffort) cfg.reasoningEffort = explicitEffort;
    entries.push({ id: "agent-default-model", config: cfg });
  }

  if (!pure && bridgeSocketPath && bridgeToken) {
    entries.push({
      insert: [
        {
          id: "mcp-swarm",
          name: "@deepseek-ai/dsh-mcp-client",
          config: {
            transport: "stdio",
            serverName: "swarm",
            command: process.execPath,
            args: [BRIDGE_MCP_PATH],
            env: {
              SWARM_BRIDGE_SOCK: bridgeSocketPath,
              SWARM_BRIDGE_TOKEN: bridgeToken,
            },
            failOnStartupError: true,
          },
        },
      ],
    });
  }

  if (pure) {
    for (const id of [
      "agent-instructions",
      "skill",
      "skill-filesystem",
      "tool-skill",
      "session-persistence-jsonl",
    ]) {
      entries.push({ id, disabled: true });
    }
  }

  // JSON is valid YAML 1.2 and avoids string-escaping edge cases with arbitrary paths/tokens.
  fs.writeFileSync(patchPath, JSON.stringify(entries, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return patchPath;
}

function resolveWorktreeGitDirs(workspace, sandbox) {
  if (sandbox !== "workspace-write" || workspace?.mode !== "worktree" || !workspace.repoRoot) return [];
  const gitPath = path.join(workspace.repoRoot, ".git");
  try {
    if (fs.existsSync(gitPath)) return [fs.realpathSync(gitPath)];
  } catch {}
  return [];
}

function buildDshArgs({
  sandbox,
  resumeSessionId,
  patchPath,
  additionalDirs = [],
}) {
  const permissionMode = sandbox === "danger-full-access"
    ? "danger-full-access"
    : sandbox === "workspace-write"
      ? "workspace-write"
      : "read-only";

  const args = [
    "--profile", "headless",
    "--patch", patchPath,
    "--json",
    "--permission-mode", permissionMode,
    "--approval-policy", "never",
  ];
  if (resumeSessionId) args.push("--session-id", resumeSessionId);
  for (const dir of additionalDirs) {
    if (dir) args.push("--add-dir", dir);
  }
  args.push("-");
  return args;
}

export class DshDriver {
  constructor(opts = {}) {
    this.harness = "dsh";
    this.supportsSteer = false;
    this._binOpts = { explicit: opts.dshBin, envVar: "DSH_BIN" };
    this.plan = resolveBinaryPlan("dsh", this._binOpts);
    this.bin = this.plan.path || this.plan.requested || "dsh";
    this.activeProcs = new Map(); // workerKey -> { child, settled, interrupted }
  }

  /** Re-resolve lazily so installing dsh later works without restarting the MCP server. */
  _ensurePlan() {
    if (!this.plan.available || (this.plan.path && !fs.existsSync(this.plan.path))) {
      this.plan = resolveBinaryPlan("dsh", this._binOpts);
      this.bin = this.plan.path || this.plan.requested || "dsh";
    }
    return this.plan;
  }

  listModels({ all = false } = {}) {
    const info = readHeadlessProfileInfo();
    const profDef = info.default;
    const defaultProvider = profDef?.provider || resolveDefaultProvider();
    const defaultModel = profDef?.model || DEFAULT_MODEL;
    const seen = new Set();
    const models = [];
    const pushModel = (m) => {
      if (!m?.slug || seen.has(m.slug)) return;
      seen.add(m.slug);
      models.push(m);
    };

    if (profDef && profDef.provider && !NATIVE_PROVIDERS.has(profDef.provider)) {
      const defCustom = info.customModels.find((c) => c.provider === profDef.provider && c.id === profDef.model);
      pushModel({
        slug: profDef.model || defaultModel,
        name: defCustom?.name || profDef.model || defaultModel,
        isDefault: true,
        reasoningLevels: customReasoningLevels(defCustom),
      });
      for (const c of info.customModels) {
        const slug = c.provider === profDef.provider ? c.id : `${c.provider}/${c.id}`;
        pushModel({
          slug,
          name: c.name || c.id,
          isDefault: false,
          reasoningLevels: customReasoningLevels(c),
        });
      }
      if (all) {
        for (const m of DSH_MODELS) {
          pushModel({ ...m, slug: `${API_KEY_PROVIDER}/${m.slug}`, isDefault: false });
        }
      }
    } else {
      if (profDef?.model && !DSH_MODELS.some((m) => m.slug === profDef.model)) {
        pushModel({
          slug: profDef.model,
          name: profDef.model,
          isDefault: true,
          reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
        });
      }
      for (const m of DSH_MODELS) {
        pushModel({ ...m, isDefault: m.slug === defaultModel });
      }
      for (const c of info.customModels) {
        pushModel({
          slug: `${c.provider}/${c.id}`,
          name: c.name || c.id,
          isDefault: false,
          reasoningLevels: customReasoningLevels(c),
        });
      }
    }

    return {
      harness: "dsh",
      provider: defaultProvider,
      defaultModel,
      models,
    };
  }

  steer(_workerKey, _text) {
    // dsh --profile headless is one-shot per turn; returning false lets runtime queue follow-up turns.
    return false;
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
      try { fs.unlinkSync(path.join(sessionDir, "bridge", `${workerName}.dsh-patch.yml`)); } catch {}
    }
    return entry?.killPromise || Promise.resolve(true);
  }

  async runTurn({
    workerKey,
    sessionDir,
    workerName,
    cwd,
    workspace,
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
        error: { message: `DSH CLI is not available: ${plan.reason || "binary not found"}` },
        finalAnswer: "",
        threadId: threadId || null,
        resolvedModel: splitProviderModel(model, null, modelProvider).model,
        usage: null,
      };
    }
    const resumeSessionId = pure ? null : (threadId || null);
    const patchPath = writeDshPatchOverlay({
      sessionDir,
      workerName,
      model,
      modelProvider,
      effort,
      pure,
      bridgeSocketPath,
      bridgeToken,
    });
    const additionalDirs = [...new Set([...resolveWorktreeGitDirs(workspace, sandbox), ...(extraDirs || [])])];
    const args = buildDshArgs({
      sandbox,
      resumeSessionId,
      patchPath,
      additionalDirs,
    });

    let child;
    try {
      child = spawnResolved(plan, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: scopedChildEnv("dsh", { ...extraEnv, ...accessEnv({ allowInternet, extraDirs }) }),
      });
    } catch (err) {
      return {
        status: "failed",
        error: { message: `Failed to spawn dsh (${plan.path}): ${err.message}` },
        finalAnswer: "",
        threadId: threadId || null,
        resolvedModel: splitProviderModel(model, null, modelProvider).model,
        usage: null,
      };
    }
    child.stdin.on("error", () => {});

    const entry = { child, settled: false, interrupted: false, killPromise: null };
    this.activeProcs.set(workerKey, entry);

    let stderr = "";
    let finalSessionId = threadId || null;
    const resolvedModel = splitProviderModel(model, null, modelProvider).model;
    let finalAnswer = "";
    let lastAssistantText = "";
    let usage = null;
    let resultError = null;
    let sawFinal = false;
    let textIdx = 0;
    let toolSeq = 0;
    const toolCalls = new Map(); // callId -> { id, name, input }

    const emit = (ev) => {
      try { onEvent?.(ev); } catch {}
    };
    emit({ type: "resolvedModel", model: resolvedModel });

    const handleLine = (msg) => {
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "session" && msg.sessionId) {
        if (msg.sessionId !== finalSessionId) {
          finalSessionId = msg.sessionId;
          emit({ type: "threadStarted", threadId: finalSessionId, model: resolvedModel });
        }
        return;
      }

      if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
        lastAssistantText = msg.text;
        emit({ type: "delta", itemId: `dsh-txt-${textIdx++}`, delta: msg.text });
        emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.text, phase: "commentary" } });
        return;
      }

      if (msg.type === "tool_call") {
        const tname = String(msg.tool || "");
        const input = (msg.input && typeof msg.input === "object") ? msg.input : {};
        const rawId = msg.callId ?? msg.toolCallId ?? msg.id ?? null;
        const itemId = rawId !== null && rawId !== "" ? String(rawId) : `dsh-tool-${++toolSeq}`;
        if (rawId !== null && rawId !== "") toolCalls.set(String(rawId), { id: itemId, name: tname, input });
        if (/^(bash|pwsh|shell)$/i.test(tname)) {
          emit({
            type: "item",
            phase: "started",
            item: { id: itemId, itemId, callId: itemId, type: "commandExecution", command: String(input.command || input.cmd || "") },
          });
        } else if (/^(edit|write|apply_patch|multi_edit)$/i.test(tname)) {
          const fp = input.file_path || input.path || input.filePath || "";
          emit({
            type: "item",
            phase: "started",
            item: { id: itemId, itemId, callId: itemId, type: "fileChange", status: "in_progress", changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: "" }] : [] },
          });
        } else {
          const displayTool = tname.startsWith("mcp__swarm__") ? tname.slice("mcp__swarm__".length) : tname;
          emit({
            type: "item",
            phase: "started",
            item: { id: itemId, itemId, callId: itemId, type: "dynamicToolCall", tool: displayTool, arguments: input },
          });
        }
        return;
      }

      if (msg.type === "tool_result") {
        const rawId = msg.callId ?? msg.toolCallId ?? msg.id ?? null;
        const key = rawId !== null && rawId !== "" ? String(rawId) : null;
        const call = key ? toolCalls.get(key) : null;
        if (!call) return;
        toolCalls.delete(key);
        const itemId = call.id || key;
        const isErr = msg.status === "error" || Boolean(msg.error);
        const textOut = typeof msg.result === "string" ? msg.result : (msg.error?.message || "");
        const tname = String(call.name || "");
        if (/^(bash|pwsh|shell)$/i.test(tname)) {
          emit({
            type: "item",
            phase: "completed",
            item: {
              id: itemId,
              itemId,
              callId: itemId,
              type: "commandExecution",
              command: String(call.input?.command || call.input?.cmd || ""),
              status: isErr ? "failed" : "completed",
              exitCode: isErr ? 1 : 0,
              aggregatedOutput: textOut,
            },
          });
        } else if (/^(edit|write|apply_patch|multi_edit)$/i.test(tname)) {
          const fp = call.input?.file_path || call.input?.path || call.input?.filePath || "";
          emit({
            type: "item",
            phase: "completed",
            item: {
              id: itemId,
              itemId,
              callId: itemId,
              type: "fileChange",
              status: isErr ? "failed" : "completed",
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
              callId: itemId,
              type: "dynamicToolCall",
              tool: tname.slice("mcp__swarm__".length),
              arguments: call.input,
              status: isErr ? "failed" : "completed",
              success: !isErr,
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
              callId: itemId,
              type: "dynamicToolCall",
              tool: tname,
              arguments: call.input,
              status: isErr ? "failed" : "completed",
              success: !isErr,
              contentItems: [{ type: "text", text: textOut.slice(0, 400) }],
            },
          });
        }
        return;
      }

      if (msg.type === "status") {
        if (msg.phase === "step_end" && msg.usage) {
          usage = accumulateDshUsage(usage, msg.usage);
          emit({ type: "usage", usage });
        } else if (msg.phase === "turn_end" && msg.reason?.kind === "error") {
          const e = msg.reason.error || {};
          resultError = {
            message: e.message || `dsh turn failed (${e.code || "error"})`,
            code: e.code || "dsh_error",
          };
        }
        return;
      }

      if (msg.type === "error") {
        resultError = {
          message: msg.message || "dsh headless error",
          code: msg.code || "dsh_error",
        };
        return;
      }

      if (msg.type === "final") {
        sawFinal = true;
        if (msg.sessionId && msg.sessionId !== finalSessionId) {
          finalSessionId = msg.sessionId;
          emit({ type: "threadStarted", threadId: finalSessionId, model: resolvedModel });
        }
        if (typeof msg.text === "string" && msg.text.trim()) {
          finalAnswer = msg.text;
          if (msg.text.trim() !== lastAssistantText.trim()) {
            emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.text, phase: "final_answer" } });
          }
        }
        if (msg.reason?.kind === "error") {
          const e = msg.reason.error || {};
          resultError = {
            message: e.message || `dsh turn failed (${e.code || "error"})`,
            code: e.code || "dsh_error",
          };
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

    const taskText = (!resumeSessionId || pure) && instructions
      ? `${instructions}\n\n${String(prompt || "")}`
      : String(prompt || "");
    try {
      child.stdin.end(taskText, "utf8");
    } catch {}

    return await new Promise((resolve) => {
      const finish = (res) => {
        if (entry.settled) return;
        entry.settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
        resolve(res);
      };
      child.on("error", (err) => {
        finish({
          status: entry.interrupted || signal?.aborted ? "interrupted" : "failed",
          error: { message: `Failed to spawn dsh (${this.bin}): ${err.message}` },
          finalAnswer: finalAnswer || lastAssistantText,
          threadId: finalSessionId,
          resolvedModel,
          usage,
        });
      });
      child.on("close", (code, sig) => {
        // Flush trailing stdout BEFORE evaluating final/error state.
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
        if (sawFinal && (code === 0 || code === null)) {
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
        const msg = stderr.trim() || `dsh exited with code ${code}${sig ? ` (${sig})` : ""}`;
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
