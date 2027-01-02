import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { providerRedactor, redactSecrets } from "../providers.mjs";
import { ClaudeDriver } from "./claude-driver.mjs";
import { DshDriver } from "./dsh-driver.mjs";
import { GeminiDriver } from "./gemini-driver.mjs";
import { GrokDriver } from "./grok-driver.mjs";
import { PiRpcDriver } from "./pi-rpc-driver.mjs";

export const HARNESS_IDS = Object.freeze(["codex", "claude", "pi", "omp", "dsh", "gemini", "grok"]);
export const HARNESSES = HARNESS_IDS;

export const HARNESS_META = Object.freeze({
  codex: { id: "codex", label: "Codex", bin: "codex", envBin: "CODEX_BIN", supportsSteer: true },
  claude: { id: "claude", label: "Claude", bin: "claude", envBin: "CLAUDE_BIN", supportsSteer: true },
  pi: { id: "pi", label: "Pi", bin: "pi", envBin: "PI_BIN", supportsSteer: true },
  omp: { id: "omp", label: "OMP", bin: "omp", envBin: "OMP_BIN", supportsSteer: true },
  dsh: { id: "dsh", label: "DSH", bin: "dsh", envBin: "DSH_BIN", supportsSteer: false },
  gemini: { id: "gemini", label: "Gemini", bin: "gemini", envBin: "CODEX_SWARM_GEMINI_BIN", supportsSteer: false },
  grok: { id: "grok", label: "Grok", bin: "grok", envBin: "CODEX_SWARM_GROK_BIN", supportsSteer: false },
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
  grok: "grok",
  "grok-cli": "grok",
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
  if (id === "grok") return new GrokDriver(opts);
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
  const { windowsJob, watchSessions, ...options } = opts;
  const launch = !isWin()
    ? (cmd, argv, spawnOpts) => spawnPosixGroup(cmd, argv, spawnOpts, watchSessions)
    : windowsJob ? spawnWindowsJob : spawn;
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

// Natural exit, interruption and close can race. Keep a verified stop cached
// so a later cleanup never signals a recycled PID. A failed stop is retryable.
function trackWorkerJob(child, terminate) {
  let pending;
  const stop = (options = {}) => pending ??= terminate(options).catch(() => false).then((ok) => {
    if (!ok) pending = null;
    return ok;
  });
  workerJobs.set(child, stop);
  // Descendants can keep the stdio pipes open after the leader exits. Start
  // teardown on exit, before the ChildProcess can emit close.
  child.once("exit", () => { void stop(); });
  child.once("error", () => { void stop(); });
  return () => Boolean(pending);
}

// Grok starts terminal and MCP tools in separate sessions. An inherited
// pipe stays open if the CLI crashes and those tools outlive its group.
// Grok uses fd 3 for shell control. Keep the extra descriptor clear of it.
const SESSION_FD = 9;

function watchChildSessions(child) {
  const pipe = child.stdio[SESSION_FD];
  pipe.on("error", () => {});
  pipe.resume();
  const descriptor = (pid) => {
    try { return fs.statSync(`/proc/${pid}/fd/${SESSION_FD}`); } catch { return null; }
  };
  const marker = process.platform === "linux" ? descriptor(child.pid) : null;
  const ownsPipe = (pid) => {
    const stat = descriptor(pid);
    return stat?.isSocket() && stat.ino === marker.ino && stat.dev === marker.dev;
  };
  return {
    get open() { return !pipe.readableEnded && !pipe.destroyed; },
    // Only scan on escalation. Match the child end of this private socket,
    // even when a new session has already been reparented. If identification
    // fails, the open pipe still prevents a successful stop.
    collect(groups) {
      if (!marker?.isSocket() || !this.open) return;
      for (const pid of fs.readdirSync("/proc")) {
        if (!/^[1-9]\d*$/.test(pid) || !ownsPipe(pid)) continue;
        let stat;
        try { stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); } catch { continue; }
        // /proc/PID/stat begins with pid, (comm), state, ppid, pgrp.
        const group = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
        if (Number.isSafeInteger(group) && group > 1 && group !== process.pid && ownsPipe(pid)) groups.add(group);
      }
    },
  };
}

function spawnPosixGroup(command, args, options, watchSessions) {
  const opts = { ...options, detached: true };
  if (watchSessions) {
    opts.stdio = [...options.stdio, ...Array(SESSION_FD - options.stdio.length).fill("ignore"), "pipe"];
  }
  const child = spawn(command, args, opts);
  const pid = child.pid;
  // Only a successfully spawned session leader gives us an owned group.
  // Never pass 0 or -1 to kill, even on a failed spawn.
  if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
    const groups = new Set([pid]);
    const sessions = watchSessions ? watchChildSessions(child) : null;
    trackWorkerJob(child, async ({ signal = "SIGTERM", graceMs = 1500, hardMs = 5000 }) => {
      const signalGroups = (sig) => {
        for (const group of groups) {
          try { process.kill(-group, sig); }
          catch (error) {
            if (error.code !== "ESRCH") throw error;
            groups.delete(group);
          }
        }
      };
      const waitForGroups = async (ms) => {
        const deadline = Date.now() + Math.max(0, ms);
        for (;;) {
          for (const group of groups) if (pidGone(-group)) groups.delete(group);
          if (!groups.size && !sessions?.open) return true;
          if (Date.now() >= deadline) return false;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      signalGroups(signal);
      if (await waitForGroups(graceMs)) return true;
      sessions?.collect(groups);
      signalGroups("SIGKILL");
      return waitForGroups(hardMs);
    });
  }
  return child;
}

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
  let host, ready, lines, closed;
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
      closed = new Promise((resolve) => host.once("close", resolve));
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
      if (await receive(timeoutMs, timeoutMs + 1000) !== "stopped") return false;
      // PowerShell still owns Add-Type scratch files until it has exited.
      await closed;
      return true;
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
  const stopping = trackWorkerJob(launcher, ({ hardMs = 15_000 }) => job.stop(hardMs));
  if (launcher.pid) {
    const release = () => {
      // Cancellation can arrive while the PowerShell owner is assigning the
      // Job. Leave the gate closed when a stop has already been requested.
      if (stopping() || !launcher.connected) return;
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

/** Wait for the owned Job or process group even after its leader exited. */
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
  if (stopJob) return stopJob({ graceMs, signal, hardMs });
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

const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value);

export function normalizeCliUsage(stats) {
  if (!isRecord(stats)) return null;
  const count = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const inputTokens = count(stats.input_tokens ?? stats.inputTokens ?? stats.prompt_tokens ?? stats.promptTokens ?? stats.input);
  const outputTokens = count(stats.output_tokens ?? stats.outputTokens ?? stats.completion_tokens ?? stats.completionTokens ?? stats.output);
  return {
    inputTokens, outputTokens,
    cachedInputTokens: count(stats.cached ?? stats.cached_input_tokens ?? stats.cachedInputTokens ?? stats.cache_read_input_tokens ?? stats.input_tokens_details?.cached_tokens),
    cacheCreationTokens: count(stats.cache_creation_input_tokens ?? stats.cache_write_input_tokens ?? stats.cacheCreationTokens ?? stats.cache_creation_tokens),
    reasoningOutputTokens: count(stats.thoughts ?? stats.reasoning_tokens ?? stats.reasoningOutputTokens ?? stats.reasoningTokens ?? stats.output_tokens_details?.reasoning_tokens),
    totalTokens: count(stats.total_tokens ?? stats.totalTokens) || inputTokens + outputTokens,
  };
}

function cliError(value, label) {
  const detail = value?.error ?? value;
  const message = redactSecrets(String(detail?.message || value?.message || (typeof detail === "string" && detail) || label + " turn failed"));
  const hint = [detail?.code, detail?.type, value?.code, value?.status, message].join(" ");
  let info;
  if (/safety|blocked by policy|policy[_ -]?(?:blocked|violation)|prohibited[_ ]content|cyber[_ ]?policy/i.test(hint)) info = "safetyPolicy";
  else if (/auth[_ -]?(?:error|failed)|api[_ -]?key|unauthenticated|unauthorized|authentication|permission[_ ]denied|not logged in|\b40[13]\b/i.test(hint)) info = "authentication_error";
  else if (/daily|per day|insufficient[_ ]quota|usage limit|out of credits/i.test(hint)) info = "usageLimitExceeded";
  else if (/rate[_ -]?limit|too many requests|per minute|per second|retry (?:in|after)/i.test(hint)) info = "rateLimitExceeded";
  else if (/quota|billing|usage cap|insufficient[_ -]?(?:balance|credits)/i.test(hint)) info = "usageLimitExceeded";
  else if (/resource[_ ]exhausted|\b429\b/i.test(hint)) info = "rateLimitExceeded";
  else if (/\b50[0234]\b|unavailable|overloaded/i.test(hint)) info = "serverOverloaded";
  return { message, ...(info ? { code: info, codexErrorInfo: info } : {}) };
}

function toolItem(id, name, args) {
  const kind = name.toLowerCase();
  const ids = { id, itemId: id, toolCallId: id };
  if (["run_shell_command", "run_terminal_cmd", "run_terminal_command", "shell_command", "shell", "bash", "exec_command", "terminal"].includes(kind)) {
    return { ...ids, type: "commandExecution", command: String(args.command ?? args.cmd ?? "") };
  }
  if (["write_file", "replace", "edit_file", "edit", "write", "apply_patch"].includes(kind)) {
    const file = args.file_path ?? args.path ?? args.filePath;
    return { ...ids, type: "fileChange", changes: file ? [{ path: String(file), kind: "update" }] : [] };
  }
  return { ...ids, type: "dynamicToolCall", tool: name, arguments: args };
}

// Keep protocol parsing independent of process teardown. The CLI may send
// multiple deltas, a full message snapshot, or a final line without a newline.
function createTurnStream({ harness, label, createParser, onEvent, onAccepted, threadId, model, scrub }) {
  const tools = new Map();
  let nextId = 0;
  let text = "";
  let messageId = harness + "-0";
  let messageCount = 0;
  let pendingInit = null;
  let deltas = scrub.stream();
  const state = { threadId, resolvedModel: model, accepted: false, finalAnswer: "", usage: null, error: null, receivedResult: false };
  const emit = (event) => onEvent?.(event);
  // init only identifies a candidate session. A CLI can fail before it
  // consumes the prompt, in which case the last confirmed session stays intact.
  const confirmSession = () => {
    if (!state.accepted || !pendingInit) return;
    const { sessionId, model } = pendingInit;
    pendingInit = null;
    if (model) state.resolvedModel = model;
    if (sessionId) {
      state.threadId = sessionId;
      emit({ type: "threadStarted", threadId: sessionId, model: state.resolvedModel });
    } else if (model) emit({ type: "resolvedModel", model });
  };
  const accept = () => {
    if (state.accepted) return;
    state.accepted = true;
    onAccepted?.();
    confirmSession();
  };
  const emitDelta = (delta) => { if (delta) emit({ type: "delta", itemId: messageId, delta }); };
  const flushMessage = (final) => {
    emitDelta(deltas.flush());
    if (text.trim()) {
      const safe = scrub(text);
      if (final) state.finalAnswer = safe;
      emit({ type: "item", phase: "completed", item: {
        id: messageId, type: "agentMessage", phase: final ? "final_answer" : "commentary", text: safe,
      } });
    }
    text = "";
    messageId = harness + "-" + (++messageCount);
  };

  const parser = createParser((msg) => {
    if (!isRecord(msg) || state.receivedResult) return;
    switch (msg.type) {
      case "init": {
        pendingInit = {
          model: msg.model ? scrub(String(msg.model)) : null,
          sessionId: msg.session_id ? scrub(String(msg.session_id)) : null,
        };
        confirmSession();
        break;
      }
      case "message": {
        if (msg.role === "user") { accept(); break; }
        if (msg.role !== "assistant" || typeof msg.content !== "string" || !msg.content) break;
        accept();
        if (msg.delta === true) {
          text += msg.content;
          emitDelta(deltas.push(msg.content));
        } else {
          text = msg.content;
          deltas = scrub.stream();
        }
        break;
      }
      case "tool_use": {
        accept();
        flushMessage(false);
        const id = String(msg.tool_id ?? msg.id ?? ("tool-" + (++nextId)));
        const params = msg.parameters ?? msg.args ?? msg.input ?? {};
        const args = isRecord(params) ? JSON.parse(JSON.stringify(params, (_k, v) => typeof v === "string" ? scrub(v) : v)) : {};
        const item = toolItem(scrub(id), scrub(String(msg.tool_name ?? msg.name ?? "tool")), args);
        tools.set(id, item);
        emit({ type: "item", phase: "started", item });
        break;
      }
      case "tool_result": {
        accept();
        const id = String(msg.tool_id ?? msg.id ?? tools.keys().next().value ?? ("tool-" + (++nextId)));
        const item = tools.get(id) || toolItem(scrub(id), String(msg.tool_name || "tool"), {});
        tools.delete(id);
        const success = !msg.error && !["error", "failed", "failure"].includes(msg.status);
        const raw = msg.output ?? msg.error?.message ?? msg.error ?? "";
        const output = scrub(typeof raw === "string" ? raw : JSON.stringify(raw));
        const result = { ...item, success, status: success ? "completed" : "failed" };
        if (item.type === "commandExecution") {
          result.aggregatedOutput = output.slice(0, 4000);
          result.exitCode = msg.exit_code ?? msg.exitCode ?? (success ? 0 : 1);
        } else if (item.type === "dynamicToolCall") {
          result.contentItems = [{ type: "text", text: output.slice(0, 400) }];
        }
        emit({ type: "item", phase: "completed", item: result });
        break;
      }
      case "error":
        if (!["warning", "warn", "info"].includes(msg.severity)) state.error = cliError(msg, label);
        break;
      case "result": {
        state.receivedResult = true;
        if (msg.error || ["failed", "error", "failure"].includes(msg.status)) {
          if (msg.error || msg.message || !state.error) state.error = cliError(msg, label);
        } else if (!state.error) accept();
        state.usage = normalizeCliUsage(msg.stats);
        if (state.usage) emit({ type: "usage", usage: state.usage, terminal: true });
        if (!state.accepted) break;
        if (typeof msg.response === "string" && msg.response.trim()) text = msg.response;
        else if (typeof msg.result === "string" && msg.result.trim()) text = msg.result;
        flushMessage(true);
        break;
      }
    }
  });
  return { parser, state };
}
// A CLI protocol supplies its launch parameters and event decoder. The
// launch gate, provisional session, redaction and verified stop are shared.
export function createStreamingDriver({ harness, label, models, buildArgs, prepareSettings, prepareLaunch, parserFactory }) {
  // Stdin-based CLIs use a single optional settings file. File-based CLIs
  // can instead own all their temporary resources in one launch descriptor.
  const prepare = prepareLaunch ?? ((options, env, input) => {
    const args = buildArgs(options);
    const settings = prepareSettings(options, env);
    return { args, stdin: input, cleanup: () => cleanupTempFile(settings) };
  });
  function cleanupLaunch(entry) {
    try {
      entry.cleanup?.();
      entry.cleanup = null;
    } catch (error) {
      // A surviving process can still hold a file open. Preserve the stop
      // failure and its writer lease, then retry cleanup with the next stop.
      if (!entry.killFailed) throw error;
    }
  }
  return class StreamingCliDriver {
    constructor(options = {}) {
      this.harness = harness;
      this.supportsSteer = false;
      this.activeProcs = new Map();
      this._binOpts = { explicit: options[harness + "Bin"], envVar: HARNESS_META[harness].envBin };
      this._resolveBin();
    }

    _resolveBin() {
      this.plan = resolveBinaryPlan(harness, this._binOpts);
      this.bin = this.plan.path || this.plan.requested || harness;
    }

    listModels() {
      return {
        harness: this.harness, defaultModel: null, defaultLabel: "(CLI default)",
        models: models.map((slug) => ({ slug, name: slug, isDefault: false, reasoningLevels: [] })),
      };
    }

    steer() { return false; }

    _stop(entry, { exited = false } = {}) {
      if (entry.killPromise && !entry.killFailed) return entry.killPromise;
      entry.killFailed = false;
      const stop = exited ? finishWorkerJob(entry.child) : killProcessTree(entry.child);
      entry.killPromise = stop.then((stopped) => {
        if (stopped) return true;
        entry.killFailed = true;
        const error = new Error("Could not verify " + label + " process tree termination. Retry worker cleanup before reusing the workspace.");
        error.code = "WORKER_TEARDOWN_FAILED";
        entry.failTeardown(error);
        throw error;
      });
      return entry.killPromise;
    }

    interrupt(workerKey) {
      const entry = this.activeProcs.get(workerKey);
      if (!entry) return Promise.resolve(false);
      entry.interrupted = true;
      // A pending launch sees interrupted before spawning. Let it finish
      // preparing so close() cannot race creation of its temporary files.
      if (!entry.child) return Promise.resolve(entry.preparing).then(() => true, () => true);
      return this._stop(entry);
    }

    async cleanupWorker(workerKey) {
      const entry = this.activeProcs.get(workerKey);
      if (!entry) return;
      try { await this.interrupt(workerKey); }
      finally { cleanupLaunch(entry); }
      if (entry.finished && this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
    }

    async close() {
      await Promise.all([...this.activeProcs.keys()].map((key) => this.cleanupWorker(key)));
    }

    async runTurn(options) {
      const { workerKey, cwd, model = null, threadId = null, pure = false, modelReset = false,
        prompt, instructions, bridgeToken, extraEnv, signal, onEvent, onAccepted } = options;
      const resume = !pure && !modelReset && threadId ? threadId : null;
      const fail = (error) => ({ status: "failed", error: cliError(error, label), threadId: resume, finalAnswer: "", usage: null });
      const canceled = { status: "interrupted", error: null, threadId: resume, finalAnswer: "", usage: null };
      if (signal?.aborted) return canceled;
      if (this.activeProcs.has(workerKey)) return fail(label + " already has a live turn for this worker.");
      this._resolveBin();
      const plan = this.plan;
      if (!plan.available) return fail(label + " CLI is not available: " + plan.reason);
      const input = !resume && instructions ? instructions + "\n\n" + prompt : String(prompt ?? "");
      const env = scopedChildEnv(harness, { ...extraEnv, ...accessEnv(options) });
      const scrub = providerRedactor(env, bridgeToken);
      const { parser, state } = createTurnStream({ harness, label, createParser: parserFactory || createJsonlParser, onEvent, onAccepted, threadId: resume, model, scrub });
      const entry = { child: null, interrupted: false, killPromise: null, killFailed: false, finished: false };
      this.activeProcs.set(workerKey, entry);
      // runTurn awaits the same stop promise before it can release the worker.
      const abort = () => { void this.interrupt(workerKey).catch(() => {}); };
      try {
        entry.preparing = Promise.resolve(prepare(options, env, input));
        const launch = await entry.preparing;
        entry.preparing = null;
        entry.cleanup = launch.cleanup;
        if (entry.interrupted || signal?.aborted) return canceled;
        const child = spawnResolved(plan, launch.args, {
          cwd, env, windowsJob: true, watchSessions: launch.watchSessions, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        });
        entry.child = child;
        let stderr = "";
        const diagnostics = scrub.stream();
        let inputError = null;
        const exited = new Promise((resolve) => {
          entry.failTeardown = (error) => resolve({ error });
          child.once("error", (error) => resolve({ error }));
          // Surface an unverifiable stop even if a surviving process holds
          // stdout open. Successful turns still drain through close.
          child.once("exit", () => { void this._stop(entry, { exited: true }).catch(() => {}); });
          child.once("close", (code, sig) => resolve({ code, sig }));
        });
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          if (entry.finished || (inputError && !state.accepted)) return;
          try { parser.push(chunk); }
          catch (error) {
            state.error = cliError(error, label);
            void this._stop(entry).catch(() => {});
          }
        });
        child.stderr.on("data", (chunk) => { stderr = (stderr + diagnostics.push(chunk)).slice(-8000); });
        child.stdin.on("error", (error) => { inputError = error; });
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        else child.stdin.end(launch.stdin);
        const { code, sig, error } = await exited;
        await (entry.killPromise || this._stop(entry, { exited: true }));
        if (!inputError || state.accepted) parser.flush();
        stderr += diagnostics.flush();
        const interrupted = entry.interrupted || signal?.aborted;
        if (!interrupted && !state.error && (error || code !== 0 || !state.receivedResult)) {
          state.error = cliError(error || scrub(stderr.trim()) || inputError ||
            (label + " exited without a successful result (exit " + (sig || code) + ")."), label);
        }
        if (state.error) state.error.message = scrub(state.error.message);
        return {
          status: interrupted ? "interrupted" : state.error ? "failed" : "completed",
          error: interrupted ? null : state.error, threadId: state.threadId, resolvedModel: state.resolvedModel,
          accepted: state.accepted, finalAnswer: state.finalAnswer, usage: state.usage,
        };
      } catch (error) {
        if (error.code === "WORKER_TEARDOWN_FAILED") {
          return { ...fail(error), error: { code: error.code, message: error.message } };
        }
        if (entry.child) await this.interrupt(workerKey);
        return fail(scrub(error?.message || String(error)));
      } finally {
        signal?.removeEventListener("abort", abort);
        entry.finished = true;
        cleanupLaunch(entry);
        // A failed tree stop keeps its handle for explicit cleanup/close retry.
        if (!entry.killFailed && this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
      }
    }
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
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY",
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

/** JSON keeps paths with spaces, commas and platform delimiters intact. */
export function accessEnv({ allowInternet, extraDirs } = {}) {
  return {
    CODEX_SWARM_ALLOW_INTERNET: allowInternet == null ? null : allowInternet ? "1" : "0",
    CODEX_SWARM_EXTRA_DIRS: JSON.stringify(extraDirs ?? []),
  };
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
  if (harness === "gemini" || harness === "grok" || harness === "xai") {
    // Apply after the merge so a caller's extra provider env cannot reintroduce unrelated credentials.
    const google = harness === "gemini";
    const apiKey = google ? null : env.XAI_API_KEY?.trim() || env.GROK_API_KEY?.trim();
    for (const key of FOREIGN_PROVIDER_ENV) {
      if (!google || (key !== "GEMINI_API_KEY" && key !== "GOOGLE_API_KEY")) delete env[key];
    }
    if (apiKey) env.XAI_API_KEY = apiKey;
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_SYSTEM_MD"]) delete env[key];
  }
  return env;
}
