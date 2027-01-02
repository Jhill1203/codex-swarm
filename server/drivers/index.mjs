import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ClaudeDriver } from "./claude-driver.mjs";
import { DshDriver } from "./dsh-driver.mjs";
import { GeminiDriver } from "./gemini-driver.mjs";
import { PiRpcDriver } from "./pi-rpc-driver.mjs";

export const HARNESS_IDS = Object.freeze(["codex", "claude", "pi", "omp", "dsh", "gemini"]);
export const HARNESSES = HARNESS_IDS;

export const HARNESS_META = Object.freeze({
  codex: { id: "codex", label: "Codex", bin: "codex", envBin: "CODEX_BIN", supportsSteer: true },
  claude: { id: "claude", label: "Claude", bin: "claude", envBin: "CLAUDE_BIN", supportsSteer: true },
  pi: { id: "pi", label: "Pi", bin: "pi", envBin: "PI_BIN", supportsSteer: true },
  omp: { id: "omp", label: "OMP", bin: "omp", envBin: "OMP_BIN", supportsSteer: true },
  dsh: { id: "dsh", label: "DSH", bin: "dsh", envBin: "DSH_BIN", supportsSteer: false },
  gemini: { id: "gemini", label: "Gemini", bin: "gemini", envBin: "CODEX_SWARM_GEMINI_BIN", supportsSteer: false },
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
  gemini: "gemini",
  "gemini-cli": "gemini",
});

export function normalizeHarness(raw, fallback = "codex") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESSES.join(", ")}.`);
  const key = raw.trim().toLowerCase();
  const resolved = Object.hasOwn(HARNESS_ALIASES, key) ? HARNESS_ALIASES[key] : null;
  if (!resolved) throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESSES.join(", ")}.`);
  return resolved;
}

/** External harnesses only. Codex uses AppServerClient or runPureExecTurn. */
export function createDriver(harness, opts = {}) {
  const id = normalizeHarness(harness);
  if (id === "claude") return new ClaudeDriver(opts);
  if (id === "dsh") return new DshDriver(opts);
  if (id === "gemini") return new GeminiDriver(opts);
  if (id === "pi" || id === "omp") return new PiRpcDriver(id, opts);
  throw new Error("Codex is managed by the runtime, not an external driver.");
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
  const { windowsJob, ...options } = opts;
  const launch = isWin() && windowsJob ? spawnWindowsJob : spawn;
  const o = { windowsHide: true, ...options };
  const target = plan.path || plan.requested || plan.name;
  const argv = (args || []).map(String);
  if (!plan.path || !isWin()) {
    if (plan.kind === "node-script" && plan.path) return launch(process.execPath, [plan.path, ...argv], o);
    return launch(target, argv, o);
  }
  if (plan.kind === "node-script") return launch(process.execPath, [plan.path, ...argv], o);
  if (plan.kind === "cmd") {
    const entry = resolveNpmShimEntry(plan.path);
    if (entry) return launch(process.execPath, [entry, ...argv], o);
    const bad = argv.find((a) => !isCmdSafeArg(a));
    if (bad !== undefined) {
      const err = new Error(`Refusing to pass an argument containing quotes, %, or newlines through cmd.exe to ${plan.path}; install a native .exe build instead.`);
      err.code = "CMD_UNSAFE_ARGS";
      throw err;
    }
    const line = `"${[quoteCmdArg(plan.path), ...argv.map(quoteCmdArg)].join(" ")}"`;
    return launch(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/v:off", "/c", line], { ...o, windowsVerbatimArguments: true });
  }
  return launch(target, argv, o);
}

// The launcher waits for an IPC message. Its executable cannot run, fork, or
// detach until Windows has assigned the launcher to our non-breakaway Job.
const WINDOWS_JOB_LAUNCHER = [
  'const { spawn } = require("node:child_process");',
  'process.once("message", ({ command, args, verbatim }) => {',
  '  process.disconnect();',
  '  const target = spawn(command, args, { stdio: "inherit", windowsHide: true, windowsVerbatimArguments: verbatim });',
  '  target.once("error", (e) => { console.error("Worker launch failed (" + e.code + ")."); process.exitCode = 1; });',
  '  target.once("exit", (code) => { process.exitCode = code ?? 1; });',
  '});',
].join("\n");

const workerJobs = new WeakMap();
let kernel32;

function createWindowsJob() {
  const ffi = process.getBuiltinModule?.("node:ffi");
  if (!ffi || !["x64", "arm64"].includes(process.arch)) return createPowerShellJob();
  const ptr = "pointer", uint = "uint32", bool = "int32";
  kernel32 ??= ffi.dlopen("kernel32.dll", {
    CreateJobObjectW: { arguments: [ptr, ptr], return: ptr },
    SetInformationJobObject: { arguments: [ptr, uint, ptr, uint], return: bool },
    AssignProcessToJobObject: { arguments: [ptr, ptr], return: bool },
    TerminateJobObject: { arguments: [ptr, uint], return: bool },
    QueryInformationJobObject: { arguments: [ptr, uint, ptr, uint, ptr], return: bool },
    OpenProcess: { arguments: [uint, bool, uint], return: ptr },
    CloseHandle: { arguments: [ptr], return: bool },
  });
  const api = kernel32.functions;
  const handle = api.CreateJobObjectW(0n, 0n);
  if (!handle) throw new Error("Could not create a Windows worker Job.");
  // 64-bit JOBOBJECT_EXTENDED_LIMIT_INFORMATION. The first two fields are
  // LARGE_INTEGER time limits followed by the DWORD LimitFlags.
  const limits = Buffer.alloc(144);
  limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (!api.SetInformationJobObject(handle, 9, limits, limits.length)) {
    api.CloseHandle(handle);
    throw new Error("Could not configure the Windows worker Job.");
  }
  let closed = false;
  const accounting = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
  const count = () => {
    if (!api.QueryInformationJobObject(handle, 1, accounting, accounting.length, 0n)) return null;
    return accounting.readUInt32LE(40); // ActiveProcesses
  };
  return {
    assign(pid) {
      const target = api.OpenProcess(0x0101, 0, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
      if (!target) throw new Error("Could not open the Windows worker launcher.");
      try {
        if (!api.AssignProcessToJobObject(handle, target)) throw new Error("Could not assign the Windows worker Job.");
      } finally { api.CloseHandle(target); }
    },
    async stop(timeoutMs) {
      if (closed) return true;
      const deadline = Date.now() + timeoutMs;
      let active = count();
      if (active === null) return false;
      if (active && !api.TerminateJobObject(handle, 1)) return false;
      while (active) {
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 15));
        active = count();
        if (active === null) return false;
      }
      closed = Boolean(api.CloseHandle(handle));
      return closed;
    },
  };
}

// Older Node releases have no node:ffi. Keep the same launch barrier and
// verification protocol with a private Windows PowerShell 5.1 Job owner.
// Its stdin carries only a PID and timeouts, never a command or credentials.
const JOB_OWNER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SwarmJob {
  [DllImport("kernel32.dll")] public static extern IntPtr CreateJobObjectW(IntPtr sa, IntPtr name);
  [DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int type, byte[] info, int len);
  [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll")] public static extern bool QueryInformationJobObject(IntPtr job, int type, [Out] byte[] info, int len, IntPtr size);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int access, bool inherit, int id);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
'@
$zero = [IntPtr]::Zero
$job = [SwarmJob]::CreateJobObjectW($zero, $zero)
if ($job -eq $zero) { exit 1 }
$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$limits = [byte[]]::new($size)
$limits[17] = 32
if (![SwarmJob]::SetInformationJobObject($job, 9, $limits, $size)) { exit 1 }
$worker = [SwarmJob]::OpenProcess(257, $false, [int][Console]::ReadLine())
if ($worker -eq $zero) { exit 1 }
try {
  if (![SwarmJob]::AssignProcessToJobObject($job, $worker)) { exit 1 }
} finally { [void][SwarmJob]::CloseHandle($worker) }
[Console]::WriteLine('ready')
$stats = [byte[]]::new(48)
while ($null -ne ($line = [Console]::ReadLine())) {
  $time = [Diagnostics.Stopwatch]::StartNew()
  [void][SwarmJob]::TerminateJobObject($job, 1)
  do {
    if (![SwarmJob]::QueryInformationJobObject($job, 1, $stats, 48, $zero)) { break }
    if ([BitConverter]::ToUInt32($stats, 40) -eq 0) {
      if ([SwarmJob]::CloseHandle($job)) { [Console]::WriteLine('stopped'); exit 0 }
      break
    }
    [Threading.Thread]::Sleep(15)
  } while ($time.ElapsedMilliseconds -lt [int]$line)
  [Console]::WriteLine('failed')
}
`;

function createPowerShellJob() {
  let host, ready, lines;
  const receive = async (request, timeout) => {
    if (!host?.stdin.writable) return null;
    host.stdin.write(String(request) + "\n");
    let timer;
    try {
      const result = await Promise.race([
        lines.next(),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeout); }),
      ]);
      if (!result) host.stdin.end();
      return result?.value;
    } finally { clearTimeout(timer); }
  };
  return {
    assign(pid) {
      const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const systemKeys = ["SystemRoot", "WINDIR", "SystemDrive", "PATH", "ProgramData", "USERPROFILE", "TEMP", "TMP"];
      host = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", JOB_OWNER_SCRIPT], {
        windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
        env: Object.fromEntries(systemKeys.map((key) => [key, process.env[key]])),
      });
      host.on("error", () => host.stdout.destroy());
      host.stdin.on("error", () => {});
      lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
      ready = receive(pid, 30_000).then((reply) => {
        if (reply !== "ready") throw new Error("Could not assign the Windows worker Job using PowerShell.");
      });
      return ready;
    },
    async stop(timeoutMs) {
      if (!ready) return true;
      try { await ready; } catch { return true; } // launch gate never opened
      return await receive(timeoutMs, timeoutMs + 1000) === "stopped";
    },
  };
}

function spawnWindowsJob(command, args, options) {
  const job = createWindowsJob();
  const { windowsVerbatimArguments: verbatim = false, ...opts } = options;
  let launcher;
  try {
    launcher = spawn(process.execPath, ["-e", WINDOWS_JOB_LAUNCHER], { ...opts, stdio: ["pipe", "pipe", "pipe", "ipc"] });
  } catch (error) {
    // No launch message was sent. The gated process cannot start a worker.
    void job.stop(1000);
    throw error;
  }
  let pending;
  const stop = (timeoutMs = 15_000) => pending ??= job.stop(timeoutMs).catch(() => false).then((ok) => {
    if (!ok) pending = null; // keep the handle available for a cleanup retry
    return ok;
  });
  workerJobs.set(launcher, stop);
  // A normal root exit may also leave detached descendants holding pipes.
  launcher.once("exit", () => { void stop(); });
  launcher.once("error", () => { void stop(); });
  if (launcher.pid) {
    const release = () => {
      // Cancellation can arrive while the PowerShell owner is assigning the
      // Job. Leave the gate closed when a stop has already been requested.
      if (pending || !launcher.connected) return;
      launcher.send({ command, args, verbatim }, (error) => {
        if (error && launcher.connected) launcher.disconnect();
      });
    };
    const denied = (error) => {
      if (launcher.connected) launcher.disconnect();
      launcher.emit("error", error);
    };
    try {
      const assigned = job.assign(launcher.pid);
      if (assigned) assigned.then(release, denied);
      else release();
    } catch (error) {
      queueMicrotask(() => denied(error));
    }
  }
  return launcher;
}

/** Wait for the owned Job even if the CLI and its immediate parent exited. */
export function finishWorkerJob(child) {
  return workerJobs.get(child)?.() ?? Promise.resolve(true);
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

function pidGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}

function runTreeTool(exe, args, deadline) {
  return new Promise((resolve) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return resolve(null);
    const tool = spawn(exe, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout });
    let output = "";
    tool.stdout.setEncoding("utf8");
    tool.stdout.on("data", (chunk) => { output += chunk; });
    tool.once("error", () => resolve(null));
    tool.once("close", (code) => resolve({ code, output }));
  });
}

// A parent may exit between spawn(taskkill) and its process snapshot. Windows
// keeps ParentProcessId on surviving children. Query only our former parent's
// direct children and never target a recycled parent PID.
async function orphanedChildren(pid, deadline) {
  if (!pidGone(pid)) return null;
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const query = `$ErrorActionPreference='Stop'; ([System.Management.ManagementObjectSearcher]::new('SELECT ProcessId FROM Win32_Process WHERE ParentProcessId=${pid}')).Get() | ForEach-Object { $_.ProcessId }`;
  const result = await runTreeTool(shell, ["-NoProfile", "-NonInteractive", "-Command", query], deadline);
  if (result?.code !== 0 || !pidGone(pid)) return null;
  const children = result.output.trim().split(/\s+/).filter(Boolean).map(Number);
  return children.every((id) => Number.isSafeInteger(id) && id > 0 && id !== process.pid) ? children : null;
}

async function stopWindowsTree(child, hardMs) {
  const deadline = Date.now() + hardMs;
  const reported = new Set([child.pid]);
  const stop = async (pid, exited = false) => {
    // Start /T immediately, before closing stdin can make the root disappear.
    // Await taskkill itself even if the ChildProcess has already emitted exit.
    if (!exited) {
      const result = await runTreeTool(taskkillExe(), ["/PID", String(pid), "/T", "/F"], deadline);
      if (!result || result.code === null) return false;
      for (const line of result.output.split(/\r?\n/)) {
        const match = /\bPID\s+(\d+)/i.exec(line);
        if (match) reported.add(Number(match[1]));
      }
      if (result.code === 0) return true;
    }
    const survivors = await orphanedChildren(pid, deadline);
    if (!survivors) return false;
    for (const id of survivors) {
      reported.add(id);
      if (!await stop(id)) return false;
    }
    return true;
  };
  if (!await stop(child.pid, !isAlive(child))) return false;
  while (isAlive(child) || ![...reported].every(pidGone)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

/** Resolve true only after termination has been verified. */
export function killProcessTree(child, { graceMs = 1500, signal = "SIGINT", hardMs = isWin() ? 15_000 : 5000 } = {}) {
  const stopJob = workerJobs.get(child);
  if (stopJob) return stopJob(hardMs);
  if (!child?.pid) return Promise.resolve(true);
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0 || child.pid === process.pid) return Promise.resolve(false);
  if (isWin()) return stopWindowsTree(child, Math.max(0, graceMs) + hardMs).catch(() => false);
  return new Promise((resolve) => {
    if (!isAlive(child)) return resolve(true);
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
      try { child.kill("SIGKILL"); } catch {}
    };
    try { child.kill(signal); } catch {}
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
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY",
  "CEREBRAS_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "PERPLEXITY_API_KEY", "COHERE_API_KEY",
]);

// Windows' process.env is case-insensitive but an object copy is not. Give
// both the inherited and override keys one spelling before using either.
function canonicalEnvKey(key) {
  if (!isWin()) return key;
  const upper = key.toUpperCase();
  if (upper === "PROGRAMDATA") return "ProgramData";
  if (upper === "SYSTEMROOT") return "SystemRoot";
  if (upper === "COMSPEC") return "ComSpec";
  return upper;
}

/**
 * Child environment. Preserves all OS/Windows vars (PATH, SystemRoot, APPDATA, USERPROFILE, etc.).
 * Swarm bridge credentials are only present when explicitly supplied through extraEnv.
 */
export function scopedChildEnv(harness, extraEnv = null) {
  const env = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [canonicalEnvKey(k), v]));
  delete env.SWARM_BRIDGE_SOCK;
  delete env.SWARM_BRIDGE_TOKEN;
  if (harness === "claude") {
    for (const key of FOREIGN_PROVIDER_ENV) delete env[key];
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof k !== "string" || !k) continue;
      const key = canonicalEnvKey(k);
      if (v === undefined || v === null) delete env[key];
      else env[key] = String(v);
    }
  }
  if (harness === "gemini") {
    // Apply after the merge so a caller's extra provider env cannot reintroduce unrelated credentials.
    for (const key of FOREIGN_PROVIDER_ENV) {
      if (key !== "GEMINI_API_KEY" && key !== "GOOGLE_API_KEY") delete env[key];
    }
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_SYSTEM_MD"]) delete env[key];
  }
  return env;
}
