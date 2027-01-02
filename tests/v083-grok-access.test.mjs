import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { classifyTurnError, resolveCodexEffort } from "../server/app-server.mjs";
import { BoardStore } from "../server/board.mjs";
import {
  HARNESS_META, HARNESSES, createDriver, describeLaunch, detectHarnesses, normalizeHarness, resolveBinaryPlan, scopedChildEnv,
} from "../server/drivers/index.mjs";
import { buildDashboardState, executeTool, TOOLS } from "../server/mcp-server.mjs";
import {
  buildCodexProviderOptions, buildCodexPureProviderArgs, clampProviderEffort, detectProviders, getProvider,
  getProviderStatus, isKnownProvider, listProviderPresets, normalizeProviderId, parseProviderModel, redactSecrets, resolveProviderEnv,
} from "../server/providers.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { summarizeTelemetry } from "../server/telemetry.mjs";
import { WORKER_TOOL_SPECS, getBridgeMcpTools, getCodexDynamicTools, getPiExtensionTools } from "../server/worker-tools-manifest.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ENDPOINT = "https://api.x.ai/v1";
const MODELS = ["grok-4", "grok-4-fast", "grok-code-fast-1", "grok-3", "grok-3-mini"];
const FOREIGN = [
  "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "LOCAL_LLM_API_KEY",
];
const KEYS = ["XAI_API_KEY", "GROK_API_KEY", ...FOREIGN];
const HOME_CONFIG = '# keep comments\ncolor = "blue"\n[mcp_servers.existing]\ncommand = "qa-existing"\nargs = ["--label", "a # b"]\n';
const read = (file) => fs.readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const rows = (file) => fs.existsSync(file) ? read(file).split(/\r?\n/).slice(0, -1).filter(Boolean).map((line) => JSON.parse(line)) : [];
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const values = (argv, flag) => argv.filter((_, i) => argv[i - 1] === flag);
const textOf = (result) => typeof result === "string" ? result : result.text;
const BOARD_ALLOW = "MCPTool(codex-swarm-board__*)";
const bridgeTransport = (profile) => process.platform === "linux" && ["strict", "read-only"].includes(profile) ? "http" : "stdio";
const boardToken = (file) => /(?:SWARM_BRIDGE_TOKEN"?\s*=\s*"|Authorization\s*=\s*"Bearer )([^"]+)"/.exec(read(file))?.[1];

function assertTurnCleaned(call) {
  assert.equal(fs.existsSync(call.promptFile), false, "temporary prompt survived the turn");
  assert.equal(fs.existsSync(path.dirname(call.promptFile)), false, "temporary Grok home survived the turn");
}

async function until(condition, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (condition()) return;
    await delay(25);
  }
  assert.fail("Timed out waiting for " + label);
}

function launcher(bin, name, file) {
  const win = process.platform === "win32";
  const shim = path.join(bin, win ? name + ".cmd" : name);
  fs.writeFileSync(shim, win
    ? `@echo off\r\n"${process.execPath}" "${file}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`, { mode: 0o755 });
  return shim;
}

// Observe credentials and command-line arguments from inside the spawned
// Codex process. Persistent mode then runs the normal mock app-server.
function codexObserver(bin) {
  const file = path.join(bin, "codex-observer.mjs");
  fs.writeFileSync(file, `
    import fs from "node:fs";
    import { text } from "node:stream/consumers";
    const argv = process.argv.slice(2);
    const pure = argv[0] === "exec";
    const keys = ${JSON.stringify(KEYS)};
    const key = process.env.XAI_API_KEY;
    const containsKey = (arg) => keys.some((k) => process.env[k] && arg.includes(process.env[k]));
    fs.appendFileSync(process.env.MOCK_CODEX_LOG, JSON.stringify({
      pure, pid: process.pid, argv: argv.map((arg) => containsKey(arg) ? "[REDACTED]" : arg), keyInArgs: argv.some(containsKey),
      keySource: key?.startsWith("qa-primary-") ? "primary" : key?.startsWith("qa-fallback-") ? "fallback" : null,
      env: Object.fromEntries(keys.map((k) => [k, Boolean(process.env[k])])),
    }) + "\\n");
    if (pure) {
      const prompt = await text(process.stdin);
      if (!prompt.includes("GROK_ASSIGNMENT_TAIL")) throw new Error("Expected assignment on stdin");
      console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-exec-xai" }));
      console.log(JSON.stringify({ type: "turn.started" }));
      console.log(JSON.stringify({ type: "item.completed", item: { id: "answer", type: "agent_message", phase: "final_answer", text: "pure " + key } }));
      process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 41, output_tokens: 12 } }));
    } else {
      await import(${JSON.stringify(new URL("./mock-app-server.mjs", import.meta.url).href)});
    }
  `);
  return launcher(bin, "codex", file);
}

function applyEnv(values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function fixture(t, { direct = false, env = {}, meta = {}, homeConfig = HOME_CONFIG } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs83-"));
  const mkdir = (name) => {
    const target = path.join(dir, name);
    fs.mkdirSync(target, { recursive: true });
    return target;
  };
  const home = mkdir("home"), bin = mkdir("mock cli"), cwd = mkdir("workspace"), temp = mkdir("temp");
  const dataDir = mkdir("data"), codexHome = mkdir("codex-home");
  const dirs = [mkdir("first root"), mkdir("second & other")];
  const base = path.join(mkdir("home/.grok"), "config.toml");
  const instructions = path.join(cwd, "GROK.md");
  fs.writeFileSync(instructions, "Existing worktree instructions\n");
  if (homeConfig !== null) fs.writeFileSync(base, homeConfig);
  const geminiConfig = path.join(dir, "gemini-system.json");
  fs.writeFileSync(geminiConfig, '{"ui":{"showLineNumbers":true},"mcpServers":{"existing":{"command":"qa-existing"}}}');
  const bins = { codexBin: codexObserver(bin) };
  for (const name of ["grok", "gemini", "claude", "dsh", "pi", "omp"]) {
    const mock = ["pi", "omp"].includes(name) ? "pi-rpc" : name;
    bins[name + "Bin"] = launcher(bin, name, path.join(ROOT, "tests", "mock-" + mock + ".mjs"));
  }
  const release = path.join(dir, "release"), leaf = path.join(dir, "leaf.json");
  const logs = Object.fromEntries(["grok", "codex", "rpc", "claude", "gemini", "dsh", "pi_rpc"]
    .map((name) => ["MOCK_" + name.toUpperCase() + "_LOG", path.join(dir, name + ".jsonl")]));
  const calls = (name = "grok") => rows(logs["MOCK_" + name.toUpperCase() + "_LOG"]);
  const rpc = (method) => calls("rpc").filter((row) => row.method === method).map((row) => row.params);
  const secrets = Object.fromEntries(FOREIGN.map((key) => [key, "qa-foreign-" + randomUUID()]));
  secrets.XAI_API_KEY = "qa-primary-" + randomUUID();
  secrets.GROK_API_KEY = "qa-fallback-" + randomUUID();
  const noKeys = (value, where) => {
    const s = typeof value === "string" ? value : JSON.stringify(value);
    for (const key of Object.values(secrets)) assert.ok(!s.includes(key), "credential in " + where);
  };
  const changes = {
    ...secrets, ...logs, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, HF_HOME: mkdir("hf"), DSH_HOME: mkdir("dsh"),
    TMP: temp, TEMP: temp, TMPDIR: temp, CODEX_SWARM_PURE: "0", CODEX_SWARM_MAX_RETRIES: "0", CODEX_SWARM_MAX_CONCURRENT: "3",
    CODEX_SWARM_GROK_BIN: bins.grokBin, GROK_HOME: undefined, GROK_CONFIG: undefined, GROK_CONFIG_PATH: undefined,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: geminiConfig, MOCK_GEMINI_RELEASE: release,
    CODEX_SWARM_XAI_BASE_URL: undefined, XAI_BASE_URL: undefined, CODEX_SWARM_GEMINI_BASE_URL: undefined, GEMINI_OPENAI_BASE_URL: undefined,
    CODEX_SWARM_ALLOW_INTERNET: undefined, CODEX_SWARM_EXTRA_DIRS: undefined, CODEX_SWARM_RULES_FILE: path.join(dir, "no-rules"),
    MOCK_STATE_FILE: undefined, MOCK_THREAD_START_NESTED_PROVIDER: undefined, MOCK_THREAD_FORK_NESTED_PROVIDER: undefined,
    MOCK_THREAD_RESUME_NESTED_PROVIDER: undefined, MOCK_GROK_REJECT_START: undefined,
    MOCK_GROK_RELEASE: release, MOCK_GROK_LEAF: leaf, SWARM_BRIDGE_TOKEN: undefined, SWARM_BRIDGE_SOCK: undefined, ...env,
  };
  const saved = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  let rt, driver;
  applyEnv(changes);
  t.after(async () => {
    try {
      await rt?.close();
      await driver?.close();
      assert.equal(fs.existsSync(base) ? read(base) : null, homeConfig, "user config was modified");
      assert.equal(read(instructions), "Existing worktree instructions\n");
      for (const call of calls()) {
        const dir = path.dirname(call.promptFile);
        assert.equal(path.dirname(dir), fs.realpathSync(temp));
        assert.match(path.basename(dir), /^codex-swarm-grok-[A-Za-z0-9]{6}$/);
        assert.deepEqual(values(call.argv, "--prompt-file"), [path.join(dir, "prompt.txt")]);
        assert.equal(call.stdinBytes, 0);
        assert.equal(call.keyInArgs, false, "Grok credential in argv");
        assert.deepEqual(values(call.argv, "--output-format"), ["streaming-json"]);
        assert.deepEqual(values(call.argv, "--allow"), call.bridge && call.permission !== "bypassPermissions" ? [BOARD_ALLOW] : []);
        for (const legacy of ["--permission", "--yolo", "--add-dir"]) assert.ok(!call.argv.includes(legacy), legacy);
        if (call.bridge) {
          assert.equal(call.grokHome, dir);
          assert.equal(call.configPath, path.join(dir, "config.toml"));
          assert.equal(call.keyInConfig, false);
        }
        assertTurnCleaned(call);
      }
      // PowerShell may still be deleting Add-Type scratch files under TEMP.
      // Check the driver's overlays explicitly and inspect every persistent file.
      assert.ok(!fs.readdirSync(temp).some((name) => /^codex-swarm-grok-/i.test(name)));
      const checkFiles = (folder) => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
          const file = path.join(folder, entry.name);
          if (entry.isDirectory() && file !== temp) checkFiles(file);
          else if (entry.isFile()) noKeys(read(file), entry.name);
        }
      };
      checkFiles(dir);
    } finally {
      applyEnv(saved);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const common = { dir, cwd, bin, bins, temp, dataDir, codexHome, base, dirs, secrets, noKeys, release, leaf, calls, rpc };
  if (direct) {
    driver = createDriver("grok", bins);
    const run = (options = {}) => driver.runTurn({
      workerKey: "test:grok", workerName: "grok", sessionDir: dataDir, cwd, model: "grok-4",
      prompt: "report", instructions: "QA_INSTRUCTIONS", sandbox: "read-only",
      bridgeSocketPath: "test socket", bridgeToken: "qa-bridge-" + randomUUID(), ...options,
    });
    return { ...common, driver, run };
  }

  rt = new SwarmRuntime(dataDir, { ...bins, codexHome, rulesFile: changes.CODEX_SWARM_RULES_FILE });
  const { swarmId } = rt.setTitle({ cwd, title: "Grok QA", ...meta });
  const session = rt.board.sessions.get(swarmId);
  const add = (name, opts = {}) => rt.addWorkers(swarmId, "coordinator", { name, brief: "report", ...opts });
  const post = (name, message) => rt.postMessage(swarmId, { text: `@${name} ${message}` });
  const idle = async (name, turns = 1) => {
    await until(() => {
      const member = session.members[name], ws = rt.workers.get(`${swarmId}:${name}`);
      return ws && !ws.loop && !ws.active && !ws.wakeups.size && !member.retrying
        && member.state === "waiting" && member.turns >= turns;
    }, "idle @" + name + " after turn " + turns);
    return session.members[name];
  };
  const success = async (name, turns = 1) => {
    const member = await idle(name, turns);
    assert.ok(!member.lastError, member.lastError?.message);
    return member;
  };
  return { ...common, rt, session, swarmId, add, post, idle, success };
}

function assertIsolated(call, source = "primary") {
  assert.equal(call.keySource, source);
  assert.equal(call.keyInArgs, false);
  assert.equal(call.env.XAI_API_KEY, true);
  for (const key of ["GROK_API_KEY", ...FOREIGN]) assert.equal(call.env[key], false, "unexpected " + key);
}

test("xAI and Grok aliases keep custom model IDs and advertise five native Responses presets", (t) => {
  const f = fixture(t);
  for (const name of ["xai", "grok", " GrOk "]) {
    assert.ok(isKnownProvider(name));
    assert.equal(normalizeProviderId(name), "xai");
    const provider = getProvider(name);
    assert.equal(provider.id, "xai");
    assert.equal(provider.baseUrl, ENDPOINT);
    assert.equal(provider.wireApi, "responses");
    assert.equal(provider.requiresResponsesGateway, false);
  }
  for (const model of [...MODELS, "custom/Model-X:preview"]) {
    const expected = { model, provider: "xai", qualifiedSlug: "xai/" + model };
    assert.deepEqual(parseProviderModel("grok/" + model), expected);
    assert.deepEqual(parseProviderModel("XAI/" + model, "grok"), expected);
    assert.deepEqual(parseProviderModel(model, "grok"), expected);
  }
  assert.equal(parseProviderModel("grok-4").provider, null);
  assert.throws(() => parseProviderModel("grok/grok-4", "gemini"), { code: "PROVIDER_CONFLICT" });
  assert.throws(() => parseProviderModel("hf/org/model", "grok"), { code: "PROVIDER_CONFLICT" });
  const presets = listProviderPresets().filter((p) => p.modelProvider === "xai");
  assert.deepEqual(presets.map((p) => p.slug).sort(), MODELS.map((model) => "xai/" + model).sort());
  for (const row of presets) assert.deepEqual(row.supportedReasoningEfforts, ["low", "medium", "high"]);
  f.noKeys([presets, getProviderStatus()], "provider catalog");
});

test("xAI uses only environment credentials in priority order and reads both endpoint overrides lazily", (t) => {
  const f = fixture(t);
  const { XAI_API_KEY: primary, GROK_API_KEY: fallback } = f.secrets;
  assert.equal(redactSecrets(primary + " / " + fallback), "[REDACTED] / [REDACTED]");
  assert.equal(detectProviders().xai.baseUrlOverridden, false);
  process.env.XAI_BASE_URL = "https://secondary.example.test/v1";
  assert.equal(getProvider("grok").baseUrl, process.env.XAI_BASE_URL);
  process.env.CODEX_SWARM_XAI_BASE_URL = "https://primary.example.test/v1";
  for (const [name, key] of [["XAI_API_KEY", primary], ["GROK_API_KEY", fallback]]) {
    const status = detectProviders().xai;
    assert.equal(status.baseUrl, process.env.CODEX_SWARM_XAI_BASE_URL);
    assert.equal(status.baseUrlOverridden, true);
    assert.equal(status.status, "ready");
    assert.equal(status.requiresResponsesGateway, false);
    assert.equal(status.tokenSource, "env:" + name);
    const resolved = resolveProviderEnv("grok");
    assert.equal(resolved.source, status.tokenSource);
    assert.deepEqual(Object.keys(resolved.env), ["XAI_API_KEY"]);
    assert.ok(resolved.env.XAI_API_KEY === key);
    const { config, modelProvider, childEnv } = buildCodexProviderOptions("grok");
    assert.ok(childEnv.XAI_API_KEY === key);
    assert.equal(modelProvider, "xai");
    assert.equal(config.model_providers.xai.base_url, status.baseUrl);
    assert.equal(config.model_providers.xai.env_key, "XAI_API_KEY");
    f.noKeys([config, buildCodexPureProviderArgs("grok"), getProviderStatus()], "provider metadata");
    process.env[name] = " ";
  }
  assert.deepEqual(resolveProviderEnv("xai"), { env: {}, tokenPresent: false, source: null });
  assert.equal(detectProviders().xai.status, "no-token");
  assert.equal(detectProviders().xai.configured, false);
});

test("provider base URLs with api_token or client_secret never reach status, RPC config or exec argv", (t) => {
  const f = fixture(t);
  for (const [provider, variable] of [
    ["xai", "CODEX_SWARM_XAI_BASE_URL"], ["xai", "XAI_BASE_URL"], ["gemini", "CODEX_SWARM_GEMINI_BASE_URL"],
  ]) {
    for (const key of ["api_token", "client_secret"]) {
      // An unrelated credential must be rejected even if no provider key matches it.
      const secret = randomUUID();
      process.env[variable] = "https://gateway.example.test/v1?" + key + "=" + secret;
      const status = detectProviders()[provider];
      assert.equal(status.status, "invalid-url", variable + " " + key);
      assert.equal(status.configured, false);
      assert.equal(status.baseUrl, null);
      assert.ok(!JSON.stringify([getProviderStatus(), buildDashboardState(f.rt, { swarmId: f.swarmId })]).includes(secret));
      for (const build of [getProvider, buildCodexProviderOptions, buildCodexPureProviderArgs]) {
        assert.throws(() => build(provider), (error) => {
          assert.equal(error.code, "INVALID_PROVIDER_URL");
          assert.ok(!error.message.includes(secret));
          return true;
        });
      }
      delete process.env[variable];
    }
  }
  assert.deepEqual(f.calls("codex"), []);
});

test("xAI validates credentials and URL before either reset path can discard existing history", async (t) => {
  const f = fixture(t);
  f.add("existing", { model: "hf/openai/gpt-oss-20b", brief: "KEEP_HISTORY" });
  const worker = await f.success("existing");
  const previous = worker.threadId;
  const target = { name: "existing", model: "grok/grok-4", resetThread: true };
  for (const url of [
    "not-a-url", "file:///incorrect", "https://qa:" + f.secrets.GROK_API_KEY + "@example.test/v1",
    "https://example.test/v1?key=" + f.secrets.XAI_API_KEY, ENDPOINT,
  ]) {
    process.env.CODEX_SWARM_XAI_BASE_URL = url;
    const invalid = url !== ENDPOINT;
    if (!invalid) {
      delete process.env.XAI_API_KEY;
      delete process.env.GROK_API_KEY;
    }
    const status = detectProviders().xai;
    assert.equal(status.status, invalid ? "invalid-url" : "no-token");
    assert.equal(status.configured, false);
    const check = (error) => {
      f.noKeys(error.message, "reset failure");
      return error.code === (invalid ? "INVALID_PROVIDER_URL" : "MISSING_PROVIDER_TOKEN");
    };
    if (invalid) {
      for (const build of [getProvider, buildCodexProviderOptions, buildCodexPureProviderArgs]) {
        assert.throws(() => build("xai"), check);
      }
    }
    assert.throws(() => f.rt.switchModel(f.swarmId, "coordinator", target), check);
    await assert.rejects(f.rt.resetThread(f.swarmId, "coordinator", target), check);
    assert.equal(worker.threadId, previous);
    assert.equal(worker.modelProvider, "hf");
    assert.equal(f.rt.threadIndex.get(previous)?.name, "existing");
    f.noKeys([status, buildDashboardState(f.rt, { swarmId: f.swarmId })], "dashboard");
  }
  f.post("existing", "[[ECHO_HISTORY]]");
  await f.success("existing", 2);
  assert.ok(f.session.posts.some((p) => p.agent === "existing" && p.text.includes("KEEP_HISTORY")));
  assert.deepEqual(f.rpc("turn/start").map((p) => p.threadId), [previous, previous]);
  assert.equal(f.calls("codex").length, 1);
});

function collidingCatalog(home, model) {
  const catalog = path.join(home, "catalog.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: [{ slug: model, supported_reasoning_levels: [{ effort: "max" }] }] }));
  fs.writeFileSync(path.join(home, "config.toml"), `model = "${model}"\nmodel_catalog_json = ${JSON.stringify(catalog.replaceAll("\\", "/"))}\n`);
  assert.equal(resolveCodexEffort("high", model, { codexHome: home }), "max");
  for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) {
    const expected = ["low", "medium"].includes(effort) ? effort : "high";
    assert.equal(clampProviderEffort(effort, "xai"), expected);
    assert.equal(resolveCodexEffort(effort, model, { codexHome: home, modelProvider: "grok" }), expected);
  }
}

for (const allowInternet of [false, true]) {
  test(`persistent xAI merges provider and workspace settings on start, fork and resume (internet ${allowInternet})`, async (t) => {
    const f = fixture(t);
    collidingCatalog(f.codexHome, "grok-4");
    const access = { allowInternet, fileAccess: "workspace-write", extraDirs: f.dirs };
    const added = await executeTool(f.rt, "codex_worker_add", {
      swarmId: f.swarmId, name: "primary", modelProvider: "grok", effort: "persistent", brief: "[[REPLY:XAI_OK]]", ...access,
    });
    assert.match(textOf(added), /provider=xai/);
    const primary = await f.success("primary");
    assert.equal(primary.model, "grok-4");
    assert.equal(primary.modelProvider, "xai");
    assert.equal(primary.threadModelProvider, "xai");
    assert.ok(f.session.posts.some((p) => p.agent === "primary" && p.text.endsWith("XAI_OK")));
    f.add("forked", { fork: "primary", effort: "xhigh", ...access });
    const child = await f.success("forked");
    assert.ok(child.threadId && child.threadId !== primary.threadId);
    f.rt.switchModel(f.swarmId, "coordinator", { name: "primary", model: "grok/org/Preview:model" });
    f.post("primary", "resume on xAI");
    await f.success("primary", 2);
    assert.equal(primary.model, "org/Preview:model");
    assert.equal(f.rpc("thread/start")[0].model, "grok-4");
    for (const action of ["start", "fork", "resume"]) {
      const opens = f.rpc("thread/" + action);
      assert.equal(opens.length, 1, action);
      const [p] = opens;
      assert.equal(p.modelProvider, "xai");
      if (action !== "start") assert.equal(p.threadId, primary.threadId);
      const xai = p.config.model_providers.xai;
      assert.equal(xai.base_url, ENDPOINT);
      assert.equal(xai.env_key, "XAI_API_KEY");
      assert.equal(xai.wire_api, "responses");
      assert.equal(p.sandbox, "workspace-write");
      assert.equal(p.config.web_search, allowInternet ? "live" : "disabled");
      assert.equal(p.config.sandbox_workspace_write.network_access, allowInternet);
      assert.deepEqual(p.config.sandbox_workspace_write.writable_roots, f.dirs);
    }
    const turns = f.rpc("turn/start");
    assert.deepEqual(turns.map((p) => p.threadId), [primary.threadId, child.threadId, primary.threadId]);
    assert.equal(turns[2].model, "org/Preview:model");
    for (const turn of turns) {
      assert.equal(turn.effort, "high");
      assert.equal(turn.sandboxPolicy.type, "workspaceWrite");
      assert.equal(turn.sandboxPolicy.networkAccess, allowInternet);
      assert.deepEqual(turn.sandboxPolicy.writableRoots, [f.cwd, ...f.dirs]);
    }
    assert.equal(f.calls("codex").length, 1);
    assertIsolated(f.calls("codex")[0]);
    assert.equal(f.calls().length, 0);
  });

  test(`pure xAI uses fallback credentials, JSONL, final effort and TOML access options (internet ${allowInternet})`, async (t) => {
    const endpoint = "https://qa.example.test/xai/v1";
    const f = fixture(t, { env: { XAI_API_KEY: undefined, XAI_BASE_URL: endpoint } });
    const model = "org/Grok-Preview:custom";
    collidingCatalog(f.codexHome, model);
    f.add("once", {
      model: "xai/" + model, pure: true, effort: "xhigh", brief: "GROK_ASSIGNMENT_TAIL",
      allowInternet, allowFileAccess: true, writableRoots: f.dirs,
    });
    const worker = await f.success("once");
    assert.equal(worker.model, model);
    assert.equal(worker.modelProvider, "xai");
    const calls = f.calls("codex");
    assert.equal(calls.length, 1);
    const [call] = calls;
    assertIsolated(call, "fallback");
    assert.equal(call.pure, true);
    assert.ok(call.argv.includes("--json") && call.argv.includes("--ephemeral"));
    assert.equal(call.argv.at(-1), "-");
    assert.deepEqual(values(call.argv, "-m"), [model]);
    assert.deepEqual(values(call.argv, "-s"), ["workspace-write"]);
    const flags = values(call.argv, "-c");
    for (const setting of [
      'model_provider="xai"', 'model_providers.xai.env_key="XAI_API_KEY"', 'model_providers.xai.wire_api="responses"',
      `model_providers.xai.base_url="${endpoint}"`, "model_reasoning_effort=high",
      `web_search="${allowInternet ? "live" : "disabled"}"`,
      "sandbox_workspace_write.network_access=" + allowInternet,
      "sandbox_workspace_write.writable_roots=" + JSON.stringify(f.dirs),
    ]) assert.ok(flags.includes(setting), setting);
    assert.equal(f.calls("rpc").length, 0);
    assert.equal(f.calls().length, 0);
    assert.ok(f.session.posts.some((p) => p.agent === "once" && p.text.endsWith("pure [REDACTED]")));
  });
}

for (const action of ["start", "fork", "resume"]) {
  for (const fault of ["missing", "gemini"]) {
    test(`xAI refuses thread/${action} with ${fault} nested provider before indexing or delivery`, async (t) => {
      const f = fixture(t, { env: { [`MOCK_THREAD_${action.toUpperCase()}_NESTED_PROVIDER`]: fault } });
      const client = f.rt._appServerFor("xai");
      let parent;
      if (action !== "start") {
        f.add("parent", { model: "grok/grok-4" });
        parent = (await f.success("parent")).threadId;
        assert.ok(parent && client.loadedThreads.has(parent));
      }
      const requests = t.mock.method(client, "request");
      const indexed = t.mock.method(f.rt.threadIndex, "set");
      const name = action === "resume" ? "parent" : "candidate";
      if (action === "resume") {
        f.rt.switchModel(f.swarmId, "coordinator", { name, model: "xai/grok-3" });
        f.post(name, "private follow-up");
      } else {
        f.add(name, { modelProvider: "grok", ...(action === "fork" ? { fork: "parent" } : {}) });
      }
      const member = await f.idle(name, action === "resume" ? 1 : 0);
      const opens = requests.mock.calls.filter((c) => c.arguments[0] === "thread/" + action);
      assert.equal(opens.length, 1);
      const reply = await opens[0].result;
      assert.equal(reply.modelProvider, "xai");
      assert.equal(reply.thread.modelProvider, fault === "missing" ? undefined : fault);
      assert.match(member.lastError?.message || "", /provider/i);
      assert.equal(client.loadedThreads.has(reply.thread.id), false);
      assert.equal(indexed.mock.callCount(), 0);
      if (action === "resume") assert.equal(member.threadId, parent);
      else assert.ok(!member.threadId && !f.rt.threadIndex.has(reply.thread.id));
      if (parent) assert.equal(f.rt.threadIndex.get(parent)?.name, "parent");
      assert.deepEqual(f.rpc("turn/start").map((p) => p.threadId), parent ? [parent] : []);
    });
  }
}

test("warmed Codex clients isolate xAI, Gemini and HF across explicit model resets", async (t) => {
  const f = fixture(t);
  const name = "moving";
  f.add(name, { model: "hf/openai/gpt-oss-20b" });
  const worker = await f.success(name);
  const ids = new Set([worker.threadId]);
  for (const [turn, model] of [[2, "grok/grok-4"], [3, "google/gemini-4-neon"], [4, "xai/grok-3-mini"]]) {
    const change = (resetThread) => f.rt.switchModel(f.swarmId, "coordinator", { name, model, resetThread });
    assert.throws(() => change(false), /resetThread|reset_thread/i);
    assert.deepEqual(change(true).threadReset, [name]);
    f.post(name, "next route");
    await f.success(name, turn);
    assert.ok(worker.threadId && !ids.has(worker.threadId));
    ids.add(worker.threadId);
  }
  const calls = f.calls("codex");
  assert.equal(new Set(calls.map((c) => c.pid)).size, 3);
  const xai = calls.find((c) => c.env.XAI_API_KEY);
  assertIsolated(xai);
  for (const key of ["HF_TOKEN", "GEMINI_API_KEY"]) {
    const other = calls.find((c) => c.env[key]);
    assert.ok(other && !other.env.XAI_API_KEY && !other.env.GROK_API_KEY);
  }
  assert.deepEqual(f.rpc("thread/start").map((p) => p.modelProvider), ["hf", "xai", "gemini", "xai"]);
});

test("Grok resolves the CLI override, Windows npm shim and native executable without steering", async (t) => {
  const f = fixture(t, { direct: true });
  assert.equal(normalizeHarness(" GroK "), "grok");
  assert.equal(HARNESS_META.grok.envBin, "CODEX_SWARM_GROK_BIN");
  assert.equal(HARNESS_META.grok.supportsSteer, false);
  assert.equal(f.driver.supportsSteer, false);
  assert.equal(await f.driver.steer("test:grok", "queued"), false);
  const detected = detectHarnesses().grok;
  assert.equal(detected.bin, f.bins.grokBin);
  assert.equal(detected.source, "env");
  assert.ok(detected.available);
  const plan = resolveBinaryPlan("grok", { envVar: "CODEX_SWARM_GROK_BIN" });
  if (process.platform === "win32") {
    assert.equal(describeLaunch(plan), "node");
    const exe = path.join(f.bin, "grok.exe");
    fs.writeFileSync(exe, "resolution only");
    assert.equal(resolveBinaryPlan("grok", { explicit: path.join(f.bin, "grok") }).path, exe);
  } else {
    assert.equal(describeLaunch(plan), "direct");
    assert.ok(fs.statSync(f.bins.grokBin).mode & 0o111);
  }
  process.env.CODEX_SWARM_GROK_BIN = path.join(f.bin, "missing-grok.exe");
  assert.equal(detectHarnesses().grok.available, false);
  assert.equal(detectHarnesses(f.bins).grok.source, "explicit");
});

for (const camel of [false, true]) {
  test(`Grok streaming JSON keeps session, tool IDs, text and terminal usage through EOF (${camel ? "camel" : "snake"} case)`, async (t) => {
    const f = fixture(t, { direct: true });
    const events = [];
    let accepted = 0;
    const answer = "streamed 世界 and a rocket 🚀";
    const commands = ["one", "two", "three", "four", "five"];
    const tools = ["CMD", "run_terminal_cmd", "run_terminal_command", "CMD", "CMD"];
    const result = await f.run({
      prompt: commands.map((s, i) => "[[" + tools[i] + ":" + s + "]]").join(" ") + ` [[REPLY:${answer}]] [[EOF]]${camel ? " [[CAMEL]]" : ""}`,
      onEvent: (event) => events.push(event), onAccepted: () => accepted++,
    });
    assert.equal(result.status, "completed", result.error?.message);
    assert.equal(accepted, 1);
    const [call] = f.calls();
    assert.equal(call.format, "streaming-json");
    assert.equal(result.threadId, call.session);
    assert.equal(events.find((e) => e.type === "threadStarted")?.threadId, call.session);
    assert.equal(result.finalAnswer, answer);
    assert.equal(events.filter((e) => e.type === "delta").map((e) => e.delta).join(""), answer);
    const actual = events.filter((e) => e.item?.type === "commandExecution");
    const starts = commands.map((cmd, i) => ["started", "shell-" + i, cmd]);
    const finishes = starts.map(([, id, cmd]) => ["completed", id, cmd]).reverse();
    assert.deepEqual(actual.map((e) => [e.phase, e.item.id, e.item.command]), [...starts, ...finishes]);
    for (const { item } of actual) {
      assert.equal(item.itemId, item.id);
      assert.equal(item.toolCallId, item.id);
    }
    const usage = events.filter((event) => event.type === "usage");
    assert.equal(usage.length, 1);
    assert.equal(usage[0].terminal, true);
    assert.deepEqual(usage[0].usage, result.usage);
    assert.equal(result.usage.inputTokens, 850);
    assert.equal(result.usage.outputTokens, 250);
    assert.equal(result.usage.cachedInputTokens, 310);
    assert.equal(result.usage.cacheCreationTokens, camel ? 40 : 0);
    assert.equal(result.usage.totalTokens, 1100);
  });
}

test("Grok counts both cache buckets in input and keeps 7,210 uncached tokens in telemetry", async (t) => {
  const f = fixture(t);
  f.add("cached", { harness: "grok", brief: "[[CACHE]] [[EOF]]" });
  const { usage } = await f.success("cached");
  assert.equal(usage.inputTokens, 48_210);
  assert.equal(usage.cachedInputTokens, 41_000);
  assert.equal(usage.cacheCreationTokens, 7_000);
  assert.equal(usage.totalTokens, 48_460);
  const { totals } = summarizeTelemetry(f.dataDir);
  assert.equal(totals.inputTokens, 48_210);
  assert.equal(totals.cachedInputTokens, 41_000);
  assert.equal(totals.cacheCreationTokens, 7_000);
  assert.equal(totals.uncachedInputTokens, 7_210);
});

test("Grok preserves terminal error.usage over an earlier update without accepting a failed session", async (t) => {
  const f = fixture(t, { direct: true });
  const events = [];
  const result = await f.run({ prompt: "[[ERROR:auth]] [[CACHE]] [[EOF]]", onEvent: (e) => events.push(e) });
  assert.equal(result.status, "failed");
  assert.equal(result.accepted, false);
  assert.equal(result.threadId, null);
  assert.match(result.error.message, /Unauthorized/);
  assert.deepEqual(result.usage, {
    inputTokens: 48_210, cachedInputTokens: 41_000, cacheCreationTokens: 7_000,
    outputTokens: 250, reasoningOutputTokens: 0, totalTokens: 48_460,
  });
  assert.deepEqual(events.filter((e) => e.type === "usage"), [{ type: "usage", terminal: true, usage: result.usage }]);
});

test("Grok Build keeps a single tool lifecycle and takes the final usage total over earlier updates", async (t) => {
  const f = fixture(t, { direct: true });
  const events = [];
  const result = await f.run({ prompt: "[[BUILD_STREAM]] [[EOF]]", onEvent: (e) => events.push(e) });
  assert.equal(result.status, "completed", result.error?.message);
  assert.equal(result.finalAnswer, "Build complete");
  const calls = events.filter((e) => e.item?.type === "commandExecution");
  assert.deepEqual(calls.map((e) => [e.phase, e.item.id, e.item.command]), [
    ["started", "build-1", "build"], ["completed", "build-1", "build"],
  ]);
  assert.equal(calls[1].item.aggregatedOutput, "ok");
  const usage = events.filter((e) => e.type === "usage");
  assert.deepEqual(usage.map((e) => e.terminal), [true]);
  assert.deepEqual(usage[0].usage, result.usage);
  assert.equal(result.usage.inputTokens, 80);
  assert.equal(result.usage.outputTokens, 10);
  assert.equal(result.usage.totalTokens, 90);
});

test("Grok adds per-step usage once and waits through tool continuation before completing the turn", async (t) => {
  const f = fixture(t, { direct: true });
  const events = [];
  let accepted = 0;
  const result = await f.run({
    prompt: "[[TWO_STEPS]] [[REPLY:second step]] [[EOF]]",
    onEvent: (e) => events.push(e), onAccepted: () => accepted++,
  });
  assert.equal(result.status, "completed", result.error?.message);
  assert.equal(result.finalAnswer, "second step");
  assert.equal(accepted, 1);
  const usage = events.filter((e) => e.type === "usage");
  assert.deepEqual(usage.map((e) => e.terminal), [true]);
  assert.deepEqual(usage[0].usage, result.usage);
  assert.equal(result.usage.inputTokens, 900);
  assert.equal(result.usage.outputTokens, 255);
  assert.equal(result.usage.totalTokens, 1155);
});

test("Grok masks keys and bridge tokens split into one-character events before emitting live text", async (t) => {
  const f = fixture(t, { direct: true, env: { XAI_API_KEY: undefined } });
  const token = "qa-bridge-" + randomUUID();
  const events = [];
  const result = await f.run({ prompt: "[[SPLIT]] [[EOF]]", bridgeToken: token, onEvent: (e) => events.push(e) });
  assert.equal(result.status, "completed", result.error?.message);
  const answer = "before [REDACTED] / [REDACTED] after";
  assert.equal(result.finalAnswer, answer);
  assert.equal(events.filter((e) => e.type === "delta").map((e) => e.delta).join(""), answer);
  f.noKeys([events, result], "Grok live output");
  assert.ok(!JSON.stringify([events, result]).includes(token));
  assertIsolated(f.calls()[0], "fallback");
});

test("Grok delivers a long UTF-8 assignment via --prompt-file with empty stdin and removes it on exit", async (t) => {
  const f = fixture(t, { direct: true });
  const prompt = "多".repeat(40_000) + " [[GATE]] GROK_ASSIGNMENT_TAIL";
  const model = "org/Grok-Custom:preview";
  const extraEnv = { ...f.secrets };
  const env = scopedChildEnv("grok", extraEnv);
  for (const key of FOREIGN) assert.equal(env[key], undefined);
  let result;
  const turn = f.run({ prompt, model, extraEnv }).then((r) => (result = r));
  try {
    await until(() => f.calls().length || result, "Grok prompt file");
    assert.ok(!result, result?.error?.message);
    const [call] = f.calls();
    assert.equal(read(call.promptFile), "QA_INSTRUCTIONS\n\n" + prompt);
    assert.equal(call.stdinBytes, 0);
    assert.deepEqual(values(call.argv, "--model"), [model]);
    assert.deepEqual(values(call.argv, "--permission-mode"), ["plan"]);
    assert.deepEqual(values(call.argv, "--allow"), [BOARD_ALLOW]);
    if (process.platform !== "win32") {
      for (const file of [call.grokHome, call.promptFile]) assert.equal(fs.statSync(file).mode & 0o077, 0);
    }
  } finally {
    fs.writeFileSync(f.release, "go");
    await turn;
  }
  assert.equal(result.status, "completed", result.error?.message);
  const [call] = f.calls();
  assertTurnCleaned(call);
  assert.equal(call.model, model);
  assert.equal(call.instructions, true);
  assert.ok(call.tail && call.bytes >= Buffer.byteLength(prompt));
  assert.ok(bytes(call.argv) < 2048);
  assert.ok(!call.argv.some((arg) => /GROK_ASSIGNMENT_TAIL|QA_INSTRUCTIONS/.test(arg)));
  assertIsolated(call);
  assert.deepEqual(fs.readdirSync(f.cwd), ["GROK.md"]);
});

if (process.platform === "win32") {
  test("Grok honors lowercase Windows config paths and mixed-case credential and access overrides", async (t) => {
    const f = fixture(t, { direct: true });
    const key = "GROK_CONFIG_PATH";
    const missing = path.join(f.dir, "missing.toml");
    delete process.env[key];
    process.env.grok_config_path = missing;
    assert.ok(Object.hasOwn({ ...process.env }, "grok_config_path"));
    const rejected = await f.run();
    assert.equal(rejected.status, "failed");
    assert.match(rejected.error.message, /GROK_CONFIG_PATH.*ENOENT/i);
    assert.deepEqual(f.calls(), []);
    const extraEnv = {
      GroK_Config_Path: f.base, xai_api_key: null, GrOk_ApI_KeY: f.secrets.GROK_API_KEY,
      Gemini_Api_Key: f.secrets.GEMINI_API_KEY, hf_token: f.secrets.HF_TOKEN,
      codex_swarm_allow_internet: "1", codex_swarm_extra_dirs: '["unexpected"]',
    };
    const env = scopedChildEnv("grok", extraEnv);
    assert.equal(env.GROK_CONFIG_PATH, f.base);
    assert.ok(env.XAI_API_KEY === f.secrets.GROK_API_KEY);
    assert.deepEqual(Object.keys(env).filter((k) => KEYS.includes(k.toUpperCase())), ["XAI_API_KEY"]);
    const result = await f.run({ extraEnv, allowInternet: false, extraDirs: f.dirs });
    assert.equal(result.status, "completed", result.error?.message);
    const [call] = f.calls();
    assertIsolated(call, "fallback");
    assert.equal(call.internet, "0");
    assert.deepEqual(JSON.parse(call.extraDirs), f.dirs);
    assert.equal(process.env[key], missing);
  });
}

test("Grok errors distinguish exhausted quota, retryable throttling, authentication and policy denial", async (t) => {
  const f = fixture(t, { direct: true });
  for (const [scenario, kind, retryable] of [
    ["quota", "hard_quota", false], ["rate", "rate_limit", true], ["auth", "permanent", false], ["policy", "policy_blocked", false],
  ]) {
    const result = await f.run({ prompt: `[[ERROR:${scenario}]] [[EOF]]` });
    assert.equal(result.status, "failed", scenario);
    assert.equal(result.finalAnswer, "");
    const diagnosis = classifyTurnError(result.error);
    assert.equal(diagnosis.kind, kind, scenario);
    assert.equal(diagnosis.retryable, retryable, scenario);
    if (scenario === "quota") {
      assert.equal(result.usage.inputTokens, 850, "top-level error usage");
      assert.equal(result.usage.totalTokens, 1100);
    }
    assertTurnCleaned(f.calls().at(-1));
  }
});

test("a failed Grok step_start cannot confirm a new session or replace an accepted session", async (t) => {
  const f = fixture(t, { direct: true });
  for (const previous of [null, "valid-session"]) {
    let accepted = false;
    const events = [];
    const result = await f.run({
      threadId: previous, extraEnv: { MOCK_GROK_REJECT_START: "1" },
      onAccepted: () => { accepted = true; }, onEvent: (e) => events.push(e),
    });
    const call = f.calls().at(-1);
    assert.equal(call.resume, previous);
    assert.notEqual(call.session, previous);
    assert.equal(result.status, "failed");
    assert.equal(accepted, false);
    assert.equal(result.threadId, previous);
    assert.ok(!events.some((e) => e.type === "threadStarted"));
    assertTurnCleaned(call);
  }
});

test("runtime replays Grok instructions only for unconfirmed starts and keeps the last accepted ID", async (t) => {
  const f = fixture(t, { env: { MOCK_GROK_REJECT_START: "1" } });
  const name = "recover";
  f.add(name, { harness: "grok", model: "grok-4", brief: "GROK_ASSIGNMENT_TAIL" });
  const member = await f.idle(name);
  assert.ok(member.lastError && !member.threadId && !member.deliveredSeq);
  assert.ok(!f.rt.threadIndex.has(f.calls()[0].session));
  delete process.env.MOCK_GROK_REJECT_START;
  const wake = f.post(name, "retry initial assignment");
  await f.success(name, 2);
  const accepted = f.calls()[1];
  assert.equal(accepted.resume, null);
  assert.ok(accepted.tail && accepted.instructions);
  assert.equal(member.threadId, accepted.session);
  assert.equal(member.deliveredSeq, wake.post.seq);
  process.env.MOCK_GROK_REJECT_START = "1";
  f.post(name, "GROK_ASSIGNMENT_TAIL");
  await f.idle(name, 3);
  assert.ok(member.lastError);
  assert.equal(member.threadId, accepted.session);
  assert.equal(member.deliveredSeq, wake.post.seq);
  assert.ok(!f.rt.threadIndex.has(f.calls()[2].session));
  delete process.env.MOCK_GROK_REJECT_START;
  f.post(name, "retry follow-up");
  await f.success(name, 4);
  const follow = f.calls()[3];
  assert.equal(follow.resume, accepted.session);
  assert.equal(follow.instructions, false);
  assert.equal(follow.tail, true);
});

test("Grok posts once through the real TOML bridge, resumes unchanged turns and resets after a model change", async (t) => {
  const f = fixture(t, { meta: { defaultHarness: "grok", maxTurnTokens: 1000 } });
  const name = "native";
  f.add(name, { model: "grok-4-fast", fileAccess: "read-only", brief: "[[POST:@coordinator Grok bridge arrived]] [[REPLY:no duplicate]]" });
  const member = await f.success(name);
  const [first] = f.calls();
  assert.ok(first.bridge && first.instructions && !first.resume);
  assert.equal(first.transport, bridgeTransport("read-only"));
  assert.equal(member.threadId, first.session);
  assert.equal(member.modelProvider, null);
  assert.deepEqual(f.session.posts.filter((p) => p.agent === name).map((p) => p.text), ["@coordinator Grok bridge arrived"]);
  assert.equal(fs.existsSync(first.configPath), false);
  assert.throws(() => f.add("fork", { fork: name }), /fork/i);
  f.post(name, "next turn [[REPLY:continued]]");
  await f.success(name, 2);
  const second = f.calls()[1];
  assert.equal(second.resume, first.session);
  assert.deepEqual(values(second.argv, "--resume"), [first.session]);
  assert.deepEqual(values(second.argv, "--model"), ["grok-4-fast"]);
  assert.equal(second.instructions, false);
  assert.notEqual(second.configPath, first.configPath);
  assert.ok(f.session.posts.some((p) => p.agent === name && p.text.endsWith("continued")));
  f.rt.switchModel(f.swarmId, "coordinator", { name, model: "grok-code-fast-1" });
  f.post(name, "new model");
  await f.success(name, 3);
  const third = f.calls()[2];
  assert.equal(third.model, "grok-code-fast-1");
  assert.equal(third.resume, null);
  assert.equal(third.instructions, true);
  assert.notEqual(third.session, first.session);
  assert.equal(member.threadId, third.session);
  assert.equal(f.rt.threadIndex.has(first.session), false);
  assert.equal(f.calls("codex").length, 0);
});

test("Grok pure turns ignore prior sessions and use no swarm bridge or persistent resume", async (t) => {
  const f = fixture(t, { direct: true });
  for (const options of [{ pure: true }, { modelReset: true }]) {
    const result = await f.run({ ...options, threadId: "prior-session", prompt: "[[REPLY:fresh]]" });
    assert.equal(result.status, "completed", result.error?.message);
    const call = f.calls().at(-1);
    assert.equal(call.resume, null);
    assert.notEqual(call.session, "prior-session");
    assert.equal(call.instructions, true);
    assert.equal(call.bridge, !options.pure);
    assert.deepEqual(values(call.argv, "--allow"), options.pure ? [] : [BOARD_ALLOW]);
    assert.equal(result.finalAnswer, "fresh");
  }
});

test("pure Grok runs one isolated assignment and never indexes the CLI session for later wakes", async (t) => {
  const f = fixture(t, { meta: { maxTurnTokens: 1000, defaultAllowInternet: false, defaultFileAccess: "workspace-write" } });
  f.add("once", { harness: "grok", pure: true, model: "grok-3-mini", brief: "[[REPLY:pure Grok]] [[EOF]]" });
  const worker = await f.success("once");
  assert.equal(worker.pure, true);
  const [call] = f.calls();
  assert.equal(call.bridge, false);
  assert.equal(call.configPath, null);
  assert.equal(call.grokHome, null);
  assert.deepEqual(values(call.argv, "--allow"), []);
  assert.ok(call.argv.includes("--disable-web-search"));
  assert.equal(call.instructions, true);
  assert.equal(call.resume, null);
  assert.equal(call.sandbox, "strict");
  assert.equal(call.internet, "0");
  assert.equal(f.rt.threadIndex.has(call.session), false);
  assert.deepEqual(f.session.posts.filter((p) => p.agent === "once").map((p) => p.text), ["@coordinator pure Grok"]);
  assert.deepEqual(f.post("once", "again").skippedPure, ["once"]);
  assert.equal(f.calls().length, 1);
});

for (const source of ["home", "configured", "custom home", "absent"]) {
  test(`Grok registers the board in a child-only GROK_HOME without changing user settings (${source})`, async (t) => {
    const f = fixture(t, { direct: true, homeConfig: source === "absent" ? null : HOME_CONFIG });
    const explicit = path.join(f.dir, "managed settings.toml");
    const policy = 'style = "managed"\n[mcp_servers.other]\ncommand = "managed-server"\n';
    const home = source === "custom home" ? path.join(f.dir, "custom home") : path.dirname(f.base);
    if (source === "custom home") {
      fs.mkdirSync(home);
      fs.writeFileSync(path.join(home, "config.toml"), policy);
      process.env.GROK_HOME = home;
    }
    if (source === "configured") {
      fs.writeFileSync(explicit, policy);
      process.env.GROK_CONFIG_PATH = path.relative(f.cwd, explicit);
    }
    const parentHome = process.env.GROK_HOME, override = process.env.GROK_CONFIG_PATH;
    const session = path.join(home, "sessions", "retained.json");
    fs.writeFileSync(path.join(home, "auth.json"), "{}");
    fs.writeFileSync(path.join(home, "requirements.toml"), 'theme = "dark"\n');
    let result;
    const turn = f.run({ prompt: "[[GATE]]" }).then((r) => (result = r));
    let call;
    try {
      await until(() => f.calls().length || result, "Grok child home");
      assert.ok(!result, result?.error?.message);
      [call] = f.calls();
      assert.ok(call.bridge && !call.keyInConfig);
      assert.equal(call.transport, bridgeTransport("read-only"));
      assert.equal(call.grokHome, path.dirname(call.promptFile));
      assert.equal(call.configPath, path.join(call.grokHome, "config.toml"));
      assert.equal(call.configOverride, override ?? null);
      assert.equal(process.env.GROK_HOME, parentHome);
      assert.equal(process.env.GROK_CONFIG_PATH, override);
      assert.equal(fs.existsSync(path.join(call.grokHome, "auth.json")), false);
      assert.equal(read(path.join(call.grokHome, "requirements.toml")), 'theme = "dark"\n');
      fs.writeFileSync(path.join(call.grokHome, "sessions", "retained.json"), "{}");
      assert.equal(read(session), "{}");
      const contents = read(call.configPath);
      assert.equal((contents.match(/^\s*\[mcp_servers\."codex-swarm-board"\]\s*$/gm) || []).length, 1);
      if (call.transport === "http") {
        assert.ok(/^url = "http:\/\/127\.0\.0\.1:\d+\/mcp"$/m.test(contents));
        assert.ok(!contents.includes("SWARM_BRIDGE_SOCK"));
      } else {
        assert.ok(contents.includes("bridge-mcp.mjs"));
        assert.ok(contents.includes("SWARM_BRIDGE_TOKEN") && contents.includes("SWARM_BRIDGE_SOCK"));
      }
      assert.ok(boardToken(call.configPath));
      // GROK_CONFIG_PATH is an untrusted overlay. Its commands must never
      // be copied into the trusted home, even when the overlay is valid.
      assert.equal(contents.includes(HOME_CONFIG), source === "home" || source === "configured");
      assert.equal(contents.includes("managed-server"), source === "custom home");
      if (source === "configured") assert.ok(!contents.includes('style = "managed"'));
      f.noKeys(contents, "temporary TOML");
      if (process.platform !== "win32") assert.equal(fs.statSync(call.configPath).mode & 0o077, 0);
    } finally {
      fs.writeFileSync(f.release, "go");
      await turn;
    }
    assert.equal(result.status, "completed", result.error?.message);
    assertTurnCleaned(call);
    assert.equal(read(session), "{}");
    assert.equal(process.env.GROK_HOME, parentHome);
    if (source === "custom home") assert.equal(read(path.join(home, "config.toml")), policy);
    if (source === "configured") assert.equal(read(explicit), policy);
  });
}

test("Grok refuses a missing or unreadable configured TOML without launching or falling back to home", async (t) => {
  const f = fixture(t, { direct: true });
  for (const configured of [path.join(f.dir, "absent.toml"), f.cwd]) {
    process.env.GROK_CONFIG_PATH = configured;
    const result = await f.run();
    assert.equal(result.status, "failed");
    assert.match(result.error.message, /config|TOML/i);
    assert.equal(f.calls().length, 0);
    assert.deepEqual(fs.readdirSync(f.temp), []);
  }
});

test("Grok replaces only the old board table and its children, preserving multiline text and adjacent servers", async (t) => {
  const example = 'example = """\n[mcp_servers."codex-swarm-board"]\nexample only\n"""\n';
  const other = '[mcp_servers."codex-swarm-board-other"]\nargs = [\n  "keep # this",\n  "]",\n]\n';
  const original = example
    + "[ 'mcp_servers' . 'codex-swarm-board' ] # stale board\ncommand = 'old-launcher'\n"
    + '[mcp_servers."codex-swarm-board".env]\nSWARM_BRIDGE_TOKEN = "old-token"\n'
    + other;
  const f = fixture(t, { direct: true, homeConfig: original });
  let result;
  const turn = f.run({ prompt: "[[GATE]]" }).then((r) => (result = r));
  try {
    await until(() => f.calls().length || result, "Grok replacement bridge");
    assert.ok(!result, result?.error?.message);
    const [call] = f.calls();
    assert.equal(call.bridge, true);
    const overlay = read(call.configPath);
    assert.ok(overlay.includes(example) && overlay.includes(other));
    assert.doesNotMatch(overlay, /old-launcher|old-token/);
    assert.equal((overlay.match(/SWARM_BRIDGE_TOKEN|Authorization = "Bearer /g) || []).length, 1);
    assert.equal(read(f.base), original);
  } finally {
    fs.writeFileSync(f.release, "go");
    await turn;
  }
  assert.equal(result.status, "completed", result.error?.message);
  assert.equal(fs.existsSync(f.calls()[0].configPath), false);
});

test("Grok rejects malformed, conflicting or credential-bearing config before creating an overlay", async (t) => {
  const f = fixture(t, { direct: true });
  const explicit = path.join(f.dir, "managed.toml");
  process.env.GROK_CONFIG_PATH = explicit;
  const marker = "xai-" + "b".repeat(32);
  for (const content of [
    '[mcp_servers.broken\ncommand = "oops"\n', 'args = ["unterminated"\n', 'mcp_servers = { other = {} }\n',
    Buffer.from([0xc3, 0x28]), 'key = "' + marker + '"\n',
  ]) {
    fs.writeFileSync(explicit, content);
    const result = await f.run();
    assert.equal(result.status, "failed");
    assert.match(result.error.message, /config|TOML|credential/i);
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.deepEqual(fs.readFileSync(explicit), Buffer.from(content));
    assert.equal(f.calls().length, 0);
    assert.deepEqual(fs.readdirSync(f.temp), []);
  }
  fs.writeFileSync(explicit, HOME_CONFIG);
  process.env.GROK_CONFIG = 'color = "red"';
  const conflict = await f.run();
  assert.equal(conflict.status, "failed");
  assert.match(conflict.error.message, /GROK_CONFIG/);
  assert.equal(f.calls().length, 0);
  assert.deepEqual(fs.readdirSync(f.temp), []);
});

test("parallel Grok turns track run_terminal_cmd and run_terminal_command and queue without steering", async (t) => {
  const f = fixture(t, { meta: { defaultHarness: "grok" } });
  const steer = t.mock.method(f.rt.drivers.grok, "steer");
  const names = ["first", "second"];
  const commands = (name) => f.rt.workers.get(f.swarmId + ":" + name)?.active?.activeCommands;
  for (const name of names) f.add(name, { brief: "[[run_terminal_cmd:one]] [[run_terminal_command:two]] [[GATE]]" });
  try {
    await until(() => f.calls().length === 2 && names.every((name) => commands(name)?.size === 2), "both terminal tools on each Grok worker");
    for (const name of names) {
      assert.deepEqual([...commands(name)].map(([id, cmd]) => [id, cmd.command]), [["shell-0", "one"], ["shell-1", "two"]]);
    }
    const [one, two] = f.calls();
    assert.notEqual(one.configPath, two.configPath);
    const a = boardToken(one.configPath), b = boardToken(two.configPath);
    assert.ok(a && b && a !== b);
    const sent = f.post("first", "GROK_QUEUED_UPDATE");
    assert.deepEqual(sent.steered, []);
    assert.equal(steer.mock.callCount(), 0);
    assert.equal(f.rt.workers.get(f.swarmId + ":first").wakeups.size, 1);
  } finally {
    fs.writeFileSync(f.release, "go");
  }
  await Promise.all([f.success("first", 2), f.success("second")]);
  assert.equal(f.calls().length, 3);
  assert.ok(f.calls()[2].queued && f.calls()[2].resume);
  assert.equal(steer.mock.callCount(), 0);
});

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

if (process.platform === "win32") {
  for (const end of ["interrupt", "close", "normal exit", "PowerShell fallback"]) {
    test(`Windows Grok Job reaps a detached grandchild after the helper exits on ${end}`, async (t) => {
      const f = fixture(t, { direct: true });
      if (end === "PowerShell fallback" && process.getBuiltinModule) {
        const get = process.getBuiltinModule.bind(process);
        t.mock.method(process, "getBuiltinModule", (name) => name === "node:ffi" ? undefined : get(name));
      }
      let result, accepted = false, leaf;
      const turn = f.run({
        prompt: "[[TREE]] [[CMD:wait]] [[GATE]]", onAccepted: () => { accepted = true; },
      }).then((r) => (result = r));
      try {
        await until(() => result || (accepted && f.calls()[0]?.descendants), "detached Grok grandchild", 45_000);
        assert.ok(!result, result?.error?.message || "Grok returned too soon");
        const [call] = f.calls();
        const { middle, parent } = call.descendants;
        leaf = call.descendants.leaf;
        assert.equal(parent, middle);
        assert.ok(alive(call.pid) && !alive(middle) && alive(leaf), "fixture requires an exited helper and live leaf");
        assert.ok(fs.existsSync(call.configPath));
        const interrupted = end === "interrupt" || end === "close";
        if (end === "interrupt") assert.equal(await f.driver.interrupt("test:grok"), true);
        else if (end === "close") await f.driver.close();
        else fs.writeFileSync(f.release, "finish root");
        if (interrupted) assert.equal(alive(leaf), false, "stop returned while a Job member was live");
        await turn;
        assert.equal(result.status, interrupted ? "interrupted" : "completed", result.error?.message);
        assert.equal(alive(call.pid), false);
        assert.equal(alive(leaf), false, "turn returned while a detached descendant was live");
        assertTurnCleaned(call);
        assert.equal(f.driver.activeProcs.has("test:grok"), false);
      } finally {
        fs.writeFileSync(f.leaf + ".release", "stop leaf");
        fs.writeFileSync(f.release, "finish root");
        await turn;
        if (leaf) await until(() => !alive(leaf), "independent Grok leaf shutdown", 10_000);
      }
    });
  }
} else {
  for (const end of ["interrupt", "close", "cleanup retry"]) {
    test("POSIX Grok " + end + " verifies the entire process group is gone before returning", async (t) => {
      const f = fixture(t, { direct: true });
      let result, accepted = false, leaf;
      const turn = f.run({
        prompt: "[[TREE]] [[run_terminal_cmd:wait]] [[GATE]]", onAccepted: () => { accepted = true; },
      }).then((r) => (result = r));
      try {
        await until(() => result || (accepted && f.calls()[0]?.descendants), "Grok process group");
        assert.ok(!result, result?.error?.message);
        const [call] = f.calls();
        leaf = call.descendants.leaf;
        assert.equal(call.descendants.parent, call.pid);
        assert.ok(alive(call.pid) && alive(-call.pid) && alive(leaf));
        assert.ok(fs.existsSync(call.promptFile));
        if (end === "cleanup retry") {
          const kill = process.kill.bind(process);
          const denied = t.mock.method(process, "kill", (pid, signal) => {
            if (pid === -call.pid && signal !== 0) throw Object.assign(new Error("signal denied"), { code: "EPERM" });
            return kill(pid, signal);
          });
          try {
            await assert.rejects(f.driver.interrupt("test:grok"), { code: "WORKER_TEARDOWN_FAILED" });
          } finally {
            denied.mock.restore();
          }
          await turn;
          assert.equal(result.error.code, "WORKER_TEARDOWN_FAILED");
          assert.ok(f.driver.activeProcs.has("test:grok") && alive(-call.pid) && alive(leaf));
          await f.driver.cleanupWorker("test:grok");
        } else if (end === "interrupt") assert.equal(await f.driver.interrupt("test:grok"), true);
        else await f.driver.close();
        assert.equal(alive(leaf), false, "stop returned with a live terminal tool");
        assert.equal(alive(call.pid), false);
        assert.equal(alive(-call.pid), false, "worker process group survived stop");
        await turn;
        assert.equal(result.status, end === "cleanup retry" ? "failed" : "interrupted", result.error?.message);
        assert.equal(f.driver.activeProcs.has("test:grok"), false);
        assertTurnCleaned(call);
      } finally {
        fs.writeFileSync(f.leaf + ".release", "stop leaf");
        fs.writeFileSync(f.release, "finish root");
        await turn;
        if (leaf) await until(() => !alive(leaf), "Grok terminal shutdown");
      }
    });
  }
}

function checkAccess(member, allowInternet, fileAccess, extraDirs) {
  assert.equal(member.allowInternet, allowInternet);
  assert.equal(member.fileAccess, fileAccess);
  assert.equal(member.sandbox, fileAccess === "full" ? "danger-full-access" : fileAccess);
  assert.deepEqual(member.extraDirs, extraDirs);
}

function checkDefaults(meta, internet, files, dirs) {
  assert.equal(meta.defaultAllowInternet, internet);
  assert.equal(meta.defaultFileAccess, files);
  assert.deepEqual(meta.defaultExtraDirs, dirs);
}

test("MCP title and add persist access defaults and worker overrides through disk load and sync", async (t) => {
  const f = fixture(t);
  const { swarmId, rt, session, dirs } = f;
  const relative = dirs.map((dir) => path.relative(f.cwd, dir));
  await executeTool(rt, "codex_swarm", {
    action: "title", swarmId, title: "Access policy", defaultAllowInternet: false,
    defaultFileAccess: "workspace-write", defaultExtraDirs: [...relative, dirs[0]],
  });
  checkDefaults(session.meta, false, "workspace-write", dirs);
  rt.setTitle({ swarmId, title: "Renamed" });
  checkDefaults(json(path.join(session.dir, "meta.json")), false, "workspace-write", dirs);
  checkDefaults(rt.board.listSwarms().find((s) => s.swarmId === swarmId), false, "workspace-write", dirs);
  f.add("inherits");
  checkAccess(await f.success("inherits"), false, "workspace-write", dirs);
  await executeTool(rt, "codex_worker_add", {
    swarmId, name: "override", brief: "report", allowInternet: true, allowFileAccess: false, writableRoots: [relative[1]],
  });
  checkAccess(await f.success("override"), true, "read-only", [dirs[1]]);
  const disk = json(path.join(session.dir, "members.json"));
  checkAccess(disk.inherits, false, "workspace-write", dirs);
  checkAccess(disk.override, true, "read-only", [dirs[1]]);
  const reader = new BoardStore(f.dataDir, { normalizeOnLoad: false });
  try {
    const copy = reader.resolveSwarm(swarmId);
    checkDefaults(copy.meta, false, "workspace-write", dirs);
    checkAccess(copy.members.inherits, false, "workspace-write", dirs);
    checkAccess(copy.members.override, true, "read-only", [dirs[1]]);
    rt.setTitle({ swarmId, title: "Renamed", defaultAllowInternet: true, defaultFileAccess: "read-only", defaultExtraDirs: [] });
    f.add("later");
    await f.success("later");
    reader.syncSwarmFromDisk(swarmId);
    checkDefaults(copy.meta, true, "read-only", []);
    checkAccess(copy.members.later, true, "read-only", []);
    checkAccess(copy.members.inherits, false, "workspace-write", dirs);
  } finally { reader.close(); }
});

test("legacy saved sandboxes hydrate without enabling internet or adopting later defaults", async (t) => {
  const f = fixture(t);
  const { session, rt, swarmId } = f;
  const legacy = ["read-only", "workspace-write", "danger-full-access"];
  for (const [i, sandbox] of legacy.entries()) {
    rt.board.addMemberRecord(swarmId, { name: "old-" + i, sandbox });
  }
  await rt.close();
  const metaFile = path.join(session.dir, "meta.json"), memberFile = path.join(session.dir, "members.json");
  const meta = json(metaFile), members = json(memberFile);
  for (const key of ["defaultAllowInternet", "defaultFileAccess", "defaultExtraDirs"]) delete meta[key];
  for (const member of Object.values(members)) {
    for (const key of ["allowInternet", "fileAccess", "extraDirs"]) delete member[key];
  }
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  fs.writeFileSync(memberFile, JSON.stringify(members));
  const reader = new BoardStore(f.dataDir, { normalizeOnLoad: false });
  try {
    const old = reader.resolveSwarm(swarmId);
    checkDefaults(old.meta, null, null, []);
    const check = () => {
      for (const [i, sandbox] of legacy.entries()) {
        checkAccess(old.members["old-" + i], null, i === 2 ? "full" : sandbox, []);
      }
    };
    check();
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta, defaultAllowInternet: true, defaultFileAccess: "full", defaultExtraDirs: f.dirs }));
    reader.syncSwarmFromDisk(swarmId);
    checkDefaults(old.meta, true, "full", f.dirs);
    check();
  } finally { reader.close(); }
});

test("fileAccess overrides the Boolean shorthand, then legacy sandbox, then the swarm default", async (t) => {
  const f = fixture(t, { meta: { defaultAllowInternet: true, defaultFileAccess: "full" } });
  const cases = [
    [{}, "full"],
    [{ sandbox: "read-only" }, "read-only"],
    [{ sandbox: "workspace-write" }, "workspace-write"],
    [{ allowFileAccess: true, sandbox: "read-only" }, "workspace-write"],
    [{ allowFileAccess: false, sandbox: "danger-full-access" }, "read-only"],
    [{ fileAccess: "full", allowFileAccess: false, sandbox: "read-only" }, "full"],
    [{ fileAccess: "read-only", allowFileAccess: true, sandbox: "danger-full-access" }, "read-only"],
  ];
  for (const [i, [options, fileAccess]] of cases.entries()) {
    const name = "policy-" + i;
    f.add(name, { ...options, allowInternet: false, extraDirs: [], writableRoots: f.dirs });
    checkAccess(await f.success(name), false, fileAccess, []);
  }
});

test("bad access values fail before a worker, post or changed default is persisted", async (t) => {
  const f = fixture(t);
  const before = read(path.join(f.session.dir, "meta.json"));
  const head = f.session.head;
  for (const options of [
    { allowInternet: "true" }, { allowFileAccess: "false" }, { fileAccess: "root" },
    { extraDirs: "one" }, { extraDirs: [""] }, { writableRoots: [12] }, { extraDirs: ["bad\0path"] },
  ]) {
    assert.throws(() => f.add("bad", options), /allowInternet|allowFileAccess|fileAccess|extraDirs|writableRoots/);
  }
  for (const defaults of [{ defaultAllowInternet: 1 }, { defaultFileAccess: "everything" }, { defaultExtraDirs: [null] }]) {
    await assert.rejects(executeTool(f.rt, "codex_swarm", { action: "title", swarmId: f.swarmId, title: "bad", ...defaults }));
  }
  assert.equal(f.session.members.bad, undefined);
  assert.equal(f.session.head, head);
  assert.equal(read(path.join(f.session.dir, "meta.json")), before);
  assert.equal(f.calls("codex").length, 0);
});

test("helper access stays within the parent even under more permissive swarm defaults", async (t) => {
  const f = fixture(t);
  f.add("parent", { allowInternet: false, fileAccess: "read-only", extraDirs: [f.dirs[0]] });
  await f.success("parent");
  f.rt.setTitle({ swarmId: f.swarmId, title: "New defaults", defaultAllowInternet: true, defaultExtraDirs: f.dirs });
  const helper = (options) => f.rt.addWorkers(f.swarmId, "parent", { name: "child", brief: "report", ...options });
  for (const access of [
    { fileAccess: "full" }, { allowFileAccess: true }, { sandbox: "workspace-write" }, { allowInternet: true },
    { writableRoots: [f.dirs[1]] }, { extraDirs: f.dirs },
  ]) assert.throws(() => helper(access), /permission denied/i);
  assert.equal(f.session.members.child, undefined);
  helper({});
  checkAccess(await f.success("child"), false, "read-only", [f.dirs[0]]);
  assert.throws(() => f.rt.setWorkerAccess(f.swarmId, "parent", { name: "child", fileAccess: "full" }), /permission denied/i);
});

test("a Codex dynamic swarm call can narrow inherited Grok helper access through both aliases", async (t) => {
  const f = fixture(t);
  const tool = JSON.stringify({
    action: "add", name: "helper", brief: "report", harness: "grok", model: "grok-3",
    allowInternet: false, allowFileAccess: false, writableRoots: [f.dirs[1]],
  });
  f.add("parent", {
    fileAccess: "workspace-write", allowInternet: true, extraDirs: f.dirs,
    brief: "[[TOOL:swarm:" + tool + "]] [[REPLY:delegated]]",
  });
  checkAccess(await f.success("parent"), true, "workspace-write", f.dirs);
  assert.ok(f.session.members.helper, "the dynamic tool must add a member");
  const helper = await f.success("helper");
  checkAccess(helper, false, "read-only", [f.dirs[1]]);
  const [call] = f.calls();
  assert.equal(call.model, "grok-3");
  assert.equal(call.sandbox, process.platform === "win32" ? "read-only" : "codex-swarm-read-only");
  assert.equal(call.permission, "plan");
  assert.equal(call.internet, "0");
  assert.deepEqual(JSON.parse(call.extraDirs), [f.dirs[1]]);
  assert.ok(!call.argv.includes(f.dirs[1]));
});

test("idle access edits distinguish omission, explicit false, empty directories and reset to current defaults", async (t) => {
  const f = fixture(t);
  const { rt, swarmId, dirs } = f;
  f.add("idle");
  const member = await f.success("idle");
  const initialId = member.threadId;
  const patch = async (access) => (await executeTool(rt, "app_worker_action", {
    swarmId, name: "idle", action: "access", ...access,
  })).structuredContent;
  await executeTool(rt, "app_set_access_defaults", {
    swarmId, defaultFileAccess: "workspace-write", defaultAllowInternet: true, defaultExtraDirs: dirs,
  });
  checkAccess(member, null, "read-only", []);
  assert.deepEqual((await patch({ fileAccess: "read-only" })).skippedNoop, ["idle"]);
  assert.equal(member.threadId, initialId);
  assert.deepEqual((await patch({ fileAccess: "workspace-write" })).updated, ["idle"]);
  checkAccess(member, null, "workspace-write", []);
  assert.ok(!member.threadId && !rt.threadIndex.has(initialId));
  f.post("idle", "new access");
  await f.success("idle", 2);
  assert.notEqual(member.threadId, initialId);
  assert.equal(f.rpc("thread/start").length, 2);
  await patch({ fileAccess: "full", allowInternet: false, extraDirs: [] });
  checkAccess(member, false, "full", []);
  await patch({ fileAccess: null, allowInternet: null, extraDirs: null });
  checkAccess(member, true, "workspace-write", dirs);
  checkAccess(json(path.join(f.session.dir, "members.json")).idle, true, "workspace-write", dirs);
});

test("active and queued writers reject access changes until the checkout is free", async (t) => {
  const f = fixture(t);
  const change = (name) => f.rt.setWorkerAccess(f.swarmId, "coordinator", { name, fileAccess: "read-only" });
  f.add("writer", { fileAccess: "workspace-write", brief: "[[DELAY:45000]]" });
  const worker = f.session.members.writer;
  await until(() => f.rt.workers.get(f.swarmId + ":writer")?.active?.turnId, "busy writer");
  const id = worker.threadId;
  f.add("queued", { fileAccess: "workspace-write" });
  await until(() => f.rt.slots.stats().queued === 1, "queued checkout");
  for (const name of ["writer", "queued"]) {
    assert.throws(() => change(name), /working|queued|active|busy/);
    checkAccess(f.session.members[name], null, "workspace-write", []);
  }
  assert.equal(worker.threadId, id);
  assert.equal(f.rt.slots.stats().active, 1);
  await f.rt.interruptWorker(f.swarmId, "coordinator", { name: "writer" });
  await Promise.all([f.idle("writer"), f.success("queued")]);
  assert.deepEqual(change("writer").updated, ["writer"]);
  checkAccess(worker, null, "read-only", []);
});

test("a failed Grok shutdown retains the writer lease and rejects access edits until cleanup succeeds", async (t) => {
  const f = fixture(t);
  const { rt, swarmId } = f;
  const options = { harness: "grok", fileAccess: "workspace-write", allowInternet: false };
  f.add("writer", { ...options, brief: "[[CMD:wait]] [[GATE]]" });
  await until(() => f.session.members.writer.threadId, "accepted Grok writer");
  const writer = f.session.members.writer;
  const id = writer.threadId;
  const key = swarmId + ":writer";
  const kill = () => rt.killWorkers(swarmId, "coordinator", { name: "writer" });
  const driver = rt.drivers.grok;
  const cleanup = driver.cleanupWorker.bind(driver);
  const hook = t.mock.method(driver, "cleanupWorker", async (...args) => {
    await cleanup(...args);
    return false; // Simulate a lost cleanup acknowledgement after the process has exited.
  });
  try {
    await assert.rejects(kill(), /verify.*termination/i);
  } finally {
    hook.mock.restore();
  }
  assert.equal(writer.killed, false);
  assert.equal(writer.lastError.code, "WORKER_TEARDOWN_FAILED");
  assert.ok(rt.slots.localActive.has(key));
  assert.throws(() => rt.setWorkerAccess(swarmId, "coordinator", {
    name: "writer", fileAccess: "read-only", allowInternet: true,
  }), /verify.*termination/i);
  assert.equal(writer.threadId, id);
  checkAccess(writer, false, "workspace-write", []);
  f.add("next", options);
  await until(() => rt.slots.stats().queued === 1, "blocked Grok writer");
  assert.equal(f.calls().length, 1);
  assert.deepEqual((await kill()).killed, ["writer"]);
  assert.ok(!rt.slots.localActive.has(key));
  await f.success("next");
  assert.equal(f.calls().length, 2);
});

test("Grok removes the prepared prompt and child home if sandbox grants cannot be represented literally", async (t) => {
  const f = fixture(t, { direct: true });
  const result = await f.run({ fileAccess: "workspace-write", allowInternet: false, extraDirs: [path.join(f.cwd, "*")] });
  assert.equal(result.status, "failed");
  assert.match(result.error.message, /literal directory paths|glob characters/i);
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(fs.readdirSync(f.temp), []);
});

function assertGrokSandbox(f, call, profile) {
  // Non-Windows profiles need a grant for the persistent sessions link.
  const writes = ["strict", "workspace"].includes(profile) ? [...f.dirs] : [];
  if (process.platform !== "win32" && profile !== "off") writes.push(path.join(path.dirname(f.base), "sessions"));
  const reads = process.platform === "darwin" && profile === "strict" ? [path.join(ROOT, "server"), path.dirname(process.execPath)] : [];
  const sandboxFile = path.join(call.grokHome, "sandbox.toml");
  if (!writes.length && !reads.length) {
    assert.equal(call.sandbox, profile);
    assert.equal(fs.existsSync(sandboxFile), false);
    return;
  }
  assert.equal(call.sandbox, "codex-swarm-" + profile);
  const [header, ...settings] = read(sandboxFile).trim().split(/\r?\n/);
  assert.equal(header, "[profiles." + call.sandbox + "]");
  const config = Object.fromEntries(settings.map((line) => {
    const [, key, value] = /^(\w+)\s*=\s*(.+)$/.exec(line);
    return [key, JSON.parse(value)];
  }));
  assert.deepEqual(config, { extends: profile, read_only: reads, read_write: writes });
  if (process.platform !== "win32") assert.equal(fs.statSync(sandboxFile).mode & 0o077, 0);
}

for (const [fileAccess, allowInternet, profile, permission] of [
  ["read-only", false, "read-only", "plan"],
  ["read-only", true, "read-only", "plan"],
  ["workspace-write", false, "strict", "acceptEdits"],
  ["workspace-write", true, "workspace", "acceptEdits"],
  ["full", true, "off", "bypassPermissions"],
  ["full", false, "strict", "acceptEdits"],
]) {
  test(`Grok ${fileAccess} with internet ${allowInternet} enforces ${profile} and limits sandbox.toml grants`, async (t) => {
    const f = fixture(t);
    f.add("native", { harness: "grok", fileAccess, allowInternet, extraDirs: f.dirs, model: "grok-4-fast", brief: "[[GATE]]" });
    let call;
    try {
      await until(() => f.calls().length || f.session.members.native.lastError, "Grok sandbox profile");
      [call] = f.calls();
      assert.ok(call, f.session.members.native.lastError?.message);
      assert.equal(call.transport, bridgeTransport(profile));
      assertGrokSandbox(f, call, profile);
    } finally {
      fs.writeFileSync(f.release, "go");
    }
    const member = await f.success("native");
    checkAccess(member, allowInternet, fileAccess, f.dirs);
    assertTurnCleaned(call);
    assert.equal(call.model, "grok-4-fast");
    assert.deepEqual(call.argv, [
      "--output-format", "streaming-json", "--sandbox", call.sandbox, "--permission-mode", permission,
      "--prompt-file", call.promptFile, ...(profile === "off" ? [] : ["--allow", BOARD_ALLOW]),
      ...(allowInternet ? [] : ["--disable-web-search"]), "--model", "grok-4-fast",
    ]);
    assert.equal(call.internet, allowInternet ? "1" : "0");
    assert.deepEqual(JSON.parse(call.extraDirs), f.dirs);
    assertIsolated(call);
    if (profile === "workspace") {
      f.post("native", "resume");
      await f.success("native", 2);
      const next = f.calls()[1];
      assert.equal(next.resume, call.session);
      assert.equal(next.sandbox, call.sandbox);
      assert.notEqual(next.grokHome, call.grokHome);
      assert.deepEqual(values(next.argv, "--allow"), [BOARD_ALLOW]);
      assert.deepEqual(values(next.argv, "--model"), [call.model]);
      assert.deepEqual(JSON.parse(next.extraDirs), f.dirs);
    }
  });
}

for (const allowInternet of [false, true]) {
  test(`Claude combines per-directory --add-dir and web tools with existing read-only policy (internet ${allowInternet})`, async (t) => {
    const f = fixture(t);
    for (const fileAccess of ["read-only", "workspace-write"]) {
      f.add(fileAccess, { harness: "claude", fileAccess, allowInternet, extraDirs: f.dirs });
      await f.success(fileAccess);
      const { argv } = f.calls("claude").at(-1);
      assert.deepEqual(values(argv, "--add-dir"), f.dirs);
      const tools = (flag) => values(argv, flag).flatMap((list) => list.split(","));
      const denied = tools("--disallowedTools"), allowed = tools("--allowedTools");
      for (const tool of ["WebFetch", "WebSearch"]) {
        assert.equal(denied.includes(tool), !allowInternet, tool);
        assert.equal(allowed.includes(tool), allowInternet, tool);
      }
      assert.equal(denied.includes("Bash"), fileAccess === "read-only");
      assert.equal(denied.includes("Write"), fileAccess === "read-only");
    }
  });

  test(`Gemini forwards --include-directories and preserves inherited tool policy (internet ${allowInternet})`, async (t) => {
    const f = fixture(t);
    const config = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    const original = { ...json(config), tools: { exclude: ["qa_forbidden_tool"] } };
    fs.writeFileSync(config, JSON.stringify(original));
    f.add("gem", { harness: "gemini", fileAccess: "workspace-write", allowInternet, extraDirs: f.dirs, brief: "[[GATE]]" });
    let call;
    try {
      await until(() => f.calls("gemini").length || f.session.members.gem.lastError, "Gemini settings");
      [call] = f.calls("gemini");
      assert.ok(call, f.session.members.gem.lastError?.message);
      assert.deepEqual(values(call.argv, "--include-directories"), f.dirs);
      assert.equal(call.internet, allowInternet ? "1" : "0");
      assert.equal(call.approval, "auto_edit");
      assert.ok(call.bridgeConfigured && call.keptSettings);
      const exclusions = json(call.settingsPath).tools.exclude;
      assert.ok(exclusions.includes("qa_forbidden_tool"));
      for (const tool of ["web_fetch", "google_web_search"]) assert.equal(exclusions.includes(tool), !allowInternet);
    } finally {
      fs.writeFileSync(f.release, "go");
    }
    await f.success("gem");
    assert.deepEqual(json(config), original);
    assert.equal(fs.existsSync(call.settingsPath), false);
  });
}

for (const harness of ["pi", "omp", "dsh"]) {
  test(`${harness} clears stale access environment and sends typed worker overrides as separate values`, async (t) => {
    const f = fixture(t, { env: { CODEX_SWARM_ALLOW_INTERNET: "1", CODEX_SWARM_EXTRA_DIRS: '["stale"]' } });
    const calls = () => harness === "dsh" ? f.calls("dsh") : f.calls("pi_rpc").filter((row) => row.isOmp === (harness === "omp"));
    for (const [name, opts, expected, dirs] of [
      ["legacy", { sandbox: "read-only" }, null, []],
      ["offline", { allowInternet: false, extraDirs: f.dirs }, "0", f.dirs],
      ["online", { allowInternet: true, writableRoots: [f.dirs[1]] }, "1", [f.dirs[1]]],
    ]) {
      f.add(name, { harness, ...opts });
      await f.success(name);
      const call = calls().at(-1);
      assert.equal(call.internet, expected, name);
      assert.deepEqual(JSON.parse(call.extraDirs), dirs, name);
      if (harness === "dsh") assert.deepEqual(call.addDirs, dirs);
    }
    const count = calls().length;
    f.rt.setWorkerAccess(f.swarmId, "coordinator", { name: "online", allowInternet: false, extraDirs: [] });
    f.post("online", "changed access");
    await f.success("online", 2);
    assert.equal(calls().length, count + 1, "changed policy must reach a fresh process");
    assert.equal(calls().at(-1).internet, "0");
    assert.deepEqual(JSON.parse(calls().at(-1).extraDirs), []);
  });
}

test("default Codex keeps legacy settings untouched and adds internet to read-only policies without write access", async (t) => {
  const f = fixture(t);
  f.add("legacy", { sandbox: "workspace-write" });
  await f.success("legacy");
  const start = f.rpc("thread/start")[0];
  assert.equal(start.config?.web_search, undefined);
  assert.equal(start.config?.sandbox_workspace_write, undefined);
  assert.deepEqual(f.rpc("turn/start")[0].sandboxPolicy, { type: "workspaceWrite", writableRoots: [f.cwd], networkAccess: false });
  f.add("reader", { fileAccess: "read-only", allowInternet: true });
  await f.success("reader");
  assert.equal(f.rpc("thread/start")[1].config.web_search, "live");
  assert.deepEqual(f.rpc("turn/start")[1].sandboxPolicy, { type: "readOnly", networkAccess: true });
});

test("MCP and all three worker adapters describe the seven harnesses, both xAI names and typed access fields under 4 KB", () => {
  const props = (name) => TOOLS.find((tool) => tool.name === name).inputSchema.properties;
  const add = props("codex_worker_add"), title = props("codex_swarm"), control = props("codex_worker_control");
  for (const tool of TOOLS) assert.ok(bytes(tool) < 4096, tool.name);
  assert.ok(bytes(WORKER_TOOL_SPECS) < 4096, "worker manifest");
  assert.deepEqual([...HARNESSES].sort(), ["claude", "codex", "dsh", "gemini", "grok", "omp", "pi"]);
  for (const field of [add.harness, title.harness, title.defaultHarness]) assert.deepEqual(field.enum, HARNESSES);
  for (const field of [add.modelProvider, title.modelProvider, title.defaultModelProvider, control.modelProvider]) {
    for (const id of ["xai", "grok"]) assert.ok((field.enum || field.description).includes(id));
  }
  for (const field of [add.allowInternet, title.defaultAllowInternet, add.allowFileAccess]) assert.equal(field.type, "boolean");
  for (const field of [add.fileAccess, title.defaultFileAccess]) {
    assert.equal(field.type, "string");
    assert.deepEqual(field.enum, ["read-only", "workspace-write", "full"]);
  }
  for (const field of [add.extraDirs, add.writableRoots, title.defaultExtraDirs]) {
    assert.equal(field.type, "array");
    assert.equal(field.items.type, "string");
  }
  for (const get of [getCodexDynamicTools, getBridgeMcpTools, getPiExtensionTools]) {
    const tools = get();
    assert.ok(bytes(tools) < 4096, get.name);
    const swarm = tools.find((tool) => tool.name === "swarm");
    const properties = (swarm.inputSchema ?? swarm.parameters).properties;
    for (const key of ["allowInternet", "fileAccess", "allowFileAccess", "extraDirs", "writableRoots", "harness", "modelProvider"]) {
      assert.deepEqual(properties[key], add[key], get.name + " " + key);
    }
    assert.ok(!("defaultFileAccess" in properties) && !("defaultAllowInternet" in properties));
  }
  const edit = props("app_worker_action"), defaults = props("app_set_access_defaults");
  assert.ok(edit.action.enum.includes("access"));
  for (const field of [edit.allowInternet, edit.fileAccess, edit.extraDirs, defaults.defaultFileAccess, defaults.defaultAllowInternet, defaults.defaultExtraDirs]) {
    assert.ok(field.type.includes("null"));
  }
  for (const name of ["app_worker_action", "app_set_access_defaults"]) {
    assert.deepEqual(TOOLS.find((tool) => tool.name === name)._meta.ui.visibility, ["app"]);
  }
});

test("runtime and MCP distinguish raw Grok CLI IDs from provider-qualified Codex models without probing a binary", async (t) => {
  const f = fixture(t);
  const native = await f.rt.listModels({ harness: "grok" });
  const api = await f.rt.listModels({ harness: "codex", modelProvider: "grok" });
  assert.equal(native.harness, "grok");
  assert.equal(api.modelProvider, "xai");
  const list = (harness, modelProvider) => executeTool(f.rt, "codex_swarm", { action: "models", harness, modelProvider });
  const nativeText = textOf(await list("grok")), apiText = textOf(await list("codex", "xai"));
  for (const id of MODELS) {
    assert.equal(native.models.filter((m) => m.slug === id && !m.modelProvider).length, 1);
    assert.equal(api.models.filter((m) => m.slug === "xai/" + id && m.modelProvider === "xai").length, 1);
    assert.ok(nativeText.includes("- " + id));
    assert.ok(apiText.includes("- xai/" + id + " [provider=xai]"));
  }
  assert.equal(f.calls().length, 0);
  assert.equal(f.calls("codex").length, 0);
  f.noKeys([native, api, nativeText, apiText], "model lists");
});

test("dashboard defaults target the selected swarm only and reject malformed edits without losing state", async (t) => {
  const f = fixture(t);
  const { rt, swarmId } = f;
  const other = rt.setTitle({ newSwarm: true, title: "Active", cwd: f.cwd });
  const save = (patch) => executeTool(rt, "app_set_access_defaults", { swarmId, ...patch });
  const before = read(path.join(f.session.dir, "meta.json"));
  await assert.rejects(save({}), /access setting/i);
  await assert.rejects(save({ defaultFileAccess: "edit" }), /fileAccess/i);
  await assert.rejects(save({ defaultAllowInternet: "yes" }), /allowInternet/i);
  await assert.rejects(save({ defaultExtraDirs: "single" }), /extraDirs/i);
  await assert.rejects(save({ swarmId: "", defaultAllowInternet: true }), /swarmId/i);
  assert.equal(read(path.join(f.session.dir, "meta.json")), before);
  const result = await save({ defaultAllowInternet: false, defaultFileAccess: "workspace-write", defaultExtraDirs: f.dirs,
    title: "unintended rename", cwd: f.dirs[0] });
  checkDefaults(result.structuredContent, false, "workspace-write", f.dirs);
  assert.equal(f.session.meta.title, "Grok QA");
  assert.equal(f.session.meta.cwd, f.cwd);
  assert.equal(rt.board.getActiveSwarmId(), other.swarmId);
  checkDefaults(other, null, null, []);
  await save({ defaultAllowInternet: null, defaultFileAccess: null, defaultExtraDirs: [] });
  checkDefaults(f.session.meta, null, null, []);
});

// Run the actual dashboard handlers. Only the host transport and DOM repaint
// are replaced, so edits pass through the MCP action and runtime unchanged.
function dashboard(f) {
  const file = path.join(ROOT, "ui/src/app.js");
  const source = read(file).replace(/^import .*? from "@modelcontextprotocol\/ext-apps";\r?$/m, "")
    .replace(/^void boot\(\);\r?$/m, "");
  const events = {}, sent = [];
  const shell = { dataset: {}, addEventListener(name, fn) { events[name] = fn; } };
  const document = { addEventListener() {}, getElementById(id) { return id === "app-shell" ? shell : { dataset: {}, addEventListener() {} }; } };
  const send = async (name, payload) => {
    const args = JSON.parse(JSON.stringify(payload));
    sent.push([name, args]);
    return (await executeTool(f.rt, name, args)).structuredContent;
  };
  const ui = vm.runInNewContext(source + `
    const actions = [], notices = [];
    render = () => {};
    runBusy = (fn) => fn();
    callAppTool = send;
    showToast = (message) => notices.push(message);
    runWorkerAction = (...args) => actions.push(args);
    ({ state, actions, notices, ingestState, harnessBadge, providerBadge, displayEffort, getEffortOptions,
       renderReadinessStrip, buildModelPickerItems, handleModelSelection, renderAccessControls, editAccess, saveAccess })
  `, { document, send, TextEncoder, clearTimeout, clearInterval }, { filename: file, timeout: 3000 });
  const refresh = () => {
    const state = buildDashboardState(f.rt, { swarmId: f.swarmId });
    ui.ingestState(structuredClone(state));
    ui.state.connected = ui.state.canCallServer = true;
    return state;
  };
  const change = (field, value, name = null) => {
    const target = {
      dataset: { accessField: field }, value, checked: value === true,
      closest: () => ({ dataset: { swarmId: f.swarmId, accessWorker: name || "" } }),
    };
    events[field === "extraDirs" ? "input" : "change"]({ target });
  };
  return { ...ui, sent, refresh, change };
}

test("dashboard shows separate Grok and xAI catalogs, credential states and canonical route changes", (t) => {
  const f = fixture(t);
  const ui = dashboard(f);
  const state = ui.refresh();
  const native = { name: "native", harness: "grok", model: "grok-4", state: "waiting", turns: 2 };
  const api = { name: "cloud", harness: "codex", model: "grok-4", modelProvider: "xai", state: "waiting", turns: 2 };
  const plain = { name: "plain", harness: "codex", model: "gpt-5", state: "waiting", turns: 1 };
  ui.ingestState({ ...state, currentSwarm: { ...state.currentSwarm, members: [native, api, plain] } });
  assert.equal(state.harnesses.grok.available, true);
  assert.equal(state.harnesses.grok.supportsSteer, false);
  assert.equal(state.providers.find((p) => p.id === "xai").requiresResponsesGateway, false);
  assert.match(ui.harnessBadge("grok"), /b-grok.*Grok CLI/);
  assert.match(ui.providerBadge("grok", "codex"), /b-xai.*xAI API/);
  assert.equal(ui.providerBadge("xai", "grok"), "");
  assert.equal(ui.displayEffort({ ...native, effort: "high" }), null);
  assert.deepEqual(Array.from(ui.getEffortOptions("codex", "xai/grok-4")), ["low", "medium", "high"]);
  const ready = ui.renderReadinessStrip(state);
  assert.match(ready, /Grok CLI ✓/);
  assert.match(ready, /xAI API ✓/);
  const cliOptions = ui.buildModelPickerItems(native, "").options;
  const codexOptions = ui.buildModelPickerItems(api, "").options;
  for (const id of MODELS) {
    assert.equal(cliOptions.filter((p) => p.value === id && !p.provider).length, 1);
    assert.equal(codexOptions.filter((p) => p.value === "xai/" + id && p.provider === "xai").length, 1);
  }
  ui.handleModelSelection(f.swarmId, "native", "grok-3-mini");
  ui.handleModelSelection(f.swarmId, "cloud", "grok/custom");
  ui.handleModelSelection(f.swarmId, "plain", "grok/grok-4");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.actions)), [
    ["model", "native", { model: "grok-3-mini" }, f.swarmId],
    ["model", "cloud", { model: "xai/custom", modelProvider: "xai" }, f.swarmId],
    ["model", "plain", { model: "xai/grok-4", modelProvider: "xai", resetThread: true }, f.swarmId],
  ]);
  delete process.env.XAI_API_KEY;
  delete process.env.GROK_API_KEY;
  const unavailable = ui.refresh();
  assert.match(ui.renderReadinessStrip(unavailable), /XAI_API_KEY or GROK_API_KEY/);
  assert.equal(unavailable.modelsByHarness.codex.find((m) => m.slug === "xai/grok-4").available, false);
  assert.ok(unavailable.modelsByHarness.grok.some((m) => m.slug === "grok-4" && m.available !== false));
  process.env.CODEX_SWARM_XAI_BASE_URL = "invalid";
  const invalid = ui.refresh();
  assert.match(ui.renderReadinessStrip(invalid), /CODEX_SWARM_XAI_BASE_URL or XAI_BASE_URL/);
  f.noKeys([state, ready, invalid, unavailable], "dashboard");
});

test("dashboard access editor sends changed fields through MCP and disables edits on busy workers", async (t) => {
  const f = fixture(t);
  const { swarmId, dirs } = f;
  f.add("agent", { allowInternet: true, fileAccess: "read-only" });
  const member = await f.success("agent");
  const ui = dashboard(f);
  assert.equal(ui.refresh().capabilities.accessControls, true);
  const current = () => ui.state.swarm.memberByName.get("agent");
  assert.match(ui.renderAccessControls(swarmId, current()), /Internet Access.*On/);
  assert.match(ui.renderAccessControls(swarmId, current()), /File Access.*Read only/);
  ui.editAccess(swarmId);
  const editor = ui.renderAccessControls(swarmId);
  for (const field of ["allowInternet", "fileAccess", "extraDirs"]) assert.ok(editor.includes(`data-access-field="${field}"`));
  ui.change("allowInternet", "false");
  ui.change("fileAccess", "workspace-write");
  ui.change("extraDirs", " " + dirs.join("\r\n\n") + " ");
  await ui.saveAccess(swarmId);
  assert.deepEqual(ui.sent[0], ["app_set_access_defaults", {
    swarmId, defaultAllowInternet: false, defaultFileAccess: "workspace-write", defaultExtraDirs: dirs,
  }]);
  checkDefaults(f.session.meta, false, "workspace-write", dirs);
  checkAccess(member, true, "read-only", []);
  ui.refresh();
  ui.editAccess(swarmId, "agent");
  ui.change("allowInternet", "false", "agent");
  ui.change("useDefaultDirs", true, "agent");
  await ui.saveAccess(swarmId, "agent");
  assert.deepEqual(ui.sent[1], ["app_worker_action", { swarmId, action: "access", name: "agent", allowInternet: false, extraDirs: null }]);
  assert.equal(member.threadId, null);
  checkAccess(member, false, "read-only", dirs);
  ui.refresh();
  ui.editAccess(swarmId, "agent");
  ui.change("extraDirs", "", "agent");
  ui.change("fileAccess", "full", "agent");
  await ui.saveAccess(swarmId, "agent");
  assert.deepEqual(ui.sent[2], ["app_worker_action", { swarmId, action: "access", name: "agent", fileAccess: "full", extraDirs: [] }]);
  checkAccess(member, false, "full", []);
  ui.refresh();
  ui.editAccess(swarmId, "agent");
  await ui.saveAccess(swarmId, "agent");
  assert.equal(ui.sent.length, 3, "saving an unchanged draft issued an RPC");
  for (const busy of [{ state: "working" }, { queued: true }, { retrying: true }, { killed: true }]) {
    assert.match(ui.renderAccessControls(swarmId, { ...current(), ...busy }), /disabled/);
  }
});

test("built dashboard and source template have no forms and preserve the Grok and access controls", () => {
  const built = read(path.join(ROOT, "ui/dist/dashboard.html"));
  const template = read(path.join(ROOT, "ui/src/template.html"));
  for (const file of [template, built]) assert.doesNotMatch(file, /<form\b/i);
  assert.equal((built.match(/<!doctype html>/gi) || []).length, 1);
  const version = json(path.join(ROOT, "plugin.json")).version;
  assert.equal(json(path.join(ROOT, "ui/package.json")).version, version);
  for (const marker of [version, "Grok CLI", "xAI API", "Internet Access", "File Access", "app_set_access_defaults", "data-access-field", ...MODELS]) {
    assert.ok(built.includes(marker), marker);
  }
});
