import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { classifyTurnError, resolveCodexEffort } from "../server/app-server.mjs";
import {
  HARNESS_IDS, HARNESS_META, HARNESSES, createDriver, describeLaunch, detectHarnesses, normalizeHarness,
  killProcessTree, resolveBinaryPlan, scopedChildEnv,
} from "../server/drivers/index.mjs";
import { GeminiDriver } from "../server/drivers/gemini-driver.mjs";
import { buildDashboardState, executeTool, TOOLS } from "../server/mcp-server.mjs";
import {
  buildCodexProviderOptions, buildCodexPureProviderArgs, clampProviderEffort, detectProviders, getProvider,
  getProviderStatus, isKnownProvider, listProviderPresets, normalizeProviderId, parseProviderModel,
  redactSecrets, resolveProviderEnv,
} from "../server/providers.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { addCustomRule } from "../server/rules.mjs";
import { telemetryDir } from "../server/telemetry.mjs";
import { getBridgeMcpTools, getCodexDynamicTools, getPiExtensionTools } from "../server/worker-tools-manifest.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const GEMINI_MOCK = fileURLToPath(new URL("./mock-gemini.mjs", import.meta.url));
const CODEX_MOCK_URL = new URL("./mock-app-server.mjs", import.meta.url).href;
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/openai";
const MODELS = [
  "gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen",
  "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite",
  "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite",
];
const FOREIGN = ["HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"];
const KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", ...FOREIGN];
const bytes = (obj) => Buffer.byteLength(JSON.stringify(obj));
const read = (file) => fs.readFileSync(file, "utf8");
const rows = (file) => fs.existsSync(file) ? read(file).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
const asText = (reply) => typeof reply === "string" ? reply : reply.text;

function launcher(dir, name, script) {
  const win = process.platform === "win32";
  const file = path.join(dir, win ? `${name}.cmd` : name);
  // The Windows launch path should unwrap this npm-style shim into node + JS.
  fs.writeFileSync(file, win
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return file;
}

// Both Codex paths run through a real child process. Record presence flags
// from inside that child so a stale, previously warmed environment is visible.
function codexLauncher(dir) {
  const script = path.join(dir, "codex-observer.mjs");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import { text } from "node:stream/consumers";
    const argv = process.argv.slice(2);
    const keys = ${JSON.stringify(KEYS)};
    const pure = argv[0] === "exec";
    const containsKey = (s) => keys.some((key) => process.env[key] && s.includes(process.env[key]));
    const info = {
      pid: process.pid, pure, argv: argv.map((s) => containsKey(s) ? "[REDACTED]" : s),
      credentialInArgv: argv.some(containsKey),
      env: Object.fromEntries(keys.map((key) => [key, Boolean(process.env[key])])),
    };
    fs.appendFileSync(process.env.MOCK_CODEX_LOG, JSON.stringify(info) + "\\n");
    if (pure) {
      const input = await text(process.stdin);
      if (!input.includes("PURE_ASSIGNMENT")) throw new Error("Missing pure assignment on stdin");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "gemini-via-codex-exec" }));
      console.log(JSON.stringify({ type: "turn.started" }));
      const answer = input.includes("REDACT_OUTPUT") ? "before " + process.env.GEMINI_API_KEY + " after" : "PURE_OK";
      console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", phase: "final_answer", text: answer } }));
      process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 700, output_tokens: 42 } }));
    } else {
      await import(${JSON.stringify(CODEX_MOCK_URL)});
    }
  `);
  return launcher(dir, "codex", script);
}

function assertNoKeys(contents, values, where) {
  for (const key of values) assert.equal(contents.includes(key), false, `credential persisted in ${where}`);
}

function assertCleanTree(dir, values) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) assertCleanTree(file, values);
    else if (entry.isFile()) assertNoKeys(read(file), values, entry.name);
  }
}

function fixture(t, { env = {}, meta = {}, direct = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs82-"));
  const subdir = (name) => {
    const p = path.join(dir, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const bin = subdir("mock cli"), cwd = subdir("work"), temp = subdir("tmp");
  const home = subdir("home"), codexHome = subdir("codex-home"), dataDir = subdir("data");
  const systemSettings = path.join(dir, "system settings.json");
  const machineSettings = path.join(dir, "ProgramData", "gemini-cli", "settings.json");
  const homeSettings = path.join(subdir("home/.gemini"), "settings.json");
  const workspaceMd = path.join(cwd, "GEMINI.md");
  const preserved = new Map([
    [homeSettings, '{"ui":{"theme":"custom"}}\n'],
    [workspaceMd, "Existing project instructions\n"],
    [systemSettings, JSON.stringify({ ui: { showLineNumbers: true }, mcpServers: { existing: { command: "qa-existing" } } })],
  ]);
  for (const [file, contents] of preserved) fs.writeFileSync(file, contents);
  const geminiBin = launcher(bin, "gemini", GEMINI_MOCK);
  const codexBin = codexLauncher(bin);
  const geminiLog = path.join(dir, "gemini.jsonl"), rpcLog = path.join(dir, "rpc.jsonl");
  const codexLog = path.join(dir, "codex.jsonl"), release = path.join(dir, "release");
  const secrets = Object.fromEntries(KEYS.map((key) => [key, `qa-${randomUUID()}`]));
  const changes = {
    ...secrets, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, HF_HOME: subdir("hf"),
    TMP: temp, TEMP: temp, TMPDIR: temp, CODEX_SWARM_PURE: "0", CODEX_SWARM_MAX_RETRIES: "0",
    CODEX_SWARM_RULES_FILE: path.join(dir, "no-personal-rules"), CODEX_SWARM_GEMINI_BIN: geminiBin,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings, GEMINI_SYSTEM_MD: undefined,
    CODEX_SWARM_GEMINI_BASE_URL: undefined, GEMINI_OPENAI_BASE_URL: undefined, LOCAL_LLM_API_KEY: undefined,
    GOOGLE_CLOUD_PROJECT: "qa-project", GOOGLE_CLOUD_LOCATION: "qa-location",
    SWARM_BRIDGE_SOCK: undefined, SWARM_BRIDGE_TOKEN: undefined,
    MOCK_STATE_FILE: undefined, MOCK_RPC_LOG: rpcLog, MOCK_GEMINI_LOG: geminiLog, MOCK_CODEX_LOG: codexLog,
    MOCK_THREAD_START_NESTED_PROVIDER: undefined, MOCK_THREAD_FORK_NESTED_PROVIDER: undefined,
    MOCK_THREAD_RESUME_NESTED_PROVIDER: undefined,
    MOCK_GEMINI_RELEASE: release, ...env,
  };
  // Keep default-path discovery inside the fixture, including on a machine
  // which already has Gemini CLI enterprise settings.
  if (!changes.GEMINI_CLI_SYSTEM_SETTINGS_PATH) {
    if (process.platform === "win32") {
      changes.ProgramData = path.join(dir, "ProgramData");
    } else {
      const platformFile = process.platform === "darwin"
        ? "/Library/Application Support/GeminiCli/settings.json" : "/etc/gemini-cli/settings.json";
      const readFile = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (file, ...opts) => readFile(file === platformFile ? machineSettings : file, ...opts));
    }
  }
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  const applyEnv = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let rt, driver;
  applyEnv(changes);
  t.after(async () => {
    try {
      await rt?.close();
      await driver?.close();
      for (const [file, contents] of preserved) assert.equal(read(file), contents, `modified ${path.basename(file)}`);
      for (const call of rows(geminiLog)) {
        if (call.settingsPath && call.settingsPath !== systemSettings) {
          assert.equal(fs.existsSync(call.settingsPath), false, "per-turn MCP settings left on disk");
        }
      }
      assertCleanTree(dir, Object.values(secrets));
    } finally {
      applyEnv(previous);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const base = {
    dir, dataDir, cwd, temp, bin, codexHome, geminiBin, systemSettings, machineSettings, secrets, release,
    calls: () => rows(geminiLog), codexCalls: () => rows(codexLog), rpc: () => rows(rpcLog),
    ledger: (name) => {
      const logs = telemetryDir(dataDir);
      return fs.readdirSync(logs).filter((s) => /^turns-\d.*\.jsonl$/.test(s))
        .flatMap((file) => rows(path.join(logs, file))).filter((r) => r.workerName === name);
    },
  };
  if (direct) {
    driver = createDriver("gemini", { geminiBin });
    const run = (opts = {}) => driver.runTurn({
      workerKey: "mock:native", workerName: "native", sessionDir: dataDir, cwd,
      sandbox: "read-only", model: "gemini-4-neon", instructions: "QA_INSTRUCTIONS", prompt: "report",
      bridgeSocketPath: "unused-test-socket", bridgeToken: "unused-test-token", ...opts,
    });
    return { ...base, driver, run };
  }
  // Keep unrelated model probes away from real installations.
  const absent = path.join(bin, "unused.exe");
  rt = new SwarmRuntime(dataDir, {
    geminiBin, codexBin, codexHome, piBin: absent, ompBin: absent, dshBin: absent, claudeBin: absent,
    rulesFile: changes.CODEX_SWARM_RULES_FILE,
  });
  const { swarmId } = rt.setTitle({ cwd, title: "Gemini QA", ...meta });
  const session = rt.board.sessions.get(swarmId);
  const add = (name, opts) => rt.addWorkers(swarmId, "coordinator", { name, sandbox: "read-only", ...opts });
  const post = (name, message) => rt.postMessage(swarmId, { text: `@${name} ${message}` });
  const idle = async (name, turns = 1) => {
    const member = session.members[name];
    await until(() => {
      const ws = rt.workers.get(`${swarmId}:${name}`);
      return ws && !ws.loop && !ws.active && !ws.wakeups.size && !member.retrying
        && member.state === "waiting" && member.turns >= turns;
    }, `@${name} turn ${turns}`);
    return member;
  };
  return { ...base, rt, swarmId, session, add, post, idle };
}

async function until(condition, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function assertCatalog(entries, slugFor) {
  const slugs = entries.map((row) => row.slug);
  for (const model of MODELS) {
    assert.equal(slugs.filter((slug) => slug === slugFor(model)).length, 1, slugFor(model));
  }
}

test("Gemini provider aliases, arbitrary slugs, explicit conflicts and the nine curated models", (t) => {
  fixture(t, { direct: true });
  for (const alias of ["gemini", "google", " GOoGLe "]) {
    assert.equal(isKnownProvider(alias), true);
    assert.equal(normalizeProviderId(alias), "gemini");
    assert.equal(getProvider(alias).id, "gemini");
  }
  for (const model of [...MODELS, "custom/Nested-Model:alpha"]) {
    const expected = { model, provider: "gemini", qualifiedSlug: `gemini/${model}` };
    assert.deepEqual(parseProviderModel(`google/${model}`), expected);
    assert.deepEqual(parseProviderModel(`Gemini/${model}`, "google"), expected);
    assert.deepEqual(parseProviderModel(model, "google"), expected);
  }
  assert.deepEqual(parseProviderModel("gemini-4-neon"), { provider: null, model: "gemini-4-neon", qualifiedSlug: "gemini-4-neon" });
  assert.throws(() => parseProviderModel("google/gemini-4-carbon", "hf"), { code: "PROVIDER_CONFLICT" });
  assert.throws(() => parseProviderModel("hf/other", "gemini"), { code: "PROVIDER_CONFLICT" });
  const presets = listProviderPresets().filter((p) => p.modelProvider === "gemini");
  assertCatalog(presets, (model) => `gemini/${model}`);
  for (const preset of presets) {
    assert.equal(preset.slug, `gemini/${preset.model}`);
    assert.equal(preset.harness, "codex");
    assert.deepEqual(preset.supportedReasoningEfforts, ["low", "medium", "high"]);
  }
});

test("Gemini detects env-only credentials, redacts both keys and applies endpoint overrides lazily", (t) => {
  const { secrets } = fixture(t, { direct: true });
  const primary = secrets.GEMINI_API_KEY, fallback = secrets.GOOGLE_API_KEY;
  assert.equal(getProvider("google").baseUrl, ENDPOINT);
  assert.equal(detectProviders().gemini.baseUrlOverridden, false);
  process.env.GEMINI_OPENAI_BASE_URL = "https://secondary.example.test/v1";
  assert.equal(getProvider("gemini").baseUrl, process.env.GEMINI_OPENAI_BASE_URL);
  assert.equal(detectProviders().gemini.baseUrlOverridden, true);
  process.env.CODEX_SWARM_GEMINI_BASE_URL = "https://primary.example.test/v1";
  assert.equal(getProvider("google").baseUrl, process.env.CODEX_SWARM_GEMINI_BASE_URL);
  assert.equal(redactSecrets(`${primary} / ${fallback}`), "[REDACTED] / [REDACTED]");
  for (const [envKey, value] of [["GEMINI_API_KEY", primary], ["GOOGLE_API_KEY", fallback]]) {
    const status = detectProviders().gemini;
    assert.equal(status.status, "ready");
    assert.equal(status.configured, true);
    assert.equal(status.tokenSource, `env:${envKey}`);
    assert.deepEqual(status, getProviderStatus().find((p) => p.id === "gemini"));
    const resolved = resolveProviderEnv("google");
    assert.equal(resolved.source, `env:${envKey}`);
    assert.deepEqual(Object.keys(resolved.env), ["GEMINI_API_KEY"]);
    assert.ok(resolved.env.GEMINI_API_KEY === value);
    const { modelProvider, config, childEnv } = buildCodexProviderOptions("google");
    assert.equal(modelProvider, "gemini");
    assert.ok(childEnv.GEMINI_API_KEY === value);
    const provider = config.model_providers.gemini;
    assert.equal(provider.env_key, "GEMINI_API_KEY");
    assert.equal(provider.base_url, process.env.CODEX_SWARM_GEMINI_BASE_URL);
    const args = buildCodexPureProviderArgs("google");
    assert.ok(args.includes('model_provider="gemini"'));
    assert.ok(args.includes('model_providers.gemini.env_key="GEMINI_API_KEY"'));
    assert.ok(args.includes(`model_providers.gemini.base_url="${provider.base_url}"`));
    assertNoKeys(JSON.stringify([getProviderStatus(), detectProviders(), listProviderPresets(), config, args]), [primary, fallback], "public provider metadata");
    process.env[envKey] = "  ";
  }
  const unavailable = detectProviders().gemini;
  assert.equal(unavailable.status, "no-token");
  assert.equal(unavailable.configured, false);
  assert.equal(unavailable.tokenPresent, false);
  assert.deepEqual(resolveProviderEnv("gemini"), { env: {}, tokenPresent: false, source: null });
});

function collidingCatalog(codexHome, model) {
  const catalog = path.join(codexHome, "catalog.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: [{ slug: model, supported_reasoning_levels: [{ effort: "max" }] }] }));
  fs.writeFileSync(path.join(codexHome, "config.toml"),
    `model = "${model}"\nmodel_catalog_json = ${JSON.stringify(catalog.replaceAll("\\", "/"))}\n`);
  assert.equal(resolveCodexEffort("high", model, { codexHome }), "max");
  for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) {
    const expected = ["low", "medium"].includes(effort) ? effort : "high";
    assert.equal(clampProviderEffort(effort, "gemini"), expected);
    assert.equal(resolveCodexEffort(effort, model, { codexHome, modelProvider: "google" }), expected);
  }
}

test("Gemini rejects credential-bearing endpoint overrides before exposing configuration or argv", (t) => {
  const { secrets } = fixture(t, { direct: true });
  for (const endpoint of [
    `https://qa.example.test/openai?key=${secrets.GEMINI_API_KEY}`,
    `https://qa:${secrets.GOOGLE_API_KEY}@qa.example.test/openai`,
  ]) {
    process.env.CODEX_SWARM_GEMINI_BASE_URL = endpoint;
    for (const configure of [getProvider, buildCodexProviderOptions, buildCodexPureProviderArgs]) {
      assert.throws(() => configure("google"), (err) => {
        assertNoKeys(err.message, Object.values(secrets), "invalid URL diagnostic");
        return err.code === "INVALID_PROVIDER_URL";
      });
    }
    assertNoKeys(JSON.stringify([detectProviders(), getProviderStatus()]), Object.values(secrets), "invalid URL status");
  }
});

function assertGeminiChild(call, native = false) {
  assert.ok(call, "expected a Gemini-authenticated subprocess");
  assert.equal(call.credentialInArgv, false);
  assert.equal(call.env.GEMINI_API_KEY, true);
  for (const key of FOREIGN) assert.equal(call.env[key], false, `unrelated ${key} inherited by Gemini child`);
  if (native) {
    for (const key of ["GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"]) assert.equal(call.env[key], true, key);
    assert.equal(call.env.OPENAI_API_KEY, false);
    assert.equal(call.env.GEMINI_SYSTEM_MD, false);
    assert.equal(call.credentialInSettings, false);
  }
}

test("persistent Codex sends canonical Gemini config and final effort on the wire, without unrelated keys", async (t) => {
  const f = fixture(t);
  const model = "gemini-4-neon";
  collidingCatalog(f.codexHome, model);
  const result = await executeTool(f.rt, "codex_worker_add", {
    swarmId: f.swarmId, name: "cloud", model: `google/${model}`, effort: "xhigh", brief: "[[REPLY:GEMINI_API_OK]]",
  });
  assert.match(asText(result), /harness=codex provider=gemini/);
  const worker = await f.idle("cloud");
  assert.equal(worker.modelProvider, "gemini");
  assert.equal(worker.model, model);
  assert.ok(f.session.posts.some((p) => p.agent === "cloud" && p.text.endsWith("GEMINI_API_OK")));
  const calls = f.rpc();
  const start = calls.find((c) => c.method === "thread/start");
  assert.equal(start.params.modelProvider, "gemini");
  assert.equal(start.params.model, model);
  assert.equal(start.params.config.model_providers.gemini.base_url, ENDPOINT);
  assert.equal(start.params.config.model_providers.gemini.env_key, "GEMINI_API_KEY");
  assert.equal(start.hfTokenPresent, false);
  assert.deepEqual(start.params.dynamicTools, getCodexDynamicTools());
  const turns = calls.filter((c) => c.method === "turn/start");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.threadId, worker.threadId);
  assert.equal(turns[0].params.effort, "high");
  assert.equal(turns[0].params.model, model);
  assertGeminiChild(f.codexCalls().find((c) => !c.pure && !c.env.HF_TOKEN && c.env.GEMINI_API_KEY));
  assert.equal(f.calls().length, 0);
  const [record] = f.ledger("cloud");
  assert.equal(record.modelProvider, "gemini");
  assert.equal(record.requestedEffort, "xhigh");
  assert.equal(record.sentEffort, "high");
  assert.equal(record.outcome, "succeeded");
});

test("pure Codex exec accepts GOOGLE_API_KEY alone, preserves a custom Gemini slug and clamps after the catalog", async (t) => {
  const baseUrl = "https://qa-gemini.example.test/openai";
  const f = fixture(t, { env: { GEMINI_API_KEY: undefined, GEMINI_OPENAI_BASE_URL: baseUrl } });
  const model = "custom/Gemini-Preview:qa";
  collidingCatalog(f.codexHome, model);
  f.add("oneshot", { model, modelProvider: "google", effort: "persistent", pure: true, brief: "PURE_ASSIGNMENT" });
  const m = await f.idle("oneshot");
  assert.equal(m.model, model);
  assert.equal(m.modelProvider, "gemini");
  assert.ok(f.session.posts.some((p) => p.agent === m.name && p.text.endsWith("PURE_OK")));
  assert.equal(f.calls().length, 0);
  const calls = f.codexCalls().filter((call) => call.pure);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assertGeminiChild(call);
  assert.equal(call.argv[0], "exec");
  assert.ok(call.argv.includes("--ephemeral"));
  assert.equal(call.argv[call.argv.indexOf("-m") + 1], model);
  assert.deepEqual(call.argv.filter((arg) => arg.startsWith("model_reasoning_effort=")), ["model_reasoning_effort=high"]);
  for (const setting of ['model_provider="gemini"', 'model_providers.gemini.env_key="GEMINI_API_KEY"', `model_providers.gemini.base_url="${baseUrl}"`]) {
    const index = call.argv.indexOf(setting);
    assert.ok(index > 0 && call.argv[index - 1] === "-c", setting);
  }
  assert.equal(f.ledger(m.name)[0].sentEffort, "high");
});

test("a warmed Codex app-server requires resetThread across providers and isolates the Gemini child", async (t) => {
  const f = fixture(t);
  const name = "moving";
  const change = (args) => f.rt.switchModel(f.swarmId, "coordinator", { name, ...args });
  f.add(name, { model: "hf/openai/gpt-oss-120b", brief: "[[REPLY:original-provider]]" });
  const m = await f.idle(name);
  const original = m.threadId;
  assert.ok(original && f.rpc().find((c) => c.method === "thread/start").hfTokenPresent);
  assert.throws(() => change({ model: "google/gemini-2.5-pro" }), /resetThread=true|reset_thread/);
  assert.equal(m.threadId, original);
  assert.equal(m.modelProvider, "hf");
  const swapped = await executeTool(f.rt, "app_worker_action", {
    swarmId: f.swarmId, name, action: "model", model: "google/gemini-2.5-pro", resetThread: true,
  });
  assert.deepEqual(swapped.structuredContent.threadReset, [name]);
  assert.equal(m.threadId, null);
  f.post(name, "[[REPLY:gemini-on-new-thread]]");
  await f.idle(name, 2);
  assert.equal(m.modelProvider, "gemini");
  assert.ok(m.threadId && m.threadId !== original);
  const geminiThread = m.threadId;
  assert.deepEqual(change({ model: "gemini/gemini-2.5-pro", modelProvider: "google" }).skippedNoop, [name]);
  assert.equal(m.threadId, geminiThread);
  assert.throws(() => change({ model: "local/local-model" }), /resetThread=true|reset_thread/);
  const cloudStart = f.rpc().find((c) => c.method === "thread/start" && c.params.modelProvider === "gemini");
  assert.equal(cloudStart.hfTokenPresent, false);
  const processes = f.codexCalls();
  const isolated = processes.find((call) => !call.env.HF_TOKEN && call.env.GEMINI_API_KEY);
  assertGeminiChild(isolated);
  assert.notEqual(isolated.pid, processes.find((c) => c.env.HF_TOKEN).pid);
  assert.deepEqual(change({ model: "hf/openai/gpt-oss-20b", resetThread: true }).threadReset, [name]);
  f.post(name, "[[REPLY:back-to-hf]]");
  await f.idle(name, 3);
  assert.notEqual(m.threadId, geminiThread);
  assert.deepEqual(f.ledger(name).map((r) => [r.modelProvider, r.outcome]), [
    ["hf", "succeeded"], ["gemini", "succeeded"], ["hf", "succeeded"],
  ]);
});

test("Gemini CLI registration, Windows shim resolution and explicit environment overrides", async (t) => {
  const { driver, geminiBin, bin, dir } = fixture(t, { direct: true });
  assert.equal(normalizeHarness(" GeMiNi "), "gemini");
  assert.ok(HARNESS_IDS.includes("gemini") && HARNESSES.includes("gemini"));
  assert.equal(HARNESS_META.gemini.bin, "gemini");
  assert.equal(HARNESS_META.gemini.supportsSteer, false);
  assert.equal(HARNESS_META.gemini.envBin, "CODEX_SWARM_GEMINI_BIN");
  assert.ok(driver instanceof GeminiDriver);
  assert.equal(driver.supportsSteer, false);
  assert.equal(await driver.steer("missing", "hello"), false);
  assertCatalog(driver.listModels().models, (model) => model);
  const detected = detectHarnesses().gemini;
  assert.equal(detected.available, true);
  assert.equal(detected.source, "env");
  assert.equal(detected.bin, geminiBin);
  assert.equal(detected.supportsSteer, false);
  const fromPath = new GeminiDriver();
  assert.equal(fromPath.bin, geminiBin);
  await fromPath.close();
  const plan = resolveBinaryPlan("gemini", { envVar: "CODEX_SWARM_GEMINI_BIN" });
  if (process.platform === "win32") {
    assert.equal(describeLaunch(plan), "node", "npm .cmd shims must bypass the shell");
    const exe = path.join(bin, "gemini.exe");
    fs.writeFileSync(exe, "resolution only");
    const preferred = resolveBinaryPlan("gemini", { explicit: path.join(bin, "gemini") });
    assert.equal(preferred.path, exe);
    assert.equal(preferred.kind, "exe");
  } else {
    assert.equal(describeLaunch(plan), "direct");
    assert.ok(fs.statSync(geminiBin).mode & 0o111);
  }
  process.env.CODEX_SWARM_GEMINI_BIN = path.join(dir, "missing-gemini.exe");
  assert.equal(detectHarnesses().gemini.available, false);
  assert.equal(detectHarnesses({ geminiBin }).gemini.source, "explicit");
});

function assertSettings(call, f) {
  assert.equal(call.settingsFound, true);
  assert.notEqual(call.settingsPath, f.systemSettings);
  const relative = path.relative(f.temp, call.settingsPath);
  assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative), "settings must be under the temporary directory");
  assert.equal(call.keptSettings, true, "the overlay must retain existing MCP servers and unrelated preferences");
  assert.equal(call.bridgeConfigured, true);
  assert.equal(call.credentialInSettings, false);
  assert.equal(fs.existsSync(call.settingsPath), false, "settings must be removed when the turn settles");
}

test("Gemini stream-json preserves overlapping shell IDs, assistant chunks, EOF and both usage spellings", async (t) => {
  const f = fixture(t, { direct: true });
  const answer = "Streaming 🚀 中文 acknowledgement";
  for (const mode of ["[[EOF]]", "[[FULL]] [[ALT_STATS]]"]) {
    const events = [];
    let accepted = 0;
    const result = await f.run({
      prompt: `[[CMD:first]] [[CMD:second]] [[REPLY:${answer}]] ${mode}`,
      onAccepted: () => accepted++, onEvent: (ev) => events.push(ev),
    });
    assert.equal(result.status, "completed", result.error?.message);
    assert.equal(accepted, 1);
    assert.equal(result.finalAnswer, answer);
    assert.equal(result.resolvedModel, "gemini-4-neon");
    const call = f.calls().at(-1);
    assert.equal(result.threadId, call.session);
    assert.equal(events.find((e) => e.type === "threadStarted").threadId, call.session);
    const commands = events.filter((e) => e.item?.type === "commandExecution");
    assert.deepEqual(commands.map((e) => [e.phase, e.item.id, e.item.command]), [
      ["started", "shell-0", "first"], ["started", "shell-1", "second"],
      ["completed", "shell-1", "second"], ["completed", "shell-0", "first"],
    ]);
    for (const { item } of commands) {
      assert.equal(item.itemId, item.id);
      assert.equal(item.toolCallId, item.id);
    }
    const messages = events.filter((e) => e.item?.type === "agentMessage" && e.phase === "completed");
    assert.deepEqual(messages.map((e) => e.item.text), [answer]);
    if (!mode.includes("FULL")) assert.equal(events.filter((e) => e.type === "delta").map((e) => e.delta).join(""), answer);
    assert.deepEqual(result.usage, {
      inputTokens: 950, cachedInputTokens: 310, outputTokens: 250, cacheCreationTokens: 17,
      reasoningOutputTokens: 63, totalTokens: 1200,
    });
    const usage = events.filter((e) => e.type === "usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0].terminal, true);
    assert.deepEqual(usage[0].usage, result.usage);
    assertSettings(call, f);
  }
});

test("Gemini uses stdin past the Windows command-line limit, maps all sandbox modes and isolates its environment", async (t) => {
  const f = fixture(t, { direct: true });
  const longPrompt = "🚀".repeat(19_000) + " GEMINI_ASSIGNMENT_TAIL";
  const requested = "gemini-4-carbon";
  const extraEnv = { ...f.secrets, GEMINI_SYSTEM_MD: "unused.md" };
  const childEnv = scopedChildEnv("gemini", extraEnv);
  for (const key of [...FOREIGN, "OPENAI_API_KEY", "GEMINI_SYSTEM_MD"]) assert.equal(childEnv[key], undefined);
  assert.equal(childEnv.GOOGLE_CLOUD_PROJECT, "qa-project");
  assert.equal(childEnv.GOOGLE_CLOUD_LOCATION, "qa-location");
  const previous = "session-before";
  const cases = [
    { sandbox: "read-only", approval: "plan", threadId: null, model: requested },
    { sandbox: "workspace-write", approval: "auto_edit", threadId: previous, model: requested },
    { sandbox: "danger-full-access", approval: "yolo", threadId: previous, modelReset: true, model: null },
    { sandbox: "read-only", approval: "plan", threadId: previous, pure: true, model: requested },
  ];
  for (const { approval, ...opts } of cases) {
    const result = await f.run({ ...opts, extraEnv, prompt: longPrompt });
    assert.equal(result.status, "completed", result.error?.message);
    const call = f.calls().at(-1);
    assertGeminiChild(call, true);
    assert.equal(call.format, "stream-json");
    assert.equal(call.approval, approval);
    assert.equal(call.argv.includes("--model"), Boolean(opts.model));
    if (opts.model) assert.equal(call.model, opts.model);
    assert.equal(call.hasTail, true);
    assert.ok(call.promptBytes >= Buffer.byteLength(longPrompt));
    assert.ok(bytes(call.argv) < 1024);
    assert.ok(!call.argv.some((arg) => arg.includes("GEMINI_ASSIGNMENT_TAIL") || arg.includes("QA_INSTRUCTIONS")));
    const resume = !opts.pure && !opts.modelReset && opts.threadId;
    assert.equal(call.resume, resume || null);
    assert.equal(call.hasInstructions, !resume);
    if (resume) assert.equal(call.session, previous);
    else assert.notEqual(call.session, previous);
    if (opts.pure) assert.equal(call.bridgeConfigured, false);
    else assertSettings(call, f);
  }
});

test("Gemini errors distinguish quota, transient rate limits, authentication and policy refusals", async (t) => {
  const f = fixture(t, { direct: true });
  for (const [scenario, kind, retryable] of [
    ["quota", "hard_quota", false], ["rate", "rate_limit", true],
    ["auth", "permanent", false], ["policy", "policy_blocked", false],
  ]) {
    const result = await f.run({ prompt: `[[ERROR:${scenario}]] [[EOF]]` });
    assert.equal(result.status, "failed", scenario);
    assert.equal(result.finalAnswer, "");
    const diagnosis = classifyTurnError(result.error);
    assert.equal(diagnosis.kind, kind, scenario);
    assert.equal(diagnosis.retryable, retryable, scenario);
    if (scenario === "auth") assert.equal(diagnosis.code, "authentication_error");
    assertSettings(f.calls().at(-1), f);
  }
});

test("Gemini cleans up failed launches and rejects invalid overlays without editing user settings", async (t) => {
  const f = fixture(t, { direct: true });
  const missing = await f.run({ cwd: path.join(f.dir, "missing-cwd") });
  assert.equal(missing.status, "failed");
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(fs.readdirSync(f.temp), []);
  const malformed = path.join(f.dir, "broken-settings.json");
  fs.writeFileSync(malformed, "{not valid");
  process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = malformed;
  const bad = await f.run();
  assert.equal(bad.status, "failed");
  assert.match(bad.error.message, /settings|JSON/i);
  assert.equal(read(malformed), "{not valid");
  const aborted = await f.run({ signal: AbortSignal.abort() });
  assert.equal(aborted.status, "interrupted");
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(fs.readdirSync(f.temp), []);
});

test("Gemini CLI posts through the live MCP bridge and resumes only across unchanged sessions", async (t) => {
  const f = fixture(t, { meta: { defaultHarness: "gemini", maxTurnTokens: 1000 } });
  addCustomRule({ rule: "GEMINI_FIXTURE_RULE", scope: "worker" }, { rulesFile: f.rt.rulesFile });
  const name = "native";
  const model = "gemini-4-neon";
  const response = await executeTool(f.rt, "codex_worker_add", {
    swarmId: f.swarmId, name, model, sandbox: "read-only",
    brief: "[[POST:@coordinator Gemini bridge received]] [[REPLY:do not duplicate]] [[EOF]]",
  });
  assert.match(asText(response), /harness=gemini/);
  const worker = await f.idle(name);
  const posted = () => f.session.posts.filter((p) => p.agent === name);
  assert.equal(worker.harness, "gemini");
  assert.equal(worker.modelProvider, null);
  assert.equal(worker.resolvedModel, model);
  assert.deepEqual(posted().map((p) => p.text), ["@coordinator Gemini bridge received"]);
  assert.ok(!posted()[0].autoPosted, "the bridge call must count as a post during the turn");
  const [first] = f.calls();
  assertSettings(first, f);
  assertGeminiChild(first, true);
  assert.equal(first.resume, null);
  assert.equal(first.session, worker.threadId);
  assert.equal(first.hasInstructions, true);
  assert.equal(first.hasNestedRule, true);
  const noop = f.rt.switchModel(f.swarmId, "coordinator", { name, model });
  assert.deepEqual(noop.skippedNoop, [name]);
  assert.equal(f.calls().length, 1);
  f.post(name, "[[CMD:one]] [[CMD:two]] [[REPLY:resumed answer]] [[ALT_STATS]] [[EOF]]");
  await f.idle(name, 2);
  const second = f.calls()[1];
  assertSettings(second, f);
  assert.equal(second.resume, first.session);
  assert.equal(second.session, first.session);
  assert.equal(second.hasInstructions, false);
  assert.equal(second.hasNestedRule, false);
  assert.equal(posted()[1].text, "@coordinator resumed answer");
  assert.equal(posted()[1].autoPosted, true);
  const newModel = "gemini-4-carbon";
  f.rt.switchModel(f.swarmId, "coordinator", { name, model: newModel });
  f.post(name, "[[REPLY:switched]]");
  await f.idle(name, 3);
  const changed = f.calls()[2];
  assert.equal(changed.model, newModel);
  assert.equal(changed.resume, null);
  assert.equal(changed.hasInstructions, true);
  assert.notEqual(changed.session, second.session);
  assert.equal(worker.threadId, changed.session);
  await executeTool(f.rt, "codex_worker_control", { action: "reset_thread", swarmId: f.swarmId, name });
  assert.equal(worker.threadId, null);
  f.post(name, "[[REPLY:fresh session]]");
  await f.idle(name, 4);
  const calls = f.calls();
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map((c) => c.settingsPath)).size, 4);
  for (const call of calls) assertSettings(call, f);
  assert.equal(calls[3].resume, null);
  assert.notEqual(calls[3].session, changed.session);
  assert.equal(calls[3].hasInstructions, true);
  assert.equal(calls[3].hasNestedRule, true);
  assert.deepEqual(posted().map((p) => p.text), [
    "@coordinator Gemini bridge received", "@coordinator resumed answer", "@coordinator switched", "@coordinator fresh session",
  ]);
  const records = f.ledger(name);
  assert.equal(records.length, 4);
  assert.equal(records[1].commandCount, 2);
  assert.equal(new Set(records.map((r) => r.dispatchId)).size, 4);
  for (const row of records) {
    assert.equal(row.harness, "gemini");
    assert.equal(row.outcome, "succeeded");
    assert.equal(row.terminalReason, "completed");
    assert.equal(row.usage.input_tokens, 950);
    assert.equal(row.usage.cached_input_tokens, 310);
    assert.equal(row.usage.output_tokens, 250);
    assert.equal(row.usage.reasoning_output_tokens, 63);
    assert.equal(row.cacheCreationTokens, 17);
  }
  assert.equal(worker.usage.inputTokens + worker.usage.outputTokens, 4 * 1200);
  assert.ok(!f.rt.board.readTranscript(f.swarmId, name).some((r) => r.kind === "max_turn_tokens"));
  assert.equal(f.codexCalls().length, 0, "native Gemini must not launch the Codex binary");
});

test("pure native Gemini is a one-shot turn with no resume or Board Bridge", async (t) => {
  const f = fixture(t, { meta: { maxTurnTokens: 1000 } });
  const name = "once";
  f.add(name, { harness: "gemini", pure: true, model: "gemini-2.5-pro", brief: "[[FULL]] [[EOF]] [[REPLY:pure result]]" });
  const m = await f.idle(name);
  assert.equal(m.pure, true);
  const [call] = f.calls();
  assert.equal(call.resume, null);
  assert.equal(call.bridgeConfigured, false);
  assert.equal(call.hasInstructions, true);
  assert.equal(call.model, "gemini-2.5-pro");
  assert.equal(call.approval, "plan");
  assert.deepEqual(f.post(name, "again").skippedPure, [name]);
  assert.throws(() => f.rt.switchModel(f.swarmId, "coordinator", { name, model: "gemini-4-neon" }), /pure zero-memory/);
  assert.equal(f.calls().length, 1);
  assert.deepEqual(f.session.posts.filter((p) => p.agent === name).map((p) => p.text), ["@coordinator pure result"]);
  assert.deepEqual(f.ledger(name).map((r) => r.outcome), ["succeeded"]);
});

test("busy native Gemini queues peer wakes once, trips the breaker and never attempts to steer", async (t) => {
  const f = fixture(t, { meta: { maxPeerWakes: 2, wakeupContext: "triggers" } });
  const name = "busy";
  let steers = 0;
  assert.equal(f.rt.drivers.gemini.supportsSteer, false);
  f.rt.drivers.gemini.steer = () => { steers++; return false; };
  f.rt.board.addMemberRecord(f.swarmId, { name: "peer", sandbox: "read-only" });
  f.add(name, { harness: "gemini", model: "gemini-4-neon", brief: "[[GATE]] [[CMD:one]] [[CMD:two]]" });
  const ws = f.rt.workers.get(`${f.swarmId}:${name}`);
  await until(() => ws.active?.activeCommands.size === 2, "both shell commands");
  assert.deepEqual([...ws.active.activeCommands.keys()], ["shell-0", "shell-1"]);
  const send = (note) => f.rt.postMessage(f.swarmId, { agent: "peer", text: `@${name} ${note}` });
  const one = send("PEER_ONE"), two = send("PEER_TWO"), third = send("THIRD");
  for (const result of [one, two]) {
    assert.deepEqual(result.queued, [name]);
    assert.deepEqual(result.steered, []);
  }
  assert.deepEqual(third.circuitBroken, [name]);
  assert.equal(f.session.posts.filter((p) => p.agent === "monitor" && /circuit breaker/i.test(p.text)).length, 1);
  assert.equal(f.calls().length, 1);
  fs.writeFileSync(f.release, "go");
  const m = await f.idle(name, 2);
  assert.equal(m.turns, 2);
  assert.equal(steers, 0);
  const calls = f.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resume, calls[0].session);
  assert.equal(calls[1].hasPeerNotes, true);
  assert.ok(m.deliveredSeq >= two.post.seq);
  assert.deepEqual(f.ledger(name).map((r) => r.commandCount), [2, 0]);
});

test("native Gemini quota and auth failures terminate without retries or phantom final posts", async (t) => {
  const f = fixture(t, { env: { CODEX_SWARM_MAX_RETRIES: "3", CODEX_SWARM_RETRY_BASE_MS: "1" } });
  for (const [name, kind] of [["quota", "hard_quota"], ["auth", "permanent"], ["policy", "policy_blocked"]]) {
    f.add(name, { harness: "gemini", model: "gemini-4-neon", brief: `[[ERROR:${name}]] [[EOF]]` });
    const worker = await f.idle(name);
    assert.equal(worker.turns, 1);
    assert.equal(worker.lastError.kind, kind);
    assert.equal(worker.lastError.retryable, false);
    assert.equal(Boolean(worker.policyBlocked), name === "policy");
    assert.equal(f.session.posts.filter((p) => p.agent === name).length, 0);
    assert.deepEqual(f.ledger(name).map((r) => r.outcome), ["failed"]);
  }
  assert.equal(f.calls().length, 3);
  for (const call of f.calls()) assertSettings(call, f);
});

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

for (const action of ["interrupt", "kill", "close"]) {
  test(`Gemini ${action} reaps the live CLI and its child and removes the bridge settings`, async (t) => {
    const direct = action === "close";
    const f = fixture(t, { direct });
    const name = "sleeping";
    const prompt = "[[HANG]] [[CMD:wait]]";
    const turn = direct ? f.run({ prompt }) : null;
    if (!direct) f.add(name, { harness: "gemini", model: "gemini-4-neon", brief: prompt });
    await until(() => f.calls()[0]?.helperPid, "helper process creation");
    const [call] = f.calls();
    assert.ok(alive(call.pid) && alive(call.helperPid));
    assert.ok(call.bridgeConfigured && fs.existsSync(call.settingsPath));
    if (direct) {
      await f.driver.close();
      assert.equal((await turn).status, "interrupted");
    } else {
      const { rt, swarmId } = f;
      if (action === "interrupt") {
        const stopped = await rt.interruptWorker(swarmId, "coordinator", { name });
        assert.deepEqual(stopped.interrupted, [name]);
        await f.idle(name);
      } else {
        const stopped = await rt.killWorkers(swarmId, "coordinator", { name });
        assert.deepEqual(stopped.killed, [name]);
        assert.equal(f.session.members[name].state, "killed");
      }
      assert.equal(rt.slots.stats().active, 0);
      assert.equal(f.session.posts.filter((p) => p.agent === name).length, 0);
      assert.deepEqual(f.ledger(name).map((r) => r.outcome), [action === "interrupt" ? "paused" : "killed"]);
    }
    await until(() => !alive(call.pid) && !alive(call.helperPid), "Gemini process tree exit", 6000);
    assertSettings(call, f);
  });
}

test("runtime and MCP list native Gemini IDs separately from Codex provider slugs without probing a CLI", async (t) => {
  const f = fixture(t);
  const native = await f.rt.listModels({ harness: "gemini" });
  assert.equal(native.harness, "gemini");
  assertCatalog(native.models, (model) => model);
  assert.ok(native.models.every((row) => !row.modelProvider && !row.slug.startsWith("gemini/")));
  for (const id of ["gemini", "google"]) {
    const api = await f.rt.listModels({ modelProvider: id });
    assert.equal(api.harness, "codex");
    assert.equal(api.modelProvider, "gemini");
    assertCatalog(api.models, (model) => `gemini/${model}`);
    for (const row of api.models) {
      assert.equal(row.modelProvider, "gemini");
      assert.deepEqual(row.reasoningLevels, ["low", "medium", "high"]);
    }
  }
  const list = async (opts) => asText(await executeTool(f.rt, "codex_swarm", { action: "models", ...opts }));
  const cli = await list({ harness: "gemini" }), cloud = await list({ modelProvider: "google" });
  assert.match(cli, /Harnesses: .*gemini:ready/);
  assert.match(cloud, /Providers: .*gemini:ready/);
  for (const slug of MODELS) {
    assert.ok(cli.includes(`- ${slug}`));
    assert.ok(cloud.includes(`- gemini/${slug}`));
  }
  assertNoKeys(cli + cloud, Object.values(f.secrets), "MCP model discovery");
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(f.codexCalls(), []);
});

for (const geminiReady of [false, true]) {
  test(`the live Codex catalog and dashboard mark only ${geminiReady ? "Gemini" : "HF"} ready when its token is present`, async (t) => {
    const env = geminiReady ? { HF_TOKEN: undefined, HUGGINGFACE_HUB_TOKEN: undefined }
      : { GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined };
    const f = fixture(t, { env });
    const loaded = await f.rt.listModels({ harness: "codex", fresh: true });
    assert.equal(loaded.models.some((m) => m.modelProvider === "gemini"), geminiReady);
    assert.equal(loaded.models.some((m) => m.modelProvider === "hf"), !geminiReady);
    const state = buildDashboardState(f.rt, { swarmId: f.swarmId });
    assert.equal(state.harnesses.gemini.available, true);
    assert.equal(state.harnesses.gemini.supportsSteer, false);
    assert.equal(state.providers.find((p) => p.id === "gemini").status, geminiReady ? "ready" : "no-token");
    assertCatalog(state.modelsByHarness.gemini, (model) => model);
    assertCatalog(state.modelsByHarness.codex, (model) => `gemini/${model}`);
    const available = (slug) => state.modelsByHarness.codex.find((row) => row.slug === slug).available !== false;
    assert.equal(available("gemini/gemini-4-neon"), geminiReady);
    assert.equal(available("hf/openai/gpt-oss-120b"), !geminiReady);
    assertNoKeys(JSON.stringify(state), Object.values(f.secrets), "dashboard state");
  });
}

test("MCP schemas distinguish Gemini harness and provider, stay compact and agree across worker adapters", () => {
  const visible = TOOLS.filter((tool) => !tool._meta?.ui?.visibility || tool._meta.ui.visibility.includes("model"));
  // v0.8.4 adds storage, switching, wave barriers, integration previews and batch outbox tools.
  assert.ok(bytes(visible) < 8600, `model-facing tools use ${bytes(visible)} bytes`);
  for (const tool of TOOLS) assert.ok(bytes(tool) < 4096, tool.name);
  const props = (name) => visible.find((tool) => tool.name === name).inputSchema.properties;
  const swarm = props("codex_swarm"), add = props("codex_worker_add"), control = props("codex_worker_control");
  for (const field of [swarm.harness, swarm.defaultHarness, add.harness]) {
    assert.ok(field.enum.includes("gemini"));
    assert.deepEqual(field.enum, HARNESSES);
  }
  const checkProvider = (field) => {
    assert.equal(field.type, "string");
    const accepted = field.enum || field.description;
    for (const id of ["gemini", "google"]) assert.ok(accepted.includes(id), id);
  };
  for (const field of [swarm.defaultModelProvider, swarm.modelProvider, add.modelProvider, control.modelProvider]) checkProvider(field);
  const schema = (list) => {
    const item = list.find((tool) => tool.name === "swarm");
    return item.inputSchema ?? item.parameters;
  };
  const canonical = schema(getCodexDynamicTools());
  assert.deepEqual(canonical.properties.harness, add.harness);
  checkProvider(canonical.properties.modelProvider);
  for (const adapter of [getCodexDynamicTools, getBridgeMcpTools, getPiExtensionTools]) {
    const tools = adapter();
    assert.ok(bytes(tools) < 4096);
    assert.equal(JSON.stringify(adapter()), JSON.stringify(tools));
    assert.equal(JSON.stringify(schema(tools)), JSON.stringify(canonical));
  }
});

// Run the dashboard's actual picker and formatting functions with the host
// connection disabled. Capture the action a selection would send to MCP.
function dashboardUi() {
  const file = path.join(ROOT, "ui/src/app.js");
  const source = read(file).replace(/^import .*? from "@modelcontextprotocol\/ext-apps";\r?$/m, "")
    .replace(/^void boot\(\);\r?$/m, "");
  const document = { addEventListener() {}, getElementById() { return { addEventListener() {}, dataset: {} }; } };
  return vm.runInNewContext(source + `
    const actions = [], notices = [];
    const standaloneAction = runWorkerAction;
    showToast = (message) => notices.push(message);
    runWorkerAction = (...args) => actions.push(args);
    ({ state, actions, notices, standaloneAction, ingestState, harnessBadge, providerBadge, displayEffort, getEffortOptions,
       renderReadinessStrip, buildModelPickerItems, renderModelMenuOptions, handleModelSelection })
  `, { document, TextEncoder, clearTimeout, clearInterval }, { filename: file, timeout: 3000 });
}

test("dashboard renders separate Gemini CLI/API choices and sends provider resets only on a route change", (t) => {
  const f = fixture(t);
  const state = buildDashboardState(f.rt, { swarmId: f.swarmId });
  const ui = dashboardUi();
  const native = { name: "native", harness: "gemini", model: "gemini-4-neon", state: "waiting", turns: 2 };
  const api = { name: "cloud", harness: "codex", model: "gemini-2.5-pro", modelProvider: "gemini", state: "waiting", turns: 2 };
  const plain = { name: "plain", harness: "codex", model: "gpt-5", state: "waiting", turns: 1 };
  ui.ingestState({ ...state, currentSwarm: { ...state.currentSwarm, members: [native, api, plain] } });
  assert.match(ui.harnessBadge("gemini"), /b-gemini.*Gemini CLI/);
  assert.match(ui.providerBadge("google", "codex"), /b-gemini.*Gemini API/);
  assert.equal(ui.providerBadge("google", "gemini"), "");
  assert.equal(ui.displayEffort({ ...native, effort: "high" }), null);
  assert.equal(ui.displayEffort({ ...api, effort: "persistent" }), "high");
  assert.deepEqual(Array.from(ui.getEffortOptions("codex", "gemini/gemini-4-neon")), ["low", "medium", "high"]);
  const strip = ui.renderReadinessStrip(state);
  assert.match(strip, /Gemini CLI ✓/);
  assert.match(strip, /Gemini API ✓/);
  const noToken = ui.renderReadinessStrip({ providers: [{ id: "gemini", status: "no-token" }] });
  assert.match(noToken, /GEMINI_API_KEY or GOOGLE_API_KEY/);
  assert.match(noToken, /Gemini API ✗/);
  const apiItems = ui.buildModelPickerItems(api, "");
  const nativeItems = ui.buildModelPickerItems(native, "");
  assert.equal(nativeItems.fullCurSlug, native.model);
  assert.equal(apiItems.fullCurSlug, `gemini/${api.model}`);
  // An explicit non-Gemini route may use Google as the publisher component.
  for (const modelProvider of ["hf", "local"]) {
    const publisher = ui.buildModelPickerItems({ ...plain, modelProvider, model: "google/gemma-2-2b-it" }, "");
    assert.equal(publisher.fullCurSlug, `${modelProvider}/google/gemma-2-2b-it`);
  }
  for (const model of MODELS) {
    assert.equal(nativeItems.options.filter((o) => o.value === model && !o.provider).length, 1);
    assert.equal(apiItems.options.filter((o) => o.value === `gemini/${model}` && o.provider === "gemini").length, 1);
  }
  assert.match(ui.renderModelMenuOptions(f.swarmId, api, "google/gemini-4-neon"), /data-model-val="gemini\/gemini-4-neon" data-model-provider="gemini"/);
  ui.handleModelSelection(f.swarmId, "native", "gemini-4-carbon");
  ui.handleModelSelection(f.swarmId, "cloud", "google/custom-preview");
  ui.handleModelSelection(f.swarmId, "plain", "google/gemini-4-neon");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.actions)), [
    ["model", "native", { model: "gemini-4-carbon" }, f.swarmId],
    ["model", "cloud", { model: "gemini/custom-preview", modelProvider: "gemini" }, f.swarmId],
    ["model", "plain", { model: "gemini/gemini-4-neon", modelProvider: "gemini", resetThread: true }, f.swarmId],
  ]);
  const { version } = JSON.parse(read(path.join(ROOT, "plugin.json")));
  assert.equal(state.serverVersion, version);
  assert.equal(JSON.parse(read(path.join(ROOT, "ui/package.json"))).version, version);
  const built = read(path.join(ROOT, "ui/dist/dashboard.html"));
  for (const fragment of [version, "b-gemini", "Gemini CLI", "Gemini API", ...MODELS]) assert.ok(built.includes(fragment), fragment);
});

test("concurrent Gemini CLI workers get independent temporary bridge settings without a base file", async (t) => {
  const f = fixture(t, { env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: undefined, CODEX_SWARM_MAX_CONCURRENT: "2" } });
  for (const name of ["alpha", "beta"]) {
    f.add(name, { harness: "gemini", model: "gemini-4-neon", brief: `[[GATE]] [[POST:@coordinator from ${name}]]` });
  }
  await until(() => f.calls().length === 2, "two live Gemini CLI instances");
  const calls = f.calls();
  assert.notEqual(calls[0].settingsPath, calls[1].settingsPath);
  const handles = calls.map((call) => {
    const raw = read(call.settingsPath);
    assertNoKeys(raw, Object.values(f.secrets), "temporary Gemini settings");
    assert.equal(path.dirname(call.settingsPath), f.temp);
    if (process.platform !== "win32") assert.equal(fs.statSync(call.settingsPath).mode & 0o077, 0);
    const conf = JSON.parse(raw);
    assert.deepEqual(Object.keys(conf.mcpServers), ["codex-swarm-board"]);
    const { env } = conf.mcpServers["codex-swarm-board"];
    assert.ok(env.SWARM_BRIDGE_SOCK && env.SWARM_BRIDGE_TOKEN);
    return env;
  });
  assert.ok(handles[0].SWARM_BRIDGE_TOKEN !== handles[1].SWARM_BRIDGE_TOKEN);
  fs.writeFileSync(f.release, "go");
  await Promise.all([f.idle("alpha"), f.idle("beta")]);
  for (const name of ["alpha", "beta"]) {
    const posts = f.session.posts.filter((p) => p.agent === name);
    assert.deepEqual(posts.map((p) => p.text), [`@coordinator from ${name}`]);
  }
  for (const call of calls) assert.equal(fs.existsSync(call.settingsPath), false);
});

// Hold actual client calls at known boundaries without racing CLI startup.
function pauseCall(t, target, method) {
  const original = target[method].bind(target);
  let release, reached = false;
  const gate = new Promise((resolve) => { release = resolve; });
  t.mock.method(target, method, async (...args) => {
    const result = await original(...args);
    reached = true;
    await gate;
    return result;
  }, { times: 1 });
  return { entered: () => until(() => reached, method), resume: release };
}

test("Gemini startup reserves the provider across ensureEnv and thread/start and rejects live self-switches", async (t) => {
  const f = fixture(t);
  const name = "reserved", model = "gemini/gemini-4-carbon";
  const change = { name, model: "hf/openai/gpt-oss-20b", resetThread: true };
  const client = f.rt.geminiAppServer;
  const env = pauseCall(t, client, "ensureEnv");
  const opening = pauseCall(t, client, "startThread");
  const switches = t.mock.method(f.rt, "switchModel");
  const tool = JSON.stringify({ action: "model", ...change });
  f.add(name, { model, brief: `[[TOOL:swarm:${tool}]] [[REPLY:original turn finished]]` });
  const m = f.session.members[name];
  try {
    await env.entered();
    assert.throws(() => f.rt.switchModel(f.swarmId, "coordinator", change), /starting|working/);
    env.resume();
    await opening.entered();
    assert.equal(f.rpc().filter((r) => r.method === "thread/start").length, 1);
    assert.throws(() => f.rt.switchModel(f.swarmId, "coordinator", change), /starting|working/);
    await assert.rejects(f.rt.resetThread(f.swarmId, "coordinator", change), /starting|working/);
    assert.equal(m.modelProvider, "gemini");
    assert.equal(m.threadId, null);
  } finally {
    env.resume();
    opening.resume();
  }
  await f.idle(name);
  const self = switches.mock.calls.filter((c) => c.arguments[1] === name);
  assert.equal(self.length, 1, "the worker must actually invoke its dynamic model tool");
  assert.match(self[0].error?.message || "", /working/);
  assert.equal(m.modelProvider, "gemini");
  assert.equal(m.threadModelProvider, "gemini");
  assert.equal(f.rt.threadIndex.get(m.threadId)?.name, name);
  assert.deepEqual(f.rpc().filter((r) => r.method === "turn/start").map((r) => r.params.threadId), [m.threadId]);
  assert.deepEqual(f.ledger(name).map((r) => r.outcome), ["succeeded"]);
  assert.ok(f.session.posts.some((p) => p.agent === name && p.text.endsWith("original turn finished")));
  assert.deepEqual(f.rt.switchModel(f.swarmId, "coordinator", change).threadReset, [name]);
});

test("Gemini refuses mismatched thread/start provider responses before indexing or sending an assignment", async (t) => {
  const f = fixture(t);
  const client = f.rt.geminiAppServer;
  const start = client.startThread.bind(client);
  let returnedId;
  t.mock.method(client, "startThread", async (opts) => {
    const opened = await start(opts);
    returnedId = opened.threadId;
    return { ...opened, modelProvider: "hf" };
  });
  f.add("mismatch", { model: "google/gemini-4-carbon", brief: "reserved for Gemini only" });
  const m = await f.idle("mismatch", 0);
  assert.ok(returnedId);
  assert.match(m.lastError?.message || "", /different model provider/i);
  assert.ok(!m.threadId && !f.rt.threadIndex.has(returnedId));
  assert.equal(f.rpc().filter((r) => r.method === "turn/start").length, 0);
  assert.deepEqual(f.ledger("mismatch").map((r) => r.outcome), ["failed"]);
});

// Delay only the first admission. The queued child has a real assignment
// and a pinned parent, but has not opened its own client thread yet.
function pendingFork(t, f, name) {
  const schedule = t.mock.method(f.rt, "_scheduleWorker", () => {});
  try {
    f.add(name, { fork: "parent", brief: "child-only [[REPLY:child done]]" });
    assert.equal(schedule.mock.callCount(), 1);
  } finally {
    schedule.mock.restore();
  }
  const m = f.session.members[name];
  assert.equal(m.forkParent, "parent");
  assert.ok(!m.threadId);
  return { m, dispatch: () => f.rt._scheduleWorker(f.swarmId, name) };
}

test("a pending Codex fork needs resetThread across providers and an explicit reset starts cleanly", async (t) => {
  const f = fixture(t);
  f.add("parent", { model: "hf/openai/gpt-oss-20b", brief: "old history" });
  const parent = await f.idle("parent");
  const original = parent.threadId;
  for (const [name, model, provider] of [
    ["cross", "google/gemini-4-hydrogen", "gemini"], ["same", "hf/openai/gpt-oss-20b", "hf"],
  ]) {
    const { m, dispatch } = pendingFork(t, f, name);
    const change = (resetThread) => f.rt.switchModel(f.swarmId, "coordinator", { name, model, resetThread });
    if (provider !== "hf") {
      assert.throws(() => change(false), /resetThread=true|reset_thread/);
      assert.equal(m.modelProvider, "hf");
      assert.equal(m.forkParent, "parent");
    }
    assert.deepEqual(change(true).threadReset, [name]);
    assert.equal(m.forkParent, null);
    assert.ok(!m.forkParentThreadId && !m.forkParentProvider);
    dispatch();
    await f.idle(name);
    assert.equal(m.threadModelProvider, provider);
    assert.notEqual(m.threadId, original);
    assert.equal(f.ledger(name)[0].outcome, "succeeded");
  }
  assert.equal(parent.threadId, original);
  assert.deepEqual(f.rpc().filter((r) => r.method === "thread/start").map((r) => r.params.modelProvider), ["hf", "gemini", "hf"]);
  assert.equal(f.rpc().filter((r) => r.method === "thread/fork").length, 0);
});

test("a queued Gemini fork refuses a replacement parent thread at dispatch", async (t) => {
  const f = fixture(t);
  f.add("parent", { modelProvider: "google", brief: "original parent" });
  const parent = await f.idle("parent");
  const original = parent.threadId;
  const { m, dispatch } = pendingFork(t, f, "child");
  await f.rt.resetThread(f.swarmId, "coordinator", { name: "parent" });
  f.post("parent", "new unrelated history");
  await f.idle("parent", 2);
  assert.ok(parent.threadId && parent.threadId !== original);
  dispatch();
  await f.idle("child", 0);
  assert.match(m.lastError?.message || "", /fork source.*changed.*thread|resetThread=true/i);
  assert.ok(!m.threadId);
  assert.equal(f.rpc().filter((r) => r.method === "thread/fork").length, 0);
  assert.equal(f.rpc().filter((r) => r.method === "turn/start").length, 2);
  assert.deepEqual(f.ledger("child").map((r) => r.outcome), ["failed"]);
});

test("a queued Gemini fork rechecks parent provider ownership even when the pinned thread ID still matches", async (t) => {
  const f = fixture(t);
  f.add("parent", { modelProvider: "google", brief: "initial history" });
  const parent = await f.idle("parent");
  const { m, dispatch } = pendingFork(t, f, "different");
  const original = parent.threadModelProvider;
  assert.equal(m.forkParentThreadId, parent.threadId);
  // Simulate mismatched ownership restored while the child is queued.
  f.rt.board.updateMember(f.swarmId, "parent", { threadModelProvider: "hf" });
  try {
    dispatch();
    await f.idle("different", 0);
    assert.match(m.lastError?.message || "", /fork source.*provider/i);
    assert.ok(!m.threadId);
    assert.equal(f.rpc().filter((r) => r.method === "thread/fork").length, 0);
    assert.equal(f.rpc().filter((r) => r.method === "turn/start").length, 1);
  } finally {
    f.rt.board.updateMember(f.swarmId, "parent", { threadModelProvider: original });
  }
});

test("Gemini validates URL and credentials before switchModel or resetThread can discard working history", async (t) => {
  const f = fixture(t);
  const name = "history";
  f.add(name, { model: "hf/openai/gpt-oss-20b", brief: "PRESERVE_OLD_HISTORY" });
  const m = await f.idle(name);
  const previous = m.threadId;
  const target = { name, model: "google/gemini-4-neon", resetThread: true };
  for (const [url, credentials, code] of [
    ["not-a-url", true, "INVALID_PROVIDER_URL"],
    [`https://gateway.example.test/v1?key=${f.secrets.GEMINI_API_KEY}`, true, "INVALID_PROVIDER_URL"],
    ["file:///incorrect", false, "INVALID_PROVIDER_URL"],
    ["https://valid.example.test/v1", false, "MISSING_PROVIDER_TOKEN"],
  ]) {
    process.env.CODEX_SWARM_GEMINI_BASE_URL = url;
    if (!credentials) {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
    }
    const validate = (err) => {
      assertNoKeys(err.message, Object.values(f.secrets), "reset error");
      return err.code === code;
    };
    assert.throws(() => f.rt.switchModel(f.swarmId, "coordinator", target), validate);
    await assert.rejects(f.rt.resetThread(f.swarmId, "coordinator", target), validate);
    assert.equal(m.threadId, previous);
    assert.equal(m.modelProvider, "hf");
    assert.equal(m.model, "openai/gpt-oss-20b");
    assert.equal(f.rt.threadIndex.get(previous)?.name, name);
    assert.ok(!f.rt.board.readTranscript(f.swarmId, name).some((r) => r.type === "reset_thread"));
  }
  f.post(name, "[[ECHO_HISTORY]]");
  await f.idle(name, 2);
  assert.equal(m.threadId, previous);
  assert.ok(f.session.posts.some((p) => p.agent === name && p.text.includes("HISTORY[") && p.text.includes("PRESERVE_OLD_HISTORY")));
  assert.deepEqual(f.rpc().filter((r) => r.method === "turn/start").map((r) => r.params.threadId), [previous, previous]);
  assert.equal(f.codexCalls().length, 1);
});

test("Gemini status, MCP and dashboard distinguish invalid URLs, missing keys and unverified gateway support", async (t) => {
  const f = fixture(t);
  let previousRev = null;
  const plain = { name: "plain", harness: "codex", model: "gpt-5", state: "waiting", turns: 1 };
  const members = [plain, { ...plain, name: "blocked", policyBlocked: true },
    { ...plain, name: "cloud", modelProvider: "gemini", model: "gemini-4-carbon" },
    { ...plain, name: "native", harness: "gemini", model: "gemini-4-carbon" }];
  for (const [endpoint, hasKey, status, gateway, stripText, mcpText] of [
    [null, true, "ready", true, /Responses gateway required/, /Chat Completions.*Responses-compatible gateway/],
    [ENDPOINT + "/", true, "ready", true, /Responses gateway required/, /Chat Completions.*Responses-compatible gateway/],
    ["https://gateway.example.test/v1", true, "ready", false, /custom endpoint/i, /Responses support unverified/],
    ["ftp://bad.example.test", true, "invalid-url", false, /invalid URL/i, /CODEX_SWARM_GEMINI_BASE_URL/],
    [null, false, "no-token", true, /missing key/i, /Responses-compatible gateway/],
    ["invalid", false, "invalid-url", false, /invalid URL/i, /GEMINI_OPENAI_BASE_URL/],
  ]) {
    if (endpoint) process.env.CODEX_SWARM_GEMINI_BASE_URL = endpoint;
    else delete process.env.CODEX_SWARM_GEMINI_BASE_URL;
    if (!hasKey) {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
    }
    const ready = status === "ready";
    const p = detectProviders().gemini;
    assert.equal(p.status, status);
    assert.equal(p.configured, ready);
    assert.equal(p.tokenPresent, hasKey);
    assert.equal(p.baseUrlOverridden, Boolean(endpoint));
    assert.equal(p.requiresResponsesGateway, gateway);
    const state = buildDashboardState(f.rt, { swarmId: f.swarmId, ifNoneMatchRev: previousRev });
    assert.notEqual(state.stateRev, previousRev, "readiness changes must invalidate the dashboard snapshot");
    previousRev = state.stateRev;
    assert.deepEqual(state.providers.find((row) => row.id === "gemini"), p);
    const text = asText(await executeTool(f.rt, "codex_swarm", { action: "models", modelProvider: "google" }));
    assert.ok(text.includes(`gemini:${status}`));
    assert.match(text, mcpText);
    const ui = dashboardUi();
    ui.ingestState({ ...state, currentSwarm: { ...state.currentSwarm, members } });
    const strip = ui.renderReadinessStrip(state);
    assert.match(strip, stripText);
    assert.match(strip, ready ? /Gemini API ✓ key/ : /Gemini API ✗/);
    ui.handleModelSelection(f.swarmId, "plain", "google/gemini-4-neon");
    ui.handleModelSelection(f.swarmId, "blocked", "gemini/gemini-4-neon");
    if (ready) {
      assert.deepEqual(Array.from(ui.actions, (a) => a[0]), ["model", "reset_thread"]);
    } else {
      ui.standaloneAction("reset_thread", "cloud", {}, f.swarmId);
      assert.equal(ui.actions.length, 0);
      assert.equal(ui.notices.length, 3);
      for (const notice of ui.notices) assert.match(notice, status === "invalid-url" ? /invalid.*URL/i : /GEMINI_API_KEY/);
      ui.handleModelSelection(f.swarmId, "cloud", "hf/openai/gpt-oss-20b");
      assert.equal(ui.actions[0][2].modelProvider, "hf", "recovery to HF remains possible");
    }
    ui.handleModelSelection(f.swarmId, "native", "gemini-4-neon");
    assert.equal(ui.actions.at(-1)[1], "native");
    assertNoKeys(JSON.stringify([p, state, text, strip, ui.notices]), Object.values(f.secrets), "Gemini readiness");
  }
});

// Emit init and exit before a user echo or any assistant output. All other
// invocations use the normal CLI fixture, including its real --resume parser.
function installInitFailure(f) {
  const script = path.join(f.bin, "init-before-failure.mjs");
  const flag = path.join(f.dir, "reject-next-input");
  const mockURL = new URL("./mock-gemini.mjs", import.meta.url).href;
  fs.writeFileSync(script, `
    import fs from "node:fs";
    const flag = ${JSON.stringify(flag)};
    if (fs.existsSync(flag)) {
      fs.unlinkSync(flag);
      process.stdout.write(JSON.stringify({ type: "init", session_id: "discard-me", model: "unconfirmed-model" }) + "\\n");
      process.stderr.write("CLI failed before accepting the request");
      process.exitCode = 1;
    } else {
      await import(${JSON.stringify(mockURL)});
    }
  `);
  launcher(f.bin, "gemini", script);
  return () => fs.writeFileSync(flag, "reject");
}

test("Gemini init alone never confirms a session or replaces an accepted ID on process failure", async (t) => {
  const f = fixture(t, { direct: true });
  const reject = installInitFailure(f);
  for (const threadId of [null, "confirmed-session"]) {
    const events = [];
    let accepted = false;
    reject();
    const failed = await f.run({
      threadId, onEvent: (ev) => events.push(ev), onAccepted: () => { accepted = true; },
    });
    assert.equal(failed.status, "failed");
    assert.equal(accepted, false);
    assert.equal(failed.accepted, false);
    assert.equal(failed.threadId, threadId);
    assert.notEqual(failed.resolvedModel, "unconfirmed-model");
    assert.ok(!events.some((ev) => ev.type === "threadStarted" || ev.type === "resolvedModel"));
    assert.deepEqual(fs.readdirSync(f.temp), []);
  }
});

test("Gemini recovery replays first-turn instructions only for fresh sessions and never resumes a provisional init", async (t) => {
  const f = fixture(t);
  const reject = installInitFailure(f);
  const name = "recover";
  reject();
  f.add(name, { harness: "gemini", brief: "first assignment GEMINI_ASSIGNMENT_TAIL" });
  const m = await f.idle(name);
  assert.ok(m.lastError && !m.threadId && !m.deliveredSeq);
  assert.equal(f.rt.threadIndex.has("discard-me"), false);
  assert.equal(f.calls().length, 0);
  const wake = f.post(name, "try again");
  await f.idle(name, 2);
  const [first] = f.calls();
  assert.equal(first.resume, null);
  assert.equal(first.hasInstructions, true);
  assert.equal(first.hasTail, true);
  assert.equal(m.threadId, first.session);
  assert.equal(m.deliveredSeq, wake.post.seq);
  reject();
  f.post(name, "follow-up GEMINI_ASSIGNMENT_TAIL");
  await f.idle(name, 3);
  assert.ok(m.lastError);
  assert.equal(m.threadId, first.session);
  assert.equal(m.deliveredSeq, wake.post.seq);
  assert.equal(f.rt.threadIndex.has("discard-me"), false);
  f.post(name, "recover the follow-up");
  await f.idle(name, 4);
  const second = f.calls()[1];
  assert.equal(second.resume, first.session);
  assert.equal(second.hasInstructions, false);
  assert.equal(second.hasTail, true);
  assert.equal(m.threadId, first.session);
  assert.deepEqual(f.ledger(name).map((r) => r.outcome), ["failed", "succeeded", "failed", "succeeded"]);
});

test("runtime ignores provisional Gemini IDs and terminal-only accounting from an unaccepted turn", async (t) => {
  const f = fixture(t);
  const driver = f.rt.drivers.gemini;
  t.mock.method(driver, "runTurn", async ({ onEvent }) => {
    onEvent({ type: "threadStarted", threadId: "candidate", model: "unaccepted" });
    onEvent({ type: "usage", terminal: true, usage: { inputTokens: 10, outputTokens: 0 } });
    return {
      status: "failed", accepted: false, threadId: "candidate", resolvedModel: "unaccepted",
      finalAnswer: "", error: { message: "Exited before prompt acceptance" },
    };
  }, { times: 1 });
  f.add("provisional", { harness: "gemini", brief: "GEMINI_ASSIGNMENT_TAIL" });
  const m = await f.idle("provisional");
  assert.ok(m.lastError && !m.threadId && !m.deliveredSeq);
  assert.notEqual(m.resolvedModel, "unaccepted");
  assert.equal(f.rt.threadIndex.has("candidate"), false);
  assert.equal(f.ledger("provisional")[0].usage.input_tokens, 10);
  f.post("provisional", "retry");
  await f.idle("provisional", 2);
  const [retry] = f.calls();
  assert.equal(retry.resume, null);
  assert.ok(retry.hasInstructions && retry.hasTail);
  assert.equal(m.threadId, retry.session);
});

test("Gemini preserves platform policy and machine MCP servers and honors an explicit settings path", async (t) => {
  const f = fixture(t, { direct: true, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: undefined } });
  const settings = JSON.parse(read(f.systemSettings));
  settings.security = { disableYoloMode: true, allowedTools: ["read_file"] };
  settings.mcpServers.machine = { command: "machine-managed", env: { REGION: "${REGION}" } };
  const raw = "\uFEFF" + JSON.stringify(settings);
  fs.mkdirSync(path.dirname(f.machineSettings), { recursive: true });
  fs.writeFileSync(f.machineSettings, raw);
  const pending = f.run({ prompt: "[[GATE]]" });
  try {
    await until(() => f.calls().length, "Gemini settings overlay");
    const [call] = f.calls();
    const merged = JSON.parse(read(call.settingsPath));
    assert.notEqual(call.settingsPath, f.machineSettings);
    assert.ok(merged.mcpServers["codex-swarm-board"]?.env.SWARM_BRIDGE_TOKEN);
    delete merged.mcpServers["codex-swarm-board"];
    assert.deepEqual(merged, settings);
    assert.equal(read(f.machineSettings), raw);
  } finally {
    fs.writeFileSync(f.release, "go");
    const result = await pending;
    assert.equal(result.status, "completed", result.error?.message);
  }
  assertSettings(f.calls()[0], f);
  assert.equal(read(f.machineSettings), raw);
  fs.writeFileSync(f.machineSettings, "{bad machine JSON");
  process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = f.systemSettings;
  assert.equal((await f.run()).status, "completed");
  assertSettings(f.calls()[1], f);
});

test("Gemini fails closed on corrupt or unreadable machine settings and missing configured files", async (t) => {
  const f = fixture(t, { direct: true, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: undefined } });
  fs.mkdirSync(path.dirname(f.machineSettings), { recursive: true });
  const fail = async (reason) => {
    const result = await f.run();
    assert.equal(result.status, "failed");
    assert.match(result.error.message, /settings/i);
    assert.match(result.error.message, reason);
    assert.deepEqual(f.calls(), [], "no process may start after a settings read failure");
    assert.deepEqual(fs.readdirSync(f.temp), []);
  };
  for (const invalid of ["{invalid json", "[]", '{"mcpServers":[]}']) {
    fs.writeFileSync(f.machineSettings, invalid);
    await fail(/invalid|JSON/i);
    assert.equal(read(f.machineSettings), invalid);
  }
  fs.unlinkSync(f.machineSettings);
  // Reading a directory as JSON predictably fails even on privileged CI.
  fs.mkdirSync(f.machineSettings);
  await fail(/platform default|EISDIR|EACCES|EPERM/i);
  process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = path.join(f.dir, "configured-but-absent.json");
  await fail(/GEMINI_CLI_SYSTEM_SETTINGS_PATH|ENOENT/);
  process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = f.machineSettings;
  await fail(/GEMINI_CLI_SYSTEM_SETTINGS_PATH|EISDIR|EACCES|EPERM/i);
});

test("Gemini CLI masks split keys and bridge tokens across deltas and preserves innocent trailing prefixes", async (t) => {
  const f = fixture(t, { direct: true });
  const bridgeToken = "bridge-" + randomUUID();
  for (const secret of [f.secrets.GEMINI_API_KEY, f.secrets.GOOGLE_API_KEY, bridgeToken]) {
    const events = [];
    // The mock bisects its reply in the middle of the credential.
    const result = await f.run({
      prompt: `[[REPLY:before|${secret}|end qa-]] [[EOF]]`, bridgeToken, onEvent: (ev) => events.push(ev),
    });
    assert.equal(result.status, "completed");
    const deltas = events.filter((ev) => ev.type === "delta").map((ev) => ev.delta);
    assertNoKeys(deltas.join("") + JSON.stringify([events, result]), [secret], "CLI delta stream");
    assert.equal(deltas[0], "before|", "hold a partial credential until it can be classified");
    assert.equal(deltas.join(""), "before|[REDACTED]|end qa-");
    assert.equal(result.finalAnswer, deltas.join(""));
  }
});

test("Gemini app-server and runtime redact one-character and split deltas before live text or lastActivity", async (t) => {
  const f = fixture(t);
  const name = "stream";
  const client = f.rt.geminiAppServer;
  f.add(name, { modelProvider: "google", brief: "[[DELAY:60000]]" });
  const worker = f.rt.workers.get(`${f.swarmId}:${name}`);
  await until(() => worker.active?.turnId, "live Gemini Codex turn");
  const { threadId, turnId } = worker.active;
  const events = [];
  client.on("item/agentMessage/delta", (p) => { if (p.itemId === "wire") events.push(p.delta); });
  const key = f.secrets.GEMINI_API_KEY;
  const m = f.session.members[name];
  const live = () => f.rt.getLiveText(f.swarmId, name);
  const send = (itemId, delta) => {
    const method = "item/agentMessage/delta", params = { threadId, turnId, itemId, delta };
    if (itemId === "wire") {
      const jsonl = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
      client.proc.stdout.emit("data", Buffer.from(jsonl));
    } else {
      // Bypass the app-server filter to check the runtime's independent guard.
      client.emit(method, params);
    }
    assertNoKeys(live() + m.lastActivity, [key], "live text or activity");
  };
  try {
    for (const id of ["wire", "runtime"]) {
      send(id, "start|");
      for (const chunk of (id === "wire" ? Array.from(key) : [key.slice(0, 19), key.slice(19)])) {
        send(id, chunk);
        assert.ok(!live().includes(key.slice(0, 6)) && !m.lastActivity.includes(key.slice(0, 6)));
      }
      send(id, "|end");
      assert.equal(live(), "start|[REDACTED]|end");
      assert.equal(m.lastActivity, live());
    }
    assertNoKeys(events.join(""), [key], "app-server event stream");
    assert.equal(events.join(""), "start|[REDACTED]|end");
    client.proc.stderr.emit("data", "diagnostic|" + key.slice(0, 11));
    client.proc.stderr.emit("data", key.slice(11) + "|done\n");
    const stderr = client.stderrTail.join("");
    assertNoKeys(stderr, [key], "app-server diagnostics");
    assert.ok(stderr.includes("diagnostic|[REDACTED]|done"));
    assertNoKeys(JSON.stringify(buildDashboardState(f.rt, { swarmId: f.swarmId })), [key], "live dashboard");
  } finally {
    await f.rt.interruptWorker(f.swarmId, "coordinator", { name });
    await f.idle(name);
  }
});

test("pure Gemini Codex consumes the final JSONL answer without requesting a raw output file", async (t) => {
  const f = fixture(t);
  f.add("clean", { modelProvider: "google", pure: true, brief: "PURE_ASSIGNMENT REDACT_OUTPUT" });
  const m = await f.idle("clean");
  const [call] = f.codexCalls();
  assert.ok(call.pure && call.argv.includes("--json"));
  assert.ok(!call.argv.some((s) => /^(?:-o|--output-last-message)(?:=|$)/.test(s)));
  const posts = f.session.posts.filter((p) => p.agent === m.name);
  assertNoKeys(JSON.stringify(posts), Object.values(f.secrets), "pure final answer");
  assert.deepEqual(posts.map((p) => p.text), ["@coordinator before [REDACTED] after"]);
  const out = path.join(f.session.dir, "pure");
  assert.deepEqual(fs.existsSync(out) ? fs.readdirSync(out) : [], []);
  assertCleanTree(f.dataDir, Object.values(f.secrets));
  assert.equal(f.ledger(m.name)[0].outcome, "succeeded");
});

// A detached child has no pipe to its parent. It must still be running
// when cleanup starts, otherwise a root-only success would also pass.
if (process.platform === "win32") {
  test("Windows tree cleanup verifies a surviving descendant after its parent has already exited", async (t) => {
    const f = fixture(t, { direct: true });
    const pidFile = path.join(f.dir, "descendant.json");
    const helper = `
      const fs = require("node:fs");
      const flag = ${JSON.stringify(f.release)};
      setInterval(() => { if (fs.existsSync(flag)) process.exit(0); }, 100);
      setTimeout(() => process.exit(0), 90000);
    `;
    const parent = spawn(process.execPath, ["-e", `
      const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}],
        { detached: true, stdio: "ignore", windowsHide: true });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: child.pid }));
      child.unref();
    `], { cwd: f.cwd, windowsHide: true, stdio: "ignore" });
    let pid;
    try {
      const [code] = await once(parent, "close");
      assert.equal(code, 0);
      pid = JSON.parse(read(pidFile)).pid;
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.equal(alive(parent.pid), false);
      assert.equal(alive(pid), true, "test precondition requires a surviving descendant");
      assert.equal(await killProcessTree(parent, { hardMs: 45_000 }), true);
      assert.equal(alive(pid), false, "tree cleanup returned before the descendant exited");
    } finally {
      fs.writeFileSync(f.release, "stop");
      if (pid) await until(() => !alive(pid), "bounded helper exit", 10_000);
    }
  });
}

test("a Gemini teardown failure holds the writer lease and blocks a second writer until verified cleanup", async (t) => {
  const f = fixture(t, { env: { CODEX_SWARM_MAX_CONCURRENT: "2" } });
  const name = "writer";
  const opts = { harness: "gemini", sandbox: "workspace-write" };
  f.add(name, { ...opts, brief: "[[HANG]] [[CMD:write]]" });
  await until(() => f.calls()[0]?.helperPid, "active writer process");
  const [call] = f.calls();
  const driver = f.rt.drivers.gemini;
  const cleanup = driver.cleanupWorker.bind(driver);
  const slots = f.rt.slots;
  const key = `${f.swarmId}:${name}`;
  const kill = () => f.rt.killWorkers(f.swarmId, "coordinator", { name });
  let reached = false, resolveStop;
  const hold = new Promise((resolve) => { resolveStop = resolve; });
  const hook = t.mock.method(driver, "cleanupWorker", async (...args) => {
    await cleanup(...args);
    reached = true;
    await hold;
    return false; // The process stopped, but confirmation from the driver failed.
  });
  const failure = assert.rejects(kill(), /process tree termination|verify.*termination/i);
  try {
    await until(() => reached, "driver cleanup confirmation");
    assert.equal(alive(call.pid), false);
    assert.ok(slots.localActive.has(key));
    assert.equal(slots.stats().active, 1);
    f.add("next", { ...opts, brief: "[[REPLY:second writer safely started]]" });
    await until(() => slots.stats().queued === 1, "writer blocked on the same checkout");
    assert.equal(f.calls().length, 1);
  } finally {
    hook.mock.restore();
    resolveStop();
    await failure;
  }
  const m = f.session.members[name];
  assert.equal(m.killed, false, "failed cleanup must remain addressable for a retry");
  assert.equal(m.lastError?.code, "WORKER_TEARDOWN_FAILED");
  assert.ok(slots.localActive.has(key));
  assert.equal(slots.stats().queued, 1);
  assert.equal(f.calls().length, 1);
  assert.deepEqual((await kill()).killed, [name]);
  assert.equal(slots.localActive.has(key), false);
  await f.idle("next");
  assert.equal(f.ledger("next")[0].outcome, "succeeded");
  assert.equal(f.calls().length, 2);
  assert.equal(slots.stats().active, 0);
  assert.equal(slots.stats().queued, 0);
});

test("Codex start, fork and resume require both RPC provider fields before caching custom threads", async (t) => {
  const f = fixture(t);
  let reply;
  const calls = [];
  for (const client of [f.rt.appServer, f.rt.geminiAppServer]) {
    t.mock.method(client, "request", async (method, params) => {
      calls.push([method, params.modelProvider]);
      return reply;
    });
  }
  for (const provider of ["gemini", "hf", "ollama", "lmstudio", "local"]) {
    const client = f.rt._appServerFor(provider);
    const other = provider === "gemini" ? "hf" : "gemini";
    const opts = { cwd: f.cwd, modelProvider: provider };
    for (const method of ["thread/start", "thread/fork", "thread/resume"]) {
      const threadId = randomUUID();
      const open = () => {
        if (method === "thread/start") return client.startThread(opts);
        if (method === "thread/fork") return client.forkThread({ ...opts, threadId: "parent" });
        return client.resumeThread({ ...opts, threadId, forceModelSwap: true });
      };
      const valid = { modelProvider: provider, thread: { id: threadId, modelProvider: provider } };
      const noTop = { thread: valid.thread };
      const noNested = { modelProvider: provider, thread: { id: threadId } };
      for (const malformed of [
        noTop, noNested, { thread: { id: threadId } },
        { ...valid, modelProvider: other }, { ...valid, thread: { id: threadId, modelProvider: other } },
        { ...valid, modelProvider: null }, { ...valid, thread: { id: threadId, modelProvider: "" } },
      ]) {
        reply = malformed;
        await assert.rejects(open(), /provider/i, `${provider} ${method} accepted incomplete ownership`);
        assert.deepEqual(calls.at(-1), [method, provider]);
        assert.equal(client.loadedThreads.has(threadId), false);
        const before = calls.length;
        await assert.rejects(client.startTurn({ threadId, modelProvider: provider, text: "not delivered" }), /provider/i);
        assert.equal(calls.length, before, "a rejected thread must never send turn/start");
      }
      reply = valid;
      const opened = await open();
      assert.equal(opened.threadId, threadId);
      assert.equal(client.loadedThreads.has(threadId), true);
      const cached = await client.resumeThread({ ...opts, threadId });
      assert.equal(cached.reused, true);
      assert.equal(cached.modelProvider, provider);
      assert.equal(cached.thread.modelProvider, provider);
      await assert.rejects(client.resumeThread({ threadId, modelProvider: other }), /provider/i);
      if (method === "thread/resume") {
        reply = noNested;
        await assert.rejects(open(), /provider/i);
        assert.equal(client.loadedThreads.has(threadId), false, "a failed forced resume must invalidate the cached proof");
      }
    }
  }
  assert.equal(calls.filter(([method]) => method === "turn/start").length, 0);
});

for (const operation of ["start", "fork", "resume"]) {
  for (const fault of ["missing", "mismatched"]) {
    test(`Gemini rejects ${fault} thread.modelProvider on thread/${operation} before indexing or delivery`, async (t) => {
      const method = `thread/${operation}`;
      const env = { [`MOCK_THREAD_${operation.toUpperCase()}_NESTED_PROVIDER`]: fault === "missing" ? "missing" : "hf" };
      const f = fixture(t, { env });
      const client = f.rt.geminiAppServer;
      let parentId;
      if (operation !== "start") {
        f.add("parent", { modelProvider: "gemini", brief: "confirmed history" });
        parentId = (await f.idle("parent")).threadId;
        assert.ok(parentId && client.loadedThreads.has(parentId));
      }
      // Observe the real JSON-RPC response without bypassing either guard.
      const requests = t.mock.method(client, "request");
      const indexed = t.mock.method(f.rt.threadIndex, "set");
      const name = operation === "resume" ? "parent" : "candidate";
      if (operation === "resume") {
        f.rt.switchModel(f.swarmId, "coordinator", { name, model: "google/gemini-4-carbon" });
        f.post(name, "private assignment");
      } else {
        f.add(name, { modelProvider: "google", ...(operation === "fork" ? { fork: "parent" } : {}), brief: "private assignment" });
      }
      const member = await f.idle(name, operation === "resume" ? 1 : 0);
      const opens = requests.mock.calls.filter((call) => call.arguments[0] === method);
      assert.equal(opens.length, 1);
      assert.equal(opens[0].arguments[1].modelProvider, "gemini");
      const reply = await opens[0].result;
      assert.equal(reply.modelProvider, "gemini");
      if (fault === "missing") assert.equal(Object.hasOwn(reply.thread, "modelProvider"), false);
      else assert.equal(reply.thread.modelProvider, "hf");
      const { id } = reply.thread;
      assert.ok(id);
      assert.match(member.lastError?.message || "", /provider/i);
      assert.equal(client.loadedThreads.has(id), false);
      assert.equal(client._threadOwnership.has(id), false);
      assert.equal(indexed.mock.callCount(), 0);
      if (operation === "resume") assert.equal(id, parentId);
      else assert.ok(!member.threadId && !f.rt.threadIndex.has(id));
      if (parentId) assert.equal(f.rt.threadIndex.get(parentId)?.name, "parent");
      assert.deepEqual(f.rpc().filter((r) => r.method === "turn/start").map((r) => r.params.threadId), parentId ? [parentId] : []);
      assert.equal(f.ledger(name).at(-1).outcome, "failed");
    });
  }
}

test("runtime rechecks raw Gemini ownership before indexing or delivering on start, fork and resume", async (t) => {
  const f = fixture(t);
  const client = f.rt.geminiAppServer;
  f.add("origin", { modelProvider: "gemini", brief: "confirmed history" });
  const parent = await f.idle("origin");
  const confirmedId = parent.threadId;
  const originalIndex = f.rt.threadIndex.get(confirmedId);
  for (const method of ["startThread", "forkThread", "resumeThread"]) {
    const original = client[method].bind(client);
    let resultId;
    t.mock.method(client, method, async (...args) => {
      const result = await original(...args);
      resultId = result.threadId;
      const raw = structuredClone(result.raw);
      // Keep the normalized field correct to exercise the runtime guard
      // independently of validation in AppServerClient._openThread.
      if (method === "startThread") raw.thread.modelProvider = "hf";
      if (method === "forkThread") delete raw.modelProvider;
      if (method === "resumeThread") delete raw.thread.modelProvider;
      return { ...result, raw };
    }, { times: 1 });
    const name = method === "resumeThread" ? "origin" : method === "forkThread" ? "forked" : "opened";
    if (name === "origin") {
      f.rt.switchModel(f.swarmId, "coordinator", { name, model: "google/gemini-4-carbon" });
      f.post(name, "do not deliver on a malformed resume");
    } else {
      f.add(name, { modelProvider: "google", ...(name === "forked" ? { fork: "origin" } : {}), brief: "private assignment" });
    }
    const m = await f.idle(name, name === "origin" ? 1 : 0);
    assert.ok(resultId, method);
    assert.match(m.lastError?.message || "", /provider/i);
    if (name !== "origin") {
      assert.ok(!m.threadId);
      assert.equal(f.rt.threadIndex.has(resultId), false);
    }
    assert.equal(parent.threadId, confirmedId);
    assert.deepEqual(f.rt.threadIndex.get(confirmedId), originalIndex);
    assert.deepEqual(f.rpc().filter((r) => r.method === "turn/start").map((r) => r.params.threadId), [confirmedId]);
    assert.equal(f.ledger(name).at(-1).outcome, "failed");
  }
});

if (process.platform === "win32") {
  function setLowercaseEnv(key, value) {
    // Windows process.env supports case-insensitive access. A plain object
    // copied from it retains the original spelling of each environment key.
    delete process.env[key];
    process.env[key.toLowerCase()] = value;
    assert.ok(Object.hasOwn({ ...process.env }, key.toLowerCase()), `expected lowercase ${key} fixture`);
  }

  test("lowercase Windows Gemini settings and API keys survive environment copying and mixed-case overrides", async (t) => {
    const f = fixture(t, { direct: true });
    const settingsKey = "GEMINI_CLI_SYSTEM_SETTINGS_PATH";
    const absent = path.join(f.dir, "absent-system-settings.json");
    const keys = [settingsKey, "GEMINI_API_KEY", "GOOGLE_API_KEY", "HF_TOKEN"];
    const originals = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      for (const key of keys) setLowercaseEnv(key, key === settingsKey ? absent : originals[key]);
      assert.equal(process.env[settingsKey], absent);
      const denied = await f.run();
      assert.equal(denied.status, "failed");
      assert.match(denied.error.message, /GEMINI_CLI_SYSTEM_SETTINGS_PATH.*ENOENT/i);
      assert.deepEqual(f.calls(), [], "an unreadable configured path must block launch");
      const extraEnv = {
        Gemini_Cli_System_Settings_Path: f.systemSettings, Google_Api_Key: f.secrets.GOOGLE_API_KEY,
        Anthropic_Api_Key: "unrelated-test-value",
      };
      const env = scopedChildEnv("gemini", extraEnv);
      for (const key of [settingsKey, "GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
        assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === key), [key]);
      }
      assert.equal(env[settingsKey], f.systemSettings);
      assert.ok(!Object.keys(env).some((k) => FOREIGN.includes(k.toUpperCase())));
      const result = await f.run({ extraEnv, prompt: `[[REPLY:left ${f.secrets.GEMINI_API_KEY} right]]` });
      assert.equal(result.status, "completed", result.error?.message);
      assertNoKeys(result.finalAnswer, Object.values(f.secrets), "mixed-case key redaction");
      assert.equal(result.finalAnswer, "left [REDACTED] right");
      assertGeminiChild(f.calls()[0], true);
      assertSettings(f.calls()[0], f);
      setLowercaseEnv(settingsKey, f.systemSettings);
      assert.equal((await f.run()).status, "completed");
      assertSettings(f.calls()[1], f);
    } finally {
      for (const key of keys) {
        delete process.env[key];
        process.env[key] = originals[key];
      }
    }
  });

  test("lowercase Windows programdata locates machine Gemini settings and fails closed on corruption", async (t) => {
    const f = fixture(t, { direct: true, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: undefined } });
    const dir = path.join(f.dir, "ProgramData");
    fs.mkdirSync(path.dirname(f.machineSettings), { recursive: true });
    fs.copyFileSync(f.systemSettings, f.machineSettings);
    try {
      setLowercaseEnv("ProgramData", dir);
      const env = scopedChildEnv("gemini");
      assert.deepEqual(Object.keys(env).filter((k) => k.toLowerCase() === "programdata"), ["ProgramData"]);
      assert.equal(env.ProgramData, dir);
      const result = await f.run();
      assert.equal(result.status, "completed", result.error?.message);
      assertSettings(f.calls()[0], f);
      assert.equal(read(f.machineSettings), read(f.systemSettings));
      fs.writeFileSync(f.machineSettings, "{broken");
      const rejected = await f.run();
      assert.equal(rejected.status, "failed");
      assert.match(rejected.error.message, /platform default.*JSON/i);
      assert.equal(f.calls().length, 1);
      assert.deepEqual(fs.readdirSync(f.temp), []);
    } finally {
      delete process.env.ProgramData;
      process.env.ProgramData = dir;
    }
  });

  test("Windows lowercase Gemini overrides select a relative settings file and fall back to programdata when cleared", async (t) => {
    const f = fixture(t, { direct: true, env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: "absent.json" } });
    fs.mkdirSync(path.dirname(f.machineSettings), { recursive: true });
    fs.writeFileSync(f.machineSettings, "{broken machine policy");
    const extraEnv = {
      programdata: path.join(f.dir, "ProgramData"),
      gemini_cli_system_settings_path: path.relative(f.cwd, f.systemSettings),
    };
    const env = scopedChildEnv("gemini", extraEnv);
    assert.equal(env.ProgramData, extraEnv.programdata);
    assert.equal(env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, extraEnv.gemini_cli_system_settings_path);
    const explicit = await f.run({ extraEnv });
    assert.equal(explicit.status, "completed", explicit.error?.message);
    assertSettings(f.calls()[0], f);

    // Deleting the inherited key with a differently cased override must
    // restore machine policy rather than keep either explicit settings path.
    const cleared = { ...extraEnv, gemini_cli_system_settings_path: null };
    assert.ok(!Object.keys(scopedChildEnv("gemini", cleared)).some((k) => k.toLowerCase() === "gemini_cli_system_settings_path"));
    const machine = await f.run({ extraEnv: cleared });
    assert.equal(machine.status, "failed");
    assert.match(machine.error.message, /platform default.*JSON/i);
    assert.equal(f.calls().length, 1, "corrupt machine policy must block launch");
    assert.deepEqual(fs.readdirSync(f.temp), []);
  });
}

// Only the launcher can capture descendants that detach and outlive an
// intermediate process. Exercise it through the production Gemini driver.
if (process.platform === "win32") {
  for (const action of ["interrupt", "close", "normal exit", "normal exit with PowerShell fallback"]) {
    test(`Windows Gemini Job reaps a detached grandchild after its middle process exits on ${action}`, async (t) => {
      const f = fixture(t, { direct: true });
      const rootFile = path.join(f.dir, "tree.json");
      const leafFile = path.join(f.dir, "leaf.json");
      const finishRoot = path.join(f.dir, "finish-root");
      const script = path.join(f.bin, "three-generations.mjs");
      fs.writeFileSync(script, `
        import { spawn } from "node:child_process";
        import { once } from "node:events";
        import fs from "node:fs";
        import { text } from "node:stream/consumers";
        import { setTimeout as wait } from "node:timers/promises";
        const marker = ${JSON.stringify(f.release)};
        const childOpts = { stdio: "ignore", windowsHide: true };
        const emit = (event) => console.log(JSON.stringify(event));
        const deadline = Date.now() + 90_000;
        if (process.argv[2] === "leaf") {
          const file = ${JSON.stringify(leafFile)};
          fs.writeFileSync(file + ".tmp", JSON.stringify({ pid: process.pid, parent: Number(process.argv[3]) }));
          fs.renameSync(file + ".tmp", file);
          while (!fs.existsSync(marker) && Date.now() < deadline) await wait(50);
        } else if (process.argv[2] === "middle") {
          const leaf = spawn(process.execPath, [process.argv[1], "leaf", String(process.pid)], { ...childOpts, detached: true });
          leaf.unref();
        } else {
          await text(process.stdin);
          const middle = spawn(process.execPath, [process.argv[1], "middle"], childOpts);
          const [exit] = await once(middle, "close");
          if (exit !== 0) throw new Error("Intermediate fixture process failed");
          fs.writeFileSync(${JSON.stringify(rootFile)}, JSON.stringify({
            pid: process.pid, middle: middle.pid, settings: process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,
          }));
          emit({ type: "init", session_id: "tree-test" });
          emit({ type: "message", role: "user", content: "ready" });
          while (!fs.existsSync(${JSON.stringify(finishRoot)}) && Date.now() < deadline) await wait(25);
          emit({ type: "message", role: "assistant", content: "root completed" });
          emit({ type: "result", status: "success" });
        }
      `);
      launcher(f.bin, "gemini", script);
      if (action === "normal exit with PowerShell fallback" && typeof process.getBuiltinModule === "function") {
        const builtin = process.getBuiltinModule.bind(process);
        t.mock.method(process, "getBuiltinModule", (id) => id === "node:ffi" ? undefined : builtin(id));
      }
      let accepted = false, settled, leaf;
      const turn = f.run({ onAccepted: () => { accepted = true; } }).then((r) => (settled = r));
      try {
        await until(() => settled || (accepted && fs.existsSync(leafFile)), "Gemini detached grandchild", 45_000);
        assert.ok(!settled, settled?.error?.message || "Gemini exited before the tree was ready");
        const root = JSON.parse(read(rootFile));
        leaf = JSON.parse(read(leafFile));
        assert.equal(leaf.parent, root.middle);
        assert.ok(alive(root.pid) && !alive(root.middle) && alive(leaf.pid), "root and grandchild must outlive the middle");
        assert.ok(fs.existsSync(root.settings));
        const normalExit = action.startsWith("normal exit");
        if (normalExit) {
          fs.writeFileSync(finishRoot, "finish");
        } else {
          if (action === "close") await f.driver.close();
          else assert.equal(await f.driver.interrupt("mock:native"), true);
          assert.equal(alive(leaf.pid), false, `${action} reported success with a live Job member`);
        }
        const result = await turn;
        assert.equal(result.status, normalExit ? "completed" : "interrupted", result.error?.message);
        if (normalExit) assert.equal(result.finalAnswer, "root completed");
        assert.equal(alive(root.pid), false);
        assert.equal(alive(leaf.pid), false, "driver returned before the detached grandchild exited");
        assert.equal(f.driver.activeProcs.has("mock:native"), false);
        assert.equal(fs.existsSync(root.settings), false);
      } finally {
        fs.writeFileSync(f.release, "stop leaf");
        fs.writeFileSync(finishRoot, "finish");
        await turn;
        if (leaf) await until(() => !alive(leaf.pid), "bounded grandchild shutdown", 10_000);
      }
    });
  }
}

function persistentWriter(t, modelProvider = "gemini") {
  const f = fixture(t, { env: { CODEX_SWARM_MAX_CONCURRENT: "2" } });
  const name = "writer";
  const key = `${f.swarmId}:${name}`;
  const opts = { sandbox: "workspace-write", ...(modelProvider ? { modelProvider } : {}) };
  const client = f.rt._appServerFor(modelProvider);
  const start = () => f.add(name, { ...opts, brief: "[[DELAY:90000]] [[REPLY:must not publish]]" });
  const kill = () => f.rt.killWorkers(f.swarmId, "coordinator", { name });
  const active = () => f.rt.workers.get(key)?.active;
  const held = () => {
    assert.ok(f.rt.slots.localActive.has(key), "the checkout must remain reserved for this writer");
    assert.equal(f.rt.slots.stats().active, 1);
  };
  return { ...f, client, name, key, opts, start, kill, active, held };
}

for (const provider of ["gemini", null]) {
  test(`persistent Codex ${provider || "default"} retains the writer lease across rejected interrupt and delete RPCs`, async (t) => {
    const f = persistentWriter(t, provider);
    f.start();
    await until(() => f.active()?.turnId, "running persistent writer");
    const m = f.session.members[f.name];
    const threadId = m.threadId;
    const turnId = f.active().turnId;
    const deniedStop = t.mock.method(f.client, "interruptTurn", async () => {
      throw new Error("interrupt RPC rejected");
    }, { times: 1 });
    const deniedDelete = t.mock.method(f.client, "deleteThread", async () => {
      throw new Error("delete RPC rejected");
    }, { times: 1 });
    const checkFailure = () => {
      f.held();
      assert.equal(m.killed, false);
      assert.equal(m.lastError?.code, "WORKER_TEARDOWN_FAILED");
      assert.equal(m.threadId, threadId);
      assert.equal(f.rt.threadIndex.get(threadId)?.name, f.name);
    };
    await assert.rejects(f.kill(), /interrupt RPC rejected/);
    checkFailure();
    assert.deepEqual(deniedStop.mock.calls[0].arguments[0], { threadId, turnId });
    assert.equal(deniedDelete.mock.callCount(), 0, "a rejected stop cannot be treated as completion");
    assert.equal(f.active().turnId, turnId);
    f.add("successor", { ...f.opts, brief: "[[REPLY:writer acquired]]" });
    await until(() => f.rt.slots.stats().queued === 1, "blocked successor");
    await assert.rejects(f.kill(), /delete RPC rejected/);
    checkFailure();
    assert.equal(deniedDelete.mock.calls[0].arguments[0], threadId);
    assert.equal(f.rt.slots.stats().queued, 1);
    assert.equal(f.rpc().filter((r) => r.method === "turn/start").length, 1);
    assert.deepEqual((await f.kill()).killed, [f.name]);
    assert.ok(!f.rt.threadIndex.has(threadId) && !f.rt.slots.localActive.has(f.key));
    await f.idle("successor");
    assert.equal(f.ledger("successor")[0].outcome, "succeeded");
    assert.ok(!f.session.posts.some((p) => p.agent === f.name));
    assert.equal(f.rt.slots.stats().active, 0);
  });
}

test("persistent Codex retains the writer lease if turn/completed precedes a pending then rejected interrupt", async (t) => {
  const f = persistentWriter(t);
  f.start();
  await until(() => f.active()?.turnId, "running persistent writer");
  const active = f.active();
  const interrupt = f.client.interruptTurn.bind(f.client);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.mock.method(f.client, "interruptTurn", async (request) => {
    await interrupt(request);
    await gate;
    throw new Error("interrupt response lost");
  }, { times: 1 });
  const stopped = assert.rejects(f.rt.interruptWorker(f.swarmId, "coordinator", { name: f.name }), /interrupt response lost/);
  try {
    await until(() => active.finished, "turn/completed while interrupt is pending");
    f.held();
    f.add("successor", { ...f.opts, brief: "[[REPLY:writer acquired]]" });
    await until(() => f.rt.slots.stats().queued === 1, "successor waiting for interrupt confirmation");
    assert.equal(f.rpc().filter((r) => r.method === "turn/start").length, 1);
  } finally {
    release();
    await stopped;
  }
  await until(() => !f.rt.workers.get(f.key).loop, "failed stop recorded by dispatch");
  f.held();
  assert.equal(f.session.members[f.name].lastError?.code, "WORKER_TEARDOWN_FAILED");
  assert.equal(f.rt.slots.stats().queued, 1);
  assert.deepEqual((await f.kill()).killed, [f.name]);
  await f.idle("successor");
  assert.equal(f.ledger("successor")[0].outcome, "succeeded");
  assert.equal(f.rt.slots.stats().active, 0);
});

test("runtime close retains a persistent writer lease while client shutdown is pending and after it rejects", async (t) => {
  const f = persistentWriter(t);
  f.start();
  await until(() => f.active()?.turnId, "running persistent writer");
  const pid = f.codexCalls()[0].pid;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const close = t.mock.method(f.client, "close", async () => {
    await gate;
    throw new Error("client shutdown rejected");
  }, { times: 1 });
  const rejected = assert.rejects(f.rt.close(), /client shutdown rejected/);
  try {
    await until(() => close.mock.callCount() === 1, "shutdown RPC");
    assert.ok(alive(pid));
    f.held();
  } finally {
    release();
    await rejected;
  }
  assert.ok(alive(pid));
  f.held();
  assert.ok(!f.active().finished);
  await f.rt.close();
  assert.equal(alive(pid), false, "successful shutdown must verify that the writer exited");
  assert.equal(f.rt.slots.localActive.has(f.key), false);
  assert.equal(f.rt.slots.stats().active, 0);
  assert.ok(!f.session.posts.some((p) => p.agent === f.name));
});

test("Gemini Codex kill waits through pending turn/start and interrupt acknowledgement for turn/completed", async (t) => {
  const f = persistentWriter(t);
  const opening = pauseCall(t, f.client, "startTurn");
  const interrupt = f.client.interruptTurn.bind(f.client);
  let requested, settled = false;
  t.mock.method(f.client, "interruptTurn", async (req) => {
    requested = req;
    return {}; // Acknowledged but still running in the real mock app-server.
  }, { times: 1 });
  f.start();
  await opening.entered();
  const threadId = f.session.members[f.name].threadId;
  const stopping = f.kill().finally(() => { settled = true; });
  try {
    await delay(0);
    assert.equal(settled, false);
    assert.equal(requested, undefined);
    assert.ok(f.active() && !f.active().turnId);
    f.held();
  } finally {
    opening.resume();
  }
  await until(() => requested || settled, "interrupt for the late turn ID");
  assert.ok(requested?.turnId);
  assert.equal(requested.threadId, threadId);
  assert.equal(requested.turnId, f.active()?.turnId);
  assert.equal(settled, false, "the interrupt acknowledgement does not confirm turn end");
  f.held();
  await interrupt(requested);
  assert.deepEqual((await stopping).killed, [f.name]);
  assert.ok(!f.rt.threadIndex.has(threadId));
  assert.equal(f.rt.slots.stats().active, 0);
  assert.ok(!f.session.posts.some((p) => p.agent === f.name));
});

test("a lost Gemini turn/start reply and failed client close keep the writer lease until verified shutdown", async (t) => {
  const f = persistentWriter(t);
  const start = f.client.startTurn.bind(f.client);
  let release, sent = false;
  const gate = new Promise((resolve) => { release = resolve; });
  t.mock.method(f.client, "startTurn", async (request) => {
    await start(request);
    sent = true;
    await gate;
    throw new Error("turn/start response timed out");
  }, { times: 1 });
  f.start();
  await until(() => sent, "server accepted a start whose reply is lost");
  const pid = f.codexCalls()[0].pid;
  const close = t.mock.method(f.client, "close", async () => {
    throw new Error("client close unverified");
  }, { times: 1 });
  const failed = assert.rejects(f.kill(), /client close unverified/);
  release();
  await failed;
  assert.equal(close.mock.callCount(), 1);
  assert.equal(f.session.members[f.name].killed, false);
  assert.ok(alive(pid));
  f.held();
  assert.deepEqual((await f.kill()).killed, [f.name]);
  assert.equal(alive(pid), false, "cannot release a writer when the unconfirmed turn may still be executing");
  assert.equal(f.rt.slots.stats().active, 0);
  assert.ok(!f.session.posts.some((p) => p.agent === f.name));
});

test("concurrent Codex providers route live steers and interrupts to the correct app-server", async (t) => {
  const f = fixture(t, { env: { CODEX_SWARM_MAX_CONCURRENT: "2" } });
  const active = (name) => f.rt.workers.get(`${f.swarmId}:${name}`)?.active;
  const brief = "[[DELAY:30000]]";
  f.add("other", { model: "hf/openai/gpt-oss-120b", brief });
  await until(() => active("other")?.turnId, "active HF turn");
  const originalTurn = active("other").turnId;
  f.add("cloud", { modelProvider: "google", brief });
  await until(() => active("cloud")?.turnId, "active Gemini turn");
  assert.equal(f.session.members.cloud.model, "gemini-4-neon");
  assert.equal(active("other").turnId, originalTurn);
  assert.equal(f.codexCalls().length, 2);
  const hf = f.codexCalls().find((call) => call.env.HF_TOKEN);
  assert.equal(hf.env.GEMINI_API_KEY, false);
  assert.equal(hf.env.GOOGLE_API_KEY, false);
  assertGeminiChild(f.codexCalls().find((call) => !call.env.HF_TOKEN));
  for (const name of ["cloud", "other"]) {
    const update = f.post(name, `live update for ${name}`);
    assert.deepEqual(update.steered, [name]);
    await until(() => f.session.members[name].deliveredSeq === update.post.seq, `steer acknowledgement for ${name}`);
    assert.equal(f.rt.workers.get(`${f.swarmId}:${name}`).wakeups.size, 0);
  }
  const interrupt = (name) => f.rt.interruptWorker(f.swarmId, "coordinator", { name });
  assert.deepEqual((await interrupt("cloud")).interrupted, ["cloud"]);
  await f.idle("cloud");
  assert.equal(active("other").turnId, originalTurn);
  assert.deepEqual((await interrupt("other")).interrupted, ["other"]);
  await f.idle("other");
  for (const name of ["cloud", "other"]) {
    assert.equal(f.session.members[name].turns, 1);
    assert.deepEqual(f.ledger(name).map((r) => r.outcome), ["paused"]);
  }
});
