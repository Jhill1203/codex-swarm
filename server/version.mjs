import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Absolute plugin root (directory containing plugin.json). */
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

const FALLBACK_VERSION = "0.8.2";

function readPluginVersion() {
  try {
    const raw = fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8").replace(/^\uFEFF/, "");
    const manifest = JSON.parse(raw);
    const v = typeof manifest?.version === "string" ? manifest.version.trim() : "";
    return v || FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

/** Plugin version read once from ../plugin.json, with a fallback for missing or invalid manifests. */
export const PLUGIN_VERSION = readPluginVersion();
