// Provider Registry for Codex model providers (v0.8).
// ESM, node builtins only. Environment is read lazily at call time so callers
// and tests can change process.env between calls.
//
// SECURITY: token values are only ever placed into the `env` object returned by
// resolveProviderEnv() (and therefore buildCodexProviderOptions().childEnv).
// They are never logged, never included in status/presets, and never put on a
// command line (pure args reference the env var NAME via env_key).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const WIRE_API = "responses";
export const PROVIDER_SUPPORTED_EFFORTS = Object.freeze(["low", "medium", "high"]);
const PROVIDER_EFFORT_SET = new Set(PROVIDER_SUPPORTED_EFFORTS);

/**
 * Clamp a reasoning effort for custom Codex model providers (`hf`, `ollama`, `lmstudio`, `local`).
 * When `providerId` is explicitly supplied and resolves to null (default OpenAI provider), returns
 * `effort` unchanged; otherwise clamps unsupported efforts (e.g. `xhigh`/`max`/`ultra`/`persistent`)
 * to `"high"`.
 */
export function clampProviderEffort(effort, providerId) {
  if (arguments.length >= 2 && !normalizeProviderId(providerId)) return effort;
  if (effort === null || effort === undefined || effort === "") return effort;
  const desired = String(effort).trim().toLowerCase();
  if (!desired) return effort;
  return PROVIDER_EFFORT_SET.has(desired) ? desired : "high";
}

function envValue(name) {
  const v = process.env[name];
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t : null;
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Built-in providers. Dynamic fields are getters so env is read at call time.
export const PROVIDERS = Object.freeze({
  hf: Object.freeze({
    id: "hf",
    name: "Hugging Face",
    aliases: Object.freeze(["huggingface"]),
    baseUrlEnv: "HF_BASE_URL",
    defaultBaseUrl: "https://router.huggingface.co/v1",
    get baseUrl() { return envValue("HF_BASE_URL") || "https://router.huggingface.co/v1"; },
    get envKey() { return "HF_TOKEN"; },
    tokenRequired: true,
    wireApi: WIRE_API,
    kind: "remote",
    optIn: false,
  }),
  ollama: Object.freeze({
    id: "ollama",
    name: "Ollama",
    aliases: Object.freeze([]),
    baseUrlEnv: "OLLAMA_BASE_URL",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    get baseUrl() { return envValue("OLLAMA_BASE_URL") || "http://127.0.0.1:11434/v1"; },
    get envKey() { return null; },
    tokenRequired: false,
    wireApi: WIRE_API,
    kind: "local",
    optIn: true,
  }),
  lmstudio: Object.freeze({
    id: "lmstudio",
    name: "LM Studio",
    aliases: Object.freeze([]),
    baseUrlEnv: "LMSTUDIO_BASE_URL",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    get baseUrl() { return envValue("LMSTUDIO_BASE_URL") || "http://127.0.0.1:1234/v1"; },
    get envKey() { return null; },
    tokenRequired: false,
    wireApi: WIRE_API,
    kind: "local",
    optIn: true,
  }),
  local: Object.freeze({
    id: "local",
    name: "Local (OpenAI-compatible)",
    aliases: Object.freeze([]),
    baseUrlEnv: "LOCAL_LLM_BASE_URL",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    get baseUrl() { return envValue("LOCAL_LLM_BASE_URL") || "http://127.0.0.1:8000/v1"; },
    // Only advertise env_key when the optional key is actually present.
    get envKey() { return envValue("LOCAL_LLM_API_KEY") ? "LOCAL_LLM_API_KEY" : null; },
    tokenRequired: false,
    wireApi: WIRE_API,
    kind: "local",
    optIn: true,
  }),
});

const ALIASES = (() => {
  const map = new Map();
  for (const p of Object.values(PROVIDERS)) {
    map.set(p.id, p.id);
    for (const a of p.aliases) map.set(a, p.id);
  }
  return map;
})();

// Ids that mean "Codex's default (OpenAI) provider", i.e. no custom provider.
const DEFAULT_PROVIDER_IDS = new Set(["openai", "default"]);

/**
 * Canonicalize a provider id. Returns null for empty / "openai" / "default"
 * (the built-in Codex provider), the canonical id for known providers/aliases,
 * and the lowercased trimmed id for unknown values so callers can reject it
 * via isKnownProvider().
 */
export function normalizeProviderId(id) {
  if (id === null || id === undefined) return null;
  const s = String(id).trim().toLowerCase();
  if (!s || DEFAULT_PROVIDER_IDS.has(s)) return null;
  return ALIASES.get(s) || s;
}

export function isKnownProvider(id) {
  const n = normalizeProviderId(id);
  return !!n && Object.prototype.hasOwnProperty.call(PROVIDERS, n);
}

/** Resolved descriptor `{ id, name, baseUrl, envKey, wireApi, kind, optIn }` or null. */
export function getProvider(id) {
  if (!isKnownProvider(id)) return null;
  const p = PROVIDERS[normalizeProviderId(id)];
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    envKey: p.envKey,
    wireApi: p.wireApi,
    kind: p.kind,
    optIn: p.optIn,
  };
}

function hfTokenFilePath() {
  const hfHome = envValue("HF_HOME");
  return hfHome ? join(hfHome, "token") : join(homedir(), ".cache", "huggingface", "token");
}

function readHfTokenFile() {
  try {
    const t = readFileSync(hfTokenFilePath(), "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

// Internal: { value, source } without exposing anything else.
function lookupToken(id) {
  if (id === "hf") {
    const a = envValue("HF_TOKEN");
    if (a) return { value: a, source: "env:HF_TOKEN" };
    const b = envValue("HUGGINGFACE_HUB_TOKEN");
    if (b) return { value: b, source: "env:HUGGINGFACE_HUB_TOKEN" };
    const f = readHfTokenFile();
    if (f) return { value: f, source: "file" };
    return { value: null, source: null };
  }
  if (id === "local") {
    const k = envValue("LOCAL_LLM_API_KEY");
    if (k) return { value: k, source: "env:LOCAL_LLM_API_KEY" };
  }
  return { value: null, source: null };
}

/**
 * `{ env, tokenPresent, source }`. `env` is the ONLY place the token value is
 * returned; it is meant to be merged into the child process environment.
 */
export function resolveProviderEnv(id) {
  const n = normalizeProviderId(id);
  if (!n) return { env: {}, tokenPresent: false, source: null };
  if (!isKnownProvider(n)) throw codedError("UNKNOWN_PROVIDER", `Unknown model provider: ${n}`);
  const { value, source } = lookupToken(n);
  if (!value) return { env: {}, tokenPresent: false, source: null };
  const key = n === "hf" ? "HF_TOKEN" : "LOCAL_LLM_API_KEY";
  return { env: { [key]: value }, tokenPresent: true, source };
}

// Longest prefixes first so `huggingface/` is not shadowed by anything shorter.
const MODEL_PREFIXES = [
  ["huggingface/", "hf"],
  ["huggingface:", "hf"],
  ["lmstudio/", "lmstudio"],
  ["ollama/", "ollama"],
  ["local/", "local"],
  ["hf/", "hf"],
  ["hf:", "hf"],
];

/**
 * Split a possibly provider-prefixed model slug.
 * `hf/openai/gpt-oss-120b:cerebras` -> { provider: "hf", model: "openai/gpt-oss-120b:cerebras",
 * qualifiedSlug: "hf/openai/gpt-oss-120b:cerebras" }. `openai/gpt-5` is never a provider.
 * Throws PROVIDER_CONFLICT when an explicit provider disagrees with the prefix.
 */
export function parseProviderModel(rawModel, explicitProvider) {
  const explicit = normalizeProviderId(explicitProvider);
  const raw = rawModel === null || rawModel === undefined ? "" : String(rawModel).trim();
  if (!raw) return { provider: explicit || null, model: null, qualifiedSlug: null };

  const lower = raw.toLowerCase();
  for (const [prefix, providerId] of MODEL_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    if (explicit && explicit !== providerId) {
      throw codedError(
        "PROVIDER_CONFLICT",
        `Model prefix provider "${providerId}" conflicts with explicit provider "${explicit}"`,
      );
    }
    const model = raw.slice(prefix.length).trim();
    if (!model) return { provider: providerId, model: null, qualifiedSlug: null };
    return { provider: providerId, model, qualifiedSlug: `${providerId}/${model}` };
  }

  const provider = explicit || null;
  return { provider, model: raw, qualifiedSlug: provider ? `${provider}/${raw}` : raw };
}

/**
 * Options for the Codex app-server path:
 * `{ modelProvider, config: { model_providers: { [id]: {...} } }, childEnv }` or null.
 */
export function buildCodexProviderOptions(providerId) {
  const n = normalizeProviderId(providerId);
  if (!n) return null;
  const p = getProvider(n);
  if (!p) throw codedError("UNKNOWN_PROVIDER", `Unknown model provider: ${n}`);
  const entry = { name: p.name, base_url: p.baseUrl, wire_api: WIRE_API };
  if (p.envKey) entry.env_key = p.envKey;
  return {
    modelProvider: p.id,
    config: { model_providers: { [p.id]: entry } },
    childEnv: resolveProviderEnv(p.id).env,
  };
}

/** Repeated `-c key=value` TOML overrides for `codex exec`-style invocations. No secrets. */
export function buildCodexPureProviderArgs(providerId) {
  const n = normalizeProviderId(providerId);
  if (!n) return [];
  const p = getProvider(n);
  if (!p) throw codedError("UNKNOWN_PROVIDER", `Unknown model provider: ${n}`);
  const q = (v) => JSON.stringify(String(v));
  const pre = `model_providers.${p.id}`;
  const args = [
    "-c", `model_provider=${q(p.id)}`,
    "-c", `${pre}.name=${q(p.name)}`,
    "-c", `${pre}.base_url=${q(p.baseUrl)}`,
    "-c", `${pre}.wire_api=${q(WIRE_API)}`,
  ];
  if (p.envKey) args.push("-c", `${pre}.env_key=${q(p.envKey)}`);
  return args;
}

/** Secret-free status for every built-in provider. */
export function getProviderStatus() {
  return Object.values(PROVIDERS).map((p) => {
    const { source } = lookupToken(p.id);
    const tokenPresent = !!source;
    const baseUrlOverridden = !!envValue(p.baseUrlEnv);
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      optIn: p.optIn,
      baseUrl: p.baseUrl,
      baseUrlOverridden,
      envKey: p.envKey,
      configured: p.kind === "remote" ? tokenPresent : true,
      tokenPresent,
      tokenSource: source,
    };
  });
}

const HF_PRESET_MODELS = [
  ["openai/gpt-oss-120b", "GPT-OSS 120B (Hugging Face)", "OpenAI gpt-oss-120b via Hugging Face Inference Providers (auto-routed)."],
  ["openai/gpt-oss-20b", "GPT-OSS 20B (Hugging Face)", "OpenAI gpt-oss-20b via Hugging Face Inference Providers (auto-routed)."],
  ["openai/gpt-oss-120b:cerebras", "GPT-OSS 120B (HF · Cerebras)", "OpenAI gpt-oss-120b via Hugging Face, pinned to the Cerebras backend."],
  ["openai/gpt-oss-120b:fireworks-ai", "GPT-OSS 120B (HF · Fireworks)", "OpenAI gpt-oss-120b via Hugging Face, pinned to the Fireworks AI backend."],
  ["openai/gpt-oss-120b:together", "GPT-OSS 120B (HF · Together)", "OpenAI gpt-oss-120b via Hugging Face, pinned to the Together AI backend."],
];

/**
 * Model presets for provider-routed models. Local providers have no known model
 * names, so they are only exposed via getProviderStatus().
 */
export function listProviderPresets() {
  return HF_PRESET_MODELS.map(([model, displayName, description]) => {
    const slug = `hf/${model}`;
    return {
      id: slug,
      slug,
      model,
      modelProvider: "hf",
      displayName,
      harness: "codex",
      description,
      supportedReasoningEfforts: ["low", "medium", "high"],
      isDefault: false,
      preset: true,
    };
  });
}

const HF_TOKEN_PATTERN = /hf_[A-Za-z0-9]{20,}/g;

/** Replace HF-looking tokens and currently resolved provider secrets with [REDACTED]. */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return text;
  let out = text.replace(HF_TOKEN_PATTERN, "[REDACTED]");
  const secretValues = new Set();
  for (const id of ["hf", "local"]) {
    try { const v = lookupToken(id).value; if (v && v.length >= 4) secretValues.add(v); } catch {}
  }
  for (const envKey of ["HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "LOCAL_LLM_API_KEY"]) {
    const v = envValue(envKey);
    if (v && v.length >= 4) secretValues.add(v);
  }
  for (const value of secretValues) out = out.split(value).join("[REDACTED]");
  return out;
}
