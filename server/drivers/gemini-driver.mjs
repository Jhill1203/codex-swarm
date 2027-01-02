import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GEMINI_MODELS } from "../providers.mjs";
import { cleanupTempFile, createStreamingDriver } from "./index.mjs";

const BRIDGE = fileURLToPath(new URL("../bridge-mcp.mjs", import.meta.url));
const APPROVAL = Object.freeze({ "read-only": "plan", "workspace-write": "auto_edit", "danger-full-access": "yolo" });
const isRecord = (v) => v && typeof v === "object" && !Array.isArray(v);

export function buildGeminiArgs({ model, sandbox = "read-only", threadId, pure, modelReset, extraDirs } = {}) {
  if (!Object.hasOwn(APPROVAL, sandbox)) throw new Error("Invalid Gemini sandbox: " + sandbox);
  const args = ["--output-format", "stream-json", "--approval-mode", APPROVAL[sandbox]];
  if (model) args.push("--model", model);
  for (const dir of extraDirs || []) args.push("--include-directories", dir);
  if (!pure && !modelReset && threadId) args.push("--resume", threadId);
  return args;
}

function readSystemSettings(env, cwd) {
  const explicit = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  const file = explicit ? path.resolve(cwd || process.cwd(), explicit) : (process.platform === "win32"
    ? path.join(env.ProgramData || "C:\\ProgramData", "gemini-cli", "settings.json")
    : process.platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json" : "/etc/gemini-cli/settings.json");
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (!explicit && error.code === "ENOENT") return {};
    const source = explicit ? "GEMINI_CLI_SYSTEM_SETTINGS_PATH" : "the platform default";
    throw new Error(`Unable to read Gemini CLI system settings from ${source} as JSON (${error.code || "invalid JSON"}).`);
  }
  if (!isRecord(settings) || (Object.hasOwn(settings, "mcpServers") && !isRecord(settings.mcpServers))) {
    throw new Error("Invalid Gemini CLI system settings or mcpServers.");
  }
  return settings;
}

// Only a private, short-lived system overlay is written. Preserve every other
// server and setting, including literal environment-variable references.
function prepareSettings({ cwd, pure, bridgeSocketPath, bridgeToken, allowInternet }, env) {
  const settings = readSystemSettings(env, cwd);
  const bridge = !pure && bridgeSocketPath && bridgeToken;
  if (!bridge && allowInternet == null) return null;
  if (allowInternet === false) {
    settings.tools ??= {};
    if (!isRecord(settings.tools) || !Array.isArray(settings.tools.exclude ?? [])) throw new Error("Invalid Gemini CLI tools configuration.");
    settings.tools.exclude = [...new Set([...(settings.tools.exclude || []), "web_fetch", "google_web_search"])];
  }
  if (bridge) settings.mcpServers = {
    ...settings.mcpServers,
    "codex-swarm-board": {
      command: process.execPath,
      args: [BRIDGE],
      env: { SWARM_BRIDGE_SOCK: bridgeSocketPath, SWARM_BRIDGE_TOKEN: bridgeToken },
      trust: true,
    },
  };
  // Preserve an inherited setting that contains an API key via Gemini CLI's
  // env expansion. Credentials themselves must never enter the temporary file.
  const keys = ["GEMINI_API_KEY", "GOOGLE_API_KEY"].filter((k) => env[k]).sort((a, b) => env[b].length - env[a].length);
  const json = JSON.stringify(settings, (_k, value) => {
    if (typeof value !== "string") return value;
    for (const key of keys) value = value.replaceAll(env[key], "${" + key + "}");
    return value;
  });
  const file = path.join(os.tmpdir(), "codex-swarm-gemini-" + crypto.randomUUID() + ".json");
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, json); } finally { fs.closeSync(fd); }
  } catch (error) {
    cleanupTempFile(file);
    throw error;
  }
  env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = file;
  return file;
}
export const GeminiDriver = createStreamingDriver({
  harness: "gemini", label: "Gemini", models: GEMINI_MODELS, buildArgs: buildGeminiArgs, prepareSettings,
});
