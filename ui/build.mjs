import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "src");
const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });

function readVersion() {
  for (const rel of [path.join("..", "plugin.json"), "package.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, rel), "utf8"));
      if (typeof parsed?.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // fall through
    }
  }
  return "0.8.0";
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function atomicWriteFile(outPath, content) {
  const dir = path.dirname(outPath);
  const base = path.basename(outPath);
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `${base}.${process.pid}.${rand}.tmp`);
  let fd = null;
  let renamed = false;

  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      // Some virtual/network filesystems do not support fsync
    }
    fs.closeSync(fd);
    fd = null;

    const maxAttempts = 12;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, outPath);
        renamed = true;
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt === maxAttempts) {
          throw err;
        }
        const delayMs = Math.min(250, 20 * attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (!renamed) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
}

const appVersion = readVersion();

const built = await esbuild.build({
  entryPoints: [path.join(srcDir, "app.js")],
  bundle: true,
  minify: true,
  format: "esm",
  target: ["es2022"],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  write: false,
});

const jsCode = built.outputFiles[0].text;
const template = fs.readFileSync(path.join(srcDir, "template.html"), "utf8");
const PLACEHOLDER = "<!--__APP_SCRIPT__-->";
assert.ok(template.includes(PLACEHOLDER), "Template missing <!--__APP_SCRIPT__--> placeholder");
assert.ok(!/<form\b/i.test(template), "Forbidden <form> tag found in template.html");
assert.ok(!/<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(template), "External CDN asset forbidden");

const safeJs = jsCode.replace(/<\/script/gi, "<\\/script");
const finalHtml = template.replace(PLACEHOLDER, () => `<script type="module">\n${safeJs}\n</script>`);

const doctypes = finalHtml.match(/<!doctype html>/gi) || [];
assert.equal(doctypes.length, 1, `Expected 1 <!doctype html>, found ${doctypes.length}`);
assert.ok(!finalHtml.includes(PLACEHOLDER), "Unresolved placeholder left in output HTML");
assert.ok(!/<form\b/i.test(finalHtml), "Forbidden <form> tag found in output HTML");
assert.ok(!/<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(finalHtml), "External CDN asset found in output HTML");

const scriptMatch = finalHtml.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
assert.ok(scriptMatch?.[1], "Failed to extract embedded module script");
await esbuild.transform(scriptMatch[1], { loader: "js", format: "esm", target: "es2022" });

const bytes = Buffer.byteLength(finalHtml, "utf8");
assert.ok(bytes < 10 * 1024 * 1024, `Output HTML exceeds 10 MiB limit (${bytes} bytes)`);

const outPath = path.join(distDir, "dashboard.html");
await atomicWriteFile(outPath, finalHtml);
console.log(`Built & verified ${outPath} v${appVersion} (${(bytes / 1024).toFixed(1)} KB, 1 doctype, 0 <form>, valid ESM, atomic publish)`);
