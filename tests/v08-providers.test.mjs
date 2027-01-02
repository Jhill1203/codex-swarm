import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDERS,
  normalizeProviderId,
  isKnownProvider,
  getProvider,
  resolveProviderEnv,
  parseProviderModel,
  buildCodexProviderOptions,
  buildCodexPureProviderArgs,
  getProviderStatus,
  listProviderPresets,
  redactSecrets,
} from "../server/providers.mjs";

const ENV_KEYS = [
  "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "HF_HOME", "HF_BASE_URL",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "CODEX_SWARM_GEMINI_BASE_URL", "GEMINI_OPENAI_BASE_URL",
  "XAI_API_KEY", "GROK_API_KEY", "CODEX_SWARM_XAI_BASE_URL", "XAI_BASE_URL",
  "OLLAMA_BASE_URL", "LMSTUDIO_BASE_URL", "LOCAL_LLM_BASE_URL", "LOCAL_LLM_API_KEY",
];
let saved;
let hfHome;
const FAKE = "hf_testTOKEN1234567890abcdefXYZ";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  hfHome = mkdtempSync(join(tmpdir(), "v08-prov-"));
  process.env.HF_HOME = hfHome; // isolate from the real ~/.cache/huggingface/token
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(hfHome, { recursive: true, force: true });
});

test("normalizeProviderId / isKnownProvider", () => {
  assert.equal(normalizeProviderId(" HuggingFace "), "hf");
  assert.equal(normalizeProviderId("HF"), "hf");
  assert.equal(normalizeProviderId(""), null);
  assert.equal(normalizeProviderId(null), null);
  assert.equal(normalizeProviderId("openai"), null);
  assert.equal(normalizeProviderId("Mystery"), "mystery");
  assert.equal(isKnownProvider("huggingface"), true);
  assert.equal(isKnownProvider("ollama"), true);
  assert.equal(isKnownProvider("mystery"), false);
  assert.equal(isKnownProvider(""), false);
  assert.deepEqual(Object.keys(PROVIDERS).sort(), ["gemini", "hf", "lmstudio", "local", "ollama", "xai"]);
});

test("getProvider reads env lazily", () => {
  assert.equal(getProvider("hf").baseUrl, "https://router.huggingface.co/v1");
  process.env.HF_BASE_URL = "https://example.test/v1";
  assert.equal(getProvider("hf").baseUrl, "https://example.test/v1");
  assert.equal(getProvider("local").envKey, null);
  process.env.LOCAL_LLM_API_KEY = "sk-local";
  assert.equal(getProvider("local").envKey, "LOCAL_LLM_API_KEY");
  assert.equal(getProvider("ollama").kind, "local");
  assert.equal(getProvider("ollama").optIn, true);
  assert.equal(getProvider("nope"), null);
});

test("parseProviderModel prefixes", () => {
  assert.deepEqual(parseProviderModel("hf/openai/gpt-oss-120b:cerebras"), {
    provider: "hf", model: "openai/gpt-oss-120b:cerebras", qualifiedSlug: "hf/openai/gpt-oss-120b:cerebras",
  });
  assert.deepEqual(parseProviderModel("hf:openai/gpt-oss-20b"), {
    provider: "hf", model: "openai/gpt-oss-20b", qualifiedSlug: "hf/openai/gpt-oss-20b",
  });
  assert.deepEqual(parseProviderModel("HuggingFace/openai/gpt-oss-120b"), {
    provider: "hf", model: "openai/gpt-oss-120b", qualifiedSlug: "hf/openai/gpt-oss-120b",
  });
  assert.deepEqual(parseProviderModel("huggingface:Qwen/Qwen3:together"), {
    provider: "hf", model: "Qwen/Qwen3:together", qualifiedSlug: "hf/Qwen/Qwen3:together",
  });
  assert.deepEqual(parseProviderModel("ollama/llama3"), {
    provider: "ollama", model: "llama3", qualifiedSlug: "ollama/llama3",
  });
  assert.deepEqual(parseProviderModel("lmstudio/qwen2.5-7b"), {
    provider: "lmstudio", model: "qwen2.5-7b", qualifiedSlug: "lmstudio/qwen2.5-7b",
  });
  assert.deepEqual(parseProviderModel("local/my-model"), {
    provider: "local", model: "my-model", qualifiedSlug: "local/my-model",
  });
});

test("parseProviderModel explicit provider, passthrough, conflict, empty", () => {
  assert.deepEqual(parseProviderModel("openai/gpt-oss-120b", "huggingface"), {
    provider: "hf", model: "openai/gpt-oss-120b", qualifiedSlug: "hf/openai/gpt-oss-120b",
  });
  assert.deepEqual(parseProviderModel("hf/openai/gpt-oss-120b", "hf"), {
    provider: "hf", model: "openai/gpt-oss-120b", qualifiedSlug: "hf/openai/gpt-oss-120b",
  });
  assert.deepEqual(parseProviderModel("openai/gpt-5"), {
    provider: null, model: "openai/gpt-5", qualifiedSlug: "openai/gpt-5",
  });
  assert.deepEqual(parseProviderModel("gpt-5.2-codex", "openai"), {
    provider: null, model: "gpt-5.2-codex", qualifiedSlug: "gpt-5.2-codex",
  });
  assert.throws(() => parseProviderModel("hf/openai/gpt-oss-120b", "ollama"), (e) => e.code === "PROVIDER_CONFLICT");
  assert.deepEqual(parseProviderModel(null, "hf"), { provider: "hf", model: null, qualifiedSlug: null });
  assert.deepEqual(parseProviderModel(""), { provider: null, model: null, qualifiedSlug: null });
});

test("buildCodexPureProviderArgs", () => {
  assert.deepEqual(buildCodexPureProviderArgs(null), []);
  assert.deepEqual(buildCodexPureProviderArgs("huggingface"), [
    "-c", 'model_provider="hf"',
    "-c", 'model_providers.hf.name="Hugging Face"',
    "-c", 'model_providers.hf.base_url="https://router.huggingface.co/v1"',
    "-c", 'model_providers.hf.wire_api="responses"',
    "-c", 'model_providers.hf.env_key="HF_TOKEN"',
  ]);
  const ollama = buildCodexPureProviderArgs("ollama");
  assert.equal(ollama.some((a) => a.includes("env_key")), false);
  assert.ok(ollama.includes('model_providers.ollama.base_url="http://127.0.0.1:11434/v1"'));
  assert.throws(() => buildCodexPureProviderArgs("nope"), (e) => e.code === "UNKNOWN_PROVIDER");
  process.env.HF_TOKEN = FAKE;
  assert.equal(JSON.stringify(buildCodexPureProviderArgs("hf")).includes(FAKE), false);
});

test("buildCodexProviderOptions shape", () => {
  assert.equal(buildCodexProviderOptions(""), null);
  process.env.HF_TOKEN = FAKE;
  assert.deepEqual(buildCodexProviderOptions("hf"), {
    modelProvider: "hf",
    config: {
      model_providers: {
        hf: { name: "Hugging Face", base_url: "https://router.huggingface.co/v1", wire_api: "responses", env_key: "HF_TOKEN" },
      },
    },
    childEnv: { HF_TOKEN: FAKE },
  });
  const o = buildCodexProviderOptions("lmstudio");
  assert.deepEqual(o.config.model_providers.lmstudio, {
    name: "LM Studio", base_url: "http://127.0.0.1:1234/v1", wire_api: "responses",
  });
  assert.deepEqual(o.childEnv, {});
  assert.throws(() => buildCodexProviderOptions("nope"), (e) => e.code === "UNKNOWN_PROVIDER");
});

test("resolveProviderEnv lookup order", () => {
  assert.deepEqual(resolveProviderEnv("hf"), { env: {}, tokenPresent: false, source: null });
  writeFileSync(join(hfHome, "token"), "  hf_fileTOKENabcdefghijklmnop\n");
  assert.deepEqual(resolveProviderEnv("hf"), {
    env: { HF_TOKEN: "hf_fileTOKENabcdefghijklmnop" }, tokenPresent: true, source: "file",
  });
  process.env.HUGGINGFACE_HUB_TOKEN = "hf_hubTOKENabcdefghijklmnop";
  assert.equal(resolveProviderEnv("hf").source, "env:HUGGINGFACE_HUB_TOKEN");
  assert.equal(resolveProviderEnv("hf").env.HF_TOKEN, "hf_hubTOKENabcdefghijklmnop");
  process.env.HF_TOKEN = FAKE;
  assert.deepEqual(resolveProviderEnv("huggingface"), { env: { HF_TOKEN: FAKE }, tokenPresent: true, source: "env:HF_TOKEN" });
  assert.deepEqual(resolveProviderEnv("ollama"), { env: {}, tokenPresent: false, source: null });
  process.env.LOCAL_LLM_API_KEY = "sk-local-key";
  assert.deepEqual(resolveProviderEnv("local").env, { LOCAL_LLM_API_KEY: "sk-local-key" });
});

test("getProviderStatus contains no secrets", () => {
  let status = getProviderStatus();
  let hf = status.find((s) => s.id === "hf");
  assert.equal(hf.configured, false);
  assert.equal(hf.tokenPresent, false);
  assert.equal(hf.tokenSource, null);
  process.env.HF_TOKEN = FAKE;
  process.env.LOCAL_LLM_API_KEY = "sk-very-secret-local";
  process.env.OLLAMA_BASE_URL = "http://10.0.0.5:11434/v1";
  status = getProviderStatus();
  const json = JSON.stringify(status);
  assert.equal(json.includes(FAKE), false);
  assert.equal(json.includes("sk-very-secret-local"), false);
  hf = status.find((s) => s.id === "hf");
  assert.equal(hf.configured, true);
  assert.equal(hf.tokenSource, "env:HF_TOKEN");
  assert.equal(hf.envKey, "HF_TOKEN");
  const ollama = status.find((s) => s.id === "ollama");
  assert.equal(ollama.baseUrlOverridden, true);
  assert.equal(ollama.baseUrl, "http://10.0.0.5:11434/v1");
  assert.equal(ollama.configured, true);
  assert.equal(status.find((s) => s.id === "lmstudio").baseUrlOverridden, false);
  for (const s of status) {
    for (const k of ["id", "name", "kind", "optIn", "baseUrl", "envKey", "configured", "tokenPresent", "tokenSource", "baseUrlOverridden"]) {
      assert.ok(k in s, `${s.id} missing ${k}`);
    }
  }
});

test("listProviderPresets", () => {
  const presets = listProviderPresets();
  const slugs = presets.map((p) => p.slug);
  for (const s of [
    "hf/openai/gpt-oss-120b", "hf/openai/gpt-oss-20b", "hf/openai/gpt-oss-120b:cerebras",
    "hf/openai/gpt-oss-120b:fireworks-ai", "hf/openai/gpt-oss-120b:together",
    "gemini/gemini-4-neon", "gemini/gemini-2.5-pro",
    "xai/grok-4", "xai/grok-code-fast-1",
  ]) assert.ok(slugs.includes(s), s);
  for (const p of presets) {
    assert.equal(p.id, p.slug);
    assert.ok(["hf", "gemini", "xai"].includes(p.modelProvider));
    assert.equal(p.slug, `${p.modelProvider}/${p.model}`);
    assert.equal(p.harness, "codex");
    assert.equal(p.isDefault, false);
    assert.equal(p.preset, true);
    assert.deepEqual(p.supportedReasoningEfforts, ["low", "medium", "high"]);
    assert.deepEqual(parseProviderModel(p.slug), { provider: p.modelProvider, model: p.model, qualifiedSlug: p.slug });
  }
});

test("redactSecrets", () => {
  assert.equal(redactSecrets("token hf_abcdefghijklmnopqrstuvwxyz ok"), "token [REDACTED] ok");
  process.env.HF_TOKEN = "custom-secret-value";
  assert.equal(redactSecrets("x custom-secret-value y"), "x [REDACTED] y");
  assert.equal(redactSecrets("nothing here"), "nothing here");
  assert.equal(redactSecrets(undefined), undefined);
});
