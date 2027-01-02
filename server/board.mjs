import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_NAMES = new Set(["all", "coordinator", "system", "monitor"]);

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MENTION_RE = /(?<![A-Za-z0-9_.-])@(#?)([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
const TRANSCRIPT_CACHE_MAX = 240;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\s*(?:\..*)?)?$/i;
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";
const RETRYABLE_FS = new Set(["EPERM", "EBUSY", "EACCES"]);
const MEMBERS_FLUSH_MS = 300;
const OWNER_RECHECK_MS = 2_000;
/** Member patch keys that are high-frequency/non-critical and may be coalesced (debounced). */
export const NON_CRITICAL_MEMBER_KEYS = Object.freeze(new Set([
  "usage", "usageReported", "usageComplete", "usageTurnBaseline", "lastActivity", "lastProgressAt",
  "read_seq", "deliveredSeq", "last_post_seq", "last_post_time", "parked_on",
]));
const BACKED_UP_FILES = new Set(["meta.json", "members.json", "channels.json", "waves.json"]);
let tmpCounter = 0;
const liveStores = new Set();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const store of liveStores) {
      try { store.flushAll(); } catch {}
      try { store.releaseOwnership(); } catch {}
    }
  });
}

const nowIso = () => new Date().toISOString();
export const defaultUsage = () => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });
const mainChannel = (ts) => ({
  name: "main", topic: "Swarm-wide announcements, decisions, and cross-area coordination",
  creator: "coordinator", fromSeq: null, createdAt: ts, archived: false, archivedAt: null,
});
const mentionsDirect = (m, member) =>
  m.all || m.members.includes(member.name) || Boolean(member.group && m.members.includes(member.group));

/** True for Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9), with or without extension. */
export function isWindowsReservedName(name) {
  return typeof name === "string" && WINDOWS_RESERVED_RE.test(name.trim());
}

export function validateName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`Invalid member name "${name}".`);
  if (RESERVED_NAMES.has(name) || name.startsWith("coordinator-")) throw new Error(`Member name "${name}" is reserved.`);
  if (isWindowsReservedName(name)) throw new Error(`Member name "${name}" is a reserved Windows device name.`);
  return name;
}

export function validateSwarmId(id) {
  if (typeof id !== "string" || !SWARM_ID_RE.test(id)) throw new Error(`Invalid swarmId "${id}".`);
  if (/[. ]$/.test(id)) throw new Error(`Invalid swarmId "${id}": trailing dots or spaces are not allowed.`);
  if (isWindowsReservedName(id)) throw new Error(`Invalid swarmId "${id}": reserved Windows device name.`);
  return id;
}

export function validateChannel(channel) {
  if (typeof channel !== "string" || !CHANNEL_RE.test(channel)) throw new Error(`Invalid channel name "${channel}".`);
  return channel;
}

const CROSS_SWARM_PREFIXES = new Set(["agy", "native", "codex", "cs"]);
const ROUTING_KINDS = new Set(["normal", "done", "auto", "monitor", "federation"]);

/** Exact UTF-8 byte length of a string. */
export function utf8ByteLength(str) {
  return Buffer.byteLength(String(str ?? ""), "utf8");
}

/**
 * Slices a string by UTF-8 byte offset and byte budget without ever splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function sliceUtf8Bytes(str, offsetBytes = 0, maxBytes = null) {
  const source = String(str ?? "");
  const buf = Buffer.from(source, "utf8");
  const totalBytes = buf.length;
  let start = Number.isFinite(Number(offsetBytes)) ? Math.max(0, Math.floor(Number(offsetBytes))) : 0;
  if (start > totalBytes) start = totalBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to land on a code point boundary.
  while (start < totalBytes && (buf[start] & 0xc0) === 0x80) start++;

  let end;
  if (maxBytes === null || maxBytes === undefined) {
    end = totalBytes;
  } else {
    const budget = positiveLimit(maxBytes) ?? 0;
    end = Math.min(totalBytes, start + budget);
    if (end < totalBytes) {
      // Back up before any trailing incomplete UTF-8 code point.
      while (end > start && (buf[end] & 0xc0) === 0x80) end--;
    }
    // Guarantee forward progress for any positive byte budget when smaller than the next code point.
    if (budget > 0 && end === start && start < totalBytes) {
      end = start + 1;
      while (end < totalBytes && (buf[end] & 0xc0) === 0x80) end++;
    }
  }
  const text = buf.subarray(start, end).toString("utf8");
  const returnedBytes = end - start;
  const truncated = end < totalBytes;
  return {
    text,
    totalBytes,
    offsetBytes: start,
    returnedBytes,
    nextOffsetBytes: truncated ? end : null,
    truncated,
  };
}

function sliceCharsSurrogateSafe(str, maxChars) {
  if (str.length <= maxChars) return str;
  const limit = Math.max(0, Math.floor(maxChars));
  let cut = limit;
  if (cut > 0 && cut < str.length) {
    const code = str.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
  }
  // Guarantee forward progress when maxChars === 1 lands inside a leading surrogate pair.
  if (limit > 0 && cut === 0 && str.length >= 2) {
    const hi = str.charCodeAt(0), lo = str.charCodeAt(1);
    if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut = 2;
  }
  return str.slice(0, cut);
}

function positiveLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : null;
}

function jsonByteBudget(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 2) throw new RangeError("maxTotalBytes must be an integer of at least 2 bytes.");
  return n;
}

function previewPointer(seq, preview, maxBytes, compact) {
  const { offsetBytes, returnedBytes, nextOffsetBytes, totalBytes } = preview;
  const range = offsetBytes || maxBytes ? `${offsetBytes}..${nextOffsetBytes}` : returnedBytes;
  const maxPart = maxBytes === null ? "" : `, maxBytes: ${maxBytes}`;
  const call = Number.isInteger(seq)
    ? `read_board({ seqs: [${seq}], full: true, offsetBytes: ${nextOffsetBytes}${maxPart} })`
    : null;
  if (compact) return call ? `\n… ${call}` : `\n… [next=${nextOffsetBytes}${maxPart}]`;
  return `\n… [truncated ${range}/${totalBytes} B${call ? `; next: ${call}` : ""}]`;
}

// Bind the source window once. A smaller JSON budget must never enlarge the
// requested character/byte window or replace maxBytes in the continuation.
function fitPostPreview(post, {
  maxChars, maxBytes, offsetBytes, full, summary, compactPointer,
}, itemBudget, project, serialize) {
  const raw = typeof post === "string" ? post : String(post?.text ?? "");
  const windowed = offsetBytes > 0 || maxBytes !== null;
  const window = windowed ? sliceUtf8Bytes(raw, offsetBytes, maxBytes) : null;
  const start = window?.offsetBytes ?? 0;
  const totalBytes = window?.totalBytes ?? utf8ByteLength(raw);
  const asSummary = summary && !windowed;
  const source = asSummary ? raw.replace(/\s+/g, " ").trim() : (window?.text ?? raw);
  const charCap = asSummary ? (maxChars ?? 160) : (windowed || full ? null : maxChars);
  const limit = Math.min(source.length, charCap ?? source.length);

  const candidate = (chars, pointer) => {
    const addEllipsis = asSummary && chars < source.length && chars > 1;
    const body = sliceCharsSurrogateSafe(source, addEllipsis ? chars - 1 : chars);
    const returnedBytes = !asSummary && body === source ? (window?.returnedBytes ?? totalBytes) : utf8ByteLength(body);
    const truncated = asSummary ? body.length < source.length : start + returnedBytes < totalBytes;
    const preview = {
      text: body,
      truncated,
      totalBytes,
      offsetBytes: start,
      returnedBytes,
      // A flattened summary is an index, not an offset into the original post.
      nextOffsetBytes: truncated && !asSummary ? start + returnedBytes : null,
    };
    if (truncated && asSummary) {
      if (addEllipsis && body.length < chars) preview.text += "…";
    } else if (truncated && pointer !== "fields") {
      preview.text += previewPointer(post?.seq, preview, maxBytes, pointer === "compact");
    }
    const item = project(preview, windowed, asSummary);
    if (!serialize) return { item, truncated };
    const serialized = serialize(item);
    // Without a requested maxBytes, a structured response can fall back to
    // nextOffsetBytes. Text-only projections always need the refetch call.
    if (pointer === "fields" && serialized?.nextOffsetBytes !== preview.nextOffsetBytes) return null;
    return { item, truncated, bytes: utf8ByteLength(JSON.stringify(serialized) ?? "null") };
  };

  const primary = compactPointer ? "compact" : "normal";
  const initial = candidate(limit, primary);
  if (itemBudget === null || initial.bytes <= itemBudget) return initial;

  const modes = [primary];
  if (!asSummary && !compactPointer) modes.push("compact");
  if (!asSummary && maxBytes === null) modes.push("fields");
  for (const mode of modes) {
    let lo = 1, hi = limit, best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const cand = candidate(mid, mode);
      if (cand && cand.bytes <= itemBudget) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) return best;
  }
  throw new RangeError("maxTotalBytes is too small for one post and its continuation. Increase maxTotalBytes.");
}

const identity = (value) => value;

/**
 * Render a lossless raw byte window or a character preview. maxBytes bounds the
 * source window. Optional maxTotalBytes counts the JSON-encoded preview object,
 * including the continuation and metadata.
 */
export function renderPostPreview(post, {
  maxChars = 2000,
  maxBytes = null,
  offsetBytes = 0,
  full = false,
  compactPointer = false,
  maxTotalBytes = null,
} = {}) {
  const budget = jsonByteBudget(maxTotalBytes);
  return fitPostPreview(post, {
    maxChars: positiveLimit(maxChars),
    maxBytes: positiveLimit(maxBytes),
    offsetBytes,
    full,
    compactPointer,
  }, budget, identity, budget === null ? null : identity).item;
}

function projectPost(post, preview, windowed, asSummary) {
  if (windowed) return { ...post, ...preview };
  if (!asSummary && !preview.truncated) return post;
  const item = { ...post, text: preview.text };
  if (preview.truncated) {
    item.truncated = true;
    item.totalBytes = preview.totalBytes;
    if (!asSummary) item.nextOffsetBytes = preview.nextOffsetBytes;
  }
  return item;
}

/**
 * Bound the final JSON array of projected posts, including escaping, separators
 * and brackets. Backward reads select newest first and return chronological
 * order. Never advance a cursor over a deferred post or emit an oversized item.
 */
export function selectByteBudgetedPosts(posts, {
  maxTotalBytes = null,
  maxPostChars = null,
  maxBytes = null,
  offsetBytes = 0,
  summary = false,
  full = false,
  serializeItem = null,
  direction = "forward",
} = {}) {
  const list = Array.isArray(posts) ? posts : [];
  const serialize = typeof serializeItem === "function" ? serializeItem : identity;
  const budget = jsonByteBudget(maxTotalBytes);
  const options = { maxChars: positiveLimit(maxPostChars), maxBytes: positiveLimit(maxBytes), offsetBytes, summary, full };
  const backward = direction === "backward";
  const selected = [];
  let truncatedCount = 0;
  let renderedBytes = 2;
  const rawBytes = list.reduce((total, post, i) =>
    total + (i ? 1 : 0) + utf8ByteLength(JSON.stringify(serialize(post)) ?? "null"), 2);
  for (let i = 0; i < list.length; i++) {
    const post = list[backward ? list.length - 1 - i : i];
    // Only shrink an oversized first item. Defer subsequent posts intact.
    const firstBudget = i === 0 && budget !== null ? budget - 2 : null;
    const cand = fitPostPreview(post, options, firstBudget,
      (preview, windowed, asSummary) => projectPost(post, preview, windowed, asSummary), serialize);
    const nextBytes = renderedBytes + (i ? 1 : 0) + cand.bytes;
    if (budget !== null && nextBytes > budget) break;
    selected.push(cand.item);
    renderedBytes = nextBytes;
    if (cand.truncated) truncatedCount++;
  }
  if (backward) selected.reverse();
  const deferred = backward ? list.slice(0, list.length - selected.length) : list.slice(selected.length);
  const droppedSeqs = deferred.map((post) => post?.seq).filter((seq) => seq !== undefined);
  return {
    posts: selected,
    truncatedCount,
    droppedSeqs,
    nextSince: selected.at(-1)?.seq ?? null,
    beforeSeq: backward && deferred.length ? selected[0]?.seq ?? null : null,
    renderedBytes,
    rawBytes,
  };
}

// Preserve UTF-16 indices and line endings so matches can also be applied to
// the original text when translating cross-swarm messages.
const blankCode = (text) => text.replace(/[^\r\n]+/g, (line) => " ".repeat(line.length));

function maskInlineCode(prose) {
  // A delimiter can only close a run of the same width. Index the next
  // matching run once instead of rescanning the tail for unmatched backticks.
  const runs = [], lastByWidth = new Map();
  for (const match of prose.matchAll(/`+/g)) {
    const width = match[0].length;
    const previous = lastByWidth.get(width);
    if (previous) previous.close = match.index + width;
    const run = { start: match.index, close: null };
    runs.push(run);
    lastByWidth.set(width, run);
  }
  let result = "", pos = 0;
  for (const { start, close } of runs) {
    if (start < pos || close === null) continue;
    result += prose.slice(pos, start) + blankCode(prose.slice(start, close));
    pos = close;
  }
  return result + prose.slice(pos);
}

/** Mask Markdown fenced blocks and inline spans without changing LF or CRLF. */
export function maskMarkdownCodeSpans(text) {
  const raw = String(text ?? "");
  if (!/[`~]/.test(raw)) return raw;
  let result = "", pos = 0, fence = null;
  for (const match of raw.matchAll(/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [, marker, rest] = match;
    if (fence === null) {
      if (marker[0] === "`" && rest.includes("`")) continue;
      // Inline spans cannot extend across the boundary of a fenced block.
      result += maskInlineCode(raw.slice(pos, match.index));
      pos = match.index;
      fence = marker;
    } else if (marker[0] === fence[0] && marker.length >= fence.length && /^[ \t]*$/.test(rest)) {
      const end = match.index + match[0].length;
      result += blankCode(raw.slice(pos, end));
      pos = end;
      fence = null;
    }
  }
  return result + (fence === null ? maskInlineCode(raw.slice(pos)) : blankCode(raw.slice(pos)));
}

export function parseMentions(text) {
  const members = new Set(), channels = new Set();
  let all = false;
  if (typeof text === "string" && text) {
    const scanText = maskMarkdownCodeSpans(text);
    MENTION_RE.lastIndex = 0;
    for (let m; (m = MENTION_RE.exec(scanText)) !== null; ) {
      const token = m[2].toLowerCase();
      // Ignore cross-swarm namespace prefixes like @agy:coordinator or @codex:#ch so they don't register fake local member mentions.
      if (!m[1] && CROSS_SWARM_PREFIXES.has(token)) {
        const after = scanText.slice(m.index + m[0].length);
        if (/^:[A-Za-z0-9_#-]/.test(after)) continue;
      }
      if (m[1] === "#") { if (token === "main") throw new Error("Cannot mention @#main; use @all instead."); channels.add(token); }
      else if (token === "all") all = true;
      else members.add(token);
    }
  }
  return { all, members: [...members], channels: [...channels] };
}

function normalizeRoutingEnvelope(routing) {
  if (!routing || typeof routing !== "object" || Array.isArray(routing)) return null;
  const kindRaw = typeof routing.kind === "string" ? routing.kind.trim().toLowerCase() : "normal";
  const kind = ROUTING_KINDS.has(kindRaw) ? kindRaw : "normal";
  const suppressProseMentions = Boolean(routing.suppressProseMentions);
  let all = Boolean(routing.all);
  const members = new Set();
  const channels = new Set();
  const rawTargets = Array.isArray(routing.wakeTargets) ? routing.wakeTargets : [];
  for (const raw of rawTargets) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
    if (!cleaned) continue;
    if (cleaned === "all" || cleaned === "#main") { all = true; continue; }
    if (cleaned.startsWith("#")) {
      const ch = cleaned.replace(/^#+/, "");
      if (ch === "main") all = true;
      else if (CHANNEL_RE.test(ch)) channels.add(ch);
      continue;
    }
    members.add(cleaned);
  }
  if (Array.isArray(routing.channels)) {
    for (const rawCh of routing.channels) {
      if (typeof rawCh !== "string") continue;
      const ch = rawCh.trim().replace(/^@?#?/, "").toLowerCase();
      if (!ch) continue;
      if (ch === "main") all = true;
      else if (CHANNEL_RE.test(ch)) channels.add(ch);
    }
  }
  const normalizedWakeTargets = [
    ...[...members],
    ...[...channels].map((ch) => `#${ch}`),
  ];
  return {
    envelope: {
      kind,
      wakeTargets: normalizedWakeTargets.length ? normalizedWakeTargets : (routing.wakeTargets === null ? null : []),
      all,
      suppressProseMentions,
      // Native recipients belong to the outbox, never the local wake set.
      ...(Array.isArray(routing.nativeTargets)
        ? { nativeTargets: routing.nativeTargets.filter((target) => typeof target === "string") }
        : {}),
      ...(typeof routing.nativeAll === "boolean" ? { nativeAll: routing.nativeAll } : {}),
    },
    mentions: { all, members: [...members], channels: [...channels] },
  };
}

const CLOSEOUT_TEXT_RE = /^\s*\[done\](?=\s|$)/i;

/** True when text starts with a standalone `[done]` tag (followed by whitespace or end-of-string). */
export function isCloseoutText(text) {
  return typeof text === "string" && CLOSEOUT_TEXT_RE.test(text);
}

/**
 * A standalone `[done]` closes out an explicitly routed completion or a
 * legacy post with no effective wake targets.
 */
export function isCloseoutPost(post) {
  if (!isCloseoutText(post?.text)) return false;
  if (post.routing?.kind === "done") return true;
  const m = post.mentions && typeof post.mentions === "object" ? post.mentions : parseMentions(post.text);
  const hasWake = Boolean(m.all)
    || (Array.isArray(m.members) && m.members.length > 0)
    || (Array.isArray(m.channels) && m.channels.length > 0);
  return !hasWake;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

/**
 * Atomic tmp+rename JSON writer with bounded Windows retry. NEVER falls back to a non-atomic
 * in-place overwrite; on persistent failure the previous file stays intact and the error is thrown.
 * With `backup`, the previous valid primary is preserved as `<file>.bak` (last-known-good).
 */
function writeJsonAtomic(filePath, value, { backup = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const seq = ++tmpCounter;
  const tmp = `${filePath}.${process.pid}.${seq}.tmp`;
  const payload = JSON.stringify(value, null, 2) + "\n";
  fs.writeFileSync(tmp, payload, "utf8");
  if (backup) {
    const bakTmp = `${filePath}.bak.${process.pid}.${seq}.tmp`;
    try {
      const prev = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(prev);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fs.writeFileSync(bakTmp, prev, "utf8");
        renameWithRetry(bakTmp, `${filePath}.bak`, 10);
      }
    } catch {
      try { fs.rmSync(bakTmp, { force: true }); } catch {}
    }
  }
  try {
    renameWithRetry(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

const readJsonSafe = (filePath) => { try { return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null; } catch { return null; } };

function readJsonState(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, "utf8"); }
  catch (err) { return { status: err?.code === "ENOENT" ? "missing" : "unreadable", value: null }; }
  try { return { status: "ok", value: JSON.parse(raw) }; }
  catch { return { status: "corrupt", value: null }; }
}

/**
 * Loads a JSON state file, falling back to the last-known-good `.bak` when the primary is missing
 * or corrupt. Returns `{ value, status }` where status is ok | missing | bak | recovered | corrupt.
 * Never substitutes an empty object for a corrupt file.
 */
function loadJsonWithBackup(filePath, valid = (value) => value && typeof value === "object") {
  const primary = readJsonState(filePath);
  if (primary.status === "ok" && valid(primary.value)) return primary;
  const bak = readJsonState(`${filePath}.bak`);
  const bakOk = bak.status === "ok" && valid(bak.value);
  if (primary.status === "missing") return bakOk ? { status: "bak", value: bak.value } : { status: "missing", value: null };
  return bakOk ? { status: "recovered", value: bak.value } : { status: "corrupt", value: null };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; }
}

function readJsonlText(text) {
  const items = [];
  for (const line of String(text || "").split(/\r?\n/)) if (line.trim()) try { items.push(JSON.parse(line)); } catch {}
  return items;
}

function readJsonlMaybeGz(filePath) {
  if (fs.existsSync(filePath)) return readJsonlText(fs.readFileSync(filePath, "utf8"));
  const gzPath = `${filePath}.gz`;
  if (fs.existsSync(gzPath)) {
    try { return readJsonlText(zlib.gunzipSync(fs.readFileSync(gzPath)).toString("utf8")); } catch { return []; }
  }
  return [];
}

function readJsonlTailMaybeGz(filePath, maxTailBytes = 512 * 1024) {
  if (fs.existsSync(filePath)) {
    const st = fs.statSync(filePath);
    if (st.size <= maxTailBytes) return readJsonlText(fs.readFileSync(filePath, "utf8"));
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxTailBytes);
      const read = fs.readSync(fd, buf, 0, maxTailBytes, st.size - maxTailBytes);
      const raw = buf.toString("utf8", 0, read);
      const firstNl = raw.indexOf("\n");
      return readJsonlText(firstNl >= 0 ? raw.slice(firstNl + 1) : raw);
    } finally {
      fs.closeSync(fd);
    }
  }
  return readJsonlMaybeGz(filePath);
}

function appendJsonl(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // If previously archived to .gz, transparently hydrate back before appending.
  const gzPath = `${filePath}.gz`;
  if (!fs.existsSync(filePath) && fs.existsSync(gzPath)) {
    try {
      const raw = zlib.gunzipSync(fs.readFileSync(gzPath));
      fs.writeFileSync(filePath, raw);
      fs.unlinkSync(gzPath);
    } catch { /* ignore */ }
  }
  fs.appendFileSync(filePath, JSON.stringify(value) + "\n", "utf8");
}

function hydrateMeta(meta) {
  meta.defaultModelProvider ??= null;
  meta.defaultAllowInternet ??= null;
  meta.defaultFileAccess ??= null;
  meta.defaultExtraDirs ??= [];
  meta.maxPeerWakes ??= null;
  meta.wakeupContext ??= "full";
  meta.maxTurnTokens ??= null;
  meta.maxTurnDurationMs ??= null;
  return meta;
}

const fileAccessForSandbox = (sandbox) => sandbox === "danger-full-access" ? "full" : sandbox;
const MEMBER_ACCESS_KEYS = ["allowInternet", "fileAccess", "allowFileAccess", "sandbox", "extraDirs", "writableRoots"];

function hydrateMember(m) {
  m.modelProvider ??= null;
  m.policyBlocked ??= false;
  m.usageTurnBaseline ??= null;
  // Existing workers keep their own permissions, even if the swarm defaults changed.
  m.allowInternet ??= null;
  m.fileAccess ??= fileAccessForSandbox(m.sandbox) ?? "read-only";
  m.extraDirs ??= [];
}

function validateAccess(allowInternet, fileAccess, extraDirs) {
  if (allowInternet != null && typeof allowInternet !== "boolean") throw new Error("allowInternet must be a boolean.");
  if (fileAccess != null && !["read-only", "workspace-write", "full"].includes(fileAccess)) {
    throw new Error('fileAccess must be "read-only", "workspace-write" or "full".');
  }
  if (extraDirs != null && (!Array.isArray(extraDirs) || extraDirs.some((dir) => typeof dir !== "string" || !dir.trim() || /[\0\r\n]/.test(dir)))) {
    throw new Error("extraDirs must be an array of directory paths.");
  }
}

// Store a snapshot of effective access, never a reference to a mutable defaults array.
function memberAccess(spec, meta, patch = false) {
  const access = {};
  if (!patch || spec.allowInternet !== undefined) {
    // A resolved null keeps the CLI default, including for helpers with a more restrictive parent.
    access.allowInternet = spec.allowInternet === undefined ? meta.defaultAllowInternet ?? null : spec.allowInternet;
  }
  if (!patch || spec.fileAccess !== undefined || spec.allowFileAccess !== undefined || spec.sandbox !== undefined) {
    if (spec.allowFileAccess != null && typeof spec.allowFileAccess !== "boolean") throw new Error("allowFileAccess must be a boolean.");
    if (spec.sandbox != null && !["read-only", "workspace-write", "danger-full-access"].includes(spec.sandbox)) {
      throw new Error(`Invalid sandbox "${spec.sandbox}".`);
    }
    const shorthand = spec.allowFileAccess == null ? null : spec.allowFileAccess ? "workspace-write" : "read-only";
    access.fileAccess = spec.fileAccess ?? shorthand ?? fileAccessForSandbox(spec.sandbox) ?? meta.defaultFileAccess
      ?? (spec.role === "coordinator" ? "full" : "read-only");
    access.sandbox = access.fileAccess === "full" ? "danger-full-access" : access.fileAccess;
  }
  if (!patch || spec.extraDirs !== undefined || spec.writableRoots !== undefined) {
    access.extraDirs = spec.extraDirs ?? spec.writableRoots ?? meta.defaultExtraDirs ?? [];
  }
  validateAccess(access.allowInternet, access.fileAccess, access.extraDirs);
  if (access.extraDirs) access.extraDirs = [...access.extraDirs];
  return access;
}

function buildMember(spec, channels, ts, meta = {}) {
  const isCoord = spec.role === "coordinator", readSeq = Number.isInteger(spec.read_seq) ? spec.read_seq : 0;
  return {
    name: spec.name, role: spec.role || "worker", label: spec.label ?? null, group: spec.group ?? null,
    harness: spec.harness || "codex",
    addedBy: spec.addedBy ?? (isCoord ? null : "coordinator"), forkParent: spec.forkParent ?? null,
    threadId: spec.threadId ?? null, threadPendingDelete: Boolean(spec.threadPendingDelete),
    state: spec.state || "waiting", killed: Boolean(spec.killed), model: spec.model ?? null,
    modelProvider: spec.modelProvider ?? null, policyBlocked: Boolean(spec.policyBlocked),
    wakeupContext: spec.wakeupContext ?? null,
    maxTurnTokens: spec.maxTurnTokens ?? null, maxTurnDurationMs: spec.maxTurnDurationMs ?? null,
    deliveredSeq: Number.isInteger(spec.deliveredSeq) ? spec.deliveredSeq : 0,
    resolvedModel: spec.resolvedModel ?? null, effort: spec.effort ?? null,
    pure: Boolean(spec.pure), backend: spec.backend || (spec.pure ? "exec" : "app-server"),
    autoWorktree: Boolean(spec.autoWorktree), allowSharedCheckout: Boolean(spec.allowSharedCheckout),
    ...memberAccess(spec, meta), channels, workspace: spec.workspace ?? null,
    read_seq: readSeq, last_post_seq: Number.isInteger(spec.last_post_seq) ? spec.last_post_seq : 0,
    last_post_time: spec.last_post_time ?? null, parked_on: spec.parked_on ?? { mode: "mentions", since: readSeq },
    turns: spec.turns ?? 0, peerWakeStreak: spec.peerWakeStreak ?? 0,
    usage: spec.usage ? { ...defaultUsage(), ...spec.usage } : defaultUsage(),
    usageReported: Boolean(spec.usageReported || (spec.usage && (spec.usage.inputTokens > 0 || spec.usage.outputTokens > 0 || spec.usage.totalTokens > 0))),
    usageComplete: spec.usageComplete ?? false,
    usageTurnBaseline: spec.usageTurnBaseline ?? null,
    lastActivity: spec.lastActivity ?? null, lastProgressAt: spec.lastProgressAt ?? null,
    queueReason: spec.queueReason ?? null, lastError: spec.lastError ?? null,
    retrying: Boolean(spec.retrying), retryCount: spec.retryCount ?? 0, nextRetryAt: spec.nextRetryAt ?? null,
    createdAt: spec.createdAt || ts, killedAt: spec.killedAt ?? null,
  };
}

function stripChannelHash(ch) {
  return typeof ch === "string" ? ch.trim().replace(/^#+/, "") : ch;
}

function normalizeChannels(session, rawChannels, { checkArchived = true } = {}) {
  const out = ["main"];
  for (const rawCh of Array.isArray(rawChannels) ? rawChannels : []) {
    const ch = stripChannelHash(rawCh);
    if (ch === "main") continue;
    validateChannel(ch);
    const rec = session.channels[ch];
    if (!rec) throw new Error(`Channel "#${ch}" does not exist.`);
    if (checkArchived && rec.archived) throw new Error(`Channel "#${ch}" is archived.`);
    if (!out.includes(ch)) out.push(ch);
  }
  return out;
}

const WAVE_STATUSES = new Set(["pending", "working", "passed", "failed", "blocked", "killed", "done"]);
const waveText = (value) => typeof value === "string" && value.trim().length > 0;
const waveSeq = (value) => Number.isSafeInteger(value) && value >= 0;
const waveTaskId = (value) => waveText(value) || waveSeq(value);
const waveWorkerName = (worker) => typeof worker === "string" ? worker : worker?.workerName ?? worker?.name;

function validWaveRegistry(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([id, w]) => waveText(id) && w?.waveId === id && waveSeq(w.cursor)
      && typeof w.title === "string" && (w.requestId === null || waveText(w.requestId))
      && Array.isArray(w.taskIds) && w.taskIds.every(waveTaskId)
      && Array.isArray(w.workers) && w.workers.every((worker) => waveText(waveWorkerName(worker)))
      && Array.isArray(w.requiredRoles) && w.requiredRoles.every(waveText)
      && Array.isArray(w.receipts) && w.receipts.every((r) => waveText(r?.workerName)
        && (r.taskId === null || waveTaskId(r.taskId)) && WAVE_STATUSES.has(r.status)
        && (r.seq === null || waveSeq(r.seq))));
}

// Returned waves are immutable snapshots, including after reload and disk sync.
function freezeWaveData(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeWaveData(child);
    Object.freeze(value);
  }
  return value;
}

const jsonBytes = (value) => utf8ByteLength(JSON.stringify(value));

// Count escapes as transmitted by JSON.stringify. Iterate by code point so
// an emoji never becomes a lone surrogate, even at a one-byte boundary.
function fitWaveText(text, bytes) {
  if (jsonBytes(text) - 2 <= bytes) return text;
  if (bytes < 3) return "";
  let end = 0, remaining = bytes - 3;
  for (const char of text) {
    remaining -= jsonBytes(char) - 2;
    if (remaining < 0) break;
    end += char.length;
  }
  return text.slice(0, end) + "…";
}

function waveDigest(wave, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 2) throw new RangeError("maxBytes must be an integer of at least 2 bytes.");
  const { waveId, cursor } = wave;
  const missingWorkers = new Set(wave.workers.map(waveWorkerName));
  const missingTasks = new Set(wave.taskIds);
  const receipts = [...wave.receipts].sort((a, b) => {
    const x = JSON.stringify([a.workerName, a.taskId]), y = JSON.stringify([b.workerName, b.taskId]);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  let passed = 0, failed = 0, blocked = 0, unassigned = 0, head = cursor;
  const issues = [], open = [];
  for (const r of receipts) {
    missingWorkers.delete(r.workerName);
    if (r.taskId === null) unassigned++;
    else missingTasks.delete(r.taskId);
    head = Math.max(head, r.seq ?? 0);
    if (r.status === "passed" || r.status === "done") { passed++; continue; }
    const label = `${r.status} @${r.workerName}${r.seq === null ? "" : ` #${r.seq}`}`;
    if (r.status === "pending" || r.status === "working") open.push(label);
    else {
      if (r.status === "blocked") blocked++;
      else failed++; // Failed and killed both settle unsuccessfully.
      issues.push(label);
    }
  }
  // A missing worker and an unreported task can describe the same slot.
  const missing = Math.max(missingWorkers.size, missingTasks.size - unassigned);
  const total = receipts.length + missing, settled = passed + failed + blocked, pending = total - settled;
  const status = failed ? "failed" : blocked ? "blocked" : total && !pending ? "passed"
    : receipts.some((r) => r.status !== "pending") ? "working" : "pending";
  for (const name of missingWorkers) open.push(`pending @${name}`);
  if (missing > missingWorkers.size) open.push(`pending ${missing - missingWorkers.size} task(s)`);
  const line = [`${waveId} ${settled}/${total} settled`, ...issues, ...open, `next #${head + 1}`].join(" | ");
  const digest = { waveId, title: "", status, total, settled, passed, failed, blocked, pending, cursor, receipts: [], digestLine: "" };
  // Very small budgets may not fit even the fixed keys. Preserve the human
  // readable line in that case and never exceed the caller's JSON budget.
  let available = maxBytes - jsonBytes(digest);
  if (available < 0) {
    const room = maxBytes - jsonBytes({ digestLine: "" });
    return room < 0 ? {} : { digestLine: fitWaveText(line, room) };
  }
  digest.digestLine = fitWaveText(line, available);
  available -= jsonBytes(digest.digestLine) - 2;
  digest.title = fitWaveText(wave.title, available);
  available -= jsonBytes(digest.title) - 2;
  for (const receipt of receipts) {
    const { workerName, taskId, status, seq } = receipt;
    const room = available - (digest.receipts.length ? 1 : 0);
    const item = jsonBytes(receipt) <= room ? receipt : { workerName, taskId, status, seq };
    const bytes = jsonBytes(item);
    if (bytes > room) break;
    digest.receipts.push(item);
    available = room - bytes;
  }
  return digest;
}

const defaultCoordinator = (ts) => buildMember({ name: "coordinator", role: "coordinator", label: "Coordinator" }, ["main"], ts);

export class BoardStore extends EventEmitter {
  constructor(dataDir, { normalizeOnLoad = true } = {}) {
    super();
    this.dataDir = path.resolve(dataDir);
    this.swarmsDir = path.join(this.dataDir, "swarms");
    this.contextsDir = path.join(this.dataDir, "contexts");
    this.activeFile = path.join(this.dataDir, "active.json");
    this.globalFile = path.join(this.dataDir, "global.json");
    this.normalizeOnLoad = normalizeOnLoad;
    this.instanceId = crypto.randomBytes(8).toString("hex");
    this.startedAt = nowIso();
    this.ownedSwarms = new Set();
    this.sessions = new Map();
    this.activeSwarmId = null;
    this.globalRev = Date.now();
    fs.mkdirSync(this.swarmsDir, { recursive: true });
    this.#loadFromDisk();
    this.#pruneDeletedResidue();
    liveStores.add(this);
    installExitHook();
  }

  #save(session, file, value) {
    if (session.corruptFiles?.has(file)) {
      throw Object.assign(
        new Error(`Refusing to overwrite corrupt ${file} for swarm "${session.swarmId}" (no valid .bak). Repair or remove ${path.join(session.dir, file)} manually.`),
        { code: "SWARM_STATE_CORRUPT" },
      );
    }
    writeJsonAtomic(path.join(session.dir, file), value, { backup: BACKED_UP_FILES.has(file) });
    if (file === "members.json") this.#cancelMembersFlush(session);
  }

  #bump(session) {
    if (session) session.stateRev = (session.stateRev || 0) + 1;
    this.globalRev++;
  }

  /** Monotonic in-memory revision for one swarm (or the whole store when swarmId is omitted). */
  getStateRev(swarmId) {
    if (swarmId === undefined || swarmId === null) return this.globalRev;
    return this.sessions.get(swarmId)?.stateRev ?? null;
  }

  // ---------- members.json coalescing ----------

  #cancelMembersFlush(session) {
    if (session.membersTimer) { clearTimeout(session.membersTimer); session.membersTimer = null; }
    session.pendingMemberPatches?.clear();
    session.membersDirty = false;
  }

  #saveMembers(session, { immediate = true, name = null, patch = null } = {}) {
    if (immediate) return this.#save(session, "members.json", session.members);
    session.membersDirty = true;
    if (name && patch) {
      session.pendingMemberPatches ??= new Map();
      session.pendingMemberPatches.set(name, { ...(session.pendingMemberPatches.get(name) || {}), ...patch });
    }
    if (session.membersTimer) return;
    session.membersTimer = setTimeout(() => {
      session.membersTimer = null;
      if (!this.sessions.has(session.swarmId) || this.sessions.get(session.swarmId) !== session) return;
      try { this.#save(session, "members.json", session.members); } catch { /* retried on next flush */ }
    }, MEMBERS_FLUSH_MS);
    session.membersTimer.unref?.();
  }

  /** Flushes all coalesced (debounced) members.json writes synchronously. */
  flushAll() {
    let flushed = 0;
    for (const session of this.sessions.values()) {
      if (!session.membersTimer && !session.membersDirty && !session.pendingMemberPatches?.size) continue;
      try { this.#save(session, "members.json", session.members); flushed++; } catch {}
    }
    return flushed;
  }

  // ---------- per-swarm single-writer ownership lease ----------

  #ownerFile(session) { return path.join(session.dir, "owner.json"); }

  #hasOtherLiveStoreOwner(dir, instanceId) {
    if (!instanceId) return false;
    const target = CASE_INSENSITIVE_FS ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    for (const store of liveStores) {
      if (store === this || store.instanceId !== instanceId) continue;
      for (const id of store.ownedSwarms) {
        const s = store.sessions.get(id);
        if (!s?.dir) continue;
        const sd = CASE_INSENSITIVE_FS ? path.resolve(s.dir).toLowerCase() : path.resolve(s.dir);
        if (sd === target) return true;
      }
    }
    return false;
  }

  #ownerStateOfDir(dir) {
    const owner = readJsonSafe(path.join(dir, "owner.json"));
    if (!owner || !Number.isInteger(owner.pid)) return { state: "none", owner: null };
    if (owner.pid === process.pid) {
      if (owner.instanceId === this.instanceId) return { state: "self", owner };
      if (typeof owner.instanceId === "string" && owner.instanceId) {
        return { state: this.#hasOtherLiveStoreOwner(dir, owner.instanceId) ? "other" : "dead", owner };
      }
      return { state: "self", owner };
    }
    return { state: isPidAlive(owner.pid) ? "other" : "dead", owner };
  }

  /** Owner lease info `{ state: none|self|other|dead, owner }` for a swarm. */
  getOwnerInfo(swarmId) {
    const session = this.sessions.get(swarmId);
    if (!session) return { state: "none", owner: null };
    const info = this.#ownerStateOfDir(session.dir);
    session.ownerState = info.state;
    session.ownerPid = info.owner?.pid ?? null;
    session.ownerInstanceId = info.owner?.instanceId ?? null;
    session.ownerCheckedAt = Date.now();
    return info;
  }

  /** True when another live OS process currently holds this swarm's owner lease. */
  isOwnedByOtherLiveProcess(swarmId) {
    const session = this.sessions.get(swarmId);
    if (!session || this.ownedSwarms.has(session.swarmId)) return false;
    return this.getOwnerInfo(swarmId).state === "other";
  }

  #normalizeStaleMembers(session) {
    let dirty = false;
    for (const m of Object.values(session.members)) {
      if (!m.killed && (m.state === "working" || m.retrying)) {
        Object.assign(m, { state: m.state === "working" ? "stopped" : m.state, retrying: false, nextRetryAt: null, queueReason: null });
        dirty = true;
      }
    }
    return dirty;
  }

  /**
   * Claims the owner lease when the swarm is unowned or its owner process is dead.
   * Returns true when this process owns the swarm afterwards. Never steals from a live owner.
   */
  #claimOwnership(session, { created = false } = {}) {
    if (this.ownedSwarms.has(session.swarmId)) return true;
    const now = Date.now();
    if (
      session.ownerCheckedAt &&
      now - session.ownerCheckedAt < OWNER_RECHECK_MS &&
      session.ownerState === "other" &&
      session.ownerPid &&
      (session.ownerPid === process.pid
        ? this.#hasOtherLiveStoreOwner(session.dir, session.ownerInstanceId)
        : isPidAlive(session.ownerPid))
    ) {
      return false;
    }
    const { state, owner } = this.#ownerStateOfDir(session.dir);
    session.ownerCheckedAt = now;
    session.ownerState = state;
    session.ownerPid = owner?.pid ?? null;
    session.ownerInstanceId = owner?.instanceId ?? null;
    if (state === "other") return false;
    const record = { pid: process.pid, instanceId: this.instanceId, startedAt: this.startedAt, claimedAt: nowIso() };
    const file = this.#ownerFile(session);
    try {
      if (state === "none") {
        try { fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", { flag: "wx" }); }
        catch (err) {
          if (err?.code !== "EEXIST") throw err;
          const again = this.#ownerStateOfDir(session.dir);
          if (again.state === "other") {
            session.ownerState = "other";
            session.ownerPid = again.owner?.pid ?? null;
            session.ownerInstanceId = again.owner?.instanceId ?? null;
            return false;
          }
          writeJsonAtomic(file, record);
        }
      } else {
        writeJsonAtomic(file, record);
      }
    } catch {
      return false;
    }
    const verify = readJsonSafe(file);
    if (verify?.pid !== process.pid || verify?.instanceId !== this.instanceId) {
      session.ownerState = "other";
      session.ownerPid = verify?.pid ?? null;
      session.ownerInstanceId = verify?.instanceId ?? null;
      return false;
    }
    this.ownedSwarms.add(session.swarmId);
    session.ownerState = "self";
    session.ownerPid = process.pid;
    session.ownerInstanceId = this.instanceId;
    // Taking over from a dead/departed owner: its in-flight turns are gone, so stale working states are normalized.
    if (!created && !session.loadNormalized && this.normalizeOnLoad) {
      session.loadNormalized = true;
      if (this.#normalizeStaleMembers(session)) try { this.#saveMembers(session); } catch {}
    }
    return true;
  }

  /** Releases every owner lease held by this store instance (call on shutdown). */
  releaseOwnership(swarmId = null) {
    const ids = swarmId ? [swarmId] : [...this.ownedSwarms];
    for (const id of ids) {
      this.ownedSwarms.delete(id);
      const session = this.sessions.get(id);
      if (!session) continue;
      session.ownerState = null;
      session.ownerPid = null;
      session.ownerInstanceId = null;
      session.ownerCheckedAt = 0;
      const file = this.#ownerFile(session), owner = readJsonSafe(file);
      if (owner?.pid === process.pid && owner?.instanceId === this.instanceId) {
        try { fs.rmSync(file, { force: true }); } catch {}
      }
    }
  }

  /** Flushes pending writes and releases owner leases. Safe to call multiple times. */
  close() {
    this.flushAll();
    this.releaseOwnership();
    liveStores.delete(this);
  }

  /** Common mutation hooks: claim lease (BEFORE applying a change) if unowned/dead-owner; bump rev after. */
  #claim(session) { this.#claimOwnership(session); }
  #mutated(session) { this.#bump(session); }

  #pruneDeletedResidue() {
    let entries = [];
    try { entries = fs.readdirSync(this.swarmsDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith(".deleted-")) continue;
      fs.promises.rm(path.join(this.swarmsDir, e.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }

  #hasCaseCollision(id) {
    if (!CASE_INSENSITIVE_FS) return false;
    const lower = id.toLowerCase();
    for (const k of this.sessions.keys()) if (k !== id && k.toLowerCase() === lower) return true;
    try {
      for (const name of fs.readdirSync(this.swarmsDir)) if (name !== id && name.toLowerCase() === lower) return true;
    } catch {}
    return false;
  }

  #requireChannel(session, ch) {
    const rec = session.channels[ch];
    if (!rec) throw new Error(`Channel "#${ch}" does not exist.`);
    return rec;
  }

  contextFilePath(contextId) {
    const hash = crypto.createHash("sha256").update(String(contextId)).digest("hex").slice(0, 32);
    return path.join(this.contextsDir, `${hash}.json`);
  }

  getContextSwarmId(contextId) {
    if (typeof contextId !== "string" || !contextId.trim()) return null;
    const ctx = readJsonSafe(this.contextFilePath(contextId));
    if (ctx?.swarmId && this.sessions.has(ctx.swarmId)) return ctx.swarmId;
    return null;
  }

  setContextSwarmId(contextId, swarmId, cwd = null) {
    if (typeof contextId !== "string" || !contextId.trim() || !swarmId) return;
    writeJsonAtomic(this.contextFilePath(contextId), {
      schemaVersion: 1,
      contextId: String(contextId),
      swarmId,
      cwd: cwd || null,
      updatedAt: nowIso(),
    });
  }

  #cleanupContextBindings(swarmId) {
    if (!fs.existsSync(this.contextsDir)) return;
    for (const f of fs.readdirSync(this.contextsDir)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(this.contextsDir, f);
      const ctx = readJsonSafe(full);
      if (ctx?.swarmId === swarmId) {
        try { fs.unlinkSync(full); } catch {}
      }
    }
  }

  #loadFromDisk() {
    const global = readJsonSafe(this.globalFile);
    const active = readJsonSafe(this.activeFile);
    const legacyId = typeof active?.swarmId === "string" ? active.swarmId : active?.latestSwarmId;
    // Honor an older client that selected a different swarm after our last write.
    const savedId = global && Object.hasOwn(global, "activeSwarmId") && !(active?.updatedAt > global.updatedAt)
      ? global.activeSwarmId : legacyId;
    if (savedId) this.activeSwarmId = savedId;
    for (const entry of fs.readdirSync(this.swarmsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = path.join(this.swarmsDir, entry.name);
      const metaRes = loadJsonWithBackup(path.join(dir, "meta.json"));
      const meta = metaRes.value;
      if (!meta || typeof meta.swarmId !== "string") continue;
      const corruptFiles = new Set(), recovered = [];
      const load = (file, valid) => {
        const res = loadJsonWithBackup(path.join(dir, file), valid);
        if (res.status === "corrupt") corruptFiles.add(file);
        if (res.status === "recovered") recovered.push(file);
        return res.value;
      };
      if (metaRes.status === "recovered") recovered.push("meta.json");
      const ts = meta.createdAt || nowIso(), channels = load("channels.json") || {}, members = load("members.json") || {};
      const waves = freezeWaveData(load("waves.json", validWaveRegistry) || {});
      hydrateMeta(meta);
      const { state: ownerState, owner: ownerRec } = this.#ownerStateOfDir(dir);
      // Never rewrite or normalize a swarm that another live process currently owns.
      const mayWrite = this.normalizeOnLoad && ownerState !== "other";
      channels.main ??= mainChannel(ts);
      let dirty = !members.coordinator;
      members.coordinator ??= defaultCoordinator(ts);
      for (const m of Object.values(members)) {
        if (!Array.isArray(m.channels) || !m.channels.includes("main")) {
          m.channels = ["main", ...(Array.isArray(m.channels) ? m.channels.filter((c) => c !== "main") : [])];
          dirty = true;
        }
        hydrateMember(m);
      }
      if (mayWrite && this.#normalizeStaleMembers({ members })) dirty = true;
      if (mayWrite && recovered.length) {
        // Preserve the corrupt primary for forensics before it is overwritten by the recovered state.
        for (const f of recovered) {
          try { fs.copyFileSync(path.join(dir, f), path.join(dir, `${f}.corrupt-${Date.now()}`)); } catch {}
        }
        if (recovered.includes("meta.json")) try { writeJsonAtomic(path.join(dir, "meta.json"), meta); } catch {}
        if (recovered.includes("channels.json")) try { writeJsonAtomic(path.join(dir, "channels.json"), channels); } catch {}
        if (recovered.includes("waves.json")) try { writeJsonAtomic(path.join(dir, "waves.json"), waves); } catch {}
        if (recovered.includes("members.json")) dirty = true;
      }
      if (mayWrite && dirty && !corruptFiles.has("members.json")) {
        try { writeJsonAtomic(path.join(dir, "members.json"), members, { backup: true }); } catch {}
      }
      const posts = readJsonlMaybeGz(path.join(dir, "board.jsonl"));
      const head = posts.reduce((max, p) => Math.max(max, Number(p.seq) || 0), 0);
      this.sessions.set(meta.swarmId, {
        swarmId: meta.swarmId, dir, meta, channels, members, waves, posts, head, transcripts: new Map(),
        stateRev: Date.now(), corruptFiles, loadNormalized: mayWrite,
        membersTimer: null, pendingMemberPatches: new Map(), ownerState, ownerPid: ownerRec?.pid ?? null,
        ownerInstanceId: ownerRec?.instanceId ?? null, ownerCheckedAt: Date.now(),
      });
    }
    if (this.activeSwarmId && !this.sessions.has(this.activeSwarmId)) this.activeSwarmId = null;
  }

  syncSwarmFromDisk(swarmId) {
    const session = this.resolveSwarm(swarmId), read = (f) => readJsonSafe(path.join(session.dir, f));
    const meta = read("meta.json"), channels = read("channels.json"), members = read("members.json");
    let changed = false;
    if (meta && typeof meta.swarmId === "string") {
      hydrateMeta(meta);
      if (
        meta.updatedAt !== session.meta.updatedAt || meta.title !== session.meta.title || meta.doneAt !== session.meta.doneAt ||
        meta.defaultAllowInternet !== session.meta.defaultAllowInternet ||
        meta.defaultFileAccess !== session.meta.defaultFileAccess ||
        JSON.stringify(meta.defaultExtraDirs) !== JSON.stringify(session.meta.defaultExtraDirs) ||
        meta.wakeupContext !== session.meta.wakeupContext || meta.maxTurnTokens !== session.meta.maxTurnTokens ||
        meta.maxTurnDurationMs !== session.meta.maxTurnDurationMs
      ) changed = true;
      session.meta = meta;
    }
    if (channels && typeof channels === "object") {
      if (Object.keys(channels).length !== Object.keys(session.channels).length) changed = true;
      session.channels = { main: session.channels.main, ...channels };
      if (session.corruptFiles?.has("channels.json")) session.corruptFiles.delete("channels.json");
    }
    if (members && typeof members === "object") {
      const next = { coordinator: session.members.coordinator, ...members };
      for (const m of Object.values(next)) hydrateMember(m);
      // Re-apply coalesced local patches that have not been flushed yet so they are not lost.
      for (const [name, patch] of session.pendingMemberPatches || []) if (next[name]) Object.assign(next[name], patch);
      if (!changed) try { changed = JSON.stringify(next) !== JSON.stringify(session.members); } catch { changed = true; }
      session.members = next;
      if (session.corruptFiles?.has("members.json")) session.corruptFiles.delete("members.json");
    }
    if (this.#syncWaves(session)) changed = true;
    const newPosts = readJsonlMaybeGz(path.join(session.dir, "board.jsonl")).filter((p) => Number(p.seq) > session.head).sort((a, b) => a.seq - b.seq);
    for (const post of newPosts) { session.posts.push(post); session.head = post.seq; }
    if (changed || newPosts.length) this.#bump(session);
    for (const post of newPosts) this.emit("post", { swarmId: session.swarmId, post });
    return newPosts;
  }

  getActiveSwarmId(contextId = null) {
    if (contextId !== null && contextId !== undefined) {
      return this.getContextSwarmId(contextId);
    }
    if (this.activeSwarmId && this.sessions.has(this.activeSwarmId)) return this.activeSwarmId;
    let latest = null;
    for (const s of this.sessions.values()) if (!latest || (s.meta.updatedAt || "") > (latest.meta.updatedAt || "")) latest = s;
    return latest?.swarmId ?? null;
  }

  #saveActiveSwarm(swarmId) {
    const updatedAt = nowIso();
    writeJsonAtomic(this.globalFile, { ...readJsonSafe(this.globalFile), activeSwarmId: swarmId, updatedAt });
    this.activeSwarmId = swarmId;
    // The selection is committed. A locked legacy mirror must not prevent
    // the revision bump or report a failed switch after global.json changed.
    try {
      if (swarmId) writeJsonAtomic(this.activeFile, { swarmId, latestSwarmId: swarmId, updatedAt });
      else fs.rmSync(this.activeFile, { force: true });
    } catch { /* best effort for older clients */ }
  }

  setActiveSwarmId(swarmId, { contextId = null, cwd = null } = {}) {
    if (!this.sessions.has(swarmId)) throw Object.assign(new Error(`Swarm "${swarmId}" not found.`), { code: "SWARM_NOT_FOUND" });
    if (typeof contextId === "string" && contextId.trim()) {
      this.setContextSwarmId(contextId, swarmId, cwd);
    }
    this.#saveActiveSwarm(swarmId);
    this.globalRev++;
    return swarmId;
  }

  setActiveSwarm(swarmId) {
    this.setActiveSwarmId(swarmId);
    return this.listSwarms().find((swarm) => swarm.swarmId === swarmId);
  }

  /**
   * Deletes a swarm. When `contextId` is given and the swarm is bound to a different (non-null)
   * conversation context, throws CONTEXT_MISMATCH. The swarm directory is first renamed aside
   * atomically (so a half-deleted swarm never reloads), then removed; if the directory cannot be
   * moved or removed the failure is reported (SWARM_DELETE_FAILED / `removed: false`) instead of
   * silently succeeding.
   */
  deleteSwarm(swarmId, { contextId = null } = {}) {
    const session = this.resolveSwarm(swarmId);
    const id = session.swarmId;
    if (typeof contextId === "string" && contextId.trim() && session.meta.contextId && session.meta.contextId !== contextId) {
      throw Object.assign(
        new Error(`Swarm "${id}" belongs to a different conversation context; refusing to delete it from this context.`),
        { code: "CONTEXT_MISMATCH" },
      );
    }
    this.#cancelMembersFlush(session);
    let residualPath = null, removed = true;
    if (fs.existsSync(session.dir)) {
      const aside = path.join(this.swarmsDir, `.deleted-${id}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
      try {
        renameWithRetry(session.dir, aside);
        residualPath = aside;
      } catch (renameErr) {
        // Rename blocked (e.g. a watcher/handle inside on Windows): fall back to in-place removal.
        try { fs.rmSync(session.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
        if (fs.existsSync(path.join(session.dir, "meta.json")) || fs.existsSync(path.join(session.dir, "meta.json.bak"))) {
          throw Object.assign(
            new Error(`Failed to delete swarm "${id}": ${renameErr?.message || renameErr}`),
            { code: "SWARM_DELETE_FAILED" },
          );
        }
        if (fs.existsSync(session.dir)) { removed = false; residualPath = session.dir; }
      }
    }
    this.sessions.delete(id);
    this.ownedSwarms.delete(id);
    this.#cleanupContextBindings(id);
    if (residualPath && residualPath !== session.dir) {
      try { fs.rmSync(residualPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      if (fs.existsSync(residualPath)) removed = false;
      else residualPath = null;
    }
    if (this.activeSwarmId === id) {
      this.#saveActiveSwarm(this.getActiveSwarmId());
    }
    this.globalRev++;
    this.emit("swarm", { action: "deleted", swarmId: id, removed, residualPath });
    return { deleted: id, nextActiveSwarmId: this.getActiveSwarmId(), removed, residualPath: removed ? null : residualPath };
  }

  listSwarms() {
    const activeId = this.getActiveSwarmId();
    return [...this.sessions.values()].sort((a, b) => {
      const aRun = Object.values(a.members).some((m) => m.role !== "coordinator" && !m.killed && m.state === "working");
      const bRun = Object.values(b.members).some((m) => m.role !== "coordinator" && !m.killed && m.state === "working");
      if (aRun !== bRun) return bRun ? 1 : -1;
      return (b.meta.updatedAt || "").localeCompare(a.meta.updatedAt || "");
    }).map((s) => {
      const workers = Object.values(s.members).filter((m) => m.role !== "coordinator"), live = workers.filter((m) => !m.killed);
      return {
        swarmId: s.swarmId, title: s.meta.title, cwd: s.meta.cwd, contextId: s.meta.contextId ?? null,
        defaultHarness: s.meta.defaultHarness || "codex",
        defaultModelProvider: s.meta.defaultModelProvider ?? null,
        defaultPure: Boolean(s.meta.defaultPure),
        defaultAllowInternet: s.meta.defaultAllowInternet,
        defaultFileAccess: s.meta.defaultFileAccess,
        defaultExtraDirs: [...s.meta.defaultExtraDirs],
        createdAt: s.meta.createdAt, updatedAt: s.meta.updatedAt, doneAt: s.meta.doneAt,
        head: s.head, memberCount: workers.length, liveCount: live.length,
        workingCount: live.filter((m) => m.state === "working").length,
        channelCount: Object.keys(s.channels).length, active: s.swarmId === activeId,
      };
    });
  }

  /**
   * Strict dashboard/view swarm selector — preserves empty-string identifiers and NEVER
   * silently falls back to another conversation's swarm when contextId is unbound or swarmId is missing.
   */
  selectSwarm({ swarmId = undefined, contextId = undefined } = {}) {
    const hasExplicit = swarmId !== undefined && swarmId !== null;
    const hasContext = contextId !== undefined && contextId !== null;
    const contextSwarmId = hasContext ? this.getContextSwarmId(contextId) : null;
    if (hasExplicit) {
      const session = this.sessions.get(swarmId) || null;
      return {
        session,
        selectionSource: session ? "explicit" : "explicit_missing",
        selectionError: session ? null : "SWARM_NOT_FOUND",
        requestedSwarmId: swarmId,
        contextId: hasContext ? contextId : null,
        contextSwarmId,
      };
    }
    if (hasContext) {
      const session = contextSwarmId ? this.sessions.get(contextSwarmId) || null : null;
      return {
        session,
        selectionSource: session ? "context" : "context_unbound",
        selectionError: null,
        requestedSwarmId: null,
        contextId,
        contextSwarmId,
      };
    }
    const activeId = this.getActiveSwarmId();
    const session = activeId ? this.sessions.get(activeId) || null : null;
    const selectionSource = !session ? "empty" : session.swarmId === this.activeSwarmId ? "global_active" : "latest";
    return {
      session,
      selectionSource,
      selectionError: null,
      requestedSwarmId: null,
      contextId: null,
      contextSwarmId: null,
    };
  }

  resolveSwarm(swarmId, { contextId = null } = {}) {
    if (swarmId !== undefined && swarmId !== null) {
      if (this.sessions.has(swarmId)) return this.sessions.get(swarmId);
      throw Object.assign(new Error(`Swarm "${swarmId}" not found.`), { code: "SWARM_NOT_FOUND" });
    }
    if (contextId !== null && contextId !== undefined) {
      const ctxId = this.getContextSwarmId(contextId);
      if (ctxId && this.sessions.has(ctxId)) return this.sessions.get(ctxId);
      throw Object.assign(
        new Error(`No Codex swarm bound to context "${contextId}". Call codex_swarm(action:"title") or pass an explicit swarmId.`),
        { code: "CONTEXT_UNBOUND" }
      );
    }
    const id = this.getActiveSwarmId();
    if (!id || !this.sessions.has(id)) throw new Error("No active swarm exists.");
    return this.sessions.get(id);
  }

  createOrRenameSwarm(opts = {}) {
    const { swarmId, title, cwd, contextId = null, newSwarm = false } = opts, ts = nowIso();
    validateAccess(opts.defaultAllowInternet, opts.defaultFileAccess, opts.defaultExtraDirs);
    const currentId = !newSwarm ? (swarmId !== undefined && swarmId !== null ? swarmId : this.getActiveSwarmId(contextId)) : null;
    if (currentId !== null && currentId !== undefined && !this.sessions.has(currentId)) {
      throw Object.assign(new Error(`Swarm "${currentId}" not found.`), { code: "SWARM_NOT_FOUND" });
    }
    let session = currentId ? this.sessions.get(currentId) : null;
    if (session) this.#claim(session);
    if (!session) {
      let id = swarmId;
      if (id) validateSwarmId(id);
      if (id && this.sessions.has(id)) throw new Error(`Swarm "${id}" already exists.`);
      if (id && this.#hasCaseCollision(id)) throw new Error(`Swarm "${id}" collides case-insensitively with an existing swarm directory.`);
      while (!id || this.sessions.has(id) || this.#hasCaseCollision(id)) id = `sw-${crypto.randomBytes(4).toString("hex")}`;
      const dir = path.join(this.swarmsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      const meta = hydrateMeta({
        schemaVersion: 7, swarmId: id, title: "Untitled swarm", cwd: process.cwd(),
        contextId: typeof contextId === "string" && contextId.trim() ? contextId : null,
        defaultHarness: "codex", defaultModel: null, defaultEffort: "medium", defaultPure: false, quotaTier: null,
        createdAt: ts, updatedAt: ts, doneAt: null, planPath: null,
      });
      const channels = { main: mainChannel(ts) }, members = { coordinator: defaultCoordinator(ts) };
      session = {
        swarmId: id, dir, meta, channels, members, waves: Object.freeze({}), posts: [], head: 0, transcripts: new Map(),
        stateRev: Date.now(), corruptFiles: new Set(), loadNormalized: true,
        membersTimer: null, pendingMemberPatches: new Map(), ownerState: null, ownerCheckedAt: 0,
      };
      this.#claimOwnership(session, { created: true });
      this.#save(session, "channels.json", channels);
      this.#save(session, "members.json", members);
      this.#save(session, "waves.json", session.waves);
      this.sessions.set(id, session);
    }
    if (typeof title === "string" && title.trim()) session.meta.title = title.trim();
    if (typeof cwd === "string" && cwd.trim()) session.meta.cwd = path.resolve(cwd);
    if (typeof contextId === "string" && contextId.trim()) session.meta.contextId = contextId;
    for (const k of ["quotaTier", "defaultHarness", "defaultModel", "defaultModelProvider", "defaultEffort", "defaultPure",
      "defaultAllowInternet", "defaultFileAccess", "planPath", "maxPeerWakes", "wakeupContext", "maxTurnTokens", "maxTurnDurationMs"]) {
      if (opts[k] !== undefined) session.meta[k] = k === "wakeupContext" ? (opts[k] || "full") : opts[k];
    }
    if (opts.defaultExtraDirs !== undefined) session.meta.defaultExtraDirs = [...(opts.defaultExtraDirs ?? [])];
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.#mutated(session);
    if (!currentId || opts.preserveActive !== true) {
      this.setActiveSwarmId(session.swarmId, { contextId: session.meta.contextId, cwd: session.meta.cwd });
    }
    this.emit("swarm", { swarmId: session.swarmId, created: !currentId, meta: session.meta });
    return session;
  }

  // ---------- wave registry ----------

  #syncWaves(session) {
    const { status, value } = loadJsonWithBackup(path.join(session.dir, "waves.json"), validWaveRegistry);
    if (status === "corrupt") {
      session.corruptFiles.add("waves.json");
      return false;
    }
    session.corruptFiles.delete("waves.json");
    if (!value || JSON.stringify(value) === JSON.stringify(session.waves)) return false;
    session.waves = freezeWaveData(value);
    return true;
  }

  // A store opened before another writer registered a launch must deduplicate
  // against the persisted registry, not overwrite it with its earlier snapshot.
  #waveSessionForUpdate(swarmId) {
    const session = this.resolveSwarm(swarmId);
    this.#claim(session);
    if (this.#syncWaves(session)) this.#bump(session);
    return session;
  }

  #saveWave(session, wave) {
    if (!this.ownedSwarms.has(session.swarmId)) {
      throw Object.assign(new Error(`Cannot acquire the writer lease for swarm "${session.swarmId}".`), { code: "SWARM_NOT_OWNED" });
    }
    const waves = { ...session.waves, [wave.waveId]: freezeWaveData(wave) };
    this.#save(session, "waves.json", waves);
    session.waves = Object.freeze(waves);
    this.#mutated(session);
  }

  registerWave(swarmId, {
    waveId, requestId = null, title = "", taskIds = [], workers = [], requiredRoles = [], briefRef = null, cursor = null,
  }) {
    const session = this.#waveSessionForUpdate(swarmId);
    if (requestId !== null) {
      if (!waveText(requestId)) throw new Error("requestId must be a non-empty string.");
      const existing = Object.values(session.waves).find((wave) => wave.requestId === requestId);
      if (existing) return { wave: existing, deduplicated: true };
    }
    if (!waveText(waveId)) throw new Error("waveId must be a non-empty string.");
    if (Object.hasOwn(session.waves, waveId)) {
      throw Object.assign(new Error(`Wave "${waveId}" already exists.`), { code: "WAVE_EXISTS" });
    }
    if (typeof title !== "string") throw new Error("Wave title must be a string.");
    if (!Array.isArray(taskIds) || !taskIds.every(waveTaskId)) throw new Error("Invalid wave taskIds.");
    if (!Array.isArray(workers)) throw new Error("Wave workers must be an array.");
    for (const worker of workers) validateName(waveWorkerName(worker));
    if (!Array.isArray(requiredRoles) || !requiredRoles.every(waveText)) throw new Error("Invalid wave requiredRoles.");
    if (cursor !== null && !waveSeq(cursor)) throw new Error("Wave cursor must be a non-negative integer.");
    const wave = JSON.parse(JSON.stringify({
      waveId, requestId, title, taskIds, workers, requiredRoles, briefRef, cursor: cursor ?? session.head,
      createdAt: nowIso(), receipts: [],
    }));
    this.#saveWave(session, wave);
    return { wave, deduplicated: false };
  }

  getWave(swarmId, waveId) {
    const { waves } = this.resolveSwarm(swarmId);
    return Object.hasOwn(waves, waveId) ? waves[waveId] : null;
  }

  listWaves(swarmId) {
    return Object.values(this.resolveSwarm(swarmId).waves);
  }

  #requireWave(swarmId, waveId) {
    const wave = this.getWave(swarmId, waveId);
    if (!wave) throw Object.assign(new Error(`Wave "${waveId}" not found.`), { code: "WAVE_NOT_FOUND" });
    return wave;
  }

  recordWaveReceipt(swarmId, {
    waveId, workerName, taskId = null, status, seq = null, verdict = null, errorCode = null, summary = null,
  }) {
    const session = this.#waveSessionForUpdate(swarmId);
    const wave = this.#requireWave(session.swarmId, waveId);
    validateName(workerName);
    if (!WAVE_STATUSES.has(status)) throw new Error(`Invalid wave receipt status "${status}".`);
    if (seq !== null && !waveSeq(seq)) throw new Error("Receipt seq must be a non-negative integer.");
    if (wave.workers.length && !wave.workers.some((w) => waveWorkerName(w) === workerName)) {
      throw new Error(`Worker "@${workerName}" is not in wave "${waveId}".`);
    }
    if (taskId !== null && (!waveTaskId(taskId) || (wave.taskIds.length && !wave.taskIds.includes(taskId)))) {
      throw new Error(`Invalid taskId for wave "${waveId}".`);
    }
    const receipts = [...wave.receipts];
    const index = receipts.findIndex((r) => r.workerName === workerName && r.taskId === taskId);
    const receipt = JSON.parse(JSON.stringify({ workerName, taskId, status, seq, verdict, errorCode, summary }));
    if (index < 0) receipts.push(receipt);
    else {
      const prior = receipts[index];
      if (seq !== null && prior.seq !== null && seq < prior.seq) return prior;
      if (JSON.stringify(prior) === JSON.stringify(receipt)) return prior;
      receipts[index] = receipt;
    }
    this.#saveWave(session, { ...wave, receipts });
    return receipt;
  }

  buildWaveDigest(swarmId, waveId, { maxBytes = 1500 } = {}) {
    return waveDigest(this.#requireWave(swarmId, waveId), maxBytes);
  }

  createChannel(swarmId, { channel, topic = "", fromSeq = null, creator = "coordinator" }) {
    const session = this.resolveSwarm(swarmId);
    validateChannel(channel);
    if (session.channels[channel]) throw new Error(`Channel "#${channel}" already exists.`);
    if (fromSeq != null && (!Number.isInteger(fromSeq) || fromSeq < 1)) throw new Error("fromSeq must be a positive integer.");
    const record = { name: channel, topic: typeof topic === "string" ? topic.trim() : "", creator: creator || "coordinator", fromSeq: fromSeq ?? null, createdAt: nowIso(), archived: false, archivedAt: null };
    this.#claim(session);
    session.channels[channel] = record;
    this.#save(session, "channels.json", session.channels);
    this.#mutated(session);
    this.emit("channel", { swarmId: session.swarmId, op: "create", channel: record });
    return record;
  }

  listChannels(swarmId) {
    const session = this.resolveSwarm(swarmId), live = Object.values(session.members).filter((m) => !m.killed), counts = new Map();
    for (const p of session.posts) counts.set(p.channel, (counts.get(p.channel) || 0) + 1);
    return Object.values(session.channels)
      .sort((a, b) => (a.name === "main" ? -1 : b.name === "main" ? 1 : a.name.localeCompare(b.name)))
      .map((ch) => ({
        ...ch, fromSeq: ch.fromSeq ?? null, archived: Boolean(ch.archived), archivedAt: ch.archivedAt ?? null,
        subscriberCount: live.filter((m) => m.channels.includes(ch.name)).length, postCount: counts.get(ch.name) || 0,
      }));
  }

  #setSubscription(swarmId, { channel, name }, subscribe) {
    const session = this.resolveSwarm(swarmId);
    if (!subscribe && channel === "main") throw new Error("Cannot unsubscribe from #main.");
    const ch = this.#requireChannel(session, channel);
    if (subscribe && ch.archived) throw new Error(`Channel "#${channel}" is archived.`);
    const member = session.members[name];
    if (!member || member.killed) throw new Error(`Live member "@${name}" not found.`);
    const idx = member.channels.indexOf(channel);
    if ((subscribe && idx === -1) || (!subscribe && idx !== -1)) {
      this.#claim(session);
      if (subscribe) member.channels.push(channel);
      else member.channels.splice(idx, 1);
      this.#saveMembers(session);
      this.#mutated(session);
    }
    this.emit("channel", { swarmId: session.swarmId, op: subscribe ? "subscribe" : "unsubscribe", channel, name });
    return { channel, name, channels: [...member.channels] };
  }

  subscribeChannel(swarmId, args) { return this.#setSubscription(swarmId, args, true); }
  unsubscribeChannel(swarmId, args) { return this.#setSubscription(swarmId, args, false); }

  archiveChannel(swarmId, { channel }) {
    const session = this.resolveSwarm(swarmId);
    if (channel === "main") throw new Error("Cannot archive #main.");
    const ch = this.#requireChannel(session, channel);
    if (!ch.archived) {
      this.#claim(session);
      Object.assign(ch, { archived: true, archivedAt: nowIso() });
      this.#save(session, "channels.json", session.channels);
      this.#mutated(session);
      this.emit("channel", { swarmId: session.swarmId, op: "archive", channel: ch });
    }
    return ch;
  }

  addMemberRecord(swarmId, member) {
    const session = this.resolveSwarm(swarmId);
    if (!member || typeof member !== "object") throw new Error("Member descriptor is required.");
    if (member.name !== "coordinator") validateName(member.name);
    if (session.members[member.name]) throw new Error(`Member "@${member.name}" already exists in this swarm.`);
    const ts = member.createdAt || nowIso();
    const record = buildMember(member, normalizeChannels(session, member.channels), ts, session.meta);
    this.#claim(session);
    session.members[record.name] = record;
    session.meta.updatedAt = ts;
    this.#saveMembers(session);
    this.#save(session, "meta.json", session.meta);
    this.#mutated(session);
    this.emit("member", { swarmId: session.swarmId, op: "add", member: record });
    return record;
  }

  /**
   * Patches a member. `immediate: false` lets high-frequency, non-critical patches (usage,
   * lastActivity, lastProgressAt, read_seq, deliveredSeq, parked_on, usageTurnBaseline, ...) be coalesced into a
   * single members.json write within <= 300 ms. Any patch touching a key outside
   * NON_CRITICAL_MEMBER_KEYS (state, killed, threadId, workspace, model, ...) is always flushed
   * immediately together with everything pending.
   */
  updateMember(swarmId, name, patch, { immediate = true } = {}) {
    const session = this.resolveSwarm(swarmId);
    const member = session.members[name];
    if (!member) throw new Error(`Member "@${name}" not found.`);
    const { name: _ignored, ...next } = patch || {};
    if (MEMBER_ACCESS_KEYS.some((key) => Object.hasOwn(next, key))) {
      const access = memberAccess(next, session.meta, true);
      for (const key of MEMBER_ACCESS_KEYS) delete next[key];
      Object.assign(next, access);
    }
    if (next.channels !== undefined) next.channels = normalizeChannels(session, next.channels, { checkArchived: false });
    if (next.usage) {
      next.usage = { ...defaultUsage(), ...member.usage, ...next.usage };
      if (next.usage.inputTokens > 0 || next.usage.outputTokens > 0 || next.usage.totalTokens > 0) {
        next.usageReported = true;
      }
    }
    this.#claim(session);
    Object.assign(member, next);
    const critical = immediate || Object.keys(next).some((k) => !NON_CRITICAL_MEMBER_KEYS.has(k));
    this.#saveMembers(session, { immediate: critical, name, patch: next });
    this.#mutated(session);
    this.emit("member", { swarmId: session.swarmId, op: "update", member });
    return member;
  }

  appendPost(swarmId, { agent = "coordinator", channel = "main", text, kind = "post", autoPosted = false, origin = null, routing = null }) {
    const session = this.resolveSwarm(swarmId);
    if (typeof text !== "string" || !text.trim()) throw new Error("Post text cannot be empty.");
    const safeAgent = typeof agent === "string" && agent.trim() ? agent.trim() : "coordinator";
    const chName = stripChannelHash(channel) || "main";
    if (this.#requireChannel(session, chName).archived) throw new Error(`Channel "#${chName}" is archived; no more posts allowed.`);
    const parsedRouting = normalizeRoutingEnvelope(routing);
    let mentions;
    if (parsedRouting?.envelope.suppressProseMentions) {
      mentions = parsedRouting.mentions;
    } else {
      const prose = parseMentions(text);
      if (parsedRouting) {
        mentions = {
          all: Boolean(prose.all || parsedRouting.mentions.all),
          members: [...new Set([...prose.members, ...parsedRouting.mentions.members])],
          channels: [...new Set([...prose.channels, ...parsedRouting.mentions.channels])],
        };
      } else {
        mentions = prose;
      }
    }
    const normalizedOrigin = origin && typeof origin === "object" && !Array.isArray(origin) ? { ...origin } : null;
    this.#claim(session);
    const seq = ++session.head, ts = nowIso();
    const post = {
      seq, ts, agent: safeAgent, channel: chName, text, kind, autoPosted: Boolean(autoPosted), mentions,
      ...(normalizedOrigin ? { origin: normalizedOrigin } : {}),
      ...(parsedRouting ? { routing: parsedRouting.envelope } : {}),
    };
    try {
      appendJsonl(path.join(session.dir, "board.jsonl"), post);
    } catch (err) {
      session.head = seq - 1;
      throw err;
    }
    session.posts.push(post);
    const sender = !safeAgent.startsWith("agy:") && Object.hasOwn(session.members, safeAgent) ? session.members[safeAgent] : null;
    if (sender) {
      const senderPatch = { last_post_seq: seq, last_post_time: ts };
      if ((sender.read_seq || 0) >= seq - 1) senderPatch.read_seq = seq;
      Object.assign(sender, senderPatch);
      this.#saveMembers(session, { immediate: false, name: safeAgent, patch: senderPatch });
    }
    if (safeAgent === "coordinator" && isCloseoutPost(post)) session.meta.doneAt = ts;
    else if (session.meta.doneAt && kind !== "stall" && parsedRouting?.envelope.kind !== "monitor") session.meta.doneAt = null;
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.#mutated(session);
    this.emit("post", { swarmId: session.swarmId, post });
    return post;
  }

  isPostVisibleTo(sessionOrId, memberName, post) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    if (memberName === "coordinator" || memberName === "monitor" || (typeof memberName === "string" && memberName.startsWith("agy:"))) return true;
    const member = Object.hasOwn(session.members, memberName) ? session.members[memberName] : null;
    if (!member) return post.channel === "main";
    if (post.channel === "main" || post.agent === memberName || member.channels.includes(post.channel)) return true;
    const m = post.mentions || { all: false, members: [], channels: [] };
    return mentionsDirect(m, member) || m.channels.some((ch) => session.channels[ch] && !session.channels[ch].archived && member.channels.includes(ch));
  }

  doesPostWakeMember(sessionOrId, memberOrName, post, { mentionsOnly = true } = {}) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    const member = typeof memberOrName === "string" ? session.members[memberOrName] : memberOrName;
    if (!member || member.killed || post.agent === member.name) return false;
    const m = post.mentions || { all: false, members: [], channels: [] };
    const activeChannels = m.channels.filter((ch) => session.channels[ch] && !session.channels[ch].archived);
    if (member.role === "coordinator" || member.name === "coordinator") {
      return !mentionsOnly || m.all || m.members.includes("coordinator") || activeChannels.length > 0;
    }
    return mentionsDirect(m, member) || activeChannels.some((ch) => member.channels.includes(ch)) ||
      (!mentionsOnly && this.isPostVisibleTo(session, member.name, post));
  }

  readPosts(swarmId, { viewer = "coordinator", since, beforeSeq, seqs, limit = 20, channel, updateCursor = true } = {}) {
    const session = this.resolveSwarm(swarmId);
    const chFilter = channel && channel !== "*" ? stripChannelHash(channel) : channel;
    if (chFilter && chFilter !== "*") this.#requireChannel(session, chFilter);
    const cap = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 20));
    const hasBefore = beforeSeq !== undefined && beforeSeq !== null;
    const before = hasBefore ? Number(beforeSeq) : Infinity;
    if (hasBefore && (!Number.isInteger(before) || before < 1)) throw new Error("beforeSeq must be a positive integer.");
    const inScope = (p) => (chFilter === "*" ? true : chFilter ? p.channel === chFilter : this.isPostVisibleTo(session, viewer, p));
    const targeted = Array.isArray(seqs);
    let messages, hasMore = false, nextBeforeSeq = null;
    if (targeted) {
      const wanted = new Set(seqs.map(Number).filter((n) => Number.isInteger(n) && n > 0));
      messages = wanted.size
        ? session.posts.filter((p) => p.seq < before && wanted.has(p.seq) && (!chFilter || chFilter === "*" || p.channel === chFilter))
        : [];
    } else {
      const hasSince = since !== undefined && since !== null, after = hasSince ? Number(since) : -1;
      if (hasSince && (!Number.isInteger(after) || after < 0)) throw new Error("since must be a non-negative integer.");
      const filtered = session.posts.filter((p) => p.seq > after && p.seq < before && inScope(p));
      hasMore = filtered.length > cap;
      messages = hasSince ? filtered.slice(0, cap) : filtered.slice(-cap);
      if (!hasSince && hasMore && messages.length) {
        nextBeforeSeq = messages[0].seq;
      }
    }
    // History, targeted lookups (including []), and newest-first pages that
    // omit earlier rows are not evidence that the skipped rows were consumed.
    const isUnfiltered = !targeted && (!chFilter || chFilter === "*") && !hasBefore && nextBeforeSeq === null;
    const reader = Object.hasOwn(session.members, viewer) ? session.members[viewer] : null;
    if (updateCursor !== false && isUnfiltered && reader && messages.length && messages[messages.length - 1].seq > (reader.read_seq || 0)) {
      reader.read_seq = messages[messages.length - 1].seq;
      if (!this.isOwnedByOtherLiveProcess(session.swarmId)) {
        this.#saveMembers(session, { immediate: false, name: viewer, patch: { read_seq: reader.read_seq } });
      }
      this.#bump(session);
    }
    return {
      swarmId: session.swarmId,
      head: session.head,
      messages,
      hasMore,
      ...(nextBeforeSeq !== null ? { beforeSeq: nextBeforeSeq } : {}),
    };
  }

  getStatusTable(swarmId) {
    const session = this.resolveSwarm(swarmId);
    const all = Object.values(session.members);
    const live = all.filter((m) => !m.killed)
      .sort((a, b) => (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : (a.createdAt || "").localeCompare(b.createdAt || "")));
    return {
      swarmId: session.swarmId, title: session.meta.title, head: session.head, doneAt: session.meta.doneAt,
      killedCount: all.length - live.length, channels: this.listChannels(session.swarmId),
      members: live.map(({ threadId: _t, threadPendingDelete: _p, killed: _k, killedAt: _ka, ...m }) => ({
        ...m, channels: [...m.channels], parked_on: m.parked_on ? { ...m.parked_on } : null,
      })),
    };
  }

  loadPlan(swarmId) {
    const session = this.resolveSwarm(swarmId), isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
    const raw = readJsonSafe(session.meta.planPath || path.join(session.dir, "plan.json"));
    if (!isObj(raw)) return null;
    const g = raw.goal;
    const goal = typeof g === "string" && g.trim() ? { title: g.trim(), line: "" }
      : isObj(g) && typeof g.title === "string" && g.title.trim() ? { title: g.title.trim(), line: typeof g.line === "string" ? g.line.trim() : "" } : null;
    if (!goal || !isObj(raw.tasks) || !Array.isArray(raw.threads)) return null;
    if (raw.threads.some((t) => !isObj(t) || typeof t.title !== "string" || !Array.isArray(t.tasks))) return null;
    return {
      goal, tasks: Object.fromEntries(Object.entries(raw.tasks).filter(([, v]) => typeof v === "string")),
      threads: raw.threads.map((t, i) => ({ id: typeof t.id === "string" ? t.id : `thread-${i + 1}`, title: t.title, goal: typeof t.goal === "string" ? t.goal : "", tasks: t.tasks.filter((x) => typeof x === "string") })),
    };
  }

  transcriptFilePath(swarmId, workerName) {
    const session = this.resolveSwarm(swarmId);
    if (workerName !== "coordinator" && (!NAME_RE.test(workerName) || isWindowsReservedName(workerName))) {
      throw new Error(`Invalid transcript worker name "${workerName}".`);
    }
    return path.join(session.dir, "transcripts", `${workerName}.jsonl`);
  }

  appendTranscript(swarmId, workerName, entry) {
    const session = this.resolveSwarm(swarmId), filePath = this.transcriptFilePath(swarmId, workerName);
    const body = entry && typeof entry === "object" ? entry : { text: String(entry ?? "") };
    const record = { ...body, ts: body.ts || nowIso() };
    appendJsonl(filePath, record);
    const cache = session.transcripts.get(workerName);
    if (!cache) session.transcripts.set(workerName, readJsonlTailMaybeGz(filePath).slice(-TRANSCRIPT_CACHE_MAX));
    else { cache.push(record); if (cache.length > TRANSCRIPT_CACHE_MAX) cache.splice(0, cache.length - TRANSCRIPT_CACHE_MAX); }
    this.#bump(session);
    this.emit("transcript", { swarmId: session.swarmId, workerName, entry: record });
    return record;
  }

  readTranscript(swarmId, workerName, limit = 120) {
    const session = this.resolveSwarm(swarmId), filePath = this.transcriptFilePath(swarmId, workerName);
    const cap = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 120));
    const cache = session.transcripts.get(workerName);
    if (cache && (cap <= TRANSCRIPT_CACHE_MAX || cache.length < TRANSCRIPT_CACHE_MAX)) return cache.slice(-cap);
    const loaded = readJsonlTailMaybeGz(filePath);
    session.transcripts.set(workerName, loaded.slice(-TRANSCRIPT_CACHE_MAX));
    return loaded.slice(-cap);
  }
}
