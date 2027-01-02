import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { maskMarkdownCodeSpans, utf8ByteLength } from "./board.mjs";

export const CROSS_SWARM_SCHEMA_VERSION = 1;
export const BRIDGE_FILENAME = "native-bridge.json";
export const OUTBOX_FILENAME = "native-outbox.jsonl";
export const CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const FEDERATED_AGENT_RE = /^(?:(?:agy|native|ext):)?[a-z0-9][a-z0-9_-]{0,31}$/i;
const ORIGIN_SYSTEM_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\s*(?:\..*)?)?$/i;
const PATH_TRAVERSAL_SEG_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const INBOUND_PROVENANCE_TAG_RE = /\[agy:#\d+\s+@agy:[a-z0-9][a-z0-9._-]{0,31}\]/gi;
const INBOUND_PROVENANCE_PREFIX_RE = /^\s*\[agy:#\d+\s+@agy:[a-z0-9][a-z0-9._-]{0,31}\]/i;
const CODEX_RELAY_MARKER_RE = /\[codex-relay:/i;
const INBOUND_SYNC_TAG_RE = /\[(?:handoff|codex-sync)\]/i;
const CROSS_MENTION_RE = /(?<![A-Za-z0-9_.-])@(agy|native|codex|cs):(#?)([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
const CODEX_MENTION_RE = /(?<![A-Za-z0-9_.-])@(codex|cs):(#?)([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
const BODY_NATIVE_MENTION_RE = /(\[agy:#\d+\s+@agy:[a-z0-9][a-z0-9._-]{0,31}\])|(?<![A-Za-z0-9_.-])@(agy|native):([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
const LEADING_NATIVE_MENTIONS_RE = /^(?:\s*@(?:agy|native):[a-z0-9][a-z0-9_-]{0,31}[,:]?)+(?:\s+|$)/i;

const RETRYABLE_FS = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_MIRRORED_SEQS = 500;
const MAX_DASHBOARD_MEMBERS = 64;
const SNAPSHOT_BOARD_TAIL_BYTES = 4 * 1024 * 1024;
const DEFAULT_COMPACT_OUTBOX_BYTES = 12_000;
const DEFAULT_COMPACT_STATUS_POST_CHARS = 1_500;
const DEFAULT_COMPACT_STATUS_BYTES = 8_000;

let tmpCounter = 0;

const nowIso = () => new Date().toISOString();

function normalizePositiveInt(value, label, code) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw makeError(`${label} must be a positive integer.`, code);
  }
  return n;
}

/** Surrogate-pair-safe character truncation. */
function truncateCharsSafe(str, maxChars) {
  const s = String(str ?? "");
  if (!Number.isInteger(maxChars) || maxChars < 1 || s.length <= maxChars) {
    return { text: s, truncated: false };
  }
  let cut = maxChars;
  if (cut > 0) {
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  return { text: s.slice(0, cut).trimEnd(), truncated: true };
}

const jsonBytes = (value) => utf8ByteLength(JSON.stringify(value));

function normalizeJsonBudget(value) {
  const budget = normalizePositiveInt(value, "maxTotalBytes", "INVALID_MAX_TOTAL_BYTES");
  if (budget !== null && budget < 2) throw new RangeError("maxTotalBytes must fit the JSON array brackets.");
  return budget;
}

// Compare whole serialized candidates so quotes, control characters and
// multi-byte text all count exactly as they will on the wire.
function fitTextField(base, field, text, itemBudget) {
  let best = base;
  let lo = 1, hi = Math.min(text.length, itemBudget);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = { ...base, [field]: truncateCharsSafe(text, mid).text };
    if (jsonBytes(candidate) <= itemBudget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Truncates a relay preview while preserving its `@target [codex-relay:#N from @agent] ` header.
 */
function capRelayPreviewChars(relayText, codexSeq, maxChars) {
  const raw = String(relayText ?? "");
  if (!Number.isInteger(maxChars) || maxChars < 1 || raw.length <= maxChars) {
    return { text: raw, truncated: false };
  }
  const suffix = `... [truncated; codex #${codexSeq || 0}]`;
  const markerMatch = raw.match(/^(.*?\[codex-relay:[^\]]+\]\s*)/i);
  const header = markerMatch ? markerMatch[1] : "";
  const body = markerMatch ? raw.slice(header.length) : raw;
  const bodyBudget = maxChars - header.length - suffix.length;
  if (bodyBudget < 1) return truncateCharsSafe(raw, maxChars);
  const clipped = truncateCharsSafe(body, bodyBudget);
  return { text: `${header}${clipped.text}${suffix}`, truncated: true };
}

function outboxRefetchStub({ id, relayText }) {
  return { id, truncated: true, refetchId: id, totalBytes: utf8ByteLength(relayText) };
}

function buildTruncatedOutboxStub(entry, { maxPostChars, maxTotalBytes }) {
  const { codexSeq, fromAgent, acked, relayText } = entry;
  const bare = outboxRefetchStub(entry);
  const metadata = { ...bare, codexSeq, fromAgent, acked };
  const preview = capRelayPreviewChars(relayText, codexSeq, Math.min(maxPostChars ?? 240, maxTotalBytes ?? Infinity)).text;
  const stub = { ...metadata, preview };
  // Only the first entry on a page can be shrunk. Include the array brackets
  // and JSON escapes, even when only the recovery fields fit.
  const fits = (item) => maxTotalBytes == null || jsonBytes([item]) <= maxTotalBytes;
  if (fits(stub)) return stub;
  if (!fits(bare)) {
    throw new RangeError("maxTotalBytes is too small for an outbox refetch stub. Increase maxTotalBytes.");
  }

  const base = fits({ ...metadata, preview: "" }) ? metadata : bare;
  return fitTextField(base, "preview", preview, maxTotalBytes - 2);
}

// A response preview must never mutate the mirrored board post or include a
// second unabridged copy of it in the append callback's result.
function capResponseText(post, maxPostChars) {
  if (maxPostChars == null || post.text.length <= maxPostChars) return post;
  const { codexPost: _original, ...copy } = post;
  return { ...copy, text: truncateCharsSafe(post.text, maxPostChars).text, truncated: true };
}

function fitStatusPreview(post, itemBudget) {
  const base = { ...post, text: "", truncated: true };
  const minimal = { seq: post.seq, text: "", truncated: true };
  return fitTextField(jsonBytes(base) <= itemBudget ? base : minimal, "text", post.text, itemBudget);
}

// Only the first item may be reduced to fit. Later items are omitted whole.
// Count truncations on returned rows, including a reduction due to bytes alone.
function selectBudgetedJsonItems(items, { maxTotalBytes, backward = false, project, fitFirst }) {
  const selected = [];
  let renderedBytes = 2, truncatedCount = 0;
  for (let i = 0; i < items.length; i++) {
    let row = project(items[backward ? items.length - 1 - i : i]);
    let bytes = jsonBytes(row);
    const separator = selected.length ? 1 : 0;
    const remaining = maxTotalBytes == null ? Infinity : maxTotalBytes - renderedBytes - separator;
    const oversized = bytes > remaining;
    if (oversized) {
      if (selected.length) break;
      row = fitFirst(row, remaining);
      bytes = jsonBytes(row);
      if (bytes > remaining) throw new RangeError("maxTotalBytes is too small for one native post. Increase maxTotalBytes.");
    }
    selected.push(row);
    renderedBytes += separator + bytes;
    if (oversized || row.truncated) truncatedCount++;
  }
  if (backward) selected.reverse();
  return {
    items: selected,
    // A full batch can duplicate each assignment inside the callback result.
    // Measure rows separately to avoid allocating another copy of the batch.
    rawBytes: items.reduce((sum, item, i) => sum + (i ? 1 : 0) + jsonBytes(item), 2),
    renderedBytes,
    truncatedCount,
    droppedCount: items.length - selected.length,
  };
}

function makeError(message, code) {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isWindowsReservedName(name) {
  return typeof name === "string" && WINDOWS_RESERVED_RE.test(name.trim());
}

function stripBom(text) {
  if (typeof text !== "string") return "";
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

function renameWithRetry(from, to, attempts = 25) {
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (RETRYABLE_FS.has(err?.code)) {
        sleepSync(Math.min(50, 5 + attempt * 5));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

function removeFileWithRetry(filePath, attempts = 10) {
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fs.rmSync(filePath, { force: true });
      return;
    } catch (err) {
      lastErr = err;
      if (RETRYABLE_FS.has(err?.code)) {
        sleepSync(Math.min(40, 5 + attempt * 4));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

/**
 * Fail-closed atomic JSON writer with Windows EPERM/EBUSY/EACCES retry and `.bak` preservation.
 * Never falls back to an in-place truncating overwrite.
 */
function writeJsonAtomic(filePath, value, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const seq = ++tmpCounter;
  const nonce = crypto.randomBytes(3).toString("hex");
  const tmp = `${filePath}.${process.pid}.${seq}.${nonce}.tmp`;
  const payload = JSON.stringify(value, null, 2) + "\n";

  try {
    fs.writeFileSync(tmp, payload, "utf8");

    if (backup) {
      const bakTmp = `${filePath}.bak.${process.pid}.${seq}.${nonce}.tmp`;
      try {
        const prev = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(stripBom(prev));
        if (isPlainObject(parsed)) {
          fs.writeFileSync(bakTmp, prev, "utf8");
          renameWithRetry(bakTmp, `${filePath}.bak`, 10);
        }
      } catch {
        try { fs.rmSync(bakTmp, { force: true }); } catch {}
      }
    }

    renameWithRetry(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function readJsonState(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { status: err?.code === "ENOENT" ? "missing" : "unreadable", value: null };
  }
  try {
    const parsed = JSON.parse(stripBom(raw));
    return isPlainObject(parsed)
      ? { status: "ok", value: parsed }
      : { status: "corrupt", value: null };
  } catch {
    return { status: "corrupt", value: null };
  }
}

function loadJsonWithBackup(filePath) {
  const primary = readJsonState(filePath);
  if (primary.status === "ok") return primary;
  const bak = readJsonState(`${filePath}.bak`);
  const bakOk = bak.status === "ok";
  if (primary.status === "missing") {
    return bakOk ? { status: "bak", value: bak.value } : { status: "missing", value: null };
  }
  return bakOk ? { status: "recovered", value: bak.value } : { status: "corrupt", value: null };
}

function appendJsonlWithRetry(filePath, value, attempts = 12) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const line = `${JSON.stringify(value)}\n`;
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fs.appendFileSync(filePath, line, "utf8");
      return;
    } catch (err) {
      lastErr = err;
      if (RETRYABLE_FS.has(err?.code)) {
        sleepSync(Math.min(40, 5 + attempt * 4));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

function readFileTextReadOnly(filePath, { tailBytes = 0, attempts = 4 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return null;
      if (tailBytes > 0 && st.size > tailBytes) {
        const fd = fs.openSync(filePath, "r");
        try {
          const buf = Buffer.allocUnsafe(tailBytes);
          const bytesRead = fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
          const raw = buf.toString("utf8", 0, bytesRead);
          const firstNl = raw.indexOf("\n");
          return firstNl >= 0 ? raw.slice(firstNl + 1) : raw;
        } finally {
          fs.closeSync(fd);
        }
      }
      return fs.readFileSync(filePath, "utf8");
    } catch (err) {
      if (RETRYABLE_FS.has(err?.code) && attempt + 1 < attempts) {
        sleepSync(5 + attempt * 5);
        continue;
      }
      return null;
    }
  }
  return null;
}

function readJsonReadOnly(filePath) {
  const raw = readFileTextReadOnly(filePath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(stripBom(raw));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsonlRecordsSafe(rawText) {
  const records = [];
  if (typeof rawText !== "string" || !rawText) return records;
  const lines = stripBom(rawText).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) records.push(parsed);
    } catch {
      // Tolerate partial/race-in-progress or malformed lines safely.
    }
  }
  return records;
}

function sanitizeAgentToken(raw, fallback = "unknown") {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().replace(/^@+/, "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleaned) return fallback;
  return cleaned.slice(0, 32).toLowerCase();
}

function normalizeChannelName(rawChannel, fallback = "main") {
  if (rawChannel === undefined || rawChannel === null || rawChannel === "") return fallback;
  if (typeof rawChannel !== "string") throw makeError("channel must be a string.", "INVALID_CHANNEL");
  const ch = rawChannel.trim().replace(/^#+/, "").toLowerCase();
  if (!CHANNEL_RE.test(ch)) throw makeError(`Invalid channel name "${rawChannel}".`, "INVALID_CHANNEL");
  return ch;
}

function validateConversationId(conversationId) {
  if (typeof conversationId !== "string" || !CONVERSATION_ID_RE.test(conversationId)) {
    throw makeError(
      `Invalid conversationId "${conversationId}": must match ${CONVERSATION_ID_RE.source}.`,
      "INVALID_CONVERSATION_ID",
    );
  }
  if (/[. ]$/.test(conversationId)) {
    throw makeError(
      `Invalid conversationId "${conversationId}": trailing dots or spaces are not allowed.`,
      "INVALID_CONVERSATION_ID",
    );
  }
  if (isWindowsReservedName(conversationId)) {
    throw makeError(
      `Invalid conversationId "${conversationId}": reserved Windows device name.`,
      "INVALID_CONVERSATION_ID",
    );
  }
  return conversationId;
}

function validateDirectoryPath(dirPath, label, code) {
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    throw makeError(`${label} must be a non-empty path string.`, code);
  }
  if (dirPath.includes("\0")) {
    throw makeError(`${label} must not contain NUL bytes.`, code);
  }
  const trimmed = dirPath.trim();
  if (PATH_TRAVERSAL_SEG_RE.test(trimmed)) {
    throw makeError(`${label} must not contain path traversal segments ("..").`, code);
  }
  return path.resolve(trimmed);
}

function inferConversationIdFromSwarmDir(dirPath) {
  const parts = path.resolve(dirPath).split(/[\\/]+/).filter(Boolean);
  for (let i = parts.length - 1; i >= 2; i--) {
    if (parts[i] === "swarm" && parts[i - 1] === ".system_generated") {
      const candidate = parts[i - 2];
      if (CONVERSATION_ID_RE.test(candidate) && !/[. ]$/.test(candidate) && !isWindowsReservedName(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Strict Read-Only Native Swarm Reader
// ---------------------------------------------------------------------------

/**
 * Validates and resolves an Antigravity native `/swarm` directory path.
 * Strictly validates `conversationId` and rejects path traversal.
 */
export function resolveNativeSwarmDir({ conversationId, nativeSwarmDir, appDataDir } = {}) {
  if (conversationId !== undefined && conversationId !== null && conversationId !== "") {
    validateConversationId(conversationId);
  }
  if (nativeSwarmDir !== undefined && nativeSwarmDir !== null && String(nativeSwarmDir).trim() !== "") {
    return validateDirectoryPath(nativeSwarmDir, "nativeSwarmDir", "INVALID_NATIVE_SWARM_DIR");
  }
  const validId = validateConversationId(conversationId);
  const rawAppData = appDataDir || process.env.AGY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity");
  const resolvedAppData = validateDirectoryPath(rawAppData, "appDataDir", "INVALID_APP_DATA_DIR");
  const brainDir = path.join(resolvedAppData, "brain");
  const targetDir = path.resolve(brainDir, validId, ".system_generated", "swarm");
  const rel = path.relative(brainDir, targetDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw makeError(`Resolved nativeSwarmDir escaped brain directory for "${validId}".`, "INVALID_CONVERSATION_ID");
  }
  return targetDir;
}

function normalizeNativePost(raw) {
  if (!isPlainObject(raw)) return null;
  const seq = Number(raw.seq);
  if (!Number.isInteger(seq) || seq < 1) return null;
  const agent = typeof raw.agent === "string" && raw.agent.trim()
    ? raw.agent.trim()
    : typeof raw.sender === "string" && raw.sender.trim()
      ? raw.sender.trim()
      : "unknown";
  const text = typeof raw.text === "string" ? raw.text : raw.text == null ? "" : String(raw.text);
  const time = typeof raw.time === "string" ? raw.time
    : typeof raw.ts === "string" ? raw.ts
      : typeof raw.timestamp === "string" ? raw.timestamp
        : null;
  const out = { seq, agent, text, time };
  if (raw.kind !== undefined) out.kind = raw.kind;
  if (raw.origin !== undefined) out.origin = raw.origin;
  if (raw.originSystem !== undefined) out.originSystem = raw.originSystem;
  if (raw.request_id !== undefined) out.request_id = raw.request_id;
  return out;
}

function readNativePostsReadOnly(nativeSwarmDir, { tailBytes = 0 } = {}) {
  const boardPath = path.join(nativeSwarmDir, "board.jsonl");
  const raw = readFileTextReadOnly(boardPath, { tailBytes });
  if (raw === null) return { exists: false, posts: [], maxSeq: 0 };
  const bySeq = new Map();
  let maxSeq = 0;
  for (const rec of parseJsonlRecordsSafe(raw)) {
    const post = normalizeNativePost(rec);
    if (!post) continue;
    bySeq.set(post.seq, post);
    if (post.seq > maxSeq) maxSeq = post.seq;
  }
  const posts = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return { exists: true, posts, maxSeq };
}

function normalizeNativeMembers(rawMembers, boardPosts = []) {
  const lastPostByAgent = new Map();
  for (const p of boardPosts) {
    const prev = lastPostByAgent.get(p.agent);
    if (!prev || p.seq >= prev.seq) lastPostByAgent.set(p.agent, { seq: p.seq, time: p.time });
  }

  const entries = [];
  if (Array.isArray(rawMembers)) {
    for (const item of rawMembers) {
      if (isPlainObject(item)) entries.push([item.name ?? item.id ?? null, item]);
    }
  } else if (isPlainObject(rawMembers)) {
    const nested = rawMembers.members;
    if (Array.isArray(nested)) {
      for (const item of nested) {
        if (isPlainObject(item)) entries.push([item.name ?? item.id ?? null, item]);
      }
    } else if (isPlainObject(nested)) {
      for (const [k, v] of Object.entries(nested)) {
        if (isPlainObject(v)) entries.push([v.name ?? k, v]);
      }
    } else {
      for (const [k, v] of Object.entries(rawMembers)) {
        if (isPlainObject(v)) entries.push([v.name ?? k, v]);
      }
    }
  }

  const seen = new Set();
  const normalized = [];
  for (const [rawName, m] of entries) {
    const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : null;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const rawState = typeof m.state === "string" && m.state.trim()
      ? m.state.trim()
      : typeof m.status === "string" && m.status.trim()
        ? m.status.trim()
        : null;
    const killed = Boolean(m.killed || rawState === "killed");
    const state = rawState || (killed ? "killed" : "waiting");
    const role = typeof m.role === "string" && m.role.trim()
      ? m.role.trim()
      : name === "coordinator" ? "coordinator" : "worker";
    const model = typeof m.model === "string" && m.model.trim()
      ? m.model.trim()
      : typeof m.model_id === "string" && m.model_id.trim()
        ? m.model_id.trim()
        : null;
    const modelDisplayName = typeof m.modelDisplayName === "string" && m.modelDisplayName.trim()
      ? m.modelDisplayName.trim()
      : typeof m.model_display_name === "string" && m.model_display_name.trim()
        ? m.model_display_name.trim()
        : typeof m.displayName === "string" && m.displayName.trim()
          ? m.displayName.trim()
          : typeof m.display_name === "string" && m.display_name.trim()
            ? m.display_name.trim()
            : null;
    const boardLast = lastPostByAgent.get(name);
    const rawSeq = Number(m.last_post_seq ?? m.lastPostSeq ?? 0);
    const memSeq = Number.isInteger(rawSeq) && rawSeq > 0 ? rawSeq : 0;
    const last_post_seq = Math.max(memSeq, boardLast?.seq || 0);
    const memTime = typeof m.last_post_time === "string" ? m.last_post_time
      : typeof m.lastPostTime === "string" ? m.lastPostTime
        : null;
    const last_post_time = (boardLast && boardLast.seq > memSeq ? boardLast.time : memTime) || boardLast?.time || null;

    normalized.push({
      name,
      role,
      model,
      modelDisplayName,
      state,
      killed,
      last_post_seq,
      last_post_time,
    });
  }

  normalized.sort((a, b) => {
    if (a.role === "coordinator" && b.role !== "coordinator") return -1;
    if (b.role === "coordinator" && a.role !== "coordinator") return 1;
    return 0;
  });
  return normalized;
}

function getLatestMtimeIso(dirPath, fileNames) {
  let maxMs = 0;
  for (const name of fileNames) {
    try {
      const st = fs.statSync(path.join(dirPath, name));
      if (st.mtimeMs > maxMs) maxMs = st.mtimeMs;
    } catch {
      // ignore missing files
    }
  }
  return maxMs > 0 ? new Date(maxMs).toISOString() : null;
}

/**
 * Strictly READ-ONLY snapshot of an Antigravity native `/swarm` directory.
 * Tolerates missing, empty, or mid-write files without ever throwing.
 */
export function readNativeSwarmSnapshot(nativeSwarmDir, { maxPosts = 100 } = {}) {
  const normalizedDir = typeof nativeSwarmDir === "string" && nativeSwarmDir.trim()
    ? path.resolve(nativeSwarmDir.trim())
    : "";
  const empty = {
    exists: false,
    nativeSwarmDir: normalizedDir,
    title: null,
    head: 0,
    members: [],
    plan: null,
    recentPosts: [],
    updatedAt: null,
  };
  if (!normalizedDir || normalizedDir.includes("\0")) return empty;

  let dirStat;
  try {
    dirStat = fs.statSync(normalizedDir);
  } catch {
    return empty;
  }
  if (!dirStat.isDirectory()) return empty;

  const swarmMeta = readJsonReadOnly(path.join(normalizedDir, "swarm.json"));
  const rawMembers = readJsonReadOnly(path.join(normalizedDir, "members.json"));
  const rawPlan = readJsonReadOnly(path.join(normalizedDir, "plan.json"));
  const boardRes = readNativePostsReadOnly(normalizedDir, { tailBytes: SNAPSHOT_BOARD_TAIL_BYTES });

  const title = isPlainObject(swarmMeta)
    ? (typeof swarmMeta.title === "string" && swarmMeta.title.trim()
      ? swarmMeta.title.trim()
      : typeof swarmMeta.name === "string" && swarmMeta.name.trim()
        ? swarmMeta.name.trim()
        : null)
    : null;

  const metaHeadRaw = isPlainObject(swarmMeta)
    ? Number(swarmMeta.head ?? swarmMeta.board_head ?? swarmMeta.last_seq ?? 0)
    : 0;
  const metaHead = Number.isInteger(metaHeadRaw) && metaHeadRaw > 0 ? metaHeadRaw : 0;
  const head = Math.max(metaHead, boardRes.maxSeq, 0);

  const members = normalizeNativeMembers(rawMembers, boardRes.posts);
  const plan = isPlainObject(rawPlan) ? rawPlan : null;

  const cap = Number.isInteger(maxPosts) && maxPosts >= 0 ? Math.min(maxPosts, 5000) : 100;
  const recentPosts = cap === 0 ? [] : boardRes.posts.slice(-cap);

  const metaUpdatedAt = isPlainObject(swarmMeta)
    ? (typeof swarmMeta.updatedAt === "string" ? swarmMeta.updatedAt
      : typeof swarmMeta.updated_at === "string" ? swarmMeta.updated_at
        : typeof swarmMeta.modified_at === "string" ? swarmMeta.modified_at
          : null)
    : null;
  const lastPostTime = boardRes.posts.length ? boardRes.posts[boardRes.posts.length - 1].time : null;
  const mtimeIso = getLatestMtimeIso(normalizedDir, ["board.jsonl", "members.json", "swarm.json", "plan.json"]);
  const updatedAt = metaUpdatedAt || mtimeIso || lastPostTime || null;

  return {
    exists: true,
    nativeSwarmDir: normalizedDir,
    title,
    head,
    members,
    plan,
    recentPosts,
    updatedAt,
  };
}

/**
 * Strictly READ-ONLY reader of native `board.jsonl` posts with `seq > sinceSeq`, oldest first.
 */
export function readNativeBoardSince(nativeSwarmDir, sinceSeq = 0, { limit = 100 } = {}) {
  const after = sinceSeq === undefined || sinceSeq === null ? 0 : Number(sinceSeq);
  if (!Number.isInteger(after) || after < 0) {
    throw makeError("sinceSeq must be a non-negative integer.", "INVALID_SINCE_SEQ");
  }
  const cap = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 1000) : 100;
  if (typeof nativeSwarmDir !== "string" || !nativeSwarmDir.trim() || nativeSwarmDir.includes("\0")) {
    return { head: 0, posts: [], hasMore: false };
  }
  const normalizedDir = path.resolve(nativeSwarmDir.trim());
  const swarmMeta = readJsonReadOnly(path.join(normalizedDir, "swarm.json"));
  const metaHeadRaw = isPlainObject(swarmMeta)
    ? Number(swarmMeta.head ?? swarmMeta.board_head ?? swarmMeta.last_seq ?? 0)
    : 0;
  const metaHead = Number.isInteger(metaHeadRaw) && metaHeadRaw > 0 ? metaHeadRaw : 0;

  const boardRes = readNativePostsReadOnly(normalizedDir);
  const head = Math.max(metaHead, boardRes.maxSeq, 0);
  const filtered = boardRes.posts.filter((p) => p.seq > after);
  const posts = cap === 0 ? [] : filtered.slice(0, cap);
  return { head, posts, hasMore: filtered.length > posts.length };
}

// ---------------------------------------------------------------------------
// 2. Cross-Swarm Mention & Routing Protocol (Loop-Proof)
// ---------------------------------------------------------------------------

// The shared mask preserves UTF-16 indices, so only matched prose needs
// rewriting. Copy all other text, including code and CRLFs, from the source.
function rewriteProse(text, masked, pattern, replace) {
  let result = "", start = 0;
  for (const match of text.matchAll(pattern)) {
    if (!masked.startsWith(match[0], match.index)) continue;
    result += text.slice(start, match.index) + replace(...match);
    start = match.index + match[0].length;
  }
  return result + text.slice(start);
}

/**
 * Parses cross-swarm mentions from message text while ignoring Markdown fenced/inline code spans
 * and inbound provenance tags (`[agy:#<seq> @agy:<agent>]`) to avoid accidental echo routing.
 */
export function parseCrossSwarmMentions(text) {
  return parseProseMentions(typeof text === "string" ? maskMarkdownCodeSpans(text) : "");
}

function parseProseMentions(text) {
  const toNative = new Set();
  const toCodex = new Set();
  const toCodexChannels = new Set();
  let toCodexAll = false;
  let toNativeAll = false;

  if (text) {
    const cleaned = text.replace(INBOUND_PROVENANCE_TAG_RE, " ");
    CROSS_MENTION_RE.lastIndex = 0;
    for (let m; (m = CROSS_MENTION_RE.exec(cleaned)) !== null; ) {
      const prefix = m[1].toLowerCase();
      const hash = m[2];
      const target = m[3].toLowerCase();
      if (prefix === "agy" || prefix === "native") {
        if (hash) continue; // Antigravity native boards do not have #channels.
        if (target === "all") toNativeAll = true;
        else toNative.add(target);
      } else {
        if (hash === "#") {
          if (target === "main") toCodexAll = true;
          else if (CHANNEL_RE.test(target)) toCodexChannels.add(target);
        } else if (target === "all") {
          toCodexAll = true;
        } else {
          toCodex.add(target);
        }
      }
    }
  }

  return {
    toNative: [...toNative],
    toCodex: [...toCodex],
    toCodexChannels: [...toCodexChannels],
    toCodexAll,
    toNativeAll,
  };
}

/**
 * Translates an Antigravity native board post into a Codex board post with strict loop prevention,
 * explicit federation `routing` envelope (`suppressProseMentions: true`), optional `maxMirrorChars`,
 * and provenance prefix `[agy:#<seq> @agy:<agent>] `.
 */
export function translateInboundToCodex(post, { mirrorAll = false, maxMirrorChars = null } = {}) {
  const seq = Number.isInteger(Number(post?.seq)) ? Number(post.seq) : 0;
  const agent = sanitizeAgentToken(post?.agent ?? post?.sender, "unknown");
  const time = typeof post?.time === "string" ? post.time
    : typeof post?.ts === "string" ? post.ts
      : null;
  const origin = { system: "antigravity", seq, agent, time };
  const rawText = typeof post?.text === "string" ? post.text : "";
  const trimmed = rawText.trim();

  if (!trimmed) {
    return { shouldMirror: false, text: null, origin, reason: "empty" };
  }

  // Loop-prevention: never mirror a post that originated from Codex Swarm or carries relay markers.
  const originSys = String(post?.originSystem || post?.origin?.system || "").toLowerCase();
  if (originSys === "codex-swarm") {
    return { shouldMirror: false, text: null, origin, reason: "loop_origin" };
  }
  if (CODEX_RELAY_MARKER_RE.test(rawText)) {
    return { shouldMirror: false, text: null, origin, reason: "loop_marker" };
  }
  if (INBOUND_PROVENANCE_PREFIX_RE.test(rawText)) {
    return { shouldMirror: false, text: null, origin, reason: "already_translated" };
  }

  const prose = maskMarkdownCodeSpans(rawText);
  const mentions = parseProseMentions(prose);
  const hasCodexMention = mentions.toCodex.length > 0 || mentions.toCodexChannels.length > 0 || mentions.toCodexAll;
  const hasSyncTag = INBOUND_SYNC_TAG_RE.test(prose);

  if (!mirrorAll && !hasCodexMention && !hasSyncTag) {
    return { shouldMirror: false, text: null, origin, mentions, reason: "no_target" };
  }

  const rewritten = rewriteProse(rawText, prose, CODEX_MENTION_RE, (full, _prefix, hash, rawTarget) => {
    const target = rawTarget.toLowerCase();
    if (hash === "#") {
      if (target === "main") return "@all";
      return CHANNEL_RE.test(target) ? `@#${target}` : full;
    }
    return `@${target}`;
  }).trim();

  const mirrorCap = normalizePositiveInt(maxMirrorChars, "maxMirrorChars", "INVALID_MAX_MIRROR_CHARS");
  let body = rewritten;
  let truncated = false;
  if (mirrorCap && rewritten.length > mirrorCap) {
    const suffix = `\n... [truncated native #${seq}; ${rewritten.length} chars total]`;
    const clipped = truncateCharsSafe(rewritten, mirrorCap);
    body = `${clipped.text}${suffix}`;
    truncated = true;
  }

  const wakeTargets = [
    ...mentions.toCodex,
    ...mentions.toCodexChannels.map((ch) => `#${ch}`),
  ];
  const routing = {
    kind: "federation",
    suppressProseMentions: true,
    wakeTargets,
    all: Boolean(mentions.toCodexAll),
  };

  return {
    shouldMirror: true,
    text: `[agy:#${seq} @agy:${agent}] ${body}`,
    origin,
    mentions,
    routing,
    ...(truncated ? { truncated: true, originalChars: rewritten.length } : {}),
  };
}

/**
 * Validates and sanitizes optional additive `fromAgent` + `originSystem` parameters
 * for `codex_post_message`. Never changes behavior when both are omitted.
 */
export function sanitizeFederatedSender({ fromAgent, originSystem } = {}) {
  const hasAgent = fromAgent !== undefined && fromAgent !== null && String(fromAgent).trim() !== "";
  const hasOrigin = originSystem !== undefined && originSystem !== null && String(originSystem).trim() !== "";
  if (!hasAgent && !hasOrigin) {
    return { agent: "coordinator", originSystem: null, kind: "post" };
  }

  let normOrigin = null;
  if (hasOrigin) {
    const rawOrigin = String(originSystem).trim();
    if (!ORIGIN_SYSTEM_RE.test(rawOrigin)) {
      throw makeError(`Invalid originSystem "${originSystem}".`, "INVALID_FEDERATED_SENDER");
    }
    normOrigin = rawOrigin.toLowerCase();
  }

  let normAgent = "coordinator";
  if (hasAgent) {
    const rawAgent = String(fromAgent).trim().replace(/^@+/, "");
    if (!FEDERATED_AGENT_RE.test(rawAgent)) {
      throw makeError(`Invalid fromAgent "${fromAgent}".`, "INVALID_FEDERATED_SENDER");
    }
    normAgent = rawAgent.toLowerCase();
  }

  if (normOrigin === "antigravity" && normAgent !== "coordinator" && !normAgent.startsWith("agy:")) {
    normAgent = `agy:${normAgent}`;
  }
  const kind = normOrigin ? "federated" : "post";
  return { agent: normAgent, originSystem: normOrigin, kind };
}

// ---------------------------------------------------------------------------
// 3. Durable Per-Swarm Outbox & Bridge (`native-bridge.json` + `native-outbox.jsonl`)
// ---------------------------------------------------------------------------

function normalizeExplicitTargets(targets) {
  const out = new Set();
  let toAll = false;
  const list = Array.isArray(targets)
    ? targets
    : typeof targets === "string"
      ? targets.split(/[\s,]+/)
      : [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim().replace(/^@+/, "").replace(/^(?:agy|native):/i, "").toLowerCase();
    if (!cleaned) continue;
    if (cleaned === "all") toAll = true;
    else if (AGENT_NAME_RE.test(cleaned)) out.add(cleaned);
  }
  return { targets: [...out], toAll };
}

function formatRelayText({ codexSeq, fromAgent, text, targets, toAll, suppressProseMentions = false }) {
  const mentionTokens = [];
  if (toAll) mentionTokens.push("@all");
  for (const t of targets) {
    if (t && t !== "all") mentionTokens.push(`@${t}`);
  }
  const mentionPrefix = mentionTokens.join(" ") || "@coordinator";
  const safeFrom = sanitizeAgentToken(fromAgent, "coordinator");
  const seqNum = Number.isInteger(Number(codexSeq)) && Number(codexSeq) >= 0 ? Number(codexSeq) : 0;

  const rawText = String(text || "").trim();
  const strippedLeading = rawText.replace(LEADING_NATIVE_MENTIONS_RE, "").trim();
  const bodySource = strippedLeading || rawText;
  if (suppressProseMentions) {
    // The native board parses the entire relay as plain text. Keep ASCII @
    // only in the approved prefix, including when the sender is a native name.
    const inertBody = bodySource.replaceAll("@", "[at]");
    return `${mentionPrefix} [codex-relay:#${seqNum} from ${safeFrom}] ${inertBody}`;
  }
  const cleanedBody = rewriteProse(
    bodySource, maskMarkdownCodeSpans(bodySource), BODY_NATIVE_MENTION_RE,
    (full, provenance, _prefix, target) => (provenance ? full : `@${target.toLowerCase()}`),
  );

  return `${mentionPrefix} [codex-relay:#${seqNum} from @${safeFrom}] ${cleanedBody}`;
}

function normalizeBridgeRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const inboundCursorSeq = Number.isInteger(Number(raw.inboundCursorSeq)) && Number(raw.inboundCursorSeq) >= 0
    ? Number(raw.inboundCursorSeq)
    : 0;
  const ackedOutboxUpToId = Number.isInteger(Number(raw.ackedOutboxUpToId)) && Number(raw.ackedOutboxUpToId) >= 0
    ? Number(raw.ackedOutboxUpToId)
    : 0;
  const mirroredNativeSeqs = Array.isArray(raw.mirroredNativeSeqs)
    ? [...new Set(raw.mirroredNativeSeqs.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
      .sort((a, b) => a - b)
      .slice(-MAX_MIRRORED_SEQS)
    : [];
  const ackedIds = Array.isArray(raw.ackedIds)
    ? [...new Set(raw.ackedIds.map(Number).filter((n) => Number.isInteger(n) && n > ackedOutboxUpToId))]
      .sort((a, b) => a - b)
    : [];
  return {
    schemaVersion: CROSS_SWARM_SCHEMA_VERSION,
    linked: Boolean(raw.linked),
    conversationId: typeof raw.conversationId === "string" && raw.conversationId ? raw.conversationId : null,
    nativeSwarmDir: typeof raw.nativeSwarmDir === "string" && raw.nativeSwarmDir ? raw.nativeSwarmDir : null,
    channel: typeof raw.channel === "string" && CHANNEL_RE.test(raw.channel) ? raw.channel : "main",
    mirrorAll: Boolean(raw.mirrorAll),
    inboundCursorSeq,
    mirroredNativeSeqs,
    ackedOutboxUpToId,
    ackedIds,
    linkedAt: typeof raw.linkedAt === "string" ? raw.linkedAt : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null,
  };
}

function isOutboxEntryAcked(entryId, ackedUpToId, ackedIdsSet) {
  return entryId <= ackedUpToId || ackedIdsSet.has(entryId);
}

function syncMapping({ nativeSeq, codexSeq, agent, channel, truncated }) {
  return { nativeSeq, codexSeq, agent, channel, ...(truncated ? { truncated: true } : {}) };
}

function fitSyncMapping(row, itemBudget) {
  const mapping = syncMapping({ ...row, truncated: true });
  if (jsonBytes(mapping) <= itemBudget) return mapping;
  const { nativeSeq, codexSeq } = row;
  const minimal = { nativeSeq, codexSeq, truncated: true };
  return jsonBytes(minimal) <= itemBudget ? minimal : { nativeSeq, codexSeq };
}

function formatSyncResult(batch) {
  if (!batch) return { linked: false, syncedCount: 0, skippedCount: 0, inboundCursorSeq: 0, posts: [] };
  const { rows, link, head, hasMore, compact, maxTotalBytes, maxPostChars } = batch;
  const posts = [];
  for (const { nativeSeq, payload, codexPost, truncated } of rows) {
    if (!payload) continue;
    const { agent, channel, text, origin } = payload;
    const seq = codexPost?.seq ?? codexPost?.post?.seq;
    const codexSeq = Number.isSafeInteger(seq) && seq > 0 ? seq : null;
    posts.push({
      nativeSeq, codexSeq, agent, channel, text, origin, codexPost: codexPost ?? null,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  const result = {
    linked: true,
    syncedCount: posts.length,
    skippedCount: rows.length - posts.length,
    inboundCursorSeq: rows.at(-1)?.nativeSeq ?? link.inboundCursorSeq,
    nativeHead: head,
    hasMore,
    posts,
  };
  if (!compact && !maxTotalBytes && !maxPostChars && !posts.some((p) => p.truncated)) return result;

  const page = selectBudgetedJsonItems(posts, {
    maxTotalBytes,
    project: compact ? syncMapping : (post) => capResponseText(post, maxPostChars),
    fitFirst: fitSyncMapping,
  });
  return {
    ...result,
    posts: page.items,
    postsDroppedCount: page.droppedCount,
    postsTruncatedCount: page.truncatedCount,
    rawBytes: page.rawBytes,
    renderedBytes: page.renderedBytes,
  };
}

export class CrossSwarmBridge {
  constructor(opts = {}) {
    if (typeof opts === "string") {
      this.defaultSessionDir = path.resolve(opts);
      this.defaultAppDataDir = undefined;
    } else {
      this.defaultSessionDir = opts?.sessionDir ? path.resolve(opts.sessionDir) : null;
      this.defaultAppDataDir = opts?.appDataDir;
    }
  }

  #resolveSessionDir(maybeDir) {
    const raw = typeof maybeDir === "string" ? maybeDir : this.defaultSessionDir;
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
      throw makeError("sessionDir is required.", "INVALID_SESSION_DIR");
    }
    return path.resolve(raw.trim());
  }

  #bridgePath(sessionDir) {
    return path.join(sessionDir, BRIDGE_FILENAME);
  }

  #outboxPath(sessionDir) {
    return path.join(sessionDir, OUTBOX_FILENAME);
  }

  #readBridgeState(sessionDir) {
    const res = loadJsonWithBackup(this.#bridgePath(sessionDir));
    if (res.status === "missing") return { state: null, status: "missing" };
    if (res.status === "corrupt") return { state: null, status: "corrupt" };
    return { state: normalizeBridgeRecord(res.value), status: res.status };
  }

  #readOutboxData(sessionDir) {
    const raw = readFileTextReadOnly(this.#outboxPath(sessionDir));
    if (raw === null) return { entries: [], ackedOutboxUpToId: 0, ackedIds: [] };
    const byId = new Map();
    let ackedOutboxUpToId = 0;
    const ackedSet = new Set();
    for (const rec of parseJsonlRecordsSafe(raw)) {
      if (rec.type === "ack") {
        const upTo = Number(rec.upToId);
        if (Number.isInteger(upTo) && upTo > ackedOutboxUpToId) ackedOutboxUpToId = upTo;
        if (Array.isArray(rec.ids)) {
          for (const rawAckId of rec.ids) {
            const ackId = Number(rawAckId);
            if (Number.isInteger(ackId) && ackId >= 1) ackedSet.add(ackId);
          }
        }
        continue;
      }
      const id = Number(rec.id);
      if (!Number.isInteger(id) || id < 1) continue;
      const targets = Array.isArray(rec.targets) ? rec.targets.map((t) => String(t).toLowerCase()) : [];
      const toAll = Boolean(rec.toAll);
      const codexSeq = Number.isInteger(Number(rec.codexSeq)) ? Number(rec.codexSeq) : 0;
      const fromAgent = typeof rec.fromAgent === "string" && rec.fromAgent ? rec.fromAgent : "coordinator";
      const channel = typeof rec.channel === "string" && rec.channel ? rec.channel : "main";
      const text = typeof rec.text === "string" ? rec.text : "";
      const relayText = typeof rec.relayText === "string" && rec.relayText
        ? rec.relayText
        : formatRelayText({ codexSeq, fromAgent, text, targets, toAll, suppressProseMentions: rec.suppressProseMentions });
      byId.set(id, {
        id,
        createdAt: typeof rec.createdAt === "string" ? rec.createdAt : null,
        codexSeq,
        fromAgent,
        channel,
        targets,
        toAll,
        text,
        relayText,
      });
    }
    const entries = [...byId.values()].sort((a, b) => a.id - b.id);
    const ackedIds = [...ackedSet].filter((id) => id > ackedOutboxUpToId).sort((a, b) => a - b);
    return { entries, ackedOutboxUpToId, ackedIds };
  }

  #effectiveAckState(bridgeState, outboxData) {
    const ackedOutboxUpToId = Math.max(
      bridgeState?.ackedOutboxUpToId || 0,
      outboxData?.ackedOutboxUpToId || 0,
    );
    const ackedSet = new Set([
      ...(bridgeState?.ackedIds || []),
      ...(outboxData?.ackedIds || []),
    ].filter((id) => Number.isInteger(id) && id > ackedOutboxUpToId));
    return {
      ackedOutboxUpToId,
      ackedIds: [...ackedSet].sort((a, b) => a - b),
      ackedSet,
    };
  }

  #countPendingOutbox(entries, ackState) {
    const upTo = ackState?.ackedOutboxUpToId || 0;
    const ackedSet = ackState?.ackedSet || new Set(ackState?.ackedIds || []);
    let count = 0;
    for (const e of entries) {
      if (!isOutboxEntryAcked(e.id, upTo, ackedSet)) count++;
    }
    return count;
  }

  /**
   * Links a Codex swarm session directory to a read-only Antigravity native `/swarm` directory.
   * Initializes `inboundCursorSeq` to current native `head` unless `fromSeq` is explicitly given.
   */
  link(sessionDirOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrOpts === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrOpts : undefined);
    const opts = (hasDir ? maybeOpts : sessionDirOrOpts) || {};
    const {
      conversationId,
      nativeSwarmDir,
      channel = "main",
      mirrorAll = false,
      appDataDir,
      fromSeq,
    } = opts;

    const normChannel = normalizeChannelName(channel, "main");
    if (fromSeq !== undefined && fromSeq !== null) {
      if (!Number.isInteger(fromSeq) || fromSeq < 0) {
        throw makeError("fromSeq must be a non-negative integer.", "INVALID_FROM_SEQ");
      }
    }

    const resolvedNativeDir = resolveNativeSwarmDir({
      conversationId,
      nativeSwarmDir,
      appDataDir: appDataDir ?? this.defaultAppDataDir,
    });
    const effectiveConversationId = conversationId
      ? validateConversationId(conversationId)
      : inferConversationIdFromSwarmDir(resolvedNativeDir);

    const nativeSnapshot = readNativeSwarmSnapshot(resolvedNativeDir);
    const prev = this.#readBridgeState(sessionDir).state;
    const outboxData = this.#readOutboxData(sessionDir);
    const effectiveAck = this.#effectiveAckState(prev, outboxData);
    const sameTarget = Boolean(prev?.linked && prev?.nativeSwarmDir && path.resolve(prev.nativeSwarmDir) === resolvedNativeDir);
    const inboundCursorSeq = fromSeq !== undefined && fromSeq !== null
      ? fromSeq
      : sameTarget
        ? prev.inboundCursorSeq
        : nativeSnapshot.head;
    const ts = nowIso();

    const record = normalizeBridgeRecord({
      schemaVersion: CROSS_SWARM_SCHEMA_VERSION,
      linked: true,
      conversationId: effectiveConversationId,
      nativeSwarmDir: resolvedNativeDir,
      channel: normChannel,
      mirrorAll: Boolean(mirrorAll),
      inboundCursorSeq,
      mirroredNativeSeqs: sameTarget && fromSeq === undefined ? (prev?.mirroredNativeSeqs || []) : [],
      ackedOutboxUpToId: effectiveAck.ackedOutboxUpToId,
      ackedIds: effectiveAck.ackedIds,
      linkedAt: sameTarget && prev?.linkedAt ? prev.linkedAt : ts,
      updatedAt: ts,
      lastSyncedAt: sameTarget ? (prev?.lastSyncedAt || null) : null,
    });

    writeJsonAtomic(this.#bridgePath(sessionDir), record, { backup: true });
    return { link: record, nativeSnapshot };
  }

  /**
   * Unlinks the Codex swarm by removing `native-bridge.json` (and `.bak`) while preserving
   * `native-outbox.jsonl` audit history.
   */
  unlink(sessionDirArg) {
    const sessionDir = this.#resolveSessionDir(sessionDirArg);
    const bridgePath = this.#bridgePath(sessionDir);
    const prev = this.#readBridgeState(sessionDir).state;
    const wasLinked = Boolean(prev?.linked || fs.existsSync(bridgePath));
    const outboxPath = this.#outboxPath(sessionDir);
    if (prev && fs.existsSync(outboxPath)) {
      const outboxData = this.#readOutboxData(sessionDir);
      const effectiveAck = this.#effectiveAckState(prev, outboxData);
      const outboxAckSet = new Set(outboxData.ackedIds);
      const needsFlush = effectiveAck.ackedOutboxUpToId > outboxData.ackedOutboxUpToId
        || effectiveAck.ackedIds.some((id) => !outboxAckSet.has(id));
      if (needsFlush) {
        appendJsonlWithRetry(outboxPath, {
          type: "ack",
          upToId: effectiveAck.ackedOutboxUpToId,
          ids: effectiveAck.ackedIds,
          ackedAt: nowIso(),
        });
      }
    }
    removeFileWithRetry(bridgePath);
    removeFileWithRetry(`${bridgePath}.bak`);
    return {
      unlinked: wasLinked,
      previousConversationId: prev?.conversationId || null,
      outboxPreserved: fs.existsSync(outboxPath),
    };
  }

  /** Returns the active link config if linked, or `null` when unlinked. */
  getLink(sessionDirArg) {
    const sessionDir = this.#resolveSessionDir(sessionDirArg);
    const { state } = this.#readBridgeState(sessionDir);
    return state?.linked ? state : null;
  }

  /** Returns link config, live read-only native snapshot, pending outbox count, and last sync time. */
  getStatus(sessionDirOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrOpts === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrOpts : undefined);
    const opts = (hasDir ? maybeOpts : sessionDirOrOpts) || {};
    const compact = Boolean(opts.compact);
    const hasExplicitIncludePosts = opts.includePosts !== undefined && opts.includePosts !== null;
    const includePosts = hasExplicitIncludePosts ? Boolean(opts.includePosts) : !compact;
    const maxPostChars = normalizePositiveInt(opts.maxPostChars, "maxPostChars", "INVALID_MAX_POST_CHARS");
    const maxTotalBytes = normalizeJsonBudget(opts.maxTotalBytes);

    const { state } = this.#readBridgeState(sessionDir);
    const link = state?.linked ? state : null;
    const outboxData = this.#readOutboxData(sessionDir);
    const effectiveAck = this.#effectiveAckState(state, outboxData);
    const pendingOutboxCount = this.#countPendingOutbox(outboxData.entries, effectiveAck);

    let nativeSnapshot = null;
    let postsMeta = null;
    if (link?.nativeSwarmDir) {
      const requestedMaxPosts = includePosts ? (opts.maxPosts ?? 100) : 0;
      const rawSnap = readNativeSwarmSnapshot(link.nativeSwarmDir, { maxPosts: requestedMaxPosts });
      let recentPosts = rawSnap.recentPosts;
      if (includePosts && (maxPostChars || maxTotalBytes || compact)) {
        const charCap = maxPostChars ?? (compact ? DEFAULT_COMPACT_STATUS_POST_CHARS : null);
        const { items, ...metrics } = selectBudgetedJsonItems(recentPosts, {
          maxTotalBytes: maxTotalBytes ?? (compact ? DEFAULT_COMPACT_STATUS_BYTES : null),
          backward: true,
          project: (post) => capResponseText(post, charCap),
          fitFirst: fitStatusPreview,
        });
        recentPosts = items;
        postsMeta = metrics;
      }

      if (compact) {
        const workers = rawSnap.members.filter((m) => m.role !== "coordinator");
        const live = workers.filter((m) => !m.killed);
        nativeSnapshot = {
          exists: rawSnap.exists,
          nativeSwarmDir: rawSnap.nativeSwarmDir,
          title: rawSnap.title,
          head: rawSnap.head,
          liveCount: live.length,
          workingCount: live.filter((m) => m.state === "working").length,
          members: rawSnap.members.slice(0, MAX_DASHBOARD_MEMBERS),
          hasPlan: Boolean(rawSnap.plan),
          recentPosts,
          updatedAt: rawSnap.updatedAt,
        };
      } else {
        nativeSnapshot = recentPosts === rawSnap.recentPosts ? rawSnap : { ...rawSnap, recentPosts };
      }
    }

    return {
      linked: Boolean(link),
      link,
      nativeSnapshot,
      pendingOutboxCount,
      totalOutboxCount: outboxData.entries.length,
      lastSyncedAt: link?.lastSyncedAt || null,
      ...(postsMeta ? { postsMeta } : {}),
    };
  }

  /**
   * Compact, schema-v7-safe summary for `buildDashboardState().currentSwarm.nativeSwarm`.
   * Never includes full board post bodies so dashboard polling payloads remain tiny.
   */
  getDashboardSummary(sessionDirArg) {
    const sessionDir = this.#resolveSessionDir(sessionDirArg);
    const { state } = this.#readBridgeState(sessionDir);
    const link = state?.linked ? state : null;
    const outboxData = this.#readOutboxData(sessionDir);
    const effectiveAck = this.#effectiveAckState(state, outboxData);
    const pendingOutbox = this.#countPendingOutbox(outboxData.entries, effectiveAck);

    if (!link) {
      return {
        linked: false,
        exists: false,
        conversationId: null,
        title: null,
        head: 0,
        liveCount: 0,
        workingCount: 0,
        pendingOutbox,
        inboundCursorSeq: 0,
        channel: null,
        mirrorAll: false,
        lastSyncedAt: null,
        members: [],
      };
    }

    const snap = readNativeSwarmSnapshot(link.nativeSwarmDir, { maxPosts: 0 });
    const workers = snap.members.filter((m) => m.role !== "coordinator");
    const live = workers.filter((m) => !m.killed);
    const workingCount = live.filter((m) => m.state === "working").length;

    return {
      linked: true,
      exists: snap.exists,
      conversationId: link.conversationId,
      title: snap.title,
      head: snap.head,
      liveCount: live.length,
      workingCount,
      pendingOutbox,
      inboundCursorSeq: link.inboundCursorSeq,
      channel: link.channel,
      mirrorAll: Boolean(link.mirrorAll),
      lastSyncedAt: link.lastSyncedAt,
      members: snap.members.slice(0, MAX_DASHBOARD_MEMBERS),
    };
  }

  // Both sync paths validate the response budget before any append, wake or
  // cursor update. Only maxMirrorChars is allowed to change the stored payload.
  #prepareInboundSync(sessionDirOrFn, maybeFnOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrFn === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrFn : undefined);
    const append = hasDir ? maybeFnOrOpts : sessionDirOrFn;
    const opts = (hasDir ? maybeOpts : maybeFnOrOpts) || {};
    if (typeof append !== "function") {
      throw makeError("appendCodexPostFn must be a function.", "INVALID_CALLBACK");
    }
    const maxTotalBytes = normalizeJsonBudget(opts.maxTotalBytes);
    const maxPostChars = normalizePositiveInt(opts.maxPostChars, "maxPostChars", "INVALID_MAX_POST_CHARS");
    const maxMirrorChars = normalizePositiveInt(opts.maxMirrorChars, "maxMirrorChars", "INVALID_MAX_MIRROR_CHARS");
    const link = this.getLink(sessionDir);
    if (!link) return null;

    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 1000) : 100;
    const mirrorAll = opts.mirrorAll !== undefined ? Boolean(opts.mirrorAll) : Boolean(link.mirrorAll);
    const channel = opts.channel ? normalizeChannelName(opts.channel, link.channel) : link.channel;
    const { posts, head, hasMore } = readNativeBoardSince(link.nativeSwarmDir, link.inboundCursorSeq, { limit });
    const mirrored = new Set(link.mirroredNativeSeqs);
    const rows = posts.map((post) => {
      const nativeSeq = post.seq;
      if (mirrored.has(nativeSeq)) return { nativeSeq };
      const translated = translateInboundToCodex(post, { mirrorAll, maxMirrorChars });
      if (!translated.shouldMirror) return { nativeSeq };
      const { text, origin, routing, truncated } = translated;
      const agent = opts.useCoordinatorAgent ? "coordinator" : `agy:${origin.agent}`;
      return { nativeSeq, truncated, payload: { agent, channel, text, kind: "federated", origin, routing } };
    });

    // The callback assigns the Codex sequence. Reserve its maximum safe width
    // for the first mapping. Later rows can be omitted from the response.
    const first = rows.find((row) => row.payload);
    if (first && maxTotalBytes != null) {
      const minimum = [{ nativeSeq: first.nativeSeq, codexSeq: Number.MAX_SAFE_INTEGER }];
      if (jsonBytes(minimum) > maxTotalBytes) {
        throw new RangeError("maxTotalBytes is too small to guarantee one native-to-Codex sequence mapping.");
      }
    }
    return { sessionDir, link, append, rows, completed: 0, head, hasMore, compact: Boolean(opts.compact), maxPostChars, maxTotalBytes };
  }

  // On callback failure, checkpoint only the acknowledged prefix. The failing
  // row stays eligible for retry, including after an asynchronous rejection.
  #checkpointInboundSync({ sessionDir, link, rows, completed }) {
    if (!completed && link.lastSyncedAt) return;
    const delivered = rows.slice(0, completed);
    const ts = nowIso();
    const updated = normalizeBridgeRecord({
      ...link,
      inboundCursorSeq: delivered.at(-1)?.nativeSeq ?? link.inboundCursorSeq,
      mirroredNativeSeqs: [...link.mirroredNativeSeqs, ...delivered.filter((row) => row.payload).map((row) => row.nativeSeq)],
      lastSyncedAt: ts,
      updatedAt: ts,
    });
    writeJsonAtomic(this.#bridgePath(sessionDir), updated, { backup: true });
  }

  syncInbound(sessionDirOrFn, maybeFnOrOpts, maybeOpts) {
    const batch = this.#prepareInboundSync(sessionDirOrFn, maybeFnOrOpts, maybeOpts);
    if (!batch) return formatSyncResult(null);
    const { append } = batch;
    try {
      for (const row of batch.rows) {
        if (row.payload) row.codexPost = append(row.payload);
        batch.completed++;
      }
    } finally {
      this.#checkpointInboundSync(batch);
    }
    return formatSyncResult(batch);
  }

  async syncInboundAsync(sessionDirOrFn, maybeFnOrOpts, maybeOpts) {
    const batch = this.#prepareInboundSync(sessionDirOrFn, maybeFnOrOpts, maybeOpts);
    if (!batch) return formatSyncResult(null);
    const { append } = batch;
    try {
      for (const row of batch.rows) {
        if (row.payload) row.codexPost = await append(row.payload);
        batch.completed++;
      }
    } finally {
      this.#checkpointInboundSync(batch);
    }
    return formatSyncResult(batch);
  }

  /**
   * Appends a loop-proof outbound relay item to `native-outbox.jsonl` whenever a Codex post
   * targets `@agy:<target>` or `@native:<target>` (or explicit `targets`).
   */
  enqueueOutbound(sessionDirOrPayload, maybePayload) {
    const hasDir = typeof sessionDirOrPayload === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrPayload : undefined);
    const payload = (hasDir ? maybePayload : sessionDirOrPayload) || {};
    const {
      codexSeq = 0,
      fromAgent = "coordinator",
      channel = "main",
      text = "",
      targets,
      kind = "post",
      origin = null,
      originSystem = null,
      routing = null,
      requireLinked = false,
    } = payload;

    const { state } = this.#readBridgeState(sessionDir);
    if (requireLinked && !state?.linked) {
      return { queued: false, entries: [], reason: "not_linked" };
    }

    // Strict anti-loop guards: never re-enqueue posts that arrived from Antigravity or are already relays.
    if (kind === "federated") {
      return { queued: false, entries: [], reason: "loop_federated" };
    }
    const effectiveOrigin = String(origin?.system || originSystem || "").toLowerCase();
    if (effectiveOrigin === "antigravity") {
      return { queued: false, entries: [], reason: "loop_origin" };
    }
    if (typeof fromAgent === "string" && /^(?:agy|native):/i.test(fromAgent.trim())) {
      return { queued: false, entries: [], reason: "loop_agent" };
    }
    if (typeof text !== "string" || !text.trim()) {
      return { queued: false, entries: [], reason: "empty" };
    }
    if (INBOUND_PROVENANCE_PREFIX_RE.test(text)) {
      return { queued: false, entries: [], reason: "loop_provenance" };
    }
    if (CODEX_RELAY_MARKER_RE.test(text)) {
      return { queued: false, entries: [], reason: "loop_marker" };
    }

    // Honor explicit routing envelope: never reparse suppressed prose (e.g. briefs, monitor/auto posts, [done]).
    const suppressProse = Boolean(routing?.suppressProseMentions) || kind === "brief";
    const parsed = suppressProse
      ? { toNative: [], toNativeAll: false }
      : parseCrossSwarmMentions(text);
    const nativeWakeTargets = Array.isArray(routing?.wakeTargets)
      ? routing.wakeTargets.filter((t) => typeof t === "string" && /^@?(?:agy|native):/i.test(t.trim()))
      : [];
    const explicit = normalizeExplicitTargets([
      ...(Array.isArray(targets) ? targets : (typeof targets === "string" ? targets.split(/[\s,]+/) : [])),
      ...(Array.isArray(routing?.nativeTargets) ? routing.nativeTargets : []),
      ...nativeWakeTargets,
    ]);
    const mergedTargets = [...new Set([...parsed.toNative, ...explicit.targets])];
    const toAll = Boolean(parsed.toNativeAll || explicit.toAll || routing?.nativeAll);

    if (mergedTargets.length === 0 && !toAll) {
      return { queued: false, entries: [], reason: suppressProse ? "suppressed_prose" : "no_native_targets" };
    }

    const outboxData = this.#readOutboxData(sessionDir);
    const existing = outboxData.entries;
    const effectiveAck = this.#effectiveAckState(state, outboxData);
    const normSeq = Number.isInteger(Number(codexSeq)) && Number(codexSeq) > 0 ? Number(codexSeq) : 0;
    if (normSeq > 0 && existing.some((e) => e.codexSeq === normSeq)) {
      return { queued: false, entries: [], reason: "duplicate_codex_seq" };
    }

    const maxExistingId = existing.reduce((max, e) => Math.max(max, e.id), effectiveAck.ackedOutboxUpToId);
    const nextId = maxExistingId + 1;
    const safeFrom = sanitizeAgentToken(fromAgent, "coordinator");
    const safeChannel = typeof channel === "string" && channel.trim()
      ? channel.trim().replace(/^#+/, "").toLowerCase()
      : "main";
    const relayText = formatRelayText({
      codexSeq: normSeq,
      fromAgent: safeFrom,
      text,
      targets: mergedTargets,
      toAll,
      suppressProseMentions: suppressProse,
    });

    const entry = {
      id: nextId,
      createdAt: nowIso(),
      codexSeq: normSeq,
      fromAgent: safeFrom,
      channel: safeChannel,
      targets: mergedTargets,
      toAll,
      ...(suppressProse ? { suppressProseMentions: true } : {}),
      text: text.trim(),
      relayText,
    };

    appendJsonlWithRetry(this.#outboxPath(sessionDir), entry);
    return { queued: true, entries: [entry] };
  }

  /**
   * Returns pending (or all if `includeAcked: true`) outbound entries formatted with `relayText`
   * ready for Antigravity's sanctioned `post_message` tool.
   *
   * Safe delivery contract:
   * - Never returns a clipped `relayText` as if it were complete.
   * - When an entry exceeds `maxPostChars` or `maxTotalBytes` (and `full !== true`), returns a
   *   non-relayable stub `{ id, truncated: true, refetchId: id, totalBytes }` with metadata and a
   *   preview when they fit. Reject budgets too small for even the recovery fields.
   * - `refetchIds` lists all stubs. `nextAfterId` stops before the first undelivered entry.
   * - Recover via `pullOutbox({ ids: [id], full: true })`. A targeted lookup leaves
   *   the sequential cursor alone because intervening pending entries may have been skipped.
   */
  pullOutbox(sessionDirOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrOpts === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrOpts : undefined);
    const opts = (hasDir ? maybeOpts : sessionDirOrOpts) || {};
    const afterId = opts.afterId === undefined || opts.afterId === null ? 0 : Number(opts.afterId);
    if (!Number.isInteger(afterId) || afterId < 0) {
      throw makeError("afterId must be a non-negative integer.", "INVALID_AFTER_ID");
    }
    const includeAcked = Boolean(opts.includeAcked);
    const limit = Number.isInteger(opts.limit) && opts.limit >= 0 ? Math.min(opts.limit, 500) : 50;
    const compact = Boolean(opts.compact);
    const wantFull = Boolean(opts.full);
    const maxPostChars = wantFull ? null : normalizePositiveInt(opts.maxPostChars, "maxPostChars", "INVALID_MAX_POST_CHARS");
    const maxTotalBytes = wantFull ? null : normalizeJsonBudget(opts.maxTotalBytes);

    let filterIds = null;
    if (opts.ids !== undefined && opts.ids !== null) {
      if (!Array.isArray(opts.ids)) throw makeError("ids must be an array of positive integers.", "INVALID_OUTBOX_IDS");
      filterIds = new Set();
      for (const rawId of opts.ids) {
        const n = Number(rawId);
        if (!Number.isInteger(n) || n < 1) throw makeError(`Invalid outbox id "${rawId}".`, "INVALID_OUTBOX_IDS");
        filterIds.add(n);
      }
    }

    const { state } = this.#readBridgeState(sessionDir);
    const outboxData = this.#readOutboxData(sessionDir);
    const effectiveAck = this.#effectiveAckState(state, outboxData);
    const ackedUpTo = effectiveAck.ackedOutboxUpToId;
    const ackedSet = effectiveAck.ackedSet;
    const allEntries = outboxData.entries;

    let totalPending = 0;
    const matched = [];
    for (const e of allEntries) {
      const acked = isOutboxEntryAcked(e.id, ackedUpTo, ackedSet);
      if (!acked) totalPending++;
      if (filterIds) {
        if (!filterIds.has(e.id)) continue;
        if (!includeAcked && !wantFull && acked) continue;
        matched.push({ ...e, acked });
        continue;
      }
      if (e.id <= afterId) continue;
      if (!includeAcked && acked) continue;
      matched.push({ ...e, acked });
    }

    const limitSliced = limit === 0 ? [] : matched.slice(0, limit);
    const rawBytes = utf8ByteLength(JSON.stringify(limitSliced));
    const effTotalBytes = wantFull ? null : (maxTotalBytes ?? (compact ? DEFAULT_COMPACT_OUTBOX_BYTES : null));

    const projectComplete = (e) => (compact
      ? { id: e.id, codexSeq: e.codexSeq, fromAgent: e.fromAgent, relayText: e.relayText, acked: e.acked }
      : e);

    const entries = [];
    const refetchIds = [];
    let usedBytes = 2; // "[]"
    let nextAfterId = afterId;

    for (const e of limitSliced) {
      const first = entries.length === 0;
      const exceedsChars = maxPostChars !== null && e.relayText.length > maxPostChars;
      let item = exceedsChars
        ? buildTruncatedOutboxStub(e, { maxPostChars, maxTotalBytes: first ? effTotalBytes : null })
        : projectComplete(e);
      let itemBytes = utf8ByteLength(JSON.stringify(item)) + (first ? 0 : 1);
      const exceedsBytes = effTotalBytes !== null && usedBytes + itemBytes > effTotalBytes;
      if (exceedsBytes) {
        if (!first) break; // Defer intact until it has its own page.
        item = buildTruncatedOutboxStub(e, { maxPostChars, maxTotalBytes: effTotalBytes });
        itemBytes = utf8ByteLength(JSON.stringify(item));
      }

      entries.push(item);
      usedBytes += itemBytes;
      if (item.truncated) refetchIds.push(e.id);
      else if (!refetchIds.length && !filterIds) nextAfterId = e.id;
      if (exceedsBytes) break; // Keep a byte-oversized first entry on its own page.
    }

    const headId = allEntries.length ? allEntries[allEntries.length - 1].id : 0;
    const truncatedCount = refetchIds.length;
    const droppedCount = limitSliced.length - entries.length;
    const hasMore = entries.length < matched.length || truncatedCount > 0;
    const renderedBytes = usedBytes;
    const hasPhaseAOpts = Boolean(compact || maxPostChars || maxTotalBytes || wantFull || filterIds);

    return {
      entries,
      totalPending,
      hasMore,
      ackedOutboxUpToId: ackedUpTo,
      headId,
      ...(hasPhaseAOpts
        ? { nextAfterId, truncatedCount, refetchIds, droppedCount, rawBytes, renderedBytes }
        : {}),
    };
  }

  /**
   * Acknowledges relayed outbox entries durably in `native-outbox.jsonl` (preserved across
   * `unlink()` / re-`link()`) and mirrors `ackedOutboxUpToId` + `ackedIds` in `native-bridge.json`
   * when linked so entries are never relayed twice.
   */
  ackOutbox(sessionDirOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrOpts === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrOpts : undefined);
    const opts = (hasDir ? maybeOpts : sessionDirOrOpts) || {};
    const { upToId, ids } = opts;

    if (upToId !== undefined && upToId !== null) {
      if (!Number.isInteger(upToId) || upToId < 0) {
        throw makeError("upToId must be a non-negative integer.", "INVALID_ACK_ID");
      }
    }
    const validIds = [];
    if (ids !== undefined && ids !== null) {
      if (!Array.isArray(ids)) throw makeError("ids must be an array of positive integers.", "INVALID_ACK_ID");
      for (const rawId of ids) {
        const n = Number(rawId);
        if (!Number.isInteger(n) || n < 1) {
          throw makeError(`Invalid outbox ack id "${rawId}".`, "INVALID_ACK_ID");
        }
        validIds.push(n);
      }
    }
    if ((upToId === undefined || upToId === null) && validIds.length === 0) {
      throw makeError("Provide upToId and/or ids to acknowledge outbox entries.", "INVALID_ACK_ID");
    }

    const outboxData = this.#readOutboxData(sessionDir);
    if (validIds.length) {
      // Check the whole batch against actual relay rows, including gaps below
      // the head, before committing either the prefix or any sparse ACK.
      const missing = new Set(validIds);
      for (const { id } of outboxData.entries) missing.delete(id);
      if (missing.size) {
        throw makeError(`Unknown/nonexistent outbox id(s): ${[...missing].join(", ")}.`, "INVALID_ACK_ID");
      }
    }
    const { state: prev } = this.#readBridgeState(sessionDir);
    const effectiveAck = this.#effectiveAckState(prev, outboxData);
    const nextUpTo = upToId !== undefined && upToId !== null
      ? Math.max(effectiveAck.ackedOutboxUpToId, upToId)
      : effectiveAck.ackedOutboxUpToId;
    const nextAckedSet = new Set([...effectiveAck.ackedIds, ...validIds].filter((id) => id > nextUpTo));
    const nextAckedIds = [...nextAckedSet].sort((a, b) => a - b);
    const ts = nowIso();

    // Persist durable ack record alongside outbox history so unlink()+link() never replays acked entries.
    appendJsonlWithRetry(this.#outboxPath(sessionDir), {
      type: "ack",
      upToId: nextUpTo,
      ids: nextAckedIds,
      ackedAt: ts,
    });

    if (prev) {
      const updated = normalizeBridgeRecord({
        ...prev,
        ackedOutboxUpToId: nextUpTo,
        ackedIds: nextAckedIds,
        updatedAt: ts,
      });
      writeJsonAtomic(this.#bridgePath(sessionDir), updated, { backup: true });
    }

    const pendingOutboxCount = this.#countPendingOutbox(outboxData.entries, {
      ackedOutboxUpToId: nextUpTo,
      ackedSet: nextAckedSet,
    });
    return {
      ackedOutboxUpToId: nextUpTo,
      ackedIds: nextAckedIds,
      pendingOutboxCount,
    };
  }
}

export function buildNativeSwarmDashboardSummary(sessionDir, opts = {}) {
  return new CrossSwarmBridge(opts).getDashboardSummary(sessionDir);
}

/**
 * Read one page without acknowledging anything. As in pullOutbox, the byte
 * budget covers the JSON entries array. The sequential cursor stops at a
 * stub, but complete relays after it can still be confirmed individually.
 */
export function batchPullAndFormatOutbox(sessionDir, {
  afterId = 0, limit = 50, maxPostChars = 2000, maxTotalBytes = 8000,
} = {}) {
  const charCap = normalizePositiveInt(maxPostChars, "maxPostChars", "INVALID_MAX_POST_CHARS") ?? 2000;
  const byteCap = normalizeJsonBudget(maxTotalBytes) ?? 8000;
  // Select pending entries once. Budget the delivery format itself, so a
  // large preview or repeated sender metadata cannot crowd out later relays.
  const page = new CrossSwarmBridge().pullOutbox(sessionDir, { afterId, limit, compact: true, full: true });
  const entries = [], refetchIds = [], confirmAckIds = [];
  let nextAfterId = Number(afterId), renderedBytes = 2;
  for (const { id, relayText } of page.entries) {
    let row = { id, relayText };
    let bytes = relayText.length > charCap ? Infinity : jsonBytes(row);
    if (bytes + 2 > byteCap) {
      row = outboxRefetchStub(row);
      bytes = jsonBytes(row);
    }
    const cost = bytes + (entries.length ? 1 : 0);
    if (renderedBytes + cost > byteCap) {
      if (!entries.length) throw new RangeError("maxTotalBytes is too small for an outbox refetch stub. Increase maxTotalBytes.");
      break; // Defer a row that fits on its own page intact.
    }
    entries.push(row);
    renderedBytes += cost;
    if (row.truncated) refetchIds.push(id);
    else {
      confirmAckIds.push(id);
      if (!refetchIds.length) nextAfterId = id;
    }
  }
  const droppedCount = page.entries.length - entries.length;
  return {
    ...page, entries, nextAfterId, renderedBytes, droppedCount, refetchIds, confirmAckIds,
    truncatedCount: refetchIds.length,
    hasMore: page.hasMore || droppedCount > 0 || refetchIds.length > 0,
  };
}

/**
 * Pass only IDs confirmed by the destination. An explicit upToId confirms
 * the entire prefix, so never infer it from the last entry of a sparse page.
 */
export function ackOutboxSparse(sessionDir, { ids = [], upToId = null } = {}) {
  return new CrossSwarmBridge().ackOutbox(sessionDir, { ids, upToId });
}

/** One line for getStatus, getDashboardSummary or syncInbound, without bodies. */
export function formatFederationDigest(statusOrSync) {
  const s = statusOrSync ?? {};
  const fields = [s.linked ? "linked" : "unlinked"];
  const add = (key, value) => {
    if (Number.isSafeInteger(value) && value >= 0) fields.push(`${key}=${value}`);
  };
  add("cursor", s.inboundCursorSeq ?? s.link?.inboundCursorSeq);
  add("head", s.nativeHead ?? s.nativeSnapshot?.head ?? s.head);
  add("synced", s.syncedCount);
  add("skipped", s.skippedCount);
  add("pending", s.pendingOutboxCount ?? s.pendingOutbox);
  if (s.hasMore) fields.push("hasMore=true");
  return fields.join(" ");
}
