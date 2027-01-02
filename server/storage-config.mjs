import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const DATA_FOLDER = "codex-swarm-data";
const GB = 1024 ** 3;

export function defaultStorageConfigPath(pluginRoot = PLUGIN_ROOT) {
  return process.env.CODEX_SWARM_STORAGE_CONFIG || path.join(pluginRoot, "storage-config.json");
}

export function getSystemDrive() {
  if (process.platform !== "win32") return null;
  const letter = /^[a-z]/i.exec(process.env.SystemDrive || "C:")?.[0] || "C";
  return letter.toUpperCase() + ":";
}

export function isPathOnSystemDrive(targetPath, systemDrive = getSystemDrive()) {
  if (!systemDrive || typeof targetPath !== "string") return false;
  const root = path.win32.parse(targetPath.replace(/^[\\/]{2}\?[\\/]/, "")).root;
  return root.slice(0, 2).toUpperCase() === systemDrive.toUpperCase();
}

function gigabytes(bytes) {
  return Number((bytes / GB).toFixed(2));
}

export function detectStorageDrives({
  platform = process.platform, statfs = fs.statfsSync, exists = fs.existsSync, systemDrive = getSystemDrive(),
} = {}) {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const roots = windows ? Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => letter + ":\\") : ["/"];
  const drives = [];
  for (const root of roots) {
    try {
      if (!exists(root)) continue;
      const stats = statfs(root);
      const blockSize = Number(stats.bsize);
      const totalBytes = blockSize * Number(stats.blocks);
      const freeBytes = Math.max(0, blockSize * Number(stats.bavail ?? stats.bfree));
      if (blockSize <= 0 || totalBytes <= 0 || !Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) continue;

      const home = windows ? root : os.homedir();
      const suggestedDataDir = paths.join(paths.isAbsolute(home) ? home : root, DATA_FOLDER);
      drives.push({
        drive: windows ? root.slice(0, 2) : root, root,
        freeBytes, totalBytes, freeGB: gigabytes(freeBytes), totalGB: gigabytes(totalBytes),
        isSystemDrive: windows && isPathOnSystemDrive(root, systemDrive || "C:"),
        recommended: false, suggestedDataDir, suggestedWorktreesDir: paths.join(suggestedDataDir, "worktrees"),
      });
    } catch {
      // Removable media and inaccessible volumes can disappear between probes.
    }
  }
  drives.sort((a, b) => Number(a.isSystemDrive) - Number(b.isSystemDrive) || b.freeBytes - a.freeBytes);
  const best = drives.find((d) => !d.isSystemDrive && d.freeBytes > 0);
  if (best) best.recommended = true;
  return drives;
}

function normalizeDrive(drive) {
  if (drive === null) return null;
  const match = typeof drive === "string" && /^([a-z])(?::[\\/]?)?$/i.exec(drive.trim());
  if (!match) throw new Error('Invalid drive. Use a Windows drive letter such as "F:".');
  return match[1].toUpperCase() + ":";
}

function normalizeDirectory(value, name, paths) {
  if (value === null) return null;
  // Windows also considers a single leading slash absolute, but it depends on the current drive.
  if (typeof value !== "string" || !paths.isAbsolute(value)
      || (paths === path.win32 && paths.parse(value).root.length === 1)) {
    throw new Error(`${name} must be an absolute path.`);
  }
  if (value.includes("\0") || value.split(/[\\/]/).some((part) => part.trimEnd() === "..")) {
    throw new Error(`${name} cannot contain null bytes or path traversal (..).`);
  }
  return paths.normalize(value);
}

function storageSettings({ drive = null, dataDir = null, worktreesDir = null, allowSystemDrive = false }, paths) {
  if (typeof allowSystemDrive !== "boolean") throw new Error("allowSystemDrive must be a boolean.");
  drive = normalizeDrive(drive);
  if (drive && paths !== path.win32) throw new Error("Drive letters require Windows. Use an absolute dataDir instead.");
  dataDir = normalizeDirectory(dataDir, "dataDir", paths);
  worktreesDir = normalizeDirectory(worktreesDir, "worktreesDir", paths);
  if (!drive && !dataDir && !worktreesDir && !allowSystemDrive) {
    throw new Error("Choose a drive, dataDir, worktreesDir, or allowSystemDrive:true.");
  }
  return { drive, dataDir, worktreesDir, allowSystemDrive };
}

export function readStorageConfig({ configPath = defaultStorageConfigPath() } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== 1) return null;
    const settings = storageSettings(raw, path);
    if (!settings.dataDir && !settings.worktreesDir && !settings.allowSystemDrive) return null;
    const { configuredAt = null, updatedAt = null } = raw;
    if ([configuredAt, updatedAt].some((t) => t !== null && (typeof t !== "string" || !Number.isFinite(Date.parse(t))))) return null;
    return { version: 1, ...settings, configuredAt, updatedAt };
  } catch {
    return null;
  }
}

export function writeStorageConfig({
  drive = null, dataDir = null, worktreesDir = null, allowSystemDrive = false,
} = {}, { pluginRoot, configPath = defaultStorageConfigPath(pluginRoot), platform = process.platform } = {}) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const settings = storageSettings({ drive, dataDir, worktreesDir, allowSystemDrive }, paths);
  const driveRoot = settings.drive && settings.drive + "\\";
  if (!settings.dataDir && driveRoot) settings.dataDir = paths.join(driveRoot, DATA_FOLDER);
  if (!settings.worktreesDir && settings.dataDir) settings.worktreesDir = paths.join(settings.dataDir, "worktrees");

  // Validate every root before creating anything. A disconnected drive must never
  // cause a silent fallback to the system drive.
  const dirs = [settings.dataDir, settings.worktreesDir].filter(Boolean);
  const roots = new Set(dirs.map((dir) => paths.parse(dir).root));
  if (driveRoot) roots.add(driveRoot);
  for (const root of roots) {
    if (!fs.existsSync(root)) throw new Error(`Drive root ${root} does not exist.`);
  }
  // Windows can reject mkdir on a drive root, even with recursive enabled.
  for (const dir of dirs) {
    if (!roots.has(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  const previous = readStorageConfig({ configPath });
  const now = new Date().toISOString();
  const config = { version: 1, ...settings, configuredAt: previous?.configuredAt || now, updatedAt: now };
  const configDir = path.dirname(configPath);
  if (configDir !== path.parse(configPath).root) fs.mkdirSync(configDir, { recursive: true });
  const temp = `${configPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, configPath);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
  return config;
}

function worktreesPath(dataDir, envWorktreesDir, config) {
  return path.resolve(envWorktreesDir || config?.worktreesDir || path.join(dataDir, "worktrees"));
}

export function resolveEffectiveDataDir({
  cliDataDir = null, envDataDir = process.env.CODEX_SWARM_DATA_DIR || null,
  pluginRoot = PLUGIN_ROOT, configPath = defaultStorageConfigPath(pluginRoot),
} = {}) {
  const config = readStorageConfig({ configPath });
  const source = cliDataDir ? "cli" : envDataDir ? "env" : config?.dataDir ? "storage-config" : "default";
  const dataDir = path.resolve(cliDataDir || envDataDir || config?.dataDir || path.join(pluginRoot, ".data"));
  const worktreesDir = worktreesPath(dataDir, process.env.CODEX_SWARM_WORKTREES_DIR, config);
  return {
    dataDir, worktreesDir, source, configured: Boolean(cliDataDir || envDataDir || config),
    onSystemDrive: isPathOnSystemDrive(dataDir), config,
  };
}

// Read on each call so new worktrees can move while a running board keeps its dataDir.
export function resolveEffectiveWorktreesDir({
  dataDir, envWorktreesDir = process.env.CODEX_SWARM_WORKTREES_DIR || null,
  pluginRoot = PLUGIN_ROOT, configPath = defaultStorageConfigPath(pluginRoot),
} = {}) {
  if (envWorktreesDir) return path.resolve(envWorktreesDir);
  const config = readStorageConfig({ configPath });
  const base = dataDir || process.env.CODEX_SWARM_DATA_DIR || config?.dataDir || path.join(pluginRoot, ".data");
  return worktreesPath(base, null, config);
}

function formatDrives(drives) {
  return drives.map((d) => {
    const label = d.isSystemDrive ? " (system)" : d.recommended ? " (recommended)" : "";
    const freeGB = d.freeGB ?? gigabytes(d.freeBytes);
    const amount = freeGB === 0 && d.freeBytes > 0 ? "<0.01" : freeGB;
    return `${d.drive} ${amount} GB free${label}`;
  }).join(", ") || "none detected";
}

export function checkDriveSelectionRequired({
  cliDataDir = null, envDataDir = process.env.CODEX_SWARM_DATA_DIR || null,
  envAllowSystemDrive = process.env.CODEX_SWARM_ALLOW_SYSTEM_DRIVE || null,
  pluginRoot = PLUGIN_ROOT, configPath = defaultStorageConfigPath(pluginRoot),
  isExistingSwarm = false, platform = process.platform, drives = null,
} = {}) {
  if (platform !== "win32" || cliDataDir || envDataDir || envAllowSystemDrive === "1" || isExistingSwarm === true) {
    return { required: false };
  }
  const systemDrive = getSystemDrive() || "C:";
  const currentDataDir = path.win32.resolve(pluginRoot, ".data");
  if (!isPathOnSystemDrive(currentDataDir, systemDrive)) return { required: false };
  if (readStorageConfig({ configPath })) return { required: false };

  drives ??= detectStorageDrives({ platform, systemDrive });
  const bytes = (d) => d.freeBytes ?? d.freeGB * GB;
  const available = drives.filter((d) => !d.isSystemDrive && d.drive.toUpperCase() !== systemDrive && bytes(d) > 0);
  if (!available.length) return { required: false };
  const best = available.find((d) => d.recommended) || available.sort((a, b) => bytes(b) - bytes(a))[0];
  const recommendedDrive = best.drive;
  const message = [
    `Choose where to store new swarm data and worktrees. The default is ${currentDataDir} on the system drive.`,
    formatDrives(drives),
    `Use codex_swarm{action:"set_storage", drive:"${recommendedDrive}"} or choose another listed drive.`,
    `To stay on ${systemDrive} use codex_swarm{action:"set_storage", allowSystemDrive:true}.`,
  ].join("\n");
  return { required: true, code: "STORAGE_DRIVE_SELECTION_REQUIRED", systemDrive, currentDataDir, drives, recommendedDrive, message };
}

export function formatStorageSummary({ effective, drives = [], config = effective.config }) {
  return [
    `dataDir=${effective.dataDir} (source=${effective.source})`,
    `worktreesDir=${effective.worktreesDir}`,
    `Available drives — ${formatDrives(drives)}`,
    ...(config?.allowSystemDrive ? ["System drive use is allowed."] : []),
  ].join("\n");
}
