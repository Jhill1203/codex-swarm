import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

let tmpCounter = 0;

const nowIso = () => new Date().toISOString();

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

/**
 * Parses cross-swarm mentions from message text while ignoring inbound provenance tags
 * (`[agy:#<seq> @agy:<agent>]`) to avoid accidental echo routing.
 */
export function parseCrossSwarmMentions(text) {
  const toNative = new Set();
  const toCodex = new Set();
  const toCodexChannels = new Set();
  let toCodexAll = false;
  let toNativeAll = false;

  if (typeof text === "string" && text) {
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
 * Translates an Antigravity native board post into a Codex board post with strict loop prevention
 * and provenance prefix `[agy:#<seq> @agy:<agent>] `.
 */
export function translateInboundToCodex(post, { mirrorAll = false } = {}) {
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

  const mentions = parseCrossSwarmMentions(rawText);
  const hasCodexMention = mentions.toCodex.length > 0 || mentions.toCodexChannels.length > 0 || mentions.toCodexAll;
  const hasSyncTag = INBOUND_SYNC_TAG_RE.test(rawText);

  if (!mirrorAll && !hasCodexMention && !hasSyncTag) {
    return { shouldMirror: false, text: null, origin, mentions, reason: "no_target" };
  }

  const rewritten = rawText.replace(CODEX_MENTION_RE, (_full, _prefix, hash, rawTarget) => {
    const target = rawTarget.toLowerCase();
    if (hash === "#") {
      if (target === "main") return "@all";
      return CHANNEL_RE.test(target) ? `@#${target}` : _full;
    }
    if (target === "all") return "@all";
    return `@${target}`;
  }).trim();

  return {
    shouldMirror: true,
    text: `[agy:#${seq} @agy:${agent}] ${rewritten}`,
    origin,
    mentions,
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

function formatRelayText({ codexSeq, fromAgent, text, targets, toAll }) {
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
  const cleanedBody = bodySource.replace(
    BODY_NATIVE_MENTION_RE,
    (full, provenance, _prefix, target) => (provenance ? provenance : `@${target.toLowerCase()}`),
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
        : formatRelayText({ codexSeq, fromAgent, text, targets, toAll });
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
    const { state } = this.#readBridgeState(sessionDir);
    const link = state?.linked ? state : null;
    const outboxData = this.#readOutboxData(sessionDir);
    const effectiveAck = this.#effectiveAckState(state, outboxData);
    const pendingOutboxCount = this.#countPendingOutbox(outboxData.entries, effectiveAck);
    const nativeSnapshot = link?.nativeSwarmDir
      ? readNativeSwarmSnapshot(link.nativeSwarmDir, { maxPosts: opts.maxPosts ?? 100 })
      : null;

    return {
      linked: Boolean(link),
      link,
      nativeSnapshot,
      pendingOutboxCount,
      totalOutboxCount: outboxData.entries.length,
      lastSyncedAt: link?.lastSyncedAt || null,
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

  /**
   * Synchronously reads new Antigravity native posts after `inboundCursorSeq`, translates and
   * deduplicates them, invokes `appendCodexPostFn`, and persists the updated cursor atomically.
   */
  syncInbound(sessionDirOrFn, maybeFnOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrFn === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrFn : undefined);
    const appendCodexPostFn = hasDir ? maybeFnOrOpts : sessionDirOrFn;
    const opts = (hasDir ? maybeOpts : maybeFnOrOpts) || {};

    if (typeof appendCodexPostFn !== "function") {
      throw makeError("appendCodexPostFn must be a function.", "INVALID_CALLBACK");
    }

    const link = this.getLink(sessionDir);
    if (!link) {
      return { linked: false, syncedCount: 0, skippedCount: 0, inboundCursorSeq: 0, posts: [] };
    }

    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 1000) : 100;
    const effectiveMirrorAll = opts.mirrorAll !== undefined ? Boolean(opts.mirrorAll) : Boolean(link.mirrorAll);
    const channel = opts.channel ? normalizeChannelName(opts.channel, link.channel) : link.channel;
    const { posts: nativePosts, head, hasMore } = readNativeBoardSince(link.nativeSwarmDir, link.inboundCursorSeq, { limit });

    const mirroredSet = new Set(link.mirroredNativeSeqs || []);
    let nextCursor = link.inboundCursorSeq;
    let syncedCount = 0;
    let skippedCount = 0;
    const mirroredPosts = [];

    try {
      for (const nativePost of nativePosts) {
        if (mirroredSet.has(nativePost.seq)) {
          skippedCount++;
          if (nativePost.seq > nextCursor) nextCursor = nativePost.seq;
          continue;
        }
        const translated = translateInboundToCodex(nativePost, { mirrorAll: effectiveMirrorAll });
        if (!translated.shouldMirror) {
          skippedCount++;
          if (nativePost.seq > nextCursor) nextCursor = nativePost.seq;
          continue;
        }
        const agent = opts.useCoordinatorAgent ? "coordinator" : `agy:${translated.origin.agent}`;
        const codexPost = appendCodexPostFn({
          agent,
          channel,
          text: translated.text,
          kind: "federated",
          origin: translated.origin,
        });
        mirroredSet.add(nativePost.seq);
        if (nativePost.seq > nextCursor) nextCursor = nativePost.seq;
        syncedCount++;
        mirroredPosts.push({
          nativeSeq: nativePost.seq,
          agent,
          channel,
          text: translated.text,
          origin: translated.origin,
          codexPost: codexPost ?? null,
        });
      }
    } finally {
      if (nextCursor > link.inboundCursorSeq || syncedCount > 0 || skippedCount > 0 || !link.lastSyncedAt) {
        const ts = nowIso();
        const updated = normalizeBridgeRecord({
          ...link,
          inboundCursorSeq: nextCursor,
          mirroredNativeSeqs: [...mirroredSet],
          lastSyncedAt: ts,
          updatedAt: ts,
        });
        writeJsonAtomic(this.#bridgePath(sessionDir), updated, { backup: true });
      }
    }

    return {
      linked: true,
      syncedCount,
      skippedCount,
      inboundCursorSeq: nextCursor,
      nativeHead: head,
      hasMore,
      posts: mirroredPosts,
    };
  }

  /**
   * Async variant of `syncInbound` for callers whose `appendCodexPostFn` returns a Promise.
   */
  async syncInboundAsync(sessionDirOrFn, maybeFnOrOpts, maybeOpts) {
    const hasDir = typeof sessionDirOrFn === "string";
    const sessionDir = this.#resolveSessionDir(hasDir ? sessionDirOrFn : undefined);
    const appendCodexPostFn = hasDir ? maybeFnOrOpts : sessionDirOrFn;
    const opts = (hasDir ? maybeOpts : maybeFnOrOpts) || {};

    if (typeof appendCodexPostFn !== "function") {
      throw makeError("appendCodexPostFn must be a function.", "INVALID_CALLBACK");
    }

    const link = this.getLink(sessionDir);
    if (!link) {
      return { linked: false, syncedCount: 0, skippedCount: 0, inboundCursorSeq: 0, posts: [] };
    }

    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 1000) : 100;
    const effectiveMirrorAll = opts.mirrorAll !== undefined ? Boolean(opts.mirrorAll) : Boolean(link.mirrorAll);
    const { posts: nativePosts, head, hasMore } = readNativeBoardSince(link.nativeSwarmDir, link.inboundCursorSeq, { limit });

    const mirroredSet = new Set(link.mirroredNativeSeqs || []);
    let nextCursor = link.inboundCursorSeq;
    let syncedCount = 0;
    let skippedCount = 0;
    const mirroredPosts = [];

    try {
      for (const nativePost of nativePosts) {
        if (mirroredSet.has(nativePost.seq)) {
          skippedCount++;
          if (nativePost.seq > nextCursor) nextCursor = nativePost.seq;
          continue;
        }
        const translated = translateInboundToCodex(nativePost, { mirrorAll: effectiveMirrorAll });
        if (!translated.shouldMirror) {
          skippedCount++;
          if (nativePost.seq > nextCursor) nextCursor = nativePost.seq;
          continue;
        }
        const agent = opts.useCoordinatorAgent ? "coordinator" : `agy:${translated.origin.agent}`;
        const channel = opts.channel ? normalizeChannelName(opts.channel, link.channel) : link.channel;
        const codexPost = await appendCodexPostFn({
          agent,
          channel,
          text: translated.text,
          kind: "federated",
          origin: translated.origin,
        });
        mirroredSet.add(nativePost.seq);
        if (nativePost.seq > nextCursor) nextCursor = nativePost.seq;
        syncedCount++;
        mirroredPosts.push({
          nativeSeq: nativePost.seq,
          agent,
          channel,
          text: translated.text,
          origin: translated.origin,
          codexPost: codexPost ?? null,
        });
      }
    } finally {
      if (nextCursor > link.inboundCursorSeq || syncedCount > 0 || skippedCount > 0 || !link.lastSyncedAt) {
        const ts = nowIso();
        const updated = normalizeBridgeRecord({
          ...link,
          inboundCursorSeq: nextCursor,
          mirroredNativeSeqs: [...mirroredSet],
          lastSyncedAt: ts,
          updatedAt: ts,
        });
        writeJsonAtomic(this.#bridgePath(sessionDir), updated, { backup: true });
      }
    }

    return {
      linked: true,
      syncedCount,
      skippedCount,
      inboundCursorSeq: nextCursor,
      nativeHead: head,
      hasMore,
      posts: mirroredPosts,
    };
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

    const parsed = parseCrossSwarmMentions(text);
    const explicit = normalizeExplicitTargets(targets);
    const mergedTargets = [...new Set([...parsed.toNative, ...explicit.targets])];
    const toAll = Boolean(parsed.toNativeAll || explicit.toAll);

    if (mergedTargets.length === 0 && !toAll) {
      return { queued: false, entries: [], reason: "no_native_targets" };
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
    });

    const entry = {
      id: nextId,
      createdAt: nowIso(),
      codexSeq: normSeq,
      fromAgent: safeFrom,
      channel: safeChannel,
      targets: mergedTargets,
      toAll,
      text: text.trim(),
      relayText,
    };

    appendJsonlWithRetry(this.#outboxPath(sessionDir), entry);
    return { queued: true, entries: [entry] };
  }

  /**
   * Returns pending (or all if `includeAcked: true`) outbound entries formatted with `relayText`
   * ready for Antigravity's sanctioned `post_message` tool.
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
      if (e.id <= afterId) continue;
      if (!includeAcked && acked) continue;
      matched.push({ ...e, acked });
    }

    const entries = limit === 0 ? [] : matched.slice(0, limit);
    const headId = allEntries.length ? allEntries[allEntries.length - 1].id : 0;

    return {
      entries,
      totalPending,
      hasMore: matched.length > entries.length,
      ackedOutboxUpToId: ackedUpTo,
      headId,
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

    const { state: prev } = this.#readBridgeState(sessionDir);
    const outboxData = this.#readOutboxData(sessionDir);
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
