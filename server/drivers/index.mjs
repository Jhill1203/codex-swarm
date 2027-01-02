import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HARNESSES = Object.freeze(["codex", "claude", "pi", "omp", "dsh"]);

export const HARNESS_META = Object.freeze({
  codex: { id: "codex", label: "Codex", bin: "codex", envBin: "CODEX_BIN", supportsSteer: true },
  claude: { id: "claude", label: "Claude", bin: "claude", envBin: "CLAUDE_BIN", supportsSteer: true },
  pi: { id: "pi", label: "Pi", bin: "pi", envBin: "PI_BIN", supportsSteer: true },
  omp: { id: "omp", label: "OMP", bin: "omp", envBin: "OMP_BIN", supportsSteer: true },
  dsh: { id: "dsh", label: "DSH", bin: "dsh", envBin: "DSH_BIN", supportsSteer: false },
});

const HARNESS_ALIASES = Object.freeze({
  codex: "codex",
  "codex-cli": "codex",
  openai: "codex",
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  cc: "claude",
  pi: "pi",
  "pi-agent": "pi",
  omp: "omp",
  "oh-my-pi": "omp",
  ohmypi: "omp",
  dsh: "dsh",
  deepseek: "dsh",
  "deepseek-harness": "dsh",
});

export function normalizeHarness(raw, fallback = "codex") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESSES.join(", ")}.`);
  const key = raw.trim().toLowerCase();
  const resolved = HARNESS_ALIASES[key];
  if (!resolved) throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESSES.join(", ")}.`);
  return resolved;
}

export function normalizeEffortForHarness(harness, effort) {
  const e = typeof effort === "string" ? effort.trim().toLowerCase() : "medium";
  if (!e) return "medium";
  if (harness === "claude" || harness === "dsh") {
    if (e === "ultra" || e === "persistent") return "max";
    if (["low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  if (harness === "pi" || harness === "omp") {
    if (e === "ultra" || e === "persistent") return "max";
    if (["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  return e;
}

// ---------------------------------------------------------------------------
// Binary resolution (Windows + POSIX)
// ---------------------------------------------------------------------------

const isWin = () => process.platform === "win32";
/** Real Windows executable extensions in strict preference order. */
export const WINDOWS_EXECUTABLE_EXTS = Object.freeze([".exe", ".com", ".cmd", ".bat"]);
const SCRIPT_EXTS = Object.freeze([".js", ".mjs", ".cjs"]);

function cleanValue(v) {
  if (typeof v !== "string") return "";
  let s = v.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) s = s.slice(1, -1).trim();
  return s;
}

function hasPathSep(s) {
  return isWin() ? /[\\/]/.test(s) : s.includes("/");
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function classifyWindowsFile(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext === ".exe" || ext === ".com") return "exe";
  if (ext === ".cmd" || ext === ".bat") return "cmd";
  if (SCRIPT_EXTS.includes(ext)) return "node-script";
  return null;
}

/** Returns the launch kind ("exe" | "cmd" | "node-script") for a concrete file, or null if not runnable. */
function fileKind(p, allowScript = false) {
  if (!isRegularFile(p)) return null;
  if (isWin()) {
    // NEVER treat an extensionless npm/unix shim as executable on Windows.
    const k = classifyWindowsFile(p);
    if (!k) return null;
    if (k === "node-script" && !allowScript) return null;
    return k;
  }
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return "exe";
  } catch {
    return null;
  }
}

function probeBase(base, allowScript = false) {
  if (isWin()) {
    // If the candidate already carries a Windows executable or script extension, test it directly
    // rather than probing bogus double extensions like `claude.cmd.exe`.
    if (classifyWindowsFile(base)) {
      const k = fileKind(base, allowScript);
      return k ? { path: base, kind: k } : null;
    }
    for (const ext of WINDOWS_EXECUTABLE_EXTS) {
      const p = base + ext;
      const k = fileKind(p, allowScript);
      if (k) return { path: p, kind: k };
    }
    return null;
  }
  const k = fileKind(base, allowScript);
  return k ? { path: base, kind: k } : null;
}

function findInPath(name, allowScript = false) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = cleanValue(rawDir);
    if (!dir) continue;
    const hit = probeBase(path.join(dir, name), allowScript);
    if (hit) return hit;
  }
  return null;
}

function resolveCandidate(candidate, allowScript) {
  if (hasPathSep(candidate) || path.isAbsolute(candidate)) return probeBase(path.resolve(candidate), allowScript);
  return findInPath(candidate, allowScript);
}

function fallbackDirs(binName, extraPaths = []) {
  const home = os.homedir();
  const dirs = [];
  if (isWin()) {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const userProfile = process.env.USERPROFILE || home;
    dirs.push(
      path.join(userProfile, ".local", "bin"),
      path.join(appData, "npm"),
      path.join(localAppData, "Programs"),
      path.join(localAppData, "Programs", binName),
      path.join(localAppData, "Programs", binName, "bin"),
      path.join(localAppData, "pnpm"),
      path.join(home, ".bun", "bin"),
      path.join(home, "scoop", "shims"),
    );
  } else {
    dirs.push(path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin");
  }
  dirs.push(path.join(home, ".pi", "agent", "bin"), path.join(home, ".omp", "agent", "bin"));
  for (const p of extraPaths || []) if (p) dirs.push(p);
  return dirs;
}

/** Candidate native codex.exe locations inside npm global prefixes (Windows vendor layouts, matching app-server.mjs). */
function npmVendorCodexCandidates(npmRoots) {
  if (!isWin()) return [];
  const arches = process.arch === "arm64"
    ? [["codex-win32-arm64", "aarch64-pc-windows-msvc"], ["codex-win32-x64", "x86_64-pc-windows-msvc"]]
    : [["codex-win32-x64", "x86_64-pc-windows-msvc"]];
  const out = [];
  for (const root of (npmRoots || []).filter(Boolean)) {
    const pkg = path.join(root, "node_modules", "@openai", "codex");
    for (const [sub, triple] of arches) {
      out.push(
        path.join(pkg, "node_modules", "@openai", sub, "vendor", triple, "bin", "codex.exe"),
        path.join(pkg, "node_modules", "@openai", sub, "vendor", triple, "codex", "codex.exe"),
        path.join(pkg, "vendor", triple, "bin", "codex.exe"),
        path.join(pkg, "vendor", triple, "codex", "codex.exe"),
      );
    }
  }
  return out;
}

function defaultNpmRoots() {
  if (!isWin()) return [];
  const home = os.homedir();
  return [
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null,
    path.join(home, "AppData", "Roaming", "npm"),
    process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX || null,
  ].filter(Boolean);
}

function findVendorCodexExe(roots) {
  for (const p of npmVendorCodexCandidates(roots)) {
    if (isRegularFile(p)) return p;
  }
  return null;
}

function upgradeCodexShimHit(binName, hit) {
  if (!isWin() || binName !== "codex" || !hit || hit.kind === "exe") return hit;
  const vendor = findVendorCodexExe([path.dirname(hit.path)]);
  return vendor ? { path: vendor, kind: "exe" } : hit;
}

/**
 * Resolve a CLI binary into a structured plan.
 *   { name, requested, source: "explicit"|"env"|"path"|"fallback"|null, path, kind, available, reason }
 * An explicit/env override that is invalid is NOT masked: available=false with a clear reason.
 */
export function resolveBinaryPlan(binName, { explicit = null, envVar = null, extraPaths = [] } = {}) {
  const mk = (extra) => ({ name: binName, requested: null, source: null, path: null, kind: null, available: false, reason: null, ...extra });
  const exp = cleanValue(explicit);
  const envVal = envVar ? cleanValue(process.env[envVar]) : "";
  const pinned = exp ? { source: "explicit", value: exp, label: "Configured binary" } : envVal ? { source: "env", value: envVal, label: `$${envVar}` } : null;
  if (pinned) {
    let hit = resolveCandidate(pinned.value, true);
    if (hit) {
      hit = upgradeCodexShimHit(binName, hit);
      return mk({ requested: pinned.value, source: pinned.source, path: hit.path, kind: hit.kind, available: true });
    }
    // Match app-server.mjs: if CODEX_BIN / explicit points to an existing extensionless npm codex shim
    // on Windows whose sibling directory contains the vendored native codex.exe, resolve to codex.exe.
    if (isWin() && binName === "codex" && (hasPathSep(pinned.value) || path.isAbsolute(pinned.value))) {
      const abs = path.resolve(pinned.value);
      if (isRegularFile(abs)) {
        const vendor = findVendorCodexExe([path.dirname(abs)]);
        if (vendor) return mk({ requested: pinned.value, source: pinned.source, path: vendor, kind: "exe", available: true });
      }
    }
    const hint = isWin() ? ` (Windows needs a real ${WINDOWS_EXECUTABLE_EXTS.join("/")} file; extensionless npm shims are not executable)` : "";
    return mk({
      requested: pinned.value,
      source: pinned.source,
      reason: `${pinned.label} "${pinned.value}" was not found or is not executable${hint}.`,
    });
  }
  const fromPath = findInPath(binName);
  if (fromPath) {
    const best = upgradeCodexShimHit(binName, fromPath);
    if (best.kind === "exe" || !isWin() || binName !== "codex") {
      return mk({ requested: binName, source: "path", path: best.path, kind: best.kind, available: true });
    }
    const vendor = findVendorCodexExe(defaultNpmRoots());
    if (vendor) return mk({ requested: binName, source: "fallback", path: vendor, kind: "exe", available: true });
    return mk({ requested: binName, source: "path", path: best.path, kind: best.kind, available: true });
  }
  if (isWin() && binName === "codex") {
    const vendor = findVendorCodexExe(defaultNpmRoots());
    if (vendor) return mk({ requested: binName, source: "fallback", path: vendor, kind: "exe", available: true });
  }
  for (const dir of fallbackDirs(binName)) {
    const hit = upgradeCodexShimHit(binName, probeBase(path.join(dir, binName)));
    if (hit) return mk({ requested: binName, source: "fallback", path: hit.path, kind: hit.kind, available: true });
  }
  for (const rawExtra of extraPaths || []) {
    const p = cleanValue(rawExtra);
    if (!p) continue;
    const hit = upgradeCodexShimHit(binName, isRegularFile(p) ? probeBase(p, true) : probeBase(path.join(p, binName)));
    if (hit) return mk({ requested: binName, source: "fallback", path: hit.path, kind: hit.kind, available: true });
  }
  return mk({ requested: binName, reason: `"${binName}" was not found on PATH or in standard install locations.` });
}

/** Backward-compatible string resolver: resolved path, else the requested override, else the bare name. */
export function resolveBinary(binName, opts = {}) {
  const plan = resolveBinaryPlan(binName, opts);
  return plan.path || plan.requested || binName;
}

export function detectHarnesses(overrides = {}) {
  const result = {};
  for (const h of HARNESSES) {
    const meta = HARNESS_META[h];
    const explicit = overrides[`${h}Bin`] || null;
    const plan = resolveBinaryPlan(meta.bin, { explicit, envVar: meta.envBin });
    result[h] = {
      id: h,
      label: meta.label,
      available: plan.available,
      bin: plan.path || plan.requested || meta.bin,
      source: plan.source,
      kind: plan.kind,
      supportsSteer: Boolean(meta.supportsSteer),
      reason: plan.available ? null : plan.reason,
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------

/**
 * Locate the underlying Node entrypoint of an npm `.cmd` shim so we can launch
 * `node <entry.js> ...args` directly (no cmd.exe argv mangling). Returns null if not found.
 */
export function resolveNpmShimEntry(cmdPath) {
  try {
    const text = fs.readFileSync(cmdPath, "utf8");
    const dir = path.dirname(cmdPath);
    // Bail out if the shim configures custom NODE_PATH / NODE_OPTIONS env that direct node launch would skip.
    if (/^\s*SET\s+"?(?:NODE_PATH|NODE_OPTIONS)=/im.test(text)) return null;
    const prog = text.match(/SET\s+"?_prog=([^"\r\n]+)/i);
    if (prog && !/node(\.exe)?$/i.test(prog[1].trim())) return null;
    // Match only direct node invocations of a JS entrypoint forwarding %*, not arbitrary commands taking a .js arg.
    const nodeExec = '(?:"%_prog%"|"%[^"]*%(?:[\\\\/])?node(?:\\.exe)?"|"(?:[^"\\r\\n]*[\\\\/])?node(?:\\.exe)?"|@?\\bnode(?:\\.exe)?)';
    const re = new RegExp(`${nodeExec}\\s+"([^"\\r\\n]*?\\.(?:mjs|cjs|js))"\\s+%\\*`, "gi");
    for (let m; (m = re.exec(text)); ) {
      // Preserve UNC leading \\ by normalizing via path.resolve instead of collapsing all repeated slashes.
      let p = m[1].replace(/%~dp0|%dp0%/gi, dir + path.sep);
      if (p.includes("%")) continue;
      p = path.resolve(dir, p);
      if (!isRegularFile(p)) continue;
      try {
        const first = fs.readFileSync(p, "utf8").slice(0, 200).split(/\r?\n/, 1)[0];
        if (first.startsWith("#!") && !/node/i.test(first)) continue;
      } catch {}
      return p;
    }
  } catch {}
  return null;
}

/** True if the argument can be passed through `cmd.exe /c "..."` without semantic changes. */
export function isCmdSafeArg(s) {
  return !/["%\r\n\0]/.test(String(s));
}

function quoteCmdArg(s) {
  const v = String(s);
  if (v === "") return '""';
  if (!/[\s&|<>^()@!,;=~`'+\[\]{}$#]/.test(v)) return v;
  return `"${v.replace(/(\\+)$/, "$1$1")}"`;
}

function toPlan(planOrBin) {
  if (planOrBin && typeof planOrBin === "object") return planOrBin;
  const raw = cleanValue(String(planOrBin || ""));
  const hit = raw ? resolveCandidate(raw, true) : null;
  if (hit) return { name: raw, requested: raw, source: "explicit", path: hit.path, kind: hit.kind, available: true, reason: null };
  return { name: raw, requested: raw, source: "explicit", path: null, kind: null, available: false, reason: `"${raw}" was not found.` };
}

/** Describe how a plan will be launched: "direct" | "node" | "cmd.exe". */
export function describeLaunch(planOrBin) {
  const plan = toPlan(planOrBin);
  if (!plan.path) return "direct";
  if (plan.kind === "node-script") return "node";
  if (isWin() && plan.kind === "cmd") return resolveNpmShimEntry(plan.path) ? "node" : "cmd.exe";
  return "direct";
}

/** True when spawning would route args through cmd.exe (so quotes/%/newlines are unsafe). */
export function spawnWillUseShell(planOrBin) {
  return describeLaunch(planOrBin) === "cmd.exe";
}

/**
 * spawn() wrapper aware of Windows launch kinds. Always sets windowsHide.
 * Unavailable plans still spawn the requested name so callers get a normal async 'error' event.
 */
export function spawnResolved(planOrBin, args = [], opts = {}) {
  const plan = toPlan(planOrBin);
  const o = { windowsHide: true, ...opts };
  const target = plan.path || plan.requested || plan.name;
  const argv = (args || []).map(String);
  if (!plan.path || !isWin()) {
    if (plan.kind === "node-script" && plan.path) return spawn(process.execPath, [plan.path, ...argv], o);
    return spawn(target, argv, o);
  }
  if (plan.kind === "node-script") return spawn(process.execPath, [plan.path, ...argv], o);
  if (plan.kind === "cmd") {
    const entry = resolveNpmShimEntry(plan.path);
    if (entry) return spawn(process.execPath, [entry, ...argv], o);
    const bad = argv.find((a) => !isCmdSafeArg(a));
    if (bad !== undefined) {
      const err = new Error(`Refusing to pass an argument containing quotes, %, or newlines through cmd.exe to ${plan.path}; install a native .exe build instead.`);
      err.code = "CMD_UNSAFE_ARGS";
      throw err;
    }
    const line = `"${[quoteCmdArg(plan.path), ...argv.map(quoteCmdArg)].join(" ")}"`;
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/v:off", "/c", line], { ...o, windowsVerbatimArguments: true });
  }
  return spawn(target, argv, o);
}

function isAlive(child) {
  return Boolean(child) && typeof child.pid === "number" && child.pid > 0 && child.exitCode === null && child.signalCode === null;
}

function taskkillExe() {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR;
  if (sysRoot) {
    const full = path.join(sysRoot, "System32", "taskkill.exe");
    if (isRegularFile(full)) return full;
  }
  return "taskkill";
}

/**
 * Gracefully stop a child, then force-kill its whole tree. Resolves true once the child has exited.
 * POSIX: signal (default SIGINT) -> SIGKILL after graceMs.
 * Windows: close stdin + wait graceMs -> bounded `taskkill /PID <pid> /T /F` only while still alive.
 */
export function killProcessTree(child, { graceMs = 1500, signal = "SIGINT", hardMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!child || !isAlive(child)) return resolve(true);
    let done = false;
    const timers = [];
    const finish = (ok) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      child.removeListener("exit", onExit);
      child.removeListener("close", onExit);
      resolve(ok);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
    child.once("close", onExit);
    const timer = (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      timers.push(t);
      return t;
    };
    const force = () => {
      if (done || !isAlive(child)) return finish(true);
      if (isWin() && child.pid) {
        try {
          const tk = spawn(taskkillExe(), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          tk.on("error", () => { try { child.kill("SIGKILL"); } catch {} });
          const guard = timer(() => { try { tk.kill(); } catch {} }, 4000);
          tk.on("exit", () => {
            clearTimeout(guard);
            if (isAlive(child)) { try { child.kill("SIGKILL"); } catch {} }
          });
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
      } else {
        try { child.kill("SIGKILL"); } catch {}
      }
    };
    if (isWin()) {
      try {
        if (child.stdin && child.stdin.listenerCount("error") === 0) child.stdin.on("error", () => {});
        child.stdin?.end();
      } catch {}
    } else {
      try { child.kill(signal); } catch {}
    }
    timer(force, Math.max(0, graceMs));
    timer(() => finish(!isAlive(child)), Math.max(0, graceMs) + hardMs);
  });
}

// ---------------------------------------------------------------------------
// Shared helpers: JSONL parsing, temp prompt files, scoped env
// ---------------------------------------------------------------------------

/**
 * Line-buffered JSONL parser with a bounded buffer. Call flush() before evaluating exit status
 * so a trailing line without "\n" is not lost. Over-long lines are dropped (not buffered forever).
 */
export function createJsonlParser(onMessage, { maxBuffer = 16 * 1024 * 1024, onError = null } = {}) {
  let buf = "";
  let discarding = false;
  const emitLine = (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch (err) { try { onError?.(err, t); } catch {} return; }
    onMessage(msg);
  };
  return {
    push(chunk) {
      let s = typeof chunk === "string" ? chunk : String(chunk);
      for (let nl; (nl = s.indexOf("\n")) !== -1; ) {
        const head = s.slice(0, nl);
        s = s.slice(nl + 1);
        if (discarding) {
          discarding = false;
          buf = "";
          continue;
        }
        const line = buf + head;
        buf = "";
        emitLine(line);
      }
      if (discarding) return;
      buf += s;
      if (buf.length > maxBuffer) {
        buf = "";
        discarding = true;
      }
    },
    flush() {
      const tail = buf;
      buf = "";
      const wasDiscarding = discarding;
      discarding = false;
      if (!wasDiscarding && tail.trim()) emitLine(tail);
    },
    get buffered() {
      return buf.length;
    },
  };
}

/** Prompt-size threshold above which instructions go through a temp file instead of argv. */
export function promptFileThreshold() {
  return isWin() ? 4000 : 6000;
}

/** Write a private (0600) temp prompt file under <sessionDir>/prompts. Returns the absolute path. */
export function writeTempPromptFile(sessionDir, prefix, text) {
  const dir = path.join(sessionDir || os.tmpdir(), "prompts");
  fs.mkdirSync(dir, { recursive: true });
  const safePrefix = String(prefix || "prompt").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60);
  const file = path.join(dir, `${safePrefix}-${process.pid}-${crypto.randomBytes(6).toString("hex")}.txt`);
  fs.writeFileSync(file, String(text ?? ""), { encoding: "utf8", mode: 0o600, flag: "wx" });
  return file;
}

export function cleanupTempFile(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch {}
}

const FOREIGN_PROVIDER_ENV = Object.freeze([
  "OPENAI_API_KEY", "OPENAI_ORG_ID", "OPENAI_ORGANIZATION", "OPENAI_PROJECT",
  "DEEPSEEK_API_KEY", "HF_TOKEN", "HUGGINGFACE_API_KEY", "HUGGINGFACE_HUB_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACEHUB_API_TOKEN",
  "LOCAL_LLM_API_KEY",
  "GEMINI_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY",
  "CEREBRAS_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "PERPLEXITY_API_KEY", "COHERE_API_KEY",
]);

function deleteEnvKey(env, key) {
  if (!isWin()) {
    delete env[key];
    return;
  }
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) delete env[k];
  }
}

/**
 * Child environment. Preserves all OS/Windows vars (PATH, SystemRoot, APPDATA, USERPROFILE, etc.).
 * Claude children never inherit unrelated provider secrets; the swarm bridge credentials are only
 * present when explicitly supplied through extraEnv.
 */
export function scopedChildEnv(harness, extraEnv = null) {
  const env = { ...process.env };
  deleteEnvKey(env, "SWARM_BRIDGE_SOCK");
  deleteEnvKey(env, "SWARM_BRIDGE_TOKEN");
  if (harness === "claude") {
    for (const k of FOREIGN_PROVIDER_ENV) deleteEnvKey(env, k);
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof k !== "string" || !k) continue;
      deleteEnvKey(env, k);
      if (v !== undefined && v !== null) env[k] = String(v);
    }
  }
  return env;
}
