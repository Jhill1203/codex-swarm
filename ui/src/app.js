import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const APP_VERSION = typeof __APP_VERSION__ === "string" && __APP_VERSION__ ? __APP_VERSION__ : "0.8.4";

let app = null;
const seqs = { connect: 0, state: 0, detail: 0, rules: 0, telemetry: 0 };
const timers = { poll: null, countdown: null, toast: null, boardSearch: null };
const lastHtml = new WeakMap();
const MD_CACHE_MAX = 200;
const mdCache = new Map();

const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const PROVIDER_EFFORTS = ["low", "medium", "high"];
const HARNESS_DEFAULT_EFFORTS = {
  codex: DEFAULT_EFFORTS,
  claude: ["low", "medium", "high", "xhigh", "max"],
  dsh: ["low", "medium", "high", "max"],
  pi: ["low", "medium", "high", "max"],
  omp: ["low", "medium", "high", "max"],
};

const FALLBACK_CLAUDE_MODELS = [
  { id: "claude-opus-5-6", label: "Claude Opus 5.6", harness: "claude", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", harness: "claude", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", harness: "claude", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", harness: "claude", reasoningLevels: ["low", "medium", "high"] },
  { id: "opus", label: "opus (alias)", harness: "claude", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "sonnet", label: "sonnet (alias)", harness: "claude", reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
  { id: "haiku", label: "haiku (alias)", harness: "claude", reasoningLevels: ["low", "medium", "high"] },
];

const FALLBACK_DSH_MODELS = [
  { id: "deepseek-flash", label: "DeepSeek Flash", harness: "dsh", reasoningLevels: ["low", "medium", "high"] },
  { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash", harness: "dsh", reasoningLevels: ["low", "medium", "high"] },
  { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", harness: "dsh", reasoningLevels: ["low", "medium", "high", "max"] },
];

const FALLBACK_GEMINI_MODELS = [
  "gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen",
  "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite",
  "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite",
].map((id) => ({ id, label: id, harness: "gemini" }));

const FALLBACK_GROK_MODELS = [
  "grok-4", "grok-4-fast", "grok-code-fast-1", "grok-3", "grok-3-mini",
].map((id) => ({ id, label: id, harness: "grok" }));
const API_CATALOGS = new Map([["gemini", FALLBACK_GEMINI_MODELS], ["xai", FALLBACK_GROK_MODELS]]);

const FALLBACK_HF_PRESETS = [
  { id: "hf/openai/gpt-oss-120b", label: "GPT-OSS 120B (HF)", harness: "codex", modelProvider: "hf", reasoningLevels: ["low", "medium", "high"], preset: true },
  { id: "hf/openai/gpt-oss-20b", label: "GPT-OSS 20B (HF)", harness: "codex", modelProvider: "hf", reasoningLevels: ["low", "medium", "high"], preset: true },
];

const blankInspector = () => ({
  worker: null, tab: "stream", raw: false, autoScroll: true,
  detail: null, sig: "", streamBaseSig: "", loading: false, error: null, openFolds: new Set(),
});

const state = {
  connected: false, connecting: false, canCallServer: true,
  data: null, swarm: null, models: [], modelsByHarness: {}, providers: [],
  stateRev: null, unchangedStreak: 0, errorStreak: 0, lastStateDigest: "",
  topView: "swarm", // "fleet" | "swarm" | "rules" | "telemetry"
  rules: { loaded: false, loading: false, saving: false, dirty: false, draftRev: 0, confirmReset: null, data: null, draft: "", error: null },
  telemetry: { loaded: false, loading: false, compacting: false, days: 7, data: null, compactResult: null, error: null },
  selectionMode: "auto", // "auto" | "pinned"
  pinnedSwarmId: null,
  confirmedSwarmId: null,
  contextId: null,
  selectionSeq: 0,
  pendingJump: null,
  swarmSearch: "", swarmFilter: "active", showAllSwarms: false, initialListLimit: null,
  activeTab: "overview", // "overview" | "agents" | "board"
  showKilled: false, workerSort: "status",
  storagePanel: { open: null, worktreesOnly: false, snapshot: null, request: null, error: null, restart: null },
  selectedChannel: "*", boardQuery: "", expandedPosts: new Set(),
  inspector: blankInspector(),
  autoRefresh: true, busyAction: false,
  pendingCap: false, editingCap: false, capDraft: null,
  composerKey: null, drafts: new Map(),
  confirmKill: null, confirmReset: null, confirmDeleteSwarm: null, composerChannel: "main",
  accessDraft: null,
  openMenu: null, menuFocusIdx: -1, modelSearch: "",
  error: null, lastUpdated: "",
};

const $ = (id) => document.getElementById(id);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const badge = (text, cls = "b-muted") => `<span class="badge ${cls}">${esc(text)}</span>`;
const caps = () => state.data?.capabilities || {};

const HARNESS_LABELS = { codex: "Codex", claude: "Claude", pi: "Pi", omp: "OMP", dsh: "DSH", gemini: "Gemini CLI", grok: "Grok CLI" };
const PROVIDER_META = {
  gemini: { label: "Gemini API", cls: "b-gemini" },
  xai: { label: "xAI API", cls: "b-xai" },
  hf: { label: "HF", cls: "b-hf" },
  huggingface: { label: "HF", cls: "b-hf" },
  ollama: { label: "Ollama", cls: "b-local" },
  lmstudio: { label: "LM Studio", cls: "b-local" },
  local: { label: "Local", cls: "b-local" },
};

function harnessBadge(h) {
  if (!h) return badge("Codex", "b-codex");
  const key = String(h).toLowerCase();
  if (HARNESS_LABELS[key]) return badge(HARNESS_LABELS[key], `b-${key}`);
  return badge(String(h), "b-muted");
}

function harnessLabel(h) {
  if (!h) return "Codex";
  const key = String(h).toLowerCase();
  return HARNESS_LABELS[key] || String(h);
}

function normalizeProviderId(raw, harness = "codex") {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || harness === "gemini" || harness === "grok") return null;
  if (harness === "codex" && s === "google") return "gemini";
  if (harness === "codex" && s === "grok") return "xai";
  if (s === "huggingface") return "hf";
  return s;
}

function detectProviderFromSlug(slug, harness = "codex") {
  const s = String(slug || "").trim();
  const api = harness === "codex" && /^(gemini|google|xai|grok)\//i.exec(s);
  if (api) return normalizeProviderId(api[1], harness);
  const m = /^(hf|huggingface|ollama|lmstudio|local)[/:]/i.exec(s);
  return m ? normalizeProviderId(m[1], harness) : null;
}

function memberProvider(m) {
  return normalizeProviderId(m.modelProvider, m.harness) || detectProviderFromSlug(m.model, m.harness);
}

// The credential, endpoint configuration and protocol support are separate facts.
// Never echo the supplied endpoint in an error or tooltip.
function providerNotice(id, p = state.providers.find((row) => normalizeProviderId(row?.id) === id)) {
  if (!id || !p) return null;
  const label = PROVIDER_META[id]?.label || id;
  const overrides = id === "xai" ? "CODEX_SWARM_XAI_BASE_URL or XAI_BASE_URL" : "CODEX_SWARM_GEMINI_BASE_URL or GEMINI_OPENAI_BASE_URL";
  if (p.status === "invalid-url") {
    const setting = API_CATALOGS.has(id) ? overrides : "the provider's base URL setting";
    return { blocked: true, mark: "✗ invalid URL", note: `Invalid ${label} URL. Check ${setting}.` };
  }
  const ready = p.status ? p.status === "ready" : Boolean(p.configured ?? p.tokenPresent);
  if (id === "xai") {
    return ready ? null : { blocked: true, mark: "✗ missing key", note: "Set XAI_API_KEY or GROK_API_KEY for the xAI API." };
  }
  if (id !== "gemini") {
    return p.status === "no-token"
      ? { blocked: true, mark: "✗ missing key", note: `Configure ${p.envKey || "credentials"} for ${label}.` }
      : null;
  }
  const key = ready ? "✓ key" : "✗ missing key";
  const setup = ready ? "" : "Set GEMINI_API_KEY or GOOGLE_API_KEY.";
  if (p.requiresResponsesGateway) {
    const gateway = `Google's default uses Chat Completions. Codex needs a Responses-compatible gateway via ${overrides}.`;
    return { blocked: !ready, mark: `${key} · Responses gateway required`, note: [setup, gateway].filter(Boolean).join(" ") };
  }
  const custom = p.baseUrlOverridden ? "Custom Gemini endpoint. Verify support for the Responses API." : "";
  return {
    blocked: !ready,
    mark: p.baseUrlOverridden ? `${key} · custom endpoint` : key,
    note: [setup, custom].filter(Boolean).join(" ") || "Gemini API key configured.",
  };
}

function providerBadge(provider, harness) {
  const id = normalizeProviderId(provider, harness);
  if (!id) return "";
  const info = PROVIDER_META[id];
  return badge(info ? info.label : id, info ? info.cls : "b-local");
}

function isPolicyBlocked(m) {
  return Boolean(m?.policyBlocked || m?.lastError?.kind === "policy_blocked" || m?.lastError?.code === "cyberPolicy");
}

function policyBadge(m) {
  return isPolicyBlocked(m) ? badge("Policy", "b-policy") : "";
}

const defaultEffortFor = (h) => (h === "omp" ? "max" : "medium");

function displayEffort(m) {
  if (m.harness === "gemini" || m.harness === "grok") return null; // These CLIs have no effort switch.
  const effort = m.effort || defaultEffortFor(m.harness);
  return (m.harness || "codex") === "codex" && API_CATALOGS.has(memberProvider(m)) && !PROVIDER_EFFORTS.includes(effort)
    ? "high" : effort;
}

function modelSummary(m) {
  const model = m.resolvedModel || m.model || "Default model";
  const effort = displayEffort(m);
  return effort ? `${model} · ${effort}` : model;
}
const workerLink = (name, tab = "stream") => `<button class="btn-link" type="button" data-inspect="${esc(name)}" data-inspect-tab="${esc(tab)}">@${esc(name)}</button>`;
const retryLeft = (ms) => `${Math.max(0, Math.ceil((ms - Date.now()) / 1000))}s`;
const fmtNum = (n) => (!Number.isFinite(n) ? "0" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const fmtBytes = (b) => {
  const n = Number(b || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
};
const fmtSec = (ms) => (ms == null || !Number.isFinite(ms) ? "—" : ms >= 60000 ? `${(ms / 60000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`);
const fmtTime = (iso) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleTimeString([], { hour12: false }) : "");
const emptyBox = (title, sub = "", btn = "") => `<div class="empty">${title ? `<div class="empty-title">${title}</div>` : ""}${sub ? `<div class="muted">${sub}</div>` : ""}${btn}</div>`;
const closeInst = (inst) => Promise.resolve(inst?.close?.()).catch(() => {});
const clipText = (s, max = 14000) => { const t = String(s || ""); return t.length > max ? `${t.slice(0, max)}\n… [truncated ${t.length - max} chars]` : t; };

function pathBasename(p) {
  const s = String(p || "").trim();
  if (!s) return "";
  if (/^[A-Za-z]:[\\/]*$/.test(s)) return `${s.slice(0, 2).toUpperCase()}\\`;
  const cleaned = s.replace(/[\\/]+$/, "");
  if (!cleaned) return s.startsWith("\\") ? "\\" : "/";
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return cleaned;
  if (s.startsWith("\\\\") && parts.length <= 2) return `\\\\${parts.join("\\")}`;
  return parts[parts.length - 1];
}

const ICONS = {
  trash: `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/></svg>`,
  refresh: `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.8h-2.8"/></svg>`,
  stop: `<svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>`,
  chev: `<svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`,
  caret: `<svg class="dd-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>`,
};

function renderDropdown({ id, value, label, options, align = "left", btnCls = "", ariaLabel = "", title = "", disabled = "" }) {
  const isOpen = state.openMenu === id && !disabled;
  const menu = isOpen
    ? `<div class="dd-menu ${align === "right" ? "align-right" : ""}" role="listbox">${options.map((o, idx) => {
        const sel = String(o.value) === String(value);
        const foc = idx === state.menuFocusIdx;
        return `<button class="dd-opt ${sel ? "selected" : ""} ${foc ? "focused" : ""}" type="button" role="option" aria-selected="${sel}" data-dd-pick="${esc(id)}" data-dd-val="${esc(o.value)}" title="${esc(o.label)}"><span class="dd-chk">${sel ? "✓" : ""}</span><span class="trunc">${esc(o.label)}</span></button>`;
      }).join("")}</div>`
    : "";
  return `<div class="dd ${isOpen ? "open" : ""}" data-dd="${esc(id)}"><button class="dd-btn ${btnCls}" type="button" data-dd-toggle="${esc(id)}" aria-haspopup="listbox" aria-expanded="${isOpen}" aria-label="${esc(ariaLabel)}"${title ? ` title="${esc(title)}"` : ""}${disabled}><span class="trunc">${esc(label)}</span>${ICONS.caret}</button>${menu}</div>`;
}

function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(timers.toast);
  timers.toast = setTimeout(() => el.classList.remove("show"), 3000);
}

function updateSlot(el, html, keepScroll = false) {
  if (!el || lastHtml.get(el) === html) return false;
  const prevY = keepScroll ? el.scrollTop : 0;
  lastHtml.set(el, html);
  el.innerHTML = html;
  if (keepScroll) el.scrollTop = prevY;
  return true;
}

function formatPostText(text) {
  const re = /(?<![A-Za-z0-9_.-])(@(?:agy|native|codex|cs):(?:#?[a-z0-9][a-z0-9_-]{0,31})|@#[a-z0-9][a-z0-9_-]{0,23}|@[a-z0-9][a-z0-9_-]{0,31})\b|\[(done|stall)\]/gi;
  return esc(text).replace(re, (_, m, tag) => {
    if (m) {
      const cls = /^@(?:agy|native|codex|cs):/i.test(m) || m.startsWith("@#") ? "tok-ch" : "tok-at";
      return `<span class="${cls}">${m}</span>`;
    }
    return `<span class="${tag.toLowerCase() === "done" ? "tok-done" : "tok-stall"}">[${tag}]</span>`;
  });
}

function renderMarkdownUncached(md) {
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const out = [];
  String(md || "").replace(/\r\n/g, "\n").split(/```[^\n]*\n?/).forEach((seg, idx) => {
    if (idx % 2 === 1) return out.push(`<pre><code>${esc(seg.replace(/\n$/, ""))}</code></pre>`);
    const lines = seg.split("\n");
    let listTag = null;
    const endList = () => { if (listTag) out.push(`</${listTag}>`); listTag = null; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i], trimmed = line.trim();
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|?[\s:-]+\|/.test(lines[i + 1].trim())) {
        endList();
        const parseRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) { rows.push(parseRow(lines[i])); i++; }
        i--;
        out.push(`<div class="md-table-wrap"><table><thead><tr>${headers.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.+)$/);
      if (h) { endList(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
      else if (/^---+$/.test(trimmed)) { endList(); out.push("<hr />"); }
      else if (/^>\s?/.test(trimmed)) { endList(); out.push(`<blockquote>${inline(trimmed.replace(/^>\s?/, ""))}</blockquote>`); }
      else if (/^\s*[-*]\s+/.test(line)) {
        if (listTag !== "ul") { endList(); out.push("<ul>"); listTag = "ul"; }
        out.push(`<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      } else if (/^\s*\d+\.\s+/.test(line)) {
        if (listTag !== "ol") { endList(); out.push("<ol>"); listTag = "ol"; }
        out.push(`<li>${inline(line.replace(/^\s*\d+\.\s+/, ""))}</li>`);
      } else { endList(); if (trimmed) out.push(`<p>${inline(line)}</p>`); }
    }
    endList();
  });
  return out.join("") || `<p class="muted">No output yet.</p>`;
}

function renderMarkdown(md) {
  const key = String(md ?? "");
  if (mdCache.has(key)) {
    const hit = mdCache.get(key);
    mdCache.delete(key);
    mdCache.set(key, hit);
    return hit;
  }
  const rendered = renderMarkdownUncached(key);
  mdCache.set(key, rendered);
  if (mdCache.size > MD_CACHE_MAX) {
    const oldest = mdCache.keys().next().value;
    if (oldest !== undefined) mdCache.delete(oldest);
  }
  return rendered;
}

function extractContextId(ctx) {
  if (!ctx || typeof ctx !== "object") return null;
  for (const key of ["conversationId", "contextId", "sessionId", "threadId"]) {
    if (typeof ctx[key] === "string" && ctx[key].trim()) return ctx[key].trim();
  }
  const ext = ctx.extensions || ctx.meta || ctx.metadata || ctx["com.google.antigravity/context"];
  if (ext && typeof ext === "object") {
    for (const key of ["conversationId", "contextId", "sessionId"]) {
      if (typeof ext[key] === "string" && ext[key].trim()) return ext[key].trim();
    }
  }
  return null;
}

function isUnscopedGlobalSnapshot(payload) {
  if (!state.contextId || !payload) return false;
  if (state.selectionMode === "pinned") return false;
  const src = payload.selectionSource;
  if ((src === "global_active" || src === "latest" || src === "explicit") && !payload.contextId) return true;
  return false;
}

function isValidDashboardPayload(payload) {
  if (!payload || typeof payload !== "object" || payload.unchanged === true) return false;
  return Boolean(payload.slots && typeof payload.slots === "object" && Array.isArray(payload.swarms));
}

function isMatchingToolResult(sc, gen) {
  if (gen !== seqs.connect) return false;
  if (!isValidDashboardPayload(sc)) return false;
  const gotId = sc.currentSwarm?.meta?.swarmId || sc.selectedSwarmId || null;
  if (state.pendingJump) {
    return gotId === state.pendingJump.swarmId;
  }
  if (state.selectionMode === "pinned" && state.pinnedSwarmId) {
    if (sc.requestedSwarmId && sc.requestedSwarmId !== state.pinnedSwarmId) return false;
    if (gotId === state.pinnedSwarmId) return true;
    return sc.selectionError === "SWARM_NOT_FOUND" && sc.requestedSwarmId === state.pinnedSwarmId;
  }
  if (state.contextId) {
    if (sc.requestedSwarmId) return false;
    if (sc.contextId && sc.contextId !== state.contextId) return false;
    if (state.canCallServer && isUnscopedGlobalSnapshot(sc)) return false;
  }
  return true;
}

function invalidateScope() {
  seqs.detail++;
  state.inspector.loading = false;
  state.confirmKill = null;
  state.confirmReset = null;
  state.confirmDeleteSwarm = null;
  state.accessDraft = null;
  state.openMenu = null;
  state.menuFocusIdx = -1;
  state.modelSearch = "";
  state.swarmSearch = "";
  state.stateRev = null;
  state.unchangedStreak = 0;
}

function normalizeModelEntry(m, fallbackHarness = null) {
  if (!m) return null;
  if (typeof m === "string") m = { id: m };
  const harness = m.harness || fallbackHarness || "codex";
  const slug = String(m.slug || m.id || m.model || "").trim();
  if (!slug) return null;
  const provider = normalizeProviderId(m.modelProvider, harness) || detectProviderFromSlug(slug, harness);
  const id = harness === "codex" ? formatQualifiedModel(slug, provider, harness) : slug;
  const levels = Array.isArray(m.reasoningLevels)
    ? m.reasoningLevels
    : Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts
      : [];
  const displayName = m.displayName && m.displayName !== id ? `${m.displayName} (${id})` : id;
  return {
    id,
    label: harness === "codex" && API_CATALOGS.has(provider) ? id.slice(provider.length + 1) : displayName,
    displayName: m.displayName || id,
    harness,
    modelProvider: provider,
    reasoningLevels: levels,
    isDefault: Boolean(m.isDefault),
    preset: Boolean(m.preset),
  };
}

function normalizeSwarm(raw) {
  if (!raw?.meta) return null;
  const toList = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);
  const posts = Array.isArray(raw.board) ? raw.board : toList(raw.board?.posts);
  const members = toList(raw.members);
  const workers = members.filter((m) => m.name !== "coordinator" && m.role !== "coordinator");
  const counts = new Map();
  for (const p of posts) counts.set(p.channel || "main", (counts.get(p.channel || "main") || 0) + 1);
  const chMap = new Map(toList(raw.channels).filter((c) => c?.name).map((c) => [c.name, { ...c, postCount: c.postCount ?? counts.get(c.name) ?? 0 }]));
  if (!chMap.has("main")) chMap.set("main", { name: "main", topic: "Main board", archived: false, postCount: counts.get("main") || 0 });
  const channels = [...chMap.values()].sort((a, b) =>
    a.name === "main" ? -1 : b.name === "main" ? 1 : Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.name.localeCompare(b.name)
  );
  return {
    meta: raw.meta, channels, members, workers, memberByName: new Map(members.map((m) => [m.name, m])),
    posts, totalBoardPosts: raw.totalBoardPosts ?? posts.length, boardTruncated: Boolean(raw.boardTruncated),
    usageStatus: raw.usageStatus || "pending", reportedWorkers: raw.reportedWorkers ?? 0,
    totalWorkers: raw.totalWorkers ?? workers.length, cumulativeUsage: raw.cumulativeUsage || null,
    plan: raw.plan || null, worktreeOverview: raw.worktreeOverview || null,
    nativeSwarm: raw.nativeSwarm && typeof raw.nativeSwarm === "object" ? raw.nativeSwarm : null,
  };
}

const WORKER_SORTS = { status: "Status", errors: "Errors First", recent: "Recent Activity", name: "Name A-Z" };
const isLiveWorker = (m) => m.killed !== true && m.state !== "killed";

function workerRank(m, errorsFirst) {
  if (!isLiveWorker(m)) return 4;
  const error = isPolicyBlocked(m) || m.lastError || m.state === "error";
  if (errorsFirst && error) return -1;
  if (m.state === "working" || m.state === "running") return 0;
  if (error) return 2;
  return m.state === "stopped" ? 3 : 1;
}

function workerActivityTime(m) {
  // Older hosts send last_post_time and lastProgressAt. lastActivity is often prose.
  let latest = 0;
  for (const value of [m.lastPostTime, m.last_post_time, m.updatedAt, m.lastProgressAt, m.lastActivity]) {
    let ts;
    if (typeof value === "number" || /^\d{10,13}$/.test(value)) {
      ts = Number(value);
      if (ts < 1e11) ts *= 1000;
    } else if (typeof value === "string" && /^\d{4}-\d\d-\d\d/.test(value)) {
      ts = Date.parse(value);
    }
    if (Number.isFinite(ts)) latest = Math.max(latest, ts);
  }
  return latest;
}

function workerList(workers) {
  const live = workers.filter(isLiveWorker);
  const visible = state.showKilled ? [...workers] : live;
  const mode = state.workerSort;
  const recent = mode === "recent" ? new Map(visible.map((m) => [m, workerActivityTime(m)])) : null;
  visible.sort((a, b) => {
    if (recent && recent.get(a) !== recent.get(b)) return recent.get(b) - recent.get(a);
    const rank = mode === "name" ? 0 : workerRank(a, mode === "errors") - workerRank(b, mode === "errors");
    return rank || String(a.name).localeCompare(String(b.name));
  });
  return { live, visible, killedCount: workers.length - live.length };
}

function syncInspectorWorker(swarm, visible) {
  const current = swarm?.memberByName.get(state.inspector.worker);
  if (current && (state.showKilled || isLiveWorker(current))) return false;
  const worker = (visible || workerList(swarm?.workers || []).visible)[0]?.name || null;
  if (worker === state.inspector.worker) return false;
  // A late response, draft, or confirmation must never follow the selection.
  seqs.detail++;
  state.inspector = { ...blankInspector(), worker };
  state.confirmKill = state.confirmReset = null;
  if (state.accessDraft?.name) state.accessDraft = null;
  if (state.openMenu?.startsWith("model:")) {
    state.openMenu = null;
    state.menuFocusIdx = -1;
    state.modelSearch = "";
  }
  return true;
}

function renderWorkerHeader(liveCount, title = "Workers") {
  const options = Object.entries(WORKER_SORTS).map(([value, label]) =>
    `<option value="${value}"${state.workerSort === value ? " selected" : ""}>${label}</option>`
  ).join("");
  return `<div class="worker-heading row between">
    <span class="section-label">${title} (${liveCount} live)</span>
    <label class="row nowrap sub"><span>Sort</span><select class="ctrl-select xs" id="worker-sort" aria-label="Sort workers" title="Sort workers">${options}</select></label>
  </div>`;
}

function renderKilledToggle(shown, total = shown) {
  if (!shown) return "";
  const count = Number.isSafeInteger(total) && total > shown ? `${shown} of ${total}` : shown;
  return `<button type="button" id="btn-toggle-killed" class="btn btn-xs btn-ghost" aria-expanded="${state.showKilled}" aria-controls="worker-list">${ICONS.chev}${state.showKilled ? "Hide killed" : "Show killed"} (${count})</button>`;
}

function stateBadge(m) {
  if (!isLiveWorker(m)) return badge("Killed");
  const st = m.state || "waiting";
  if (m.retrying) {
    const ms = Date.parse(m.nextRetryAt);
    const cd = Number.isFinite(ms) ? ` · <span data-retry-at="${ms}">${retryLeft(ms)}</span>` : "";
    return `<span class="badge b-warn">Retry #${esc(m.retryCount || 1)}${cd}</span>`;
  }
  if (m.queued && st !== "working") {
    const qLabels = {
      serialized_non_git_writer: "Serialized",
      writer_checkout_conflict: "Writer conflict",
      key_leased_by_other_process: "Leased",
      lock_timeout: "Lock busy",
      slots_corrupt: "Slot error",
    };
    return badge(qLabels[m.queueReason] || "Queued", m.queueReason === "slots_corrupt" ? "b-err" : "b-warn");
  }
  const labels = { working: "Working", waiting: "Waiting", stopped: "Stopped", killed: "Killed" };
  return badge(labels[st] || st, st === "working" ? "b-info" : st === "waiting" ? "b-ok" : st === "stopped" ? "b-warn" : "b-muted");
}

function hasActiveWork() {
  return (state.data?.slots?.active || 0) > 0 || (state.data?.slots?.queued || 0) > 0 ||
    state.data?.fleet?.some(isLiveWorker) ||
    Boolean(state.swarm?.workers.some((m) => isLiveWorker(m) && (m.state === "working" || m.retrying || m.queued)));
}

const workerSig = (m) => (m
  ? [m.state, m.killed, m.retrying, m.turns, m.model, m.modelProvider, m.effort, m.policyBlocked, m.last_post_seq, m.lastActivity, m.lastError?.at].join("|")
  : "");

function getModelsForHarness(harness) {
  const h = String(harness || "codex").toLowerCase();
  const fromServer = state.modelsByHarness?.[h];
  if (h === "codex") {
    const base = fromServer?.length ? fromServer : state.models;
    if (!caps().providers) return base;
    const models = [...base];
    if (!base.some((m) => m.modelProvider === "hf")) models.push(...FALLBACK_HF_PRESETS);
    for (const [provider, fallback] of API_CATALOGS) {
      if (base.some((m) => m.modelProvider === provider) || !state.providers.some((p) => normalizeProviderId(p?.id) === provider)) continue;
      for (const { id } of fallback) {
        models.push({ id: `${provider}/${id}`, label: id, harness: h, modelProvider: provider, reasoningLevels: PROVIDER_EFFORTS, preset: true });
      }
    }
    return models;
  }
  if (fromServer?.length) return fromServer;
  if (h === "claude") return FALLBACK_CLAUDE_MODELS;
  if (h === "dsh") return FALLBACK_DSH_MODELS;
  if (h === "gemini") return FALLBACK_GEMINI_MODELS;
  if (h === "grok") return FALLBACK_GROK_MODELS;
  return [];
}

function getEffortOptions(harness, modelId, resolvedModel, currentEffort) {
  const h = String(harness || "codex").toLowerCase();
  const list = getModelsForHarness(h);
  const target = modelId || resolvedModel || "";
  const targetProvider = detectProviderFromSlug(target, h);
  if (API_CATALOGS.has(targetProvider)) return PROVIDER_EFFORTS;
  const baseTarget = targetProvider ? target.replace(/:[^/]+$/, "") : target;
  let found = list.find((m) => m.id === target) || (baseTarget !== target ? list.find((m) => m.id === baseTarget) : null);
  if (!found && !targetProvider) found = list.find((m) => m.isDefault);
  if ((h === "gemini" || h === "grok") && !found?.reasoningLevels?.length) return [];
  const fallback = targetProvider ? PROVIDER_EFFORTS : (HARNESS_DEFAULT_EFFORTS[h] || DEFAULT_EFFORTS);
  const levels = Array.isArray(found?.reasoningLevels) && found.reasoningLevels.length ? found.reasoningLevels : fallback;
  return currentEffort && !levels.includes(currentEffort) ? [...levels, currentEffort] : levels;
}

function computeStateDigest(payload) {
  if (!payload) return "";
  if (payload.stateRev != null) return String(payload.stateRev);
  const cur = payload.currentSwarm;
  const members = Array.isArray(cur?.members) ? cur.members : [];
  const lastSeq = Array.isArray(cur?.board) ? (cur.board[cur.board.length - 1]?.seq || 0) : 0;
  return [
    payload.slots?.active ?? 0,
    payload.slots?.queued ?? 0,
    payload.maxConcurrent ?? 0,
    payload.fleet?.length ?? 0,
    payload.swarms?.length ?? 0,
    cur?.meta?.swarmId || "",
    lastSeq,
    cur?.nativeSwarm?.linked ? `ns:${cur.nativeSwarm.head || 0}:${cur.nativeSwarm.pendingOutbox || 0}:${cur.nativeSwarm.inboundCursorSeq || 0}:${cur.nativeSwarm.workingCount || 0}` : "",
    members.map((m) => `${m.name}:${m.state}:${m.retrying ? 1 : 0}:${m.turns}:${m.lastActivity || ""}`).join(","),
  ].join("|");
}

function computePollDelay() {
  if (state.errorStreak > 0) {
    return Math.min(12000, Math.round(1800 * Math.pow(2, Math.min(state.errorStreak, 3))));
  }
  if (state.topView === "rules" || state.topView === "telemetry") return 6000;
  if (!hasActiveWork()) return 8000;
  if (state.unchangedStreak <= 0) return 1800;
  if (state.unchangedStreak === 1) return 3500;
  return 6000;
}

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) { applyDocumentTheme(ctx.theme); document.documentElement.setAttribute("data-theme", ctx.theme); }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  const nextCtx = extractContextId(ctx);
  if (nextCtx && nextCtx !== state.contextId) {
    state.contextId = nextCtx;
    if (state.selectionMode === "auto") {
      state.selectionSeq++;
      seqs.state++;
      invalidateScope();
      state.pendingJump = null;
      state.swarm = null;
      state.confirmedSwarmId = null;
      state.inspector = blankInspector();
      if (!state.canCallServer && state.data?.contextId && state.data.contextId !== nextCtx) {
        state.data = null;
      }
      render();
      if (state.connected && state.canCallServer) void refreshState({ silent: true, forceFull: true });
    }
  }
}

async function callAppTool(name, args = {}) {
  if (!app || !state.connected) throw new Error("Not connected to MCP host");
  if (!state.canCallServer) throw new Error("Current view does not support direct MCP tool calls");
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) throw new Error(res?.content?.[0]?.text || `Tool ${name} failed`);
  if (res?.structuredContent) return res.structuredContent;
  const text = res?.content?.[0]?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { text }; }
}

function actionSwarmId() {
  const id = state.confirmedSwarmId;
  if (!id || state.pendingJump || id !== state.swarm?.meta?.swarmId ||
      (state.selectionMode === "pinned" && state.pinnedSwarmId !== id)) return null;
  return id;
}

function followContext() {
  state.selectionSeq++;
  seqs.state++;
  invalidateScope();
  state.selectionMode = "auto";
  state.pinnedSwarmId = null;
  state.pendingJump = null;
  state.swarm = null;
  state.confirmedSwarmId = null;
  render();
  if (state.connected) void refreshState({ forceFull: true });
}

function requestPin(swarmId, target = {}) {
  if (!swarmId || !state.connected || !state.canCallServer) return;
  state.selectionSeq++;
  seqs.state++;
  invalidateScope();
  state.topView = "swarm";
  state.pendingJump = { swarmId, ...target };
  render();
  void refreshState({ forceFull: true });
}

function ingestState(payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.selectionSource === "context_unbound" || payload.selectionError === "SWARM_NOT_FOUND") {
    payload = { ...payload, currentSwarm: null };
  }
  const prevId = state.swarm?.meta?.swarmId || null;
  const nextDigest = computeStateDigest(payload);
  if (nextDigest && nextDigest === state.lastStateDigest) {
    state.unchangedStreak = Math.min(state.unchangedStreak + 1, 10);
  } else {
    state.unchangedStreak = 0;
  }
  state.lastStateDigest = nextDigest;
  state.stateRev = payload.stateRev ?? null;
  state.errorStreak = 0;

  state.data = payload;
  state.swarm = normalizeSwarm(payload.currentSwarm);
  syncStorageConfig();

  const byHarness = {};
  if (payload.modelsByHarness && typeof payload.modelsByHarness === "object") {
    for (const [h, arr] of Object.entries(payload.modelsByHarness)) {
      if (Array.isArray(arr)) {
        byHarness[h.toLowerCase()] = arr.map((m) => normalizeModelEntry(m, h.toLowerCase())).filter(Boolean);
      }
    }
  }
  const rawModels = Array.isArray(payload.models) ? payload.models : payload.models?.models || [];
  const normalizedCodex = rawModels.map((m) => normalizeModelEntry(m, "codex")).filter(Boolean);
  if (!byHarness.codex && normalizedCodex.length) byHarness.codex = normalizedCodex;
  state.modelsByHarness = byHarness;
  state.models = byHarness.codex || normalizedCodex;
  state.providers = Array.isArray(payload.providers) ? payload.providers : [];

  state.error = null;
  state.lastUpdated = fmtTime(payload.generatedAt || new Date().toISOString());

  const nextId = state.swarm?.meta?.swarmId || null;
  state.confirmedSwarmId = nextId;
  if (prevId !== nextId) {
    invalidateScope();
    state.stateRev = payload.stateRev ?? null;
    Object.assign(state, {
      selectedChannel: "*", boardQuery: "", composerChannel: "main", inspector: blankInspector(),
    });
    state.expandedPosts.clear();
    if ($("composer-channel")) $("composer-channel").dataset.sig = "";
  }
  const jump = state.pendingJump;
  if (jump) {
    state.pendingJump = null;
    if (nextId !== jump.swarmId || (jump.worker && !state.swarm?.memberByName.has(jump.worker))) {
      syncInspectorWorker(state.swarm);
      showToast("Target swarm or worker is currently unavailable");
      return;
    }
    state.selectionMode = "pinned";
    state.pinnedSwarmId = nextId;
    if (jump.worker) {
      state.activeTab = "agents";
      state.inspector = { ...blankInspector(), worker: jump.worker, tab: jump.tab || "stream" };
    }
  }
  syncInspectorWorker(state.swarm);
}

function buildStreamBaseSig(swarmId, m, ins, detail) {
  const items = detail?.transcript || [];
  const last = items[items.length - 1];
  return [
    swarmId, m.name, ins.tab, items.length,
    last?.ts || "", last?.item?.type || last?.type || "",
    [...ins.openFolds].sort().join(","),
    ins.error || "", !detail && ins.loading ? 1 : 0, detail ? 1 : 0,
  ].join("|");
}

function tryPatchLiveStream(swarmId, m, detail) {
  const ins = state.inspector;
  if (state.topView !== "swarm" || state.activeTab !== "agents" || ins.tab !== "stream") return false;
  const nextBaseSig = buildStreamBaseSig(swarmId, m, ins, detail);
  if (nextBaseSig !== ins.streamBaseSig || !detail?.liveText) return false;
  const liveMd = $("live-stream-md");
  if (!liveMd) return false;
  const nextHtml = renderMarkdown(detail.liveText);
  if (liveMd.innerHTML !== nextHtml) {
    liveMd.innerHTML = nextHtml;
    const bodyEl = $("insp-body");
    if (bodyEl && ins.autoScroll) bodyEl.scrollTop = bodyEl.scrollHeight;
  }
  return true;
}

async function loadWorkerDetail(force = false) {
  const ins = state.inspector;
  const swarmId = state.swarm?.meta?.swarmId;
  const member = state.swarm?.memberByName.get(ins.worker);
  if (!swarmId || !ins.worker || !state.connected || !state.canCallServer) return;
  if (!member) { ins.worker = null; return render(); }
  const sig = workerSig(member);
  const same = ins.detail?.swarmId === swarmId && ins.detail?.member?.name === ins.worker;
  if (!force && same && sig === ins.sig && member.state !== "working") return;
  const seq = ++seqs.detail;
  const targetWorker = ins.worker;
  ins.loading = true;
  ins.error = null;
  if (!same) { ins.detail = null; ins.streamBaseSig = ""; ins.openFolds.clear(); render(); }
  let patchedLiveOnly = false;
  try {
    const wantGit = ins.tab === "git";
    const detail = await callAppTool("app_read_worker", { swarmId, name: targetWorker, includeGit: wantGit });
    if (seq === seqs.detail && state.swarm?.meta?.swarmId === swarmId && ins.worker === targetWorker) {
      if (!wantGit && same && ins.detail?.git && !detail.git) detail.git = ins.detail.git;
      const prevLive = ins.detail?.liveText || "";
      const prevLen = ins.detail?.transcript?.length || 0;
      const hadLiveText = Boolean(prevLive);
      const hasLiveText = Boolean(detail?.liveText);
      const nextLen = detail?.transcript?.length || 0;
      if ((detail?.liveText || "") !== prevLive || nextLen !== prevLen) {
        state.unchangedStreak = 0;
      }
      Object.assign(ins, { detail, sig, loading: false });
      if (hadLiveText && hasLiveText && tryPatchLiveStream(swarmId, member, detail)) {
        patchedLiveOnly = true;
      }
    }
  } catch (err) {
    if (seq === seqs.detail) ins.error = err.message;
  } finally {
    if (seq === seqs.detail) {
      ins.loading = false;
      if (!patchedLiveOnly) render({ scrollStream: ins.autoScroll && ins.tab === "stream" });
    }
  }
}

async function refreshState({ silent = false, forceFull = false, loadAll = false } = {}) {
  if (!state.connected) return boot();
  if (!state.canCallServer) return;
  clearTimeout(timers.poll);
  const reqSwarmId = state.pendingJump?.swarmId ?? (state.selectionMode === "pinned" ? state.pinnedSwarmId : null);
  const args = reqSwarmId ? { swarmId: reqSwarmId } : state.contextId ? { contextId: state.contextId } : {};
  // Keep the expanded list through pins and polling. Older hosts get their usual args until opted in.
  const data = state.data || {};
  if (loadAll || state.showAllSwarms) {
    args.limit = Math.max(100, data.totalSwarms || 100);
    // v0.8.2/3 ignore "limit" and cap their legacy "swarmLimit" at 200.
    if (/^0\.8\.[23]\b/.test(data.serverVersion)) args.swarmLimit = Math.min(200, args.limit);
    if (caps().showAllSwarms) args.showAllSwarms = true;
  } else if (state.initialListLimit) Object.assign(args, state.initialListLimit);
  const canUseRev = Boolean(caps().ifNoneMatchRev && state.stateRev && !forceFull && !state.pendingJump && !state.error && state.data);
  if (canUseRev) args.ifNoneMatchRev = state.stateRev;

  const selSeq = state.selectionSeq;
  const seq = ++seqs.state;
  try {
    let payload = await callAppTool("app_get_state", args);
    if (seq !== seqs.state || selSeq !== state.selectionSeq) return;
    if (loadAll && !isValidDashboardPayload(payload)) throw new Error("No expanded swarm list returned");
    if (payload?.unchanged === true) {
      const hadError = Boolean(state.error);
      state.error = null;
      state.errorStreak = 0;
      state.unchangedStreak = Math.min(state.unchangedStreak + 1, 10);
      if (payload.stateRev != null) state.stateRev = payload.stateRev;
      state.lastUpdated = fmtTime(payload.generatedAt || new Date().toISOString());
      if (hadError) {
        render({ silent: true });
      } else {
        const tsEl = $("nav-last-updated");
        if (tsEl) tsEl.textContent = state.lastUpdated;
      }
      const m = state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker && state.swarm?.memberByName.get(state.inspector.worker);
      if (m && (m.state === "working" || !silent)) await loadWorkerDetail(!silent);
      return;
    }
    if (!payload || payload.selectionError === "SWARM_NOT_FOUND" ||
        (reqSwarmId && payload.currentSwarm?.meta?.swarmId !== reqSwarmId)) {
      if (state.pendingJump || !payload) throw new Error("Target swarm does not exist");
      payload = { ...payload, currentSwarm: null, selectionError: "SWARM_NOT_FOUND" };
    }
    if (loadAll) {
      state.swarmFilter = "all";
      state.showAllSwarms ||= !payload.swarmsTruncated || payload.swarms.length > data.swarms.length;
      if (payload.swarmsTruncated) {
        const total = payload.totalSwarms || data.totalSwarms;
        showToast(`The server returned ${payload.swarms.length}${total ? ` of ${total}` : ""} swarms`);
      }
    }
    ingestState(payload);
    render({ silent });
    const m = state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker && state.swarm?.memberByName.get(state.inspector.worker);
    if (m && (workerSig(m) !== state.inspector.sig || m.state === "working" || !silent)) await loadWorkerDetail(!silent);
  } catch (err) {
    if (seq === seqs.state) {
      if (loadAll) return showToast(`Could not load all swarms: ${err.message}`);
      state.error = err.message;
      state.errorStreak = Math.min(state.errorStreak + 1, 6);
      state.pendingJump = null;
      if (!silent) showToast(`Refresh failed: ${err.message}`);
      render({ silent });
    }
  } finally {
    if (seq === seqs.state) schedulePoll();
  }
}

function schedulePoll() {
  clearTimeout(timers.poll);
  if (!document.hidden && state.autoRefresh && state.connected && state.canCallServer) {
    timers.poll = setTimeout(() => void refreshState({ silent: true }), computePollDelay());
  }
}

function updateCountdowns() {
  clearInterval(timers.countdown);
  const tick = () => {
    const nodes = document.querySelectorAll("[data-retry-at]");
    if (!nodes.length || document.hidden) return clearInterval(timers.countdown);
    for (const el of nodes) el.textContent = retryLeft(Number(el.dataset.retryAt));
  };
  tick();
  if (!document.hidden && document.querySelector("[data-retry-at]")) timers.countdown = setInterval(tick, 1000);
}

async function runBusy(fn, errLabel, afterRender = render) {
  if (state.busyAction || !state.connected || !state.canCallServer) return;
  state.busyAction = true;
  state.unchangedStreak = 0;
  afterRender();
  try { await fn(); await refreshState({ silent: true, forceFull: true }); }
  catch (err) { showToast(`${errLabel}: ${err.message}`); }
  finally { state.busyAction = false; afterRender(); }
}

// Storage is global and must also be available before the first swarm exists.
function dashboardStorage(data = state.data) {
  if (!data?.storage && !data?.capabilities?.storage) return null;
  const storage = data.storage || data.capabilities.storage;
  const snapshot = state.storagePanel.snapshot;
  return { ...snapshot?.effective, ...snapshot, ...storage.effective, ...storage,
    drives: storage.drives?.length ? storage.drives : snapshot?.drives ?? storage.drives };
}

function syncStorageConfig() {
  const storage = state.data?.storage || caps().storage;
  const panel = state.storagePanel;
  if (!storage || (storage.activeDataDir && storage.activeDataDir === panel.restart?.nextDataDir)) panel.restart = null;
  if (!storage || Array.isArray(storage.drives)) {
    // A full dashboard snapshot supersedes any pending or cached drive query.
    panel.request = panel.snapshot = null;
  } else if (!panel.snapshot && !panel.error) {
    void loadStorageConfig();
  }
}

function storageWarning(storage) {
  return storage.driveSelectionRequired === true || (storage.onSystemDrive && !storage.configured);
}

function isSystemDrive(drive, storage) {
  return drive.isSystemDrive || drive.drive === "C:" || drive.drive === storage.systemDrive;
}

async function loadStorageConfig() {
  const panel = state.storagePanel;
  if (!state.connected || !state.canCallServer || panel.request || !dashboardStorage()) return;
  const gen = seqs.connect;
  panel.error = null;
  const request = callAppTool("app_get_storage_config");
  panel.request = request;
  try {
    const result = await request;
    if (gen !== seqs.connect || panel.request !== request) return;
    const storage = result?.storage || result;
    if (!Array.isArray(storage?.drives)) throw new Error("No drive information returned.");
    panel.snapshot = storage;
  } catch (err) {
    if (gen === seqs.connect && panel.request === request) panel.error = err.message;
  } finally {
    if (panel.request === request) {
      panel.request = null;
      if (gen === seqs.connect) render();
    }
  }
}

function showStoragePanel(open) {
  const panel = state.storagePanel;
  panel.open = open;
  if (open) {
    state.topView = "swarm";
    state.activeTab = "overview";
    state.openMenu = null;
    if (!Array.isArray(dashboardStorage()?.drives)) void loadStorageConfig();
  }
  render();
  if (open) {
    $("storage-card")?.scrollIntoView?.({ block: "start" });
    $("storage-card")?.focus?.({ preventScroll: true });
  } else $("btn-storage")?.focus?.({ preventScroll: true });
}

async function saveStorageDrive(drive) {
  const storage = dashboardStorage();
  const panel = state.storagePanel;
  const target = Array.isArray(storage?.drives) && storage.drives.find((d) => d.drive === drive);
  if (!target || !/^[A-Z]:$/.test(drive) || panel.request) return;
  const args = { drive };
  if (panel.worktreesOnly) args.worktreesOnly = true;
  if (isSystemDrive(target, storage)) args.allowSystemDrive = true;
  await runBusy(async () => {
    panel.error = null;
    try {
      const result = await callAppTool("app_set_storage_config", args);
      if (result?.ok === false || result?.error) throw new Error(result.message || result.error?.message || result.error || "Drive unavailable.");
      panel.snapshot = result?.storage || (result?.drives ? result : null);
      panel.restart = result?.restartRequired ? result : result?.storage?.restartRequired ? result.storage : null;
      panel.open = panel.restart ? true : null;
      showToast(`${args.worktreesOnly ? "New worktrees" : "Storage drive"} set to ${drive}${panel.restart ? " · Restart required" : ""}`);
    } catch (err) {
      panel.error = err.message;
      throw err;
    }
  }, "Could not save storage drive");
}

function changeQuotaTier(tier) {
  const choice = state.data?.quotaTiers?.find((t) => t.id === tier);
  if (!choice) return;
  void runBusy(async () => {
    const res = await callAppTool("app_set_tier", { tier });
    if (res?.quotaTier && state.data) state.data.quotaTier = res.quotaTier;
    if (res?.maxConcurrent != null && state.data) {
      state.data.maxConcurrent = res.maxConcurrent;
      if (state.data.slots) state.data.slots.max = res.maxConcurrent;
    }
    if (res?.maxConcurrentConfig && state.data) state.data.maxConcurrentConfig = res.maxConcurrentConfig;
    const locked = state.data?.quotaTier?.source === "env";
    showToast(locked ? `Saved ${choice.shortLabel} (locked by CODEX_SWARM_TIER)` : `Quota tier switched to ${choice.shortLabel}`);
  }, "Failed to switch quota tier");
}

async function changeConcurrencyCap(rawValue) {
  if (state.pendingCap || !state.connected || !state.canCallServer) return;
  const reset = rawValue === null;
  const maxLimit = state.data?.maxConcurrentConfig?.limit ?? 64;
  let maxConcurrent = null;
  if (!reset) {
    const parsed = Number.parseInt(String(rawValue).trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) {
      showToast(`Concurrency limit must be an integer from 1 to ${maxLimit}`);
      render();
      return;
    }
    maxConcurrent = parsed;
    if (maxConcurrent === state.data?.maxConcurrent && state.data?.maxConcurrentConfig?.source === "settings") return;
  }
  state.pendingCap = true;
  state.editingCap = false;
  state.capDraft = null;
  state.unchangedStreak = 0;
  render();
  try {
    const res = await callAppTool("app_set_concurrency", reset ? { reset: true } : { maxConcurrent });
    if (res?.quotaTier && state.data) state.data.quotaTier = res.quotaTier;
    if (res?.maxConcurrent != null && state.data) {
      state.data.maxConcurrent = res.maxConcurrent;
      if (state.data.slots) state.data.slots.max = res.maxConcurrent;
    }
    if (res?.maxConcurrentConfig && state.data) state.data.maxConcurrentConfig = res.maxConcurrentConfig;
    showToast(reset ? `Restored tier default concurrency (${state.data?.maxConcurrent})` : `Global concurrency limit set to ${state.data?.maxConcurrent}`);
    await refreshState({ silent: true, forceFull: true });
  } catch (err) {
    showToast(`Failed to set concurrency limit: ${err.message}`);
  } finally {
    state.pendingCap = false;
    render();
  }
}

function deleteSwarmAction(swarmId) {
  if (!swarmId) return;
  if (state.confirmDeleteSwarm?.id !== swarmId || Date.now() > state.confirmDeleteSwarm.until) {
    state.confirmDeleteSwarm = { id: swarmId, until: Date.now() + 4500 };
    render();
    showToast("Click again to confirm deleting this swarm and its worktrees");
    setTimeout(() => { if (state.confirmDeleteSwarm?.id === swarmId && Date.now() >= state.confirmDeleteSwarm.until) { state.confirmDeleteSwarm = null; render(); } }, 4600);
    return;
  }
  state.confirmDeleteSwarm = null;
  void runBusy(async () => {
    const args = { swarmId };
    if (caps().stateRev && state.contextId && state.selectionMode === "auto" && swarmId === state.data?.contextSwarmId) {
      args.contextId = state.contextId;
    }
    await callAppTool("app_delete_swarm", args);
    if (state.pinnedSwarmId === swarmId) {
      state.selectionMode = "auto";
      state.pinnedSwarmId = null;
    }
    showToast(`Deleted swarm ${swarmId}`);
  }, "Failed to delete swarm");
}

function composerKey() {
  if (!state.confirmedSwarmId || state.topView !== "swarm") return null;
  const target = state.activeTab === "agents" ? (state.inspector.worker || "none") : (state.composerChannel || "main");
  return `${state.confirmedSwarmId}::${state.activeTab}::${target}`;
}

function postComposerMessage(expectedSwarmId = null) {
  const input = $("composer-input");
  const swarmId = actionSwarmId();
  const raw = input?.value.trim();
  if (!raw || !swarmId) return;
  if (!expectedSwarmId || expectedSwarmId !== swarmId) {
    showToast("Swarm changed — send cancelled");
    return;
  }
  const key = state.composerKey;
  const isAgentMode = state.activeTab === "agents" && state.inspector.worker;
  const worker = isAgentMode ? state.swarm.memberByName.get(state.inspector.worker) : null;
  if (worker?.pure) {
    showToast(`@${worker.name} is running in pure zero-memory mode and does not support follow-ups`);
    return;
  }
  const defaultCh = worker ? (worker.channels?.find((c) => c !== "main") || "main") : ($("composer-channel")?.value || state.composerChannel || "main");
  const text = worker && !raw.startsWith("@") ? `@${worker.name} ${raw}` : raw;
  void runBusy(async () => {
    await callAppTool("app_post_message", { swarmId, channel: defaultCh, text });
    if (state.composerKey === key) input.value = "";
    state.drafts.delete(key);
    showToast(worker ? `Sent to @${worker.name}` : `Posted to #${defaultCh}`);
  }, "Failed to send", syncComposer);
}

const FILE_ACCESS_LABELS = { "read-only": "Read only", "workspace-write": "Workspace write", full: "Full" };

function accessValues(source, defaults = false) {
  const internet = defaults ? source.defaultAllowInternet : source.allowInternet;
  const files = defaults ? source.defaultFileAccess : source.fileAccess ?? source.sandbox;
  const dirs = defaults ? source.defaultExtraDirs : source.extraDirs;
  return {
    allowInternet: internet == null ? "default" : String(internet),
    fileAccess: files === "danger-full-access" ? "full" : files || "default",
    extraDirs: Array.isArray(dirs) ? dirs.join("\n") : "",
  };
}

function canEditAccess(member) {
  return caps().accessControls && state.connected && state.canCallServer && !state.busyAction &&
    (!member || (isLiveWorker(member) && !member.pure && !member.queued && !member.retrying &&
      (member.state === "waiting" || member.state === "stopped")));
}

function editAccess(swarmId, name = null) {
  if (!swarmId || swarmId !== actionSwarmId()) return;
  const member = name ? state.swarm.memberByName.get(name) : null;
  if ((name && !member) || !canEditAccess(member)) return;
  const initial = accessValues(member || state.swarm.meta, !member);
  state.accessDraft = { swarmId, name, initial, ...initial, useDefaultDirs: false };
  state.openMenu = null;
  render();
}

async function saveAccess(swarmId, name = null) {
  const draft = state.accessDraft;
  if (!draft || draft.swarmId !== swarmId || draft.name !== name || swarmId !== actionSwarmId()) return;
  const member = name ? state.swarm.memberByName.get(name) : null;
  if ((name && !member) || !canEditAccess(member)) return showToast("Access changes require an idle worker.");
  const current = accessValues(member || state.swarm.meta, !member);
  if (Object.keys(current).some((key) => current[key] !== draft.initial[key])) {
    state.accessDraft = null;
    render();
    return showToast("Access settings changed. Review the latest values before editing.");
  }
  const patch = {};
  if (draft.allowInternet !== current.allowInternet) {
    patch[name ? "allowInternet" : "defaultAllowInternet"] = ["default", "inherit"].includes(draft.allowInternet) ? null : draft.allowInternet === "true";
  }
  if (draft.fileAccess !== current.fileAccess) {
    patch[name ? "fileAccess" : "defaultFileAccess"] = draft.fileAccess === "default" ? null : draft.fileAccess;
  }
  if (draft.useDefaultDirs && name) {
    patch.extraDirs = null;
  } else if (draft.extraDirs !== current.extraDirs) {
    patch[name ? "extraDirs" : "defaultExtraDirs"] = draft.extraDirs.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  if (!Object.keys(patch).length) {
    state.accessDraft = null;
    return render();
  }
  await runBusy(async () => {
    const result = name
      ? await callAppTool("app_worker_action", { swarmId, action: "access", name, ...patch })
      : await callAppTool("app_set_access_defaults", { swarmId, ...patch });
    if (state.accessDraft === draft) state.accessDraft = null;
    if (!name) showToast("Access defaults saved for new workers.");
    else if (result?.skippedNoop?.includes(name)) showToast(`Access for @${name} is unchanged.`);
    else showToast(`Access updated for @${name}. The next turn starts a fresh session.`);
  }, "Could not save access settings");
}

function runWorkerAction(action, name, extra = {}, expectedSwarmId = null) {
  const swarmId = actionSwarmId();
  if (!swarmId || !name) return;
  if (!expectedSwarmId || expectedSwarmId !== swarmId) {
    showToast("Swarm changed — action cancelled");
    return;
  }
  const member = state.swarm?.memberByName.get(name);
  if (!member) {
    showToast(`Worker @${name} is no longer in this swarm`);
    return;
  }

  if (action === "kill") {
    const discard = Boolean(extra.discard);
    const matches = state.confirmKill?.swarmId === swarmId &&
      state.confirmKill?.name === name &&
      Boolean(state.confirmKill?.discard) === discard &&
      Date.now() <= state.confirmKill.until;
    if (!matches) {
      state.confirmKill = { swarmId, name, discard, until: Date.now() + 4500 };
      render();
      showToast(discard
        ? `Click again to confirm KILL & DISCARD @${name} (permanently deletes uncommitted worktree changes)`
        : `Click again to confirm killing @${name} (retains dirty/ahead worktrees safely)`);
      setTimeout(() => {
        if (state.confirmKill?.swarmId === swarmId && state.confirmKill?.name === name && Boolean(state.confirmKill?.discard) === discard && Date.now() >= state.confirmKill.until) {
          state.confirmKill = null;
          render();
        }
      }, 4600);
      return;
    }
    state.confirmKill = null;
  }

  if (action === "reset_thread") {
    if ((member.harness || "codex") === "codex" && extra.modelProvider === undefined) {
      const info = providerNotice(memberProvider(member));
      if (info?.blocked) return showToast(info.note);
    }
    const skipConfirm = Boolean(extra._skipConfirm);
    if (!skipConfirm) {
      const matches = state.confirmReset?.swarmId === swarmId &&
        state.confirmReset?.name === name &&
        Date.now() <= state.confirmReset.until;
      if (!matches) {
        state.confirmReset = { swarmId, name, until: Date.now() + 4500 };
        render();
        showToast(`Click again to confirm resetting @${name}'s thread (starts fresh session on next turn)`);
        setTimeout(() => {
          if (state.confirmReset?.swarmId === swarmId && state.confirmReset?.name === name && Date.now() >= state.confirmReset.until) {
            state.confirmReset = null;
            render();
          }
        }, 4600);
        return;
      }
      state.confirmReset = null;
    }
  }

  const payload = { swarmId, action, name };
  if (extra.model !== undefined) payload.model = extra.model;
  if (extra.effort !== undefined) payload.effort = extra.effort;
  if (extra.modelProvider !== undefined && caps().providers) payload.modelProvider = extra.modelProvider;
  if (extra.resetThread && caps().resetThread) payload.resetThread = true;
  if (action === "kill" && extra.discard && caps().discardWorktree) payload.discard = true;

  void runBusy(async () => {
    const res = await callAppTool("app_worker_action", payload);
    if (action === "kill") {
      const retained = Array.isArray(res?.retainedWorktrees) ? res.retainedWorktrees : [];
      if (retained.length) {
        const first = retained[0];
        const info = first.branch || pathBasename(first.worktreeRoot) || "worktree";
        showToast(`Killed @${name} — worktree retained (${first.reason || "unintegrated"}: ${info})`);
      } else {
        showToast(extra.discard ? `Killed & discarded @${name}` : `Killed @${name}`);
      }
    } else if (action === "interrupt") {
      showToast(`Interrupted @${name}`);
    } else if (action === "reset_thread") {
      const mdlNote = extra.model ? ` -> ${extra.model}` : "";
      showToast(`Reset thread for @${name}${mdlNote}`);
    } else if (extra.effort !== undefined && extra.model === undefined) {
      showToast(`Switched @${name} effort: ${extra.effort || "default"}`);
    } else {
      showToast(`Switched @${name} model: ${extra.model || "default"}`);
    }
  }, `Failed to ${action} @${name}`);
}

function handleModelSelection(swarmId, workerName, rawModelVal, explicitProvider = undefined) {
  const activeSwarm = actionSwarmId();
  if (!activeSwarm || !swarmId || swarmId !== activeSwarm) {
    showToast("Swarm changed — model swap cancelled");
    return;
  }
  const member = state.swarm?.memberByName.get(workerName);
  if (!member) return;
  if (!isLiveWorker(member) || member.pure || member.retrying || member.state === "working") {
    showToast(`Cannot switch model for @${workerName} right now (${member.retrying ? "retrying" : member.pure ? "pure mode" : member.state})`);
    return;
  }
  const trimmed = String(rawModelVal ?? "").trim();
  const h = member.harness || "codex";
  const inferredProvider = explicitProvider !== undefined
    ? normalizeProviderId(explicitProvider, h)
    : detectProviderFromSlug(trimmed, h);
  const info = h === "codex" ? providerNotice(inferredProvider) : null;
  if (info?.blocked) return showToast(info.note);
  const model = h === "codex" && API_CATALOGS.has(inferredProvider)
    ? formatQualifiedModel(trimmed, inferredProvider, h) || null
    : trimmed || null;
  const curProvider = memberProvider(member);
  const providerChanged = Boolean(caps().providers) && inferredProvider !== curProvider;

  if (providerChanged && caps().resetThread && (isPolicyBlocked(member) || (h !== "codex" && member.turns > 0))) {
    runWorkerAction("reset_thread", workerName, { model, modelProvider: inferredProvider, _skipConfirm: true }, swarmId);
    return;
  }
  const extra = { model };
  if (providerChanged && h === "codex") extra.resetThread = true;
  if (caps().providers && (inferredProvider !== null || curProvider !== null)) {
    extra.modelProvider = inferredProvider;
  }
  runWorkerAction("model", workerName, extra, swarmId);
}

function openAgent(name, tab = "stream") {
  if (!state.swarm?.memberByName.has(name) || name === "coordinator") return;
  // Explicit links in board history can still open a killed worker.
  if (!isLiveWorker(state.swarm.memberByName.get(name))) state.showKilled = true;
  const changed = state.inspector.worker !== name;
  if (changed) state.accessDraft = null;
  state.topView = "swarm";
  state.activeTab = "agents";
  state.openMenu = null;
  state.modelSearch = "";
  state.inspector = changed ? { ...blankInspector(), worker: name, tab } : { ...state.inspector, tab };
  render();
  void loadWorkerDetail(changed || tab === "git" || !state.inspector.detail);
}

// --- Custom Rules View (with draftRev race protection) ---

const RULES_MAX_BYTES = 24000;
const RULES_TITLE = "# Codex Swarm Personal Rules (Local Overrides)";
const RULES_COORD_HEADING_RE = /^##\s+(?:Coordinator\s+Rules|Coordinator\s*规则|个人自定义规则)\s*$/i;
const RULES_WORKER_HEADING_RE = /^##\s+(?:Worker\s+Rules|Worker\s*规则)\s*$/i;
const RULES_SECTION_BOUNDARY_RE = /^#{1,2}\s+/;
const RULES_FENCE_RE = /^(`{3,}|~{3,})/;
const utf8Encoder = new TextEncoder();

function invalidateMainSlot() {
  const slot = $("main-slot");
  if (slot) lastHtml.delete(slot);
}

function cancelRulesLoad() {
  seqs.rules++;
  if (state.rules.loading) state.rules.loading = false;
}

function nextRulesFence(line, fence) {
  const match = String(line).match(RULES_FENCE_RE);
  if (!fence) return match ? { ch: match[1][0], len: match[1].length } : null;
  if (match && match[1][0] === fence.ch && match[1].length >= fence.len && /^[ \t]*$/.test(line.slice(match[1].length))) return null;
  return fence;
}

function rulesFullText(draft) {
  const trimmed = String(draft ?? "").replace(/\r\n/g, "\n").trim();
  return trimmed ? `---\ntrigger: always_on\n---\n\n${trimmed}\n` : "";
}

function rulesByteLength(draft) {
  const full = rulesFullText(draft);
  return full ? utf8Encoder.encode(full).length : 0;
}

function focusRulesEditor() {
  const ta = $("rules-editor");
  if (!ta) return;
  ta.focus();
  ta.selectionStart = ta.selectionEnd = ta.value.length;
}

function syncRulesControls() {
  invalidateMainSlot();
  const r = state.rules;
  const max = r.data?.maxBytes || RULES_MAX_BYTES;
  const bytes = rulesByteLength(r.draft);
  const bytesEl = $("rules-bytes");
  if (bytesEl) {
    bytesEl.textContent = `${bytes.toLocaleString("en-US")} / ${max.toLocaleString("en-US")} B`;
    bytesEl.classList.toggle("warn", bytes > max * 0.8 && bytes <= max);
    bytesEl.classList.toggle("err", bytes > max);
  }
  const saveBtn = $("btn-rules-save");
  if (saveBtn) {
    saveBtn.disabled = !r.dirty || r.saving || r.loading || bytes > max || !state.connected || !state.canCallServer;
    saveBtn.textContent = r.saving ? "Saving…" : "Save Rules";
  }
  const reloadBtn = $("btn-rules-reload");
  if (reloadBtn) reloadBtn.disabled = r.loading || r.saving || !state.connected || !state.canCallServer;
  const clearBtn = $("btn-rules-clear");
  if (clearBtn) {
    const confirming = Boolean(r.confirmReset && Date.now() <= r.confirmReset.until);
    clearBtn.disabled = r.saving || r.loading || !state.connected || !state.canCallServer || (!r.data?.exists && !r.draft.trim());
    clearBtn.textContent = confirming ? "Confirm Clear?" : "Clear Rules";
    clearBtn.classList.toggle("btn-danger", confirming);
  }
  const dirtyBadge = $("rules-dirty-badge");
  if (dirtyBadge) dirtyBadge.classList.toggle("hidden", !r.dirty);
  const savingBadge = $("rules-saving-badge");
  if (savingBadge) savingBadge.classList.toggle("hidden", !r.saving);
  const statusBadge = $("rules-status-badge");
  if (statusBadge) {
    const active = Boolean(r.data?.exists && r.data?.body);
    statusBadge.textContent = active ? "Active" : "Not configured";
    statusBadge.className = `badge ${active ? "b-ok" : "b-muted"}`;
  }
  const errSlot = $("rules-error-slot");
  if (errSlot) {
    errSlot.innerHTML = r.error
      ? `<div class="banner danger"><div class="banner-title">Custom rules error</div><div>${esc(r.error)}</div></div>`
      : "";
  }
}

async function loadRules({ silent = false } = {}) {
  if (silent && state.rules.dirty) return;
  if (!state.connected || !state.canCallServer) {
    state.rules.error = "Current view does not support direct MCP tool calls";
    invalidateMainSlot();
    return render();
  }
  const seq = ++seqs.rules;
  const startRev = state.rules.draftRev;
  state.rules.loading = true;
  state.rules.error = null;
  state.rules.confirmReset = null;
  if (!silent) {
    invalidateMainSlot();
    render();
  }
  try {
    const data = await callAppTool("app_get_rules", {});
    if (seq !== seqs.rules) return;
    state.rules.data = data;
    state.rules.loaded = true;
    if (state.rules.draftRev === startRev) {
      state.rules.draft = data?.body || "";
      state.rules.dirty = false;
    }
  } catch (err) {
    if (seq === seqs.rules) state.rules.error = err.message;
  } finally {
    if (seq === seqs.rules) {
      state.rules.loading = false;
      if (state.rules.draftRev === startRev) {
        invalidateMainSlot();
        render();
      } else {
        syncRulesControls();
      }
    }
  }
}

async function saveRules() {
  const r = state.rules;
  if (!state.connected || !state.canCallServer || r.saving || r.loading) return;
  const max = r.data?.maxBytes || RULES_MAX_BYTES;
  const bytes = rulesByteLength(r.draft);
  if (bytes > max) {
    showToast(`Rules exceed limit (${bytes}/${max} B); please shorten the content`);
    return;
  }
  if (!r.dirty) return;
  const saveRev = r.draftRev;
  const contentToSave = r.draft;
  r.saving = true;
  r.error = null;
  r.confirmReset = null;
  syncRulesControls();
  try {
    const res = await callAppTool("app_save_rules", { content: contentToSave });
    r.data = res;
    r.loaded = true;
    if (r.draftRev === saveRev) {
      r.draft = res?.body ?? "";
      r.dirty = false;
      showToast(res?.deleted ? "Custom rules cleared" : "Custom rules saved and active");
    } else {
      r.dirty = true;
      showToast("Saved earlier draft; newer edits preserved");
    }
  } catch (err) {
    r.error = err.message;
    showToast(`Failed to save rules: ${err.message}`);
  } finally {
    r.saving = false;
    if (state.topView === "rules") {
      if (r.draftRev === saveRev) {
        invalidateMainSlot();
        render();
      } else {
        syncRulesControls();
      }
    }
  }
}

function clearRules() {
  const r = state.rules;
  if (!state.connected || !state.canCallServer || r.saving || r.loading) return;
  if (!r.confirmReset || Date.now() > r.confirmReset.until) {
    r.confirmReset = { until: Date.now() + 4500 };
    syncRulesControls();
    showToast("Click again to confirm clearing custom rules");
    setTimeout(() => {
      if (r.confirmReset && Date.now() >= r.confirmReset.until) {
        r.confirmReset = null;
        if (state.topView === "rules") syncRulesControls();
      }
    }, 4600);
    return;
  }
  const clearRev = r.draftRev;
  r.confirmReset = null;
  r.saving = true;
  r.error = null;
  syncRulesControls();
  void (async () => {
    try {
      const res = await callAppTool("app_save_rules", { action: "reset" });
      r.data = res;
      r.loaded = true;
      if (r.draftRev === clearRev) {
        r.draft = res?.body ?? "";
        r.dirty = false;
        showToast("Custom rules cleared");
      } else {
        r.dirty = true;
        showToast("Cleared saved rules; newer unsaved edits preserved");
      }
    } catch (err) {
      r.error = err.message;
      showToast(`Failed to clear rules: ${err.message}`);
    } finally {
      r.saving = false;
      if (state.topView === "rules") {
        if (r.draftRev === clearRev) {
          invalidateMainSlot();
          render();
        } else {
          syncRulesControls();
        }
      }
    }
  })();
}

function normalizeRuleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function hasRuleBullet(lines, bullet) {
  const needle = normalizeRuleLine(bullet.replace(/^[-*]\s+/, ""));
  let fence = null;
  for (const line of lines) {
    const fenceLine = RULES_FENCE_RE.test(line);
    const wasInFence = fence !== null;
    fence = nextRulesFence(line, fence);
    const inCode = wasInFence || fenceLine || fence !== null;
    if (inCode) continue;
    const match = line.match(/^[-*]\s+(.*\S)\s*$/);
    if (Boolean(match) && normalizeRuleLine(match[1]) === needle) return true;
  }
  return false;
}

function insertBulletInSection(text, { heading, headingRe, bullet }) {
  let lines = String(text ?? "").replace(/\r\n/g, "\n").trim();
  lines = lines ? lines.split("\n") : [];
  if (!lines.length) lines = [RULES_TITLE, "", heading];
  let headingIdx = -1;
  {
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceLine = RULES_FENCE_RE.test(line);
      const wasInFence = fence !== null;
      fence = nextRulesFence(line, fence);
      const inCode = wasInFence || fenceLine || fence !== null;
      if (!inCode && headingRe.test(line)) { headingIdx = i; break; }
    }
  }
  if (headingIdx === -1) {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", heading);
    headingIdx = lines.length - 1;
  }
  if (hasRuleBullet(lines, bullet)) return { text: lines.join("\n").trim(), changed: false };
  let nextHeading = lines.length;
  {
    let fence = null;
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const fenceLine = RULES_FENCE_RE.test(line);
      const wasInFence = fence !== null;
      fence = nextRulesFence(line, fence);
      const inCode = wasInFence || fenceLine || fence !== null;
      if (!inCode && RULES_SECTION_BOUNDARY_RE.test(line)) { nextHeading = i; break; }
    }
  }
  let insertAt = nextHeading;
  while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === "") insertAt--;
  lines.splice(insertAt, 0, bullet);
  const afterIdx = insertAt + 1;
  if (afterIdx < lines.length && lines[afterIdx].trim() !== "") lines.splice(afterIdx, 0, "");
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), changed: true };
}

function insertRulesTemplate(kind) {
  const r = state.rules;
  if (!state.connected || !state.canCallServer || r.saving) return;
  cancelRulesLoad();
  let next = r.draft;
  let changed = false;
  let toastMsg = "";
  if (kind === "omp-review") {
    const res = insertBulletInSection(next, {
      heading: "## Coordinator Rules", headingRe: RULES_COORD_HEADING_RE,
      bullet: "- OMP work must be reviewed by Self (Neon) upon completion",
    });
    next = res.text; changed = res.changed;
    toastMsg = res.changed ? "Inserted rule: OMP review by Self (Neon)" : "Rule already exists";
  } else if (kind === "worker-section") {
    const res = insertBulletInSection(next, {
      heading: "## Worker Rules", headingRe: RULES_WORKER_HEADING_RE,
      bullet: "- Follow repository AGENTS.md and project conventions; report modified files and verification results when done.",
    });
    next = res.text; changed = res.changed;
    toastMsg = res.changed ? "Inserted Worker Rules section" : "Worker Rules section already exists";
  } else if (kind === "no-git-push") {
    const res = insertBulletInSection(next, {
      heading: "## Coordinator Rules", headingRe: RULES_COORD_HEADING_RE,
      bullet: "- Never auto git push (do not push without explicit user permission)",
    });
    next = res.text; changed = res.changed;
    toastMsg = res.changed ? "Inserted rule: Never auto git push" : "Rule already exists";
  }
  if (changed) {
    r.draftRev++;
    r.draft = next;
    r.dirty = true;
    r.confirmReset = null;
    invalidateMainSlot();
    render();
    focusRulesEditor();
    syncRulesControls();
  }
  if (toastMsg) showToast(toastMsg);
}

// --- Telemetry View ---

async function loadTelemetry({ silent = false } = {}) {
  const t = state.telemetry;
  if (!caps().telemetry) {
    t.error = null;
    t.loaded = false;
    return render();
  }
  if (!state.connected || !state.canCallServer) return;
  const seq = ++seqs.telemetry;
  t.loading = true;
  t.error = null;
  if (!silent) render();
  try {
    const data = await callAppTool("app_get_telemetry", { action: "summary", days: t.days });
    if (seq !== seqs.telemetry) return;
    t.data = data;
    t.loaded = true;
  } catch (err) {
    if (seq === seqs.telemetry) t.error = err.message;
  } finally {
    if (seq === seqs.telemetry) {
      t.loading = false;
      render();
    }
  }
}

async function runCompactLogs() {
  const t = state.telemetry;
  if (!caps().telemetry || t.compacting || !state.connected || !state.canCallServer) return;
  t.compacting = true;
  t.error = null;
  render();
  try {
    const res = await callAppTool("app_get_telemetry", { action: "compact" });
    t.compactResult = res;
    const saved = fmtBytes(res?.savedBytes || 0);
    const totalComp = (res?.compressed || 0) + (res?.opsCompressed || 0);
    showToast(totalComp > 0 ? `Compacted ${totalComp} log file(s), saved ${saved}` : "Logs already compact (0 files compressed)");
    await loadTelemetry({ silent: true });
  } catch (err) {
    t.error = err.message;
    showToast(`Failed to compact logs: ${err.message}`);
  } finally {
    t.compacting = false;
    render();
  }
}

function renderBarBreakdown(title, map, cls = "") {
  const entries = Object.entries(map || {}).filter(([, v]) => Number(v) > 0).sort((a, b) => Number(b[1]) - Number(a[1]));
  if (!entries.length) {
    return `<div class="card"><div class="section-label">${esc(title)}</div><div class="muted mt">No data recorded in this window.</div></div>`;
  }
  const total = entries.reduce((sum, [, v]) => sum + Number(v), 0);
  const max = Math.max(1, ...entries.map(([, v]) => Number(v)));
  const rows = entries.slice(0, 10).map(([k, v]) => {
    const n = Number(v);
    const pct = Math.round((n / max) * 100);
    const share = total > 0 ? `${Math.round((n / total) * 100)}%` : "";
    const fillCls = cls || (k === "succeeded" ? "ok" : /err|fail|policy|quota|timeout/i.test(k) ? "err" : /cancel|retry|warn/i.test(k) ? "warn" : "");
    return `<div class="bar-row"><div class="row between"><span class="mono trunc">${esc(k)}</span><span class="muted mono">${esc(n)} (${esc(share)})</span></div><div class="bar-track"><div class="bar-fill ${fillCls}" style="width:${pct}%"></div></div></div>`;
  }).join("");
  return `<div class="card"><div class="section-label">${esc(title)}</div><div class="bar-list">${rows}</div></div>`;
}

function renderTopTokenConsumers(consumers) {
  if (!Array.isArray(consumers) || !consumers.length) return "";
  const knownSwarms = new Set((state.data?.swarms || []).map((sw) => sw.swarmId));
  const normalized = consumers.slice(0, 5).map((item) => {
    const workerName = String(item?.workerName || item?.worker || item?.name || "unknown");
    const swarmId = String(item?.swarmId || "");
    const turns = Number(item?.turns || 0);
    const input = Number(item?.inputTokens || 0);
    const cached = Number(item?.cachedInputTokens ?? item?.cachedTokens ?? 0);
    const cacheWrite = Number(item?.cacheCreationTokens || 0);
    const uncached = Number(item?.uncachedInputTokens ?? Math.max(0, input - cached));
    const output = Number(item?.outputTokens || 0);
    const reasoning = Number(item?.reasoningTokens || 0);
    const rawBurn = item?.billableTokens ?? item?.uncachedPlusOutput ?? item?.score;
    const burn = Number.isFinite(Number(rawBurn)) ? Number(rawBurn) : (uncached + output);
    const harness = item?.harness ? harnessBadge(item.harness) : "";
    return { workerName, swarmId, turns, input, cached, cacheWrite, uncached, output, reasoning, burn, harness };
  });
  const maxBurn = Math.max(1, ...normalized.map((c) => c.burn));
  const rows = normalized.map((c) => {
    const pct = Math.max(2, Math.round((c.burn / maxBurn) * 100));
    const nameHtml = c.swarmId && knownSwarms.has(c.swarmId)
      ? `<button class="btn-link" type="button" data-jump-swarm="${esc(c.swarmId)}" data-jump-worker="${esc(c.workerName)}">@${esc(c.workerName)}</button>`
      : `<strong>@${esc(c.workerName)}</strong>`;
    const parts = [
      `uncached ${fmtNum(c.uncached)}`,
      `out ${fmtNum(c.output)}`,
      `in ${fmtNum(c.input)}`,
      c.cached > 0 ? `cached ${fmtNum(c.cached)}` : "",
      c.cacheWrite > 0 ? `write ${fmtNum(c.cacheWrite)}` : "",
      c.reasoning > 0 ? `reasoning ${fmtNum(c.reasoning)}` : "",
      c.turns > 0 ? `${c.turns} turn${c.turns === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    return `<div class="consumer-row">
      <div class="row between nowrap">
        <div class="row nowrap grow">${nameHtml}${c.harness}${c.swarmId ? `<span class="muted mono trunc">${esc(c.swarmId)}</span>` : ""}</div>
        <span class="mono"><strong>${esc(fmtNum(c.burn))}</strong> <span class="muted">uncached+out</span></span>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <div class="consumer-metrics mono">${parts.map((p) => `<span>${esc(p)}</span>`).join("")}</div>
    </div>`;
  }).join("");
  return `<div class="card"><div class="row between"><span class="section-label">Top Token Consumers (Uncached + Output)</span><span class="muted">Top ${normalized.length}</span></div><div class="consumer-list">${rows}</div></div>`;
}

function renderFailedOrPausedBanner(fp) {
  if (!fp || typeof fp !== "object") return "";
  const turns = Number(fp.turns || 0);
  if (turns <= 0) return "";
  const input = Number(fp.inputTokens || 0);
  const cached = Number(fp.cachedInputTokens ?? fp.cachedTokens ?? 0);
  const cacheWrite = Number(fp.cacheCreationTokens || 0);
  const uncached = Number(fp.uncachedInputTokens ?? Math.max(0, input - cached));
  const output = Number(fp.outputTokens || 0);
  const reasoning = Number(fp.reasoningTokens || 0);
  const metrics = [
    `in ${fmtNum(input)}`,
    `cached ${fmtNum(cached)}`,
    cacheWrite > 0 ? `cache write ${fmtNum(cacheWrite)}` : "",
    `uncached ${fmtNum(uncached)}`,
    `out ${fmtNum(output)}`,
    reasoning > 0 ? `reasoning ${fmtNum(reasoning)}` : "",
  ].filter(Boolean);
  return `<div class="card">
    <div class="row between">
      <span class="section-label">Failed / Paused Turn Usage</span>
      ${badge(`${fmtNum(turns)} turn${turns === 1 ? "" : "s"}`, "b-warn")}
    </div>
    <div class="consumer-metrics mono mt">${metrics.map((m) => `<span>${esc(m)}</span>`).join("")}</div>
  </div>`;
}

function renderTelemetryView() {
  if (!caps().telemetry) {
    return `<div class="scroll-pane">${emptyBox("Telemetry Unavailable", "The connected MCP server (v0.7.1) does not expose app_get_telemetry. Upgrade to v0.8 to view telemetry here.")}</div>`;
  }
  const t = state.telemetry;
  const dis = t.loading || t.compacting || !state.connected || !state.canCallServer ? " disabled" : "";
  const windows = [[1, "24h"], [7, "7d"], [30, "30d"], [0, "All"]].map(([days, lbl]) =>
    `<button class="pill ${t.days === days ? "active" : ""}" type="button" data-tel-days="${days}"${dis}>${esc(lbl)}</button>`
  ).join("");
  const head = `<div class="row between">
    <div class="row"><span class="section-label">Telemetry</span><div class="row">${windows}</div></div>
    <div class="row">
      <button id="btn-tel-compact" class="btn btn-xs" type="button"${dis}>${t.compacting ? "Compacting…" : "Compact Logs"}</button>
      <button id="btn-tel-refresh" class="btn btn-xs btn-icon" type="button" title="Refresh telemetry"${dis}>${ICONS.refresh}</button>
    </div>
  </div>`;

  if (t.loading && !t.loaded) {
    return `<div class="scroll-pane"><div class="stack">${head}${emptyBox("", "Loading telemetry…")}</div></div>`;
  }
  const s = t.data;
  const errHtml = t.error ? `<div class="banner danger"><div class="banner-title">Telemetry error</div><div>${esc(t.error)}</div></div>` : "";
  if (!s) {
    return `<div class="scroll-pane"><div class="stack">${head}${errHtml}${emptyBox("No Telemetry Data", "Run workers or click Refresh to load telemetry.")}</div></div>`;
  }

  const c = s.counts || {};
  const tok = s.tokens || {};
  const totals = s.totals || {};
  const lat = s.latencyMs || {};
  const disk = s.disk || {};
  const outcomes = s.outcomes || {};
  const succeeded = Number(outcomes.succeeded || 0);
  const turns = Number(c.turns || 0);
  const successRate = turns > 0 ? `${((succeeded / turns) * 100).toFixed(1)}%` : "—";
  const rawCacheRate = tok.cacheHitRate ?? totals.cacheHitRate ?? null;
  const cacheRate = rawCacheRate != null && Number.isFinite(Number(rawCacheRate)) ? `${(Number(rawCacheRate) * 100).toFixed(1)}%` : "—";
  const cachedTokens = Number(tok.cachedTokens ?? tok.cachedInputTokens ?? totals.cachedInputTokens ?? 0);
  const uncachedTokens = Number(tok.uncachedInputTokens ?? totals.uncachedInputTokens ?? Math.max(0, Number(tok.inputTokens || 0) - cachedTokens));
  const cacheCreationTokens = Number(tok.cacheCreationTokens ?? totals.cacheCreationTokens ?? 0);
  const avgPromptBytes = totals.avgPromptBytes ?? s.prompts?.avgBytes ?? s.avgPromptBytes ?? null;
  const maxPromptBytes = totals.maxPromptBytes ?? s.prompts?.maxBytes ?? s.maxPromptBytes ?? null;
  const fp = s.failedOrPausedUsage && typeof s.failedOrPausedUsage === "object" ? s.failedOrPausedUsage : null;
  const policyCount = Number(s.policyBlocked ?? s.errorKinds?.policy_blocked ?? 0);

  const cacheSub = [
    `cached ${fmtNum(cachedTokens)}`,
    `uncached ${fmtNum(uncachedTokens)}`,
    cacheCreationTokens > 0 ? `write ${fmtNum(cacheCreationTokens)}` : "",
  ].filter(Boolean).join(" · ");

  const promptCard = (avgPromptBytes != null || maxPromptBytes != null)
    ? `<div class="kpi-card"><span class="kpi-label">Prompt Size</span><span class="kpi-val">${esc(avgPromptBytes != null ? fmtBytes(avgPromptBytes) : fmtBytes(maxPromptBytes))}</span><span class="kpi-sub">${esc(avgPromptBytes != null ? `avg · max ${maxPromptBytes != null ? fmtBytes(maxPromptBytes) : "—"}` : "max prompt")}</span></div>`
    : "";

  const fpTurns = fp ? Number(fp.turns || 0) : 0;
  const fpUncached = fp ? Number(fp.uncachedInputTokens || 0) : 0;
  const fpOut = fp ? Number(fp.outputTokens || 0) : 0;
  const fpWrite = fp ? Number(fp.cacheCreationTokens || 0) : 0;
  const failedPausedCard = fp
    ? `<div class="kpi-card" title="Failed or paused turn token burn: in ${esc(fmtNum(fp.inputTokens || 0))}, cached ${esc(fmtNum(fp.cachedInputTokens ?? fp.cachedTokens ?? 0))}, uncached ${esc(fmtNum(fpUncached))}, out ${esc(fmtNum(fpOut))}${fpWrite > 0 ? `, cache write ${esc(fmtNum(fpWrite))}` : ""}"><span class="kpi-label">Failed / Paused</span><span class="kpi-val ${fpTurns > 0 ? "warn" : "ok"}">${esc(fmtNum(fpTurns))} turn${fpTurns === 1 ? "" : "s"}</span><span class="kpi-sub">${fpTurns > 0 ? esc(`uncached ${fmtNum(fpUncached)} · out ${fmtNum(fpOut)}${fpWrite > 0 ? ` · write ${fmtNum(fpWrite)}` : ""}`) : "0 failed/paused burn"}</span></div>`
    : "";

  const kpis = `<div class="kpi-grid">
    <div class="kpi-card"><span class="kpi-label">Turns</span><span class="kpi-val">${esc(fmtNum(turns))}</span><span class="kpi-sub">${esc(c.swarms || 0)} swarms · ${esc(c.workers || 0)} workers</span></div>
    <div class="kpi-card"><span class="kpi-label">Success Rate</span><span class="kpi-val">${esc(successRate)}</span><span class="kpi-sub">${esc(succeeded)} ok · ${esc(c.opErrors || 0)} op errs${policyCount ? ` · ${policyCount} policy` : ""}</span></div>
    <div class="kpi-card"><span class="kpi-label">Cache Hit Rate</span><span class="kpi-val">${esc(cacheRate)}</span><span class="kpi-sub">${esc(cacheSub)}</span></div>
    <div class="kpi-card"><span class="kpi-label">Tokens (In / Out)</span><span class="kpi-val">${esc(fmtNum(tok.inputTokens || 0))} / ${esc(fmtNum(tok.outputTokens || 0))}</span><span class="kpi-sub">${tok.reasoningTokens ? `reasoning ${esc(fmtNum(tok.reasoningTokens))}` : `${esc(c.ops || 0)} MCP ops`}</span></div>
    ${promptCard}
    ${failedPausedCard}
    <div class="kpi-card"><span class="kpi-label">Latency (p50 / p90)</span><span class="kpi-val">${esc(fmtSec(lat.durationP50))} / ${esc(fmtSec(lat.durationP90))}</span><span class="kpi-sub">cold ${esc(fmtSec(lat.coldStartP50))} · queue ${esc(fmtSec(lat.queueDelayP50))}</span></div>
    <div class="kpi-card"><span class="kpi-label">Disk Footprint</span><span class="kpi-val">${esc(fmtBytes(disk.totalBytes))}</span><span class="kpi-sub">raw ${esc(fmtBytes(disk.rawEventsBytes))} (${esc(disk.rawEventsFiles || 0)}) · gz ${esc(fmtBytes(disk.gzEventsBytes))} (${esc(disk.gzEventsFiles || 0)})</span></div>
  </div>`;

  const compactBanner = t.compactResult
    ? `<div class="card"><div class="row between"><strong>Last Compaction</strong>${badge(`Saved ${fmtBytes(t.compactResult.savedBytes)}`, "b-ok")}</div><div class="muted mt">Scanned ${esc(t.compactResult.scanned || 0)} transcript/event files (${esc(t.compactResult.compressed || 0)} compacted, ${esc(t.compactResult.skippedActive || 0)} active skipped)${t.compactResult.opsScanned != null ? ` · ${esc(t.compactResult.opsCompressed || 0)}/${esc(t.compactResult.opsScanned)} ops logs compacted` : ""}.</div></div>`
    : "";

  const anomaliesBanner = Array.isArray(s.anomalies) && s.anomalies.length
    ? `<div class="banner"><div class="banner-title">Anomalies (${s.anomalies.length})</div><div class="stack-sm">${s.anomalies.map((a) => `<div>• ${esc(a)}</div>`).join("")}</div></div>`
    : "";

  const topConsumersCard = renderTopTokenConsumers(s.topTokenConsumers);
  const failedPausedBanner = renderFailedOrPausedBanner(fp);

  const providerMap = s.providers || (s.providerTokens
    ? Object.fromEntries(Object.entries(s.providerTokens).map(([k, v]) => [k, v?.turns || 0]))
    : null);

  const cols = `<div class="tel-cols">
    ${renderBarBreakdown("Outcomes", outcomes)}
    ${renderBarBreakdown("Error Breakdown", s.errorKinds, "err")}
    ${renderBarBreakdown("Harnesses", s.adoption?.harnesses)}
    ${providerMap ? renderBarBreakdown("Providers", providerMap) : renderBarBreakdown("Efforts", s.adoption?.efforts)}
  </div>`;

  const opErrs = s.ops?.errorMessages && Object.keys(s.ops.errorMessages).length
    ? renderBarBreakdown("Top MCP Error Messages", s.ops.errorMessages, "err")
    : "";

  return `<div class="scroll-pane"><div class="stack">${head}${errHtml}${compactBanner}${anomaliesBanner}${kpis}${topConsumersCard}${failedPausedBanner}${cols}${opErrs}</div></div>`;
}

// --- Readiness Strip (Harnesses & Providers) ---

function renderReadinessStrip(data) {
  const rawH = data?.harnesses;
  const harnesses = Array.isArray(rawH)
    ? rawH
    : rawH && typeof rawH === "object"
      ? Object.values(rawH)
      : [];
  const providers = Array.isArray(data?.providers) ? data.providers : state.providers;
  if (!harnesses.length && !providers.length) return "";

  const hPills = harnesses.map((h) => {
    const id = h?.id || "";
    const ok = Boolean(h?.available);
    const tip = ok ? `${harnessLabel(id)} ready${h.bin ? ` (${h.bin})` : ""}` : `${harnessLabel(id)} unavailable${h.reason ? `: ${h.reason}` : ""}`;
    return `<span class="readiness-pill ${ok ? "ok" : "missing"}" title="${esc(tip)}">${esc(harnessLabel(id))} ${ok ? "✓" : "✗"}</span>`;
  }).join("");

  const pPills = providers.map((p) => {
    const id = normalizeProviderId(p?.id) || p?.id || "";
    const label = PROVIDER_META[id]?.label || p?.name || id;
    const info = providerNotice(id, p);
    const source = /^env:(GEMINI|GOOGLE|XAI|GROK)_API_KEY$/.test(p?.tokenSource) ? ` (${p.tokenSource})` : "";
    if (info) {
      return `<span class="readiness-pill ${info.blocked ? "missing" : "opt"}" title="${esc(info.note + (info.blocked ? "" : source))}">${esc(label)} ${esc(info.mark)}</span>`;
    }
    if (id === "xai") {
      const tip = p.baseUrlOverridden ? "Custom xAI endpoint" : "xAI Responses API";
      return `<span class="readiness-pill ok" title="${esc(tip + source)}">${esc(label)} ✓</span>`;
    }
    const isRemote = p?.kind === "remote";
    const ok = isRemote ? (p.status ? p.status === "ready" : Boolean(p.tokenPresent || p.configured)) : Boolean(p?.baseUrlOverridden);
    const cls = isRemote ? (ok ? "ok" : "missing") : (ok ? "ok" : "opt");
    const mark = isRemote ? (ok ? "✓" : "✗") : (ok ? "✓" : "opt");
    const envKey = p?.envKey || "token";
    const tip = `${p?.name || label} · ${p?.baseUrl || ""}${isRemote ? (ok ? ` (${p.tokenSource || "token ready"})` : ` (set ${envKey})`) : (ok ? " (configured)" : " (local opt-in)")}`;
    return `<span class="readiness-pill ${cls}" title="${esc(tip)}">${esc(label)} ${mark}</span>`;
  }).join("");

  return `<div class="readiness-strip" aria-label="Harness and provider readiness">
    ${hPills ? `<div class="readiness-group"><span class="section-label">Harnesses</span>${hPills}</div>` : ""}
    ${hPills && pPills ? `<span class="readiness-sep" aria-hidden="true"></span>` : ""}
    ${pPills ? `<div class="readiness-group"><span class="section-label">Providers</span>${pPills}</div>` : ""}
  </div>`;
}

// --- Views ---

function renderRulesView() {
  const r = state.rules;
  if (r.loading && !r.loaded) {
    return `<div class="scroll-pane rules-pane">${emptyBox("", "Loading custom rules…")}</div>`;
  }
  const data = r.data;
  const max = data?.maxBytes || RULES_MAX_BYTES;
  const bytes = rulesByteLength(r.draft);
  const active = Boolean(data?.exists && data?.body);
  const itemsCount = Array.isArray(data?.items) ? data.items.length : 0;
  const confirming = Boolean(r.confirmReset && Date.now() <= r.confirmReset.until);
  const saveDisabled = !r.dirty || r.saving || r.loading || bytes > max || !state.connected || !state.canCallServer;
  const reloadDisabled = r.loading || r.saving || !state.connected || !state.canCallServer;
  const clearDisabled = r.saving || r.loading || !state.connected || !state.canCallServer || (!data?.exists && !r.draft.trim());
  const bytesCls = bytes > max ? "err" : bytes > max * 0.8 ? "warn" : "";
  const updated = data?.updatedAt ? `Updated ${fmtTime(data.updatedAt)}` : "Not created yet; auto-generated on save";
  const errorHtml = r.error
    ? `<div class="banner danger"><div class="banner-title">Custom rules error</div><div>${esc(r.error)}</div></div>`
    : "";
  return `<div class="scroll-pane rules-pane"><div class="stack">
    <div class="card rules-head">
      <div class="row between">
        <div class="row">
          <strong>Custom Rules</strong>
          <span id="rules-status-badge" class="badge ${active ? "b-ok" : "b-muted"}">${active ? "Active" : "Not configured"}</span>
          <span id="rules-dirty-badge" class="badge b-warn${r.dirty ? "" : " hidden"}">Unsaved</span>
          ${itemsCount ? badge(`${itemsCount} rules`, "b-info") : ""}
          ${data?.workerRulesTruncated ? badge("Worker rules truncated", "b-warn") : ""}
          ${r.loading ? badge("Loading…", "b-info") : ""}
          <span id="rules-saving-badge" class="badge b-info${r.saving ? "" : " hidden"}">Saving…</span>
        </div>
        <span id="rules-bytes" class="rules-bytes ${bytesCls}">${esc(`${bytes.toLocaleString("en-US")} / ${max.toLocaleString("en-US")} B`)}</span>
      </div>
      <div class="row">
        <span class="rules-path" title="${esc(data?.path || "rules/AGENTS.local.md")}">rules/AGENTS.local.md</span>
        <span class="muted">${esc(updated)}</span>
      </div>
      <div class="rules-note">Saved to a local gitignored file preserved across plugin updates; auto-injected into <code>&lt;user_rules&gt;</code> on new chats. Any <code>## Worker Rules</code> section is also injected into non-pure workers.</div>
    </div>
    <div id="rules-error-slot">${errorHtml}</div>
    <div class="rules-editor-wrap">
      <div class="row between">
        <span class="section-label">Rule Content (Markdown Body)</span>
        <div class="rules-templates">
          <button class="btn btn-xs" type="button" data-rules-template="omp-review">+ Require Self (Neon) review after OMP</button>
          <button class="btn btn-xs" type="button" data-rules-template="worker-section">+ Worker Rules section</button>
          <button class="btn btn-xs" type="button" data-rules-template="no-git-push">+ Never auto git push</button>
        </div>
      </div>
      <textarea id="rules-editor" class="rules-editor" aria-label="Custom rules Markdown editor" spellcheck="false" placeholder="Edit Markdown rule body here, e.g.:&#10;## Coordinator Rules&#10;- ...">${esc(r.draft)}</textarea>
      <div class="rules-note">Edit the body only: <code>--- trigger: always_on ---</code> frontmatter is added automatically on save so Antigravity always loads it.</div>
    </div>
    <div class="rules-actions">
      <button id="btn-rules-save" class="btn btn-primary" type="button"${saveDisabled ? " disabled" : ""}>${r.saving ? "Saving…" : "Save Rules"}</button>
      <button id="btn-rules-reload" class="btn" type="button"${reloadDisabled ? " disabled" : ""}>Reload</button>
      <button id="btn-rules-clear" class="btn${confirming ? " btn-danger" : ""}" type="button"${clearDisabled ? " disabled" : ""}>${confirming ? "Confirm Clear?" : "Clear Rules"}</button>
      <span class="muted">Shortcut: Cmd/Ctrl+S to save</span>
    </div>
  </div></div>`;
}

function swarmSummary(s) {
  const title = s.title || s.swarmId;
  const working = s.workingCount ?? 0, live = s.liveCount ?? s.memberCount ?? 0;
  const group = working > 0 ? "Running" : live > 0 && !s.doneAt ? "Idle" : "Done";
  const folder = pathBasename(s.cwd), head = `#${s.head ?? 0}`;
  const counts = `${working} working / ${live} live`;
  const hint = [title, s.swarmId !== title && s.swarmId, group, counts, folder, head].filter(Boolean).join(" · ");
  return { id: s.swarmId, title, working, live, group, folder, head, counts, hint };
}

function renderSwarmMenuOptions(items, currentId) {
  const query = state.swarmSearch.trim().toLowerCase();
  const matches = query ? items.filter((s) => s.hint.toLowerCase().includes(query)) : items;
  if (!matches.length) return `<div class="dd-empty" role="status">${query ? "No matching swarms" : "No swarms"}</div>`;
  let index = 0;
  return ["Running", "Idle", "Done"].map((group) => {
    const rows = matches.filter((s) => s.group === group);
    if (!rows.length) return "";
    return `<div role="group" aria-label="${group}"><div class="dd-group">${group} (${rows.length})</div>${rows.map((s) => {
      const selected = s.id === currentId, i = index++;
      return `<button class="dd-opt ${selected ? "selected" : ""} ${i === state.menuFocusIdx ? "focused" : ""}" id="swarm-option-${i}" type="button" role="option" tabindex="-1" aria-selected="${selected}" data-dd-pick="swarm" data-dd-val="${esc(s.id)}" title="${esc(s.hint)}">
        <span class="dd-chk">${selected ? "✓" : ""}</span>
        <span class="grow"><span class="swarm-title trunc">${esc(s.title)}</span>
          <span class="swarm-meta"><span>${esc(s.counts)}</span>${s.folder ? `<span class="mono trunc">${esc(s.folder)}</span>` : ""}<span class="mono">${esc(s.head)}</span></span>
        </span>
      </button>`;
    }).join("")}</div>`;
  }).join("");
}

function renderSwarmPicker(items, currentId, delBtn, dis) {
  const index = items.findIndex((s) => s.id === currentId);
  const current = items[index];
  const label = current ? `${current.title} (${current.counts})${current.group === "Done" ? " ✓" : ""}`
    : currentId ? state.pendingJump?.swarmId || state.swarm?.meta?.title || currentId : items.length ? "Select swarm" : "No swarms";
  const open = state.openMenu === "swarm" && !dis;
  const menu = open ? `<div class="dd-menu swarm-menu">
    <div class="dd-search-wrap"><input id="swarm-search-input" class="dd-search" type="search" autocomplete="off" spellcheck="false" value="${esc(state.swarmSearch)}" placeholder="Search by title, ID, folder or #head" aria-label="Search swarms" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="swarm-menu-list" /></div>
    ${state.selectionMode === "pinned" ? `<button type="button" class="btn btn-ghost" data-dd-pick="swarm" data-dd-val="">Follow Current Chat</button>` : ""}
    <div id="swarm-menu-list" role="listbox" aria-label="Swarms">${renderSwarmMenuOptions(items, currentId)}</div>
  </div>` : "";
  // Cycle in server order, including completed swarms and pending selections during rapid taps.
  const step = (dir, name, arrow) => {
    const start = index < 0 && dir < 0 ? 0 : index;
    const target = items.length > 1 ? items[(start + dir + items.length) % items.length] : null;
    return `<button type="button" id="btn-swarm-${dir < 0 ? "prev" : "next"}" class="btn btn-xs swarm-step" data-select-swarm="${esc(target?.id)}" aria-label="${name} swarm" title="${name} swarm${target ? ` · ${esc(target.title)}` : ""}"${dis || !target ? " disabled" : ""}>${arrow}</button>`;
  };
  return `<div class="swarm-picker">
    ${step(-1, "Previous", "&lt;")}
    <div class="dd ${open ? "open" : ""}" data-dd="swarm">
      <button class="dd-btn" type="button" data-dd-toggle="swarm" aria-haspopup="listbox" aria-expanded="${open}" aria-label="Select swarm" title="${esc(current?.hint || label)}"${dis}><span class="trunc">${esc(label)}</span>${ICONS.caret}</button>
      ${menu}
    </div>
    ${step(1, "Next", "&gt;")}${delBtn}
  </div>`;
}

function renderSwarmStrip(data, items, currentId, dis) {
  const load = data.swarmsTruncated
    ? `<button id="btn-load-all-swarms" type="button" class="btn btn-xs" title="Showing ${items.length}${data.totalSwarms ? ` of ${esc(data.totalSwarms)}` : ""} swarms"${dis || state.pendingJump ? " disabled" : ""}>Load all swarms</button>` : "";
  if (items.length <= 1) return load;
  const activeOnly = state.swarmFilter === "active";
  const visible = activeOnly ? items.filter((s) => s.group !== "Done") : items;
  const chips = visible.map((s) => {
    const selected = s.id === currentId;
    const dot = s.group === "Running" ? "d-working" : s.group === "Idle" ? "d-waiting" : "d-killed";
    return `<button type="button" class="btn btn-xs swarm-chip ${selected ? "btn-active" : ""}" data-swarm-chip="${esc(s.id)}" aria-current="${selected}" aria-label="${esc(s.hint)}" title="${esc(s.hint)}"${dis}>
      <span class="dot ${dot}"></span><span class="trunc">${esc(s.title)}</span><span class="swarm-count">${esc(s.working)}/${esc(s.live)}</span>
    </button>`;
  }).join("");
  return `<nav class="swarm-strip" aria-label="Active swarms">
    <div class="seg" role="group" aria-label="Filter swarm chips">
      <button type="button" class="seg-btn ${activeOnly ? "active" : ""}" data-swarm-filter="active" aria-pressed="${activeOnly}" title="Running and idle swarms">Active only</button>
      <button type="button" class="seg-btn ${activeOnly ? "" : "active"}" data-swarm-filter="all" aria-pressed="${!activeOnly}">All</button>
    </div>
    <div id="swarm-chips" class="swarm-chips">${chips || `<span class="muted">No active swarms</span>`}</div>
    ${load}
  </nav>`;
}

function storagePanelOpen(storage) {
  return state.topView === "swarm" && (!state.swarm || state.activeTab === "overview") &&
    !state.pendingJump && (state.storagePanel.open ?? Boolean(storageWarning(storage) || storage.restartRequired));
}

function renderStoragePill(data) {
  const storage = dashboardStorage(data);
  if (!storage) return "";
  const warn = storageWarning(storage);
  const drive = storage.config?.drive || storage.drive || storage.dataDir?.match(/^[A-Za-z]:/)?.[0];
  const label = drive || (warn ? storage.systemDrive || "Choose" : "");
  const title = warn ? "Choose a storage drive to protect system disk space" : "Choose where to store swarm data and worktrees";
  return `<button type="button" id="btn-storage" class="btn btn-xs storage-pill ${warn ? "btn-warn" : ""}" aria-expanded="${storagePanelOpen(storage)}" title="${title}"${state.pendingJump ? " disabled" : ""}>Storage Drive${label ? badge(label, warn ? "b-warn" : "b-muted") : ""}${ICONS.caret}</button>`;
}

function renderStorageCard() {
  const storage = dashboardStorage();
  if (!storage || !storagePanelOpen(storage)) return "";
  const panel = state.storagePanel;
  const drives = Array.isArray(storage.drives) ? storage.drives : [];
  const alternatives = drives.filter((d) => !isSystemDrive(d, storage) && d.freeGB > 0);
  const best = alternatives.find((d) => d.drive === storage.recommendedDrive || d.recommended)
    || alternatives.sort((a, b) => b.freeGB - a.freeGB)[0];
  const readOnly = !state.connected || !state.canCallServer;
  const disabled = readOnly || state.busyAction || panel.request;
  const options = drives.map((d) => {
    const system = isSystemDrive(d, storage);
    const drive = esc(d.drive);
    const known = Number.isFinite(d.freeGB) && d.freeGB >= 0 && Number.isFinite(d.totalGB) && d.totalGB > 0;
    const space = known ? `<span class="sub">${d.freeGB} GB free of ${d.totalGB} GB</span>
      <progress aria-label="${drive} free space" value="${Math.min(d.freeGB, d.totalGB)}" max="${d.totalGB}"></progress>`
      : `<span class="muted">Space unavailable</span>`;
    const tag = system ? badge("System", "b-warn") : d === best ? badge("Recommended", "b-ok") : "";
    const title = panel.worktreesOnly ? d.suggestedWorktreesDir : d.suggestedDataDir;
    return `<button class="storage-drive${d === best ? " recommended" : ""}" type="button" data-storage-drive="${drive}" title="${esc(title || `Use ${d.drive}`)}"${disabled || !/^[A-Z]:$/.test(d.drive) ? " disabled" : ""}>
      <span class="row between"><strong>Use ${drive}</strong>${tag}</span>${space}
    </button>`;
  }).join("");
  const restart = storage.restartRequired ? storage : panel.restart;
  const active = restart?.activeDataDir || storage.activeDataDir;
  const next = restart?.nextDataDir || storage.dataDir;
  const paths = [
    restart && active && `Active data · ${active}`,
    next && `${restart ? "Data after restart" : "Data"} · ${next}`,
    storage.worktreesDir && `Worktrees · ${storage.worktreesDir}`,
  ].filter(Boolean);
  const warning = restart ? badge("Restart required", "b-warn") : storageWarning(storage) ? badge("System drive in use", "b-warn") : "";
  return `<section class="card storage-card stack-sm" id="storage-card" aria-labelledby="storage-title" tabindex="-1">
    <div class="row between">
      <div class="row"><strong id="storage-title">Storage Drive</strong>${warning}</div>
      <button class="btn btn-xs btn-ghost" type="button" id="btn-storage-close">Close</button>
    </div>
    ${paths.map((path) => `<span class="mono muted trunc" title="${esc(path)}">${esc(path)}</span>`).join("")}
    ${restart ? `<div class="notice-bar" role="status">${esc(restart.message || "Restart the server to use the new data directory. Existing files stay in place.")}</div>` : ""}
    <div class="row between">
      <span class="sub">Choose a drive for new swarm data and worktrees. Existing files stay in place.</span>
      <label class="row sub"><input type="checkbox" id="storage-worktrees-only"${panel.worktreesOnly ? " checked" : ""}${disabled ? " disabled" : ""}>New worktrees only</label>
    </div>
    ${options ? `<div class="storage-drives">${options}</div>` : `<div class="muted" role="status">${panel.request ? "Loading drives…" : "No drives detected."}</div>`}
    ${readOnly ? `<div class="muted">This host cannot change storage settings.</div>` : ""}
    ${panel.error ? `<div class="error-bar" role="alert">${esc(panel.error)}</div>` : ""}
    ${!disabled && !drives.length ? `<button class="btn btn-xs" type="button" id="btn-storage-retry">Refresh drives</button>` : ""}
  </section>`;
}

function renderTopbar(data) {
  const active = data?.slots?.active ?? 0;
  const capCfg = data?.maxConcurrentConfig || {};
  const maxCap = data?.maxConcurrent ?? data?.slots?.max ?? data?.quotaTier?.maxConcurrent ?? 24;
  const capLimit = capCfg.limit ?? 64;
  const tierDefault = capCfg.tierDefault ?? data?.quotaTier?.maxConcurrent ?? 24;
  const isCustomCap = capCfg.source === "settings";
  const queued = data?.slots?.queued ?? 0;
  const working = active > 0 || Boolean(state.swarm?.workers.some((m) => isLiveWorker(m) && m.state === "working"));
  const pending = queued > 0 || Boolean(state.swarm?.workers.some((m) => isLiveWorker(m) && m.retrying));
  const fillCls = active >= maxCap ? "full" : active >= Math.ceil(maxCap * 0.75) ? "warn" : "";
  const items = (data?.swarms || []).map(swarmSummary);
  const curId = state.pendingJump?.swarmId || state.confirmedSwarmId || "";
  const pinned = state.selectionMode === "pinned";
  const binding = !state.confirmedSwarmId ? "Unbound" : pinned ? "Pinned" : (data?.selectionSource === "context" || Boolean(data?.contextId)) ? "Current Chat" : "Global Default";
  const delConfirm = curId && state.confirmDeleteSwarm?.id === curId && Date.now() <= state.confirmDeleteSwarm.until;
  const dis = state.busyAction || !state.connected || !state.canCallServer ? " disabled" : "";
  const capDis = state.pendingCap || !state.connected || !state.canCallServer ? " disabled" : "";
  const inputVal = state.editingCap && state.capDraft !== null ? state.capDraft : maxCap;
  const showTelTab = Boolean(caps().telemetry);

  const tiers = data?.quotaTiers || [];
  const selectedTier = data?.quotaTier?.id;
  const tierItems = tiers.map((t) => {
    const baseName = (t.shortLabel || t.id).split(" · ")[0];
    const text = isCustomCap && t.id === selectedTier ? `${baseName} · Custom ${maxCap}` : (t.shortLabel || t.id);
    return { value: t.id, label: text };
  });
  const curTierLabel = tierItems.find((o) => o.value === selectedTier)?.label || selectedTier || "Tier";
  const tierHtml = tiers.length
    ? renderDropdown({
        id: "tier", value: selectedTier, label: curTierLabel, options: tierItems,
        align: "right", btnCls: "xs", ariaLabel: "Global quota tier", title: "Switching tier resets concurrency limit to that tier's default", disabled: dis,
      })
    : "";

  const delBtn = curId && !state.pendingJump && state.topView === "swarm"
    ? `<button class="btn btn-xs ${delConfirm ? "btn-danger" : "btn-ghost btn-icon"}" type="button" data-delete-swarm="${esc(curId)}" title="Delete current swarm"${dis}>${ICONS.trash}${delConfirm ? "Confirm?" : ""}</button>`
    : "";

  const hideBinding = state.topView === "rules" || state.topView === "telemetry";

  return `<div class="topbar">
    <div class="brand"><span class="dot ${working ? "d-working pulse" : pending ? "d-stopped pulse" : "d-waiting"}"></span><span>Codex Swarm</span></div>
    <div class="seg">
      <button class="seg-btn ${state.topView === "fleet" ? "active" : ""}" type="button" data-top-view="fleet">Global Fleet (${esc(data?.fleet?.filter(isLiveWorker).length ?? active)})</button>
      <button class="seg-btn ${state.topView === "swarm" ? "active" : ""}" type="button" data-top-view="swarm">Current Swarm</button>
      <button class="seg-btn ${state.topView === "rules" ? "active" : ""}" type="button" data-top-view="rules">Custom Rules</button>
      ${showTelTab ? `<button class="seg-btn ${state.topView === "telemetry" ? "active" : ""}" type="button" data-top-view="telemetry">Telemetry</button>` : ""}
    </div>
    ${renderSwarmPicker(items, curId, delBtn, dis)}
    ${hideBinding ? "" : badge(binding, pinned ? "b-warn" : "b-muted")}
    ${pinned && !hideBinding ? `<button id="btn-follow" class="btn btn-xs" type="button"${dis}>Follow Chat</button>` : ""}
    <div class="grow"></div>
    ${renderStoragePill(data)}
    <div class="cap-wrap">
      ${tierHtml}
      <div class="cap-pill ${isCustomCap ? "cap-custom" : ""}" title="${esc(capCfg.envWarning ? `${capCfg.envWarning} · ` : "")}${isCustomCap ? `Custom concurrency limit ${maxCap} (tier default ${tierDefault})` : `Global concurrency limit 1–${capLimit}`}">
        <span>Slots ${esc(active)}/</span>
        <span class="cap-ctrl">
          <button id="btn-cap-dec" class="cap-step" type="button" aria-label="Decrease concurrency limit"${capDis || maxCap <= 1 ? " disabled" : ""}>−</button>
          <input id="cap-input" class="cap-input" type="number" min="1" max="${esc(capLimit)}" value="${esc(inputVal)}" aria-label="Global concurrency limit"${capDis} />
          <button id="btn-cap-inc" class="cap-step" type="button" aria-label="Increase concurrency limit"${capDis || maxCap >= capLimit ? " disabled" : ""}>+</button>
          ${isCustomCap ? `<button id="btn-cap-reset" class="cap-step" type="button" title="Reset to tier default (${esc(tierDefault)})"${capDis}>↺</button>` : ""}
        </span>
        <progress class="cap-bar ${fillCls}" value="${esc(active)}" max="${esc(maxCap)}"></progress>
      </div>
    </div>
    <button id="btn-live" class="btn btn-xs" type="button" aria-pressed="${state.autoRefresh}"><span class="dot ${state.autoRefresh ? "d-waiting" : "d-killed"}"></span>${state.autoRefresh ? "Live" : "Paused"}</button>
    <button id="btn-refresh" class="btn btn-xs btn-icon" type="button" title="Refresh">${ICONS.refresh}</button>
  </div>${renderSwarmStrip(data, items, curId, dis)}${state.error ? `<div class="error-bar" role="status">Sync error: ${esc(state.error)}</div>` : ""}`;
}

function renderTabs(swarm) {
  if (!swarm || state.topView !== "swarm") return "";
  const live = swarm.workers.filter(isLiveWorker);
  const working = live.filter((m) => m.state === "working").length;
  const alerts = live.filter((m) => m.lastError || m.retrying || isPolicyBlocked(m)).length + (swarm.worktreeOverview?.status && swarm.worktreeOverview.status !== "clean" ? 1 : 0);
  const tabs = [
    ["overview", "Overview", alerts > 0 ? badge(alerts, "b-warn") : ""],
    ["agents", "Workers", badge(`${working}/${live.length}`, working > 0 ? "b-info" : "b-muted")],
    ["board", "Board", badge(swarm.boardTruncated ? `${swarm.posts.length}/${swarm.totalBoardPosts}` : swarm.posts.length)],
  ];
  const tokStr = swarm.usageStatus === "pending" || !swarm.cumulativeUsage
    ? "Tokens — / — pending"
    : `Token ${fmtNum(swarm.cumulativeUsage.inputTokens)} / ${fmtNum(swarm.cumulativeUsage.outputTokens)}${swarm.reportedWorkers < swarm.totalWorkers ? ` (${swarm.reportedWorkers}/${swarm.totalWorkers})` : ""}${swarm.usageStatus === "partial" ? " partial" : ""}`;
  const cwdBase = pathBasename(swarm.meta.cwd);
  const btns = tabs.map(([id, label, b]) => `<button class="seg-btn ${state.activeTab === id ? "active" : ""}" type="button" role="tab" aria-selected="${state.activeTab === id}" data-tab="${id}">${label}${b}</button>`).join("");
  const ns = swarm.nativeSwarm?.linked ? swarm.nativeSwarm : null;
  const nsBadge = ns
    ? `<span class="badge b-agy" title="Linked Antigravity swarm: ${esc(ns.title || ns.conversationId || "")} (head #${esc(ns.head || 0)}, in #${esc(ns.inboundCursorSeq || 0)})">AGY${ns.pendingOutbox > 0 ? ` · ${esc(ns.pendingOutbox)} out` : ""}</span>`
    : "";
  const meta = `${nsBadge}${swarm.meta.defaultPure ? badge("Default Pure", "b-pure") : ""}${swarm.meta.doneAt ? badge("Done", "b-ok") : ""}<span class="kpi-chip">${esc(tokStr)}</span>${cwdBase ? `<span class="mono" title="${esc(swarm.meta.cwd)}">${esc(cwdBase)}</span>` : ""}${state.lastUpdated ? `<span id="nav-last-updated">${esc(state.lastUpdated)}</span>` : ""}`;
  return `<div class="nav-bar" role="tablist"><div class="seg">${btns}</div><div class="nav-meta">${meta}</div></div>`;
}

function accessBadges(source, defaults = false, compact = false) {
  const { allowInternet, fileAccess, extraDirs } = accessValues(source, defaults);
  const network = allowInternet === "true" ? "On" : allowInternet === "false" ? "Off" : "Default";
  const files = FILE_ACCESS_LABELS[fileAccess] || "Default";
  const count = extraDirs ? extraDirs.split("\n").length : 0;
  return `<span class="access-badges" title="Requested settings. Enforcement depends on the worker harness.">
    ${badge(`${compact ? "Internet" : "Internet Access"} · ${network}`, allowInternet === "true" ? "b-info" : "b-muted")}
    ${badge(`${compact ? "Files" : "File Access"} · ${files}`, fileAccess === "full" ? "b-warn" : "b-muted")}
    ${count ? `<span class="badge b-muted" title="${esc(extraDirs)}">+${count} ${count === 1 ? "directory" : "directories"}</span>` : ""}
  </span>`;
}

function renderAccessControls(swarmId, member = null) {
  if (!caps().accessControls || !state.swarm) return "";
  const name = member?.name ?? null;
  const draft = state.accessDraft?.swarmId === swarmId && state.accessDraft.name === name ? state.accessDraft : null;
  const scope = `data-swarm-id="${esc(swarmId)}" data-access-worker="${esc(name)}"`;
  const disabled = canEditAccess(member) ? "" : " disabled";
  const heading = member ? "" : '<span class="section-label">New worker defaults</span>';
  const summary = `<div class="row between">
    <div class="row">${heading}${accessBadges(member || state.swarm.meta, !member)}</div>
    <button type="button" class="btn btn-xs" data-access-action="${draft ? "cancel" : "edit"}" ${scope} aria-expanded="${!!draft}"${draft ? "" : disabled}>${draft ? "Cancel" : "Edit access"}</button>
  </div>`;
  if (!draft) return summary;

  const option = (value, label, selected) => `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(label)}</option>`;
  const defaults = accessValues(state.swarm.meta, true);
  const inherit = member ? "Use swarm default" : "Harness default";
  const dirs = draft.useDefaultDirs ? defaults.extraDirs : draft.extraDirs;
  // A worker created before a swarm default changed can still have an unset network policy.
  const unset = member && draft.initial.allowInternet === "default" && defaults.allowInternet !== "default";
  return `<div class="stack-sm">
    ${summary}
    <div class="access-editor" role="group" aria-label="${member ? "Worker access" : "New worker defaults"}" ${scope}>
      <span class="hint-inline">Each harness applies these settings differently. Other tools may still have network access.</span>
      <div class="access-fields">
        <label>Internet Access
          <select class="ctrl-select" data-access-field="allowInternet"${disabled}>
            ${unset ? option("default", "Harness default", draft.allowInternet) : ""}
            ${option(unset ? "inherit" : "default", inherit, draft.allowInternet)}
            ${option("false", "Off", draft.allowInternet)}${option("true", "On", draft.allowInternet)}
          </select>
        </label>
        <label>File Access
          <select class="ctrl-select" data-access-field="fileAccess"${disabled}>
            ${option("default", inherit, draft.fileAccess)}
            ${Object.entries(FILE_ACCESS_LABELS).map(([id, label]) => option(id, label, draft.fileAccess)).join("")}
          </select>
        </label>
      </div>
      <label>Extra directories <span class="muted">One path per line</span>
        <textarea class="mono" data-access-field="extraDirs" rows="2" spellcheck="false"${draft.useDefaultDirs ? " disabled" : disabled}>${esc(dirs)}</textarea>
      </label>
      ${member ? `<label class="row"><input type="checkbox" data-access-field="useDefaultDirs"${draft.useDefaultDirs ? " checked" : ""}${disabled}>Use swarm directories</label>` : ""}
      <div class="row between">
        <span class="hint-inline">${member ? "Changes start a fresh session on the next turn." : "These settings apply to new workers only."}</span>
        <button type="button" class="btn btn-xs btn-primary" data-access-action="save" ${scope}${disabled}>${member ? "Apply and reset session" : "Save defaults"}</button>
      </div>
    </div>
  </div>`;
}

function renderFleetView(data) {
  const workerKey = (m) => `${m.swarmId}:${m.name}`;
  const liveFleet = [];
  const killed = new Map();
  for (const m of data?.fleet || []) {
    if (isLiveWorker(m)) liveFleet.push(m);
    else killed.set(workerKey(m), m);
  }
  // Prefer the dedicated history when a host also includes legacy killed entries.
  for (const m of data?.fleetKilled || []) {
    killed.set(workerKey(m), isLiveWorker(m) ? { ...m, killed: true } : m);
  }
  const { live, visible, killedCount } = workerList([...liveFleet, ...killed.values()]);
  const alerts = (data?.recentAlerts || []).filter((a) =>
    state.showKilled || (isLiveWorker(a) && !killed.has(workerKey(a))));
  const readiness = renderReadinessStrip(data);
  const cards = visible.map((f) => {
    const mdl = modelSummary(f);
    return `<button class="agent-card" type="button" data-jump-swarm="${esc(f.swarmId)}" data-jump-worker="${esc(f.name)}">
      <div class="row between nowrap"><div class="row nowrap grow"><span class="dot d-${esc(isLiveWorker(f) ? f.state || "working" : "killed")}"></span><strong class="trunc" title="@${esc(f.name)}">@${esc(f.name)}</strong></div><span class="row nowrap rail-badges">${harnessBadge(f.harness)}${providerBadge(f.modelProvider, f.harness)}${policyBadge(f)}${f.pure ? badge("Pure", "b-pure") : ""}${stateBadge(f)}</span></div>
      <div class="muted trunc">${esc(f.swarmTitle || f.swarmId)}${f.workspace?.branch ? ` · ${esc(f.workspace.branch)}` : ""}</div>
      <div class="row"><span class="mono muted trunc">${esc(mdl)}</span>${f.autoWorktree ? badge("auto-worktree", "b-info") : ""}</div>
      ${caps().accessControls ? accessBadges(f, false, true) : ""}
      <div class="sub trunc">${esc(f.lastError?.message || f.lastActivity || (isLiveWorker(f) ? "Working…" : "Killed"))}</div>
    </button>`;
  }).join("");
  const alertRows = alerts.map((a) => `<div class="list-row"><div class="grow"><strong>@${esc(a.name)}</strong> <span class="muted">· ${esc(a.swarmTitle || a.swarmId)}</span><div class="muted trunc">${esc(a.message)}</div></div><button class="btn btn-xs" type="button" data-jump-swarm="${esc(a.swarmId)}" data-jump-worker="${esc(a.name)}">View</button></div>`).join("");
  return `<div class="scroll-pane"><div class="stack">
    ${readiness}
    ${renderWorkerHeader(live.length, "Global Active Workers")}
    <div id="worker-list" class="${cards ? "grid" : "card muted"}">${cards || "No active or queued workers globally."}</div>
    ${renderKilledToggle(killedCount, data?.fleetKilledCount)}
    ${alertRows ? `<div class="section-label">Recent Alerts (${alerts.length})</div><div class="stack-sm">${alertRows}</div>` : ""}
  </div></div>`;
}

function renderNativeSwarmCard(ns) {
  if (!ns?.linked) return "";
  const members = Array.isArray(ns.members) ? ns.members : [];
  const title = ns.title || ns.conversationId || "Antigravity Swarm";
  const pendingOut = Number(ns.pendingOutbox || 0);
  const workingCount = Number(ns.workingCount || 0);
  const liveCount = Number(ns.liveCount || 0);
  const syncMeta = [
    ns.conversationId ? `conv ${ns.conversationId}` : "",
    `head #${ns.head || 0}`,
    `in #${ns.inboundCursorSeq || 0}`,
    ns.channel ? `#${ns.channel}` : "",
    ns.lastSyncedAt ? `synced ${fmtTime(ns.lastSyncedAt)}` : "",
  ].filter(Boolean).join(" · ");

  const pills = members.map((m) => {
    const killed = Boolean(m.killed || m.state === "killed");
    const st = killed ? "killed" : (m.state || "waiting");
    const dotCls = st === "working" ? "d-working" : st === "waiting" ? "d-waiting" : st === "stopped" ? "d-stopped" : "d-killed";
    const mdl = m.modelDisplayName || m.model || "";
    const tip = `@${m.name} (${m.role || "worker"}) · ${st}${mdl ? ` · ${mdl}` : ""}${m.last_post_seq ? ` · last #${m.last_post_seq}` : ""}`;
    return `<span class="native-pill ${killed ? "is-killed" : ""}" title="${esc(tip)}"><span class="dot ${dotCls}"></span><strong>@${esc(m.name)}</strong><span class="muted">${esc(st)}</span>${mdl ? `<span class="native-pill-model trunc">${esc(mdl)}</span>` : ""}</span>`;
  }).join("");

  return `<div class="card native-card">
    <div class="row between">
      <div class="row">${badge("AGY", "b-agy")}<strong>${esc(title)}</strong>${ns.exists === false ? badge("Unavailable", "b-warn") : ""}${ns.mirrorAll ? badge("mirror-all", "b-info") : ""}</div>
      <div class="row">
        ${workingCount > 0 ? badge(`${workingCount} working`, "b-info") : ""}
        ${badge(`${liveCount} live`, liveCount > 0 ? "b-ok" : "b-muted")}
        ${pendingOut > 0 ? badge(`${pendingOut} outbox`, "b-warn") : badge("0 outbox", "b-muted")}
      </div>
    </div>
    ${syncMeta ? `<div class="muted mono trunc mt" title="${esc(syncMeta)}">${esc(syncMeta)}</div>` : ""}
    ${pills ? `<div class="native-members">${pills}</div>` : `<div class="muted mt">No native members reported yet.</div>`}
  </div>`;
}

function renderOverview(swarm) {
  const parts = [renderStorageCard()];
  const readiness = renderReadinessStrip(state.data);
  if (readiness) parts.push(readiness);
  if (caps().accessControls) parts.push(`<div class="card">${renderAccessControls(swarm.meta.swarmId)}</div>`);
  if (swarm.nativeSwarm?.linked) parts.push(renderNativeSwarmCard(swarm.nativeSwarm));

  const wt = swarm.worktreeOverview;
  if (wt?.status && wt.status !== "clean") {
    const items = (wt.overlaps || []).slice(0, 5).map((ov) =>
      `<div class="mono">${workerLink(ov.a, "git")} ↔ ${workerLink(ov.b, "git")}: ${esc((ov.paths || []).slice(0, 4).join(", "))}</div>`
    ).join("");
    parts.push(`<div class="banner ${wt.status === "overlap" ? "danger" : ""}"><div class="banner-title">Worktree ${esc(wt.status)}</div>${items || `<div class="muted">Review worker Git tabs before integrating.</div>`}</div>`);
  }
  const { live, visible, killedCount } = workerList(swarm.workers);
  const cnt = (st) => live.filter((m) => m.state === st).length;
  const goalTitle = swarm.plan?.goal?.title || swarm.meta.title || swarm.meta.swarmId;
  const goalLine = swarm.plan?.goal?.line || swarm.meta.cwd || "";
  parts.push(`<div class="card"><div class="row between"><strong>${esc(goalTitle)}</strong><div class="row">${cnt("working") ? badge(`${cnt("working")} working`, "b-info") : ""}${badge(`${cnt("waiting")} waiting`, "b-ok")}${cnt("stopped") ? badge(`${cnt("stopped")} stopped`, "b-warn") : ""}${swarm.meta.doneAt ? badge("Done", "b-ok") : ""}</div></div>${goalLine ? `<div class="muted mono trunc mt" title="${esc(goalLine)}">${esc(goalLine)}</div>` : ""}</div>`);

  const errWorkers = live.filter((m) => m.lastError || m.retrying || isPolicyBlocked(m));
  const stalls = swarm.posts.filter((p) => p.kind === "stall" || /\[stall\]/i.test(p.text || "")).slice(-3).reverse();
  if (errWorkers.length || stalls.length) {
    const rows = [
      ...errWorkers.map((m) => `<div class="list-row"><div class="grow"><div class="row">${workerLink(m.name, "stream")}${policyBadge(m)}${stateBadge(m)}</div><div class="muted trunc">${esc(m.lastError?.message || m.lastActivity || "Retrying")}</div></div></div>`),
      ...stalls.map((p) => `<div class="list-row"><div class="grow"><span class="mono">#${esc(p.seq)}</span> <span class="muted">${esc(fmtTime(p.ts))}</span><div class="post-body">${formatPostText(p.text)}</div></div><button class="btn btn-xs" type="button" data-jump-channel="${esc(p.channel || "main")}">View Board</button></div>`),
    ].join("");
    parts.push(`<div class="banner"><div class="banner-title">Needs Attention</div><div class="stack-sm">${rows}</div></div>`);
  }

  parts.push(renderWorkerHeader(live.length));
  if (visible.length) {
    const cards = visible.map((m) => {
      const mdl = modelSummary(m);
      const act = m.lastError?.message || m.lastActivity || (!isLiveWorker(m) ? "Killed" : m.state === "working" ? "Working…" : m.state === "stopped" ? "Stopped" : "Waiting");
      const ws = m.workspace?.mode === "worktree" ? badge(m.autoWorktree ? "auto-worktree" : (m.workspace.branch || "worktree"), "b-info") : "";
      return `<button class="agent-card" type="button" data-inspect="${esc(m.name)}"><div class="row between nowrap"><div class="row nowrap grow"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span><strong class="trunc" title="@${esc(m.name)}">@${esc(m.name)}</strong></div><span class="row nowrap rail-badges">${harnessBadge(m.harness)}${providerBadge(m.modelProvider, m.harness)}${policyBadge(m)}${m.pure ? badge("Pure", "b-pure") : ""}${stateBadge(m)}</span></div><div class="row"><span class="mono muted trunc">${esc(mdl)}</span>${ws}</div>${caps().accessControls ? accessBadges(m, false, true) : ""}<div class="sub trunc">${esc(act)}</div></button>`;
    }).join("");
    parts.push(`<div id="worker-list" class="grid">${cards}</div>`);
  } else parts.push(`<div id="worker-list" class="card muted">${killedCount ? "No live workers." : "No workers spawned in this swarm yet."}</div>`);
  parts.push(renderKilledToggle(killedCount));

  const swarms = state.data?.swarms || [];
  if (swarms.length > 1) {
    const rows = swarms.map((s) => {
      const cur = s.swarmId === swarm.meta.swarmId;
      const confirming = state.confirmDeleteSwarm?.id === s.swarmId && Date.now() <= state.confirmDeleteSwarm.until;
      return `<div class="list-row"><div class="grow"><div class="row"><strong>${esc(s.title || s.swarmId)}</strong>${cur ? badge("Current", "b-info") : ""}${s.defaultPure ? badge("Pure", "b-pure") : ""}${s.doneAt ? badge("Done", "b-ok") : ""}</div><div class="muted mono">${esc(s.swarmId)} · ${esc(s.liveCount ?? 0)} live · #${esc(s.head || 0)}</div></div><div class="row">${!cur ? `<button class="btn btn-xs" type="button" data-select-swarm="${esc(s.swarmId)}">Open</button>` : ""}<button class="btn btn-xs ${confirming ? "btn-danger" : "btn-ghost"}" type="button" data-delete-swarm="${esc(s.swarmId)}">${ICONS.trash}${confirming ? "Confirm Delete" : "Delete"}</button></div></div>`;
    }).join("");
    const truncNote = state.data?.swarmsTruncated ? ` (${swarms.length}/${state.data.totalSwarms})` : ` (${swarms.length})`;
    parts.push(`<div class="section-label">Swarm History${truncNote}</div><div class="stack-sm">${rows}</div>`);
  }
  return `<div class="scroll-pane"><div class="stack">${parts.join("")}</div></div>`;
}

function formatQualifiedModel(curModel, curProvider, harness = "codex") {
  const model = String(curModel || "").trim();
  if (!model) return "";
  const prov = normalizeProviderId(curProvider, harness);
  const prefix = detectProviderFromSlug(model, harness);
  // A raw HF model can start with its publisher's name, e.g. google/gemma-2-2b-it.
  if (API_CATALOGS.has(prefix) && (!prov || prov === prefix)) {
    return prefix + model.slice(model.indexOf("/"));
  }
  if (!prov || prefix === prov) return model;
  const lower = model.toLowerCase();
  if (lower.startsWith(`${prov}/`) || lower.startsWith(`${prov}:`) || (harness !== "codex" && prefix)) {
    return model;
  }
  return `${prov}/${model}`;
}

function buildModelPickerItems(m, query) {
  const h = String(m.harness || "codex").toLowerCase();
  const curModel = m.model || "";
  const curProvider = memberProvider(m);
  const fullCurSlug = formatQualifiedModel(curModel, curProvider, h);
  const trimmedQ = formatQualifiedModel(query, null, h);
  const q = trimmedQ.toLowerCase();

  const models = getModelsForHarness(h);
  const primary = [];
  const providerModels = [];
  const seen = new Set();

  for (const mod of models) {
    if (seen.has(mod.id)) continue;
    seen.add(mod.id);
    const vendor = mod.modelProvider === "gemini" || h === "gemini" ? "Google" : mod.modelProvider === "xai" || h === "grok" ? "xAI" : "";
    const hay = `${mod.id} ${mod.label} ${mod.modelProvider || ""} ${vendor}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    if (mod.modelProvider) providerModels.push(mod);
    else primary.push(mod);
  }
  if (fullCurSlug && !seen.has(fullCurSlug)) {
    const hay = `${fullCurSlug} ${curProvider || ""}`.toLowerCase();
    if (!q || hay.includes(q)) {
      const entry = { id: fullCurSlug, label: fullCurSlug, modelProvider: curProvider, custom: true };
      if (curProvider) providerModels.unshift(entry);
      else primary.unshift(entry);
      seen.add(fullCurSlug);
    }
  }

  const options = [];
  if (!q || "default".includes(q)) {
    options.push({
      value: "",
      label: m.resolvedModel ? `Default (${m.resolvedModel})` : "Default model",
      provider: null,
      group: harnessLabel(h),
    });
  }
  for (const mod of primary) {
    options.push({ value: mod.id, label: mod.label, provider: mod.modelProvider || null, group: harnessLabel(h) });
  }
  for (const mod of providerModels) {
    options.push({ value: mod.id, label: mod.label, provider: mod.modelProvider || null, group: "Providers" });
  }
  if (trimmedQ && !seen.has(trimmedQ)) {
    options.push({
      value: trimmedQ,
      label: `Use custom slug: ${trimmedQ}`,
      provider: detectProviderFromSlug(trimmedQ, h),
      group: "Custom",
      isCustom: true,
    });
  }
  return { options, fullCurSlug };
}

function renderModelMenuOptions(swarmId, m, query) {
  const { options, fullCurSlug } = buildModelPickerItems(m, query);
  if (!options.length) return `<div class="dd-empty">Type a custom model slug and press Enter</div>`;
  const isCodex = (m.harness || "codex") === "codex";
  const shownNotices = new Set();
  let lastGroup = null;
  return options.map((o, idx) => {
    let grp = o.group !== lastGroup ? `<div class="dd-group">${esc(o.group)}</div>` : "";
    lastGroup = o.group;
    const info = isCodex && o.provider ? providerNotice(o.provider) : null;
    if (info && !shownNotices.has(o.provider)) {
      grp += `<div class="dd-hint hint-inline warn">${esc(info.note)}</div>`;
      shownNotices.add(o.provider);
    }
    const disabled = info?.blocked ? ' disabled aria-disabled="true"' : "";
    const sel = !o.isCustom && String(o.value) === String(fullCurSlug || "");
    const foc = idx === state.menuFocusIdx;
    return `${grp}<button class="dd-opt ${sel ? "selected" : ""} ${foc ? "focused" : ""}" type="button" role="option" aria-selected="${sel}"${disabled} data-model-pick="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" data-model-val="${esc(o.value)}" data-model-provider="${esc(o.provider || "")}" title="${esc(info?.blocked ? info.note : o.value || o.label)}"><span class="dd-chk">${sel ? "✓" : ""}</span><span class="trunc grow">${esc(o.label)}</span>${o.provider ? providerBadge(o.provider, m.harness) : ""}</button>`;
  }).join("");
}

function renderModelControls(swarmId, m, live) {
  const canSwap = live && !m.pure && !m.retrying && (m.state === "waiting" || m.state === "stopped");
  const dis = !canSwap || state.busyAction ? " disabled" : "";
  const title = m.pure
    ? ` title="Pure zero-memory mode does not support model hot-swap or resume"`
    : m.retrying
      ? ` title="Disabled while worker is retrying"`
      : canSwap ? "" : ` title="Only changeable when worker is waiting or stopped"`;
  const h = m.harness || "codex";
  const curModel = m.model || "";
  const curProvider = memberProvider(m);
  const fullCurSlug = formatQualifiedModel(curModel, curProvider, h);
  const triggerLabel = fullCurSlug || (m.resolvedModel ? `Default (${m.resolvedModel})` : "Default model");
  const menuId = `model:${m.name}`;
  const isOpen = state.openMenu === menuId && !dis;

  const customTip = {
    claude: "Enter a Claude model slug or alias such as claude-opus-5-6 or opus.",
    gemini: "Enter a Gemini CLI model ID such as gemini-2.5-pro.",
    grok: "Enter a Grok CLI model ID such as grok-code-fast-1.",
    codex: "Use xai/<id>, grok/<id>, gemini/<id>, google/<id>, hf/org/model[:backend], ollama/model, lmstudio/model or local/model. Changing providers starts a new thread.",
  }[h] || "Enter a model ID or a provider/model slug.";
  const placeholder = h === "gemini" || h === "grok" ? `Filter or enter a ${harnessLabel(h)} model ID` : "Filter or enter a model slug";

  const modelMenu = isOpen
    ? `<div class="dd-menu model-menu" role="listbox" data-model-menu="${esc(m.name)}" data-swarm-id="${esc(swarmId)}">
        <div class="dd-search-wrap"><input id="model-search-input" class="dd-search" type="text" autocomplete="off" value="${esc(state.modelSearch)}" placeholder="${esc(placeholder)}" aria-label="Search or enter custom model slug" data-model-search-worker="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" /></div>
        <div id="model-menu-list">${renderModelMenuOptions(swarmId, m, state.modelSearch)}</div>
        <div class="dd-hint">${esc(customTip)}</div>
      </div>`
    : "";

  const modelPicker = `<div class="dd ${isOpen ? "open" : ""}" data-dd="${esc(menuId)}">
    <button class="dd-btn sm" type="button" data-dd-toggle="${esc(menuId)}" data-model-swap="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" aria-haspopup="listbox" aria-expanded="${isOpen}" aria-label="Model"${title}${dis}>
      <span class="trunc">${esc(triggerLabel)}</span>${ICONS.caret}
    </button>
    ${modelMenu}
  </div>`;

  const curEffort = displayEffort(m);
  const efforts = getEffortOptions(h, fullCurSlug, m.resolvedModel, curEffort);
  const eOpts = efforts.map((lv) => `<option value="${esc(lv)}"${curEffort === lv ? " selected" : ""}>Effort: ${esc(lv)}</option>`);

  let hint = "";
  if (m.retrying) {
    hint = `<div class="hint-inline">Model/effort swaps are disabled while retrying.</div>`;
  } else if (canSwap && (m.lastError || isPolicyBlocked(m))) {
    hint = `<div class="hint-inline warn">Swapping model/provider${caps().resetThread ? " or resetting thread" : ""} after an error will reschedule on next wake.</div>`;
  }
  if (!isOpen && h === "codex" && curProvider) {
    const info = providerNotice(curProvider);
    if (info) hint += `<div class="hint-inline warn">${esc(info.note)}</div>`;
  }

  return `<div class="stack-sm">
    <div class="row">
      ${modelPicker}
      ${eOpts.length ? `<select class="ctrl-select xs" data-effort-swap="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" aria-label="Reasoning effort"${dis}${title}>${eOpts.join("")}</select>` : ""}
      ${badge(m.sandbox || "read-only")}
      ${m.pure ? badge("Pure", "b-pure") : ""}
      ${m.workspace?.mode === "worktree" ? badge(m.autoWorktree ? `auto-wt · ${m.workspace.branch || "worktree"}` : (m.workspace.branch || "worktree"), "b-info") : ""}
    </div>
    ${hint}
  </div>`;
}

function renderStreamEntry(entry, idx, openFolds) {
  const item = entry?.item || entry || {}, type = item.type || entry?.type || entry?.kind || "system";
  const ts = entry?.ts ? fmtTime(entry.ts) : "";
  const foldKey = `${type}:${idx}:${entry?.ts || ""}`;
  const isOpen = openFolds.has(foldKey);

  if (type === "agentMessage") {
    const text = item.text || entry?.text || "";
    return `<article class="msg-card"><div class="msg-card-head"><span>Reply</span><span>${esc(ts)}</span></div><div class="md-box">${renderMarkdown(text)}</div></article>`;
  }
  const stepCard = (tag, cls, summary, detailText) => {
    const hasDetail = Boolean(detailText && String(detailText).trim());
    const headAttr = hasDetail ? `data-fold="${esc(foldKey)}" aria-expanded="${isOpen}"` : `class="step-head no-fold" disabled`;
    return `<div class="step-card ${isOpen ? "open" : ""}">
      <button ${hasDetail ? `class="step-head" type="button" ${headAttr}` : `type="button" ${headAttr}`}>
        ${hasDetail ? ICONS.chev : ""}${badge(tag, cls)}<span class="mono trunc grow">${esc(summary)}</span>${ts ? `<span class="muted">${esc(ts)}</span>` : ""}
      </button>
      ${isOpen && hasDetail ? `<div class="step-body">${esc(clipText(detailText))}</div>` : ""}
    </div>`;
  };
  if (type === "commandExecution" || type === "command") {
    const exit = item.exitCode != null ? `exit ${item.exitCode}` : item.status || "";
    const out = item.aggregatedOutput || item.output || "";
    return stepCard(exit || "cmd", item.exitCode ? "b-err" : "b-info", item.command || item.label || "command", out || "(no output)");
  }
  if (type === "fileChange" || type === "file") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const summary = changes.map((c) => `${c.kind || "edit"} ${c.path || ""}`).join(", ") || item.path || "File change";
    return stepCard("file", "b-warn", summary, changes.map((c) => c.diff).filter(Boolean).join("\n\n"));
  }
  if (type === "dynamicToolCall" || type === "tool") {
    const out = item.contentItems?.map((c) => c.text).filter(Boolean).join("\n") || item.result || "";
    const a = item.arguments || {};
    const summary = a.text ? a.text.slice(0, 80) : (a.file_path || a.path || a.pattern || a.query || item.status || "called");
    const payload = [item.arguments ? `args: ${JSON.stringify(item.arguments, null, 2)}` : "", out ? `result: ${out}` : ""].filter(Boolean).join("\n\n");
    return stepCard(item.tool || item.name || "tool", item.success === false ? "b-err" : "b-ok", String(summary), payload);
  }
  if (type === "error" || type === "retry") {
    const cls = item.kind === "policy_blocked" || item.code === "cyberPolicy" ? "b-policy" : type === "error" ? "b-err" : "b-warn";
    return stepCard(item.code || type, cls, item.message || item.error?.message || item.code || type, item.message || item.error?.message || item.detail || "");
  }
  return stepCard(type, "b-muted", (item.text || item.message || "").slice(0, 90), item.text || item.message || "");
}

function renderGitTab(g) {
  if (!g?.isGit) return emptyBox("", "This worker is not inside a Git repository.");
  const c = g.counts || {}, files = Array.isArray(g.files) ? g.files : [];
  const meta = `<div class="row muted mt"><span>base <code class="mono">${esc(String(g.baseCommit || "-").slice(0, 8))}</code></span><span>head <code class="mono">${esc(String(g.headCommit || "-").slice(0, 8))}</code></span>${g.commitsAhead ? `<span>ahead</span>` : ""}</div>`;
  const counts = `<div class="row mt"><span class="stat-add">+${esc(c.insertions || 0)}</span><span class="stat-del">-${esc(c.deletions || 0)}</span>${badge(`${c.totalFiles ?? files.length} files`)}${c.untracked ? badge(`${c.untracked} untracked`) : ""}${c.conflicted ? badge(`${c.conflicted} conflicted`, "b-err") : ""}</div>`;
  const summary = `<div class="card"><div class="row between"><strong class="mono">${esc(g.branch || (g.detached ? "detached" : "-"))}</strong>${badge(g.dirty ? "dirty" : "clean", g.dirty ? "b-warn" : "b-ok")}</div>${meta}${counts}</div>`;
  const rows = files.length ? files.map((f) => {
    const fp = typeof f === "string" ? f : f.oldPath ? `${f.oldPath} → ${f.path}` : f.path || "";
    const st = typeof f === "string" ? "M" : f.status || f.xy || f.code || (f.untracked ? "?" : "M");
    return `<div class="git-file">${badge(st)}<span class="mono trunc grow" title="${esc(fp)}">${esc(fp)}</span></div>`;
  }).join("") : `<div class="muted">Working tree clean.</div>`;
  return `<div class="stack">${summary}${rows}</div>`;
}

function renderAgentsView(swarm) {
  const { live: liveWorkers, visible, killedCount } = workerList(swarm.workers);
  syncInspectorWorker(swarm, visible);
  const swarmId = swarm.meta.swarmId;
  const ins = state.inspector;
  const m = swarm.memberByName.get(ins.worker);

  const rail = visible.map((w) => {
    const mdl = modelSummary(w);
    const killed = !isLiveWorker(w);
    const status = killed ? badge("Killed") : w.state === "working" ? badge("run", "b-info") : w.lastError ? badge("err", "b-err") : "";
    return `<button class="rail-item ${w.name === ins.worker ? "active" : ""} ${killed ? "is-killed" : ""}" type="button" aria-current="${w.name === ins.worker}" data-inspect="${esc(w.name)}">
      <div class="row between nowrap"><div class="row nowrap grow"><span class="dot d-${esc(killed ? "killed" : w.state || "waiting")}"></span><span class="rail-name trunc" title="@${esc(w.name)}">@${esc(w.name)}</span></div><span class="row nowrap rail-badges">${harnessBadge(w.harness)}${providerBadge(w.modelProvider, w.harness)}${policyBadge(w)}${w.pure ? badge("P", "b-pure") : ""}${status}</span></div>
      <div class="muted mono trunc">${esc(mdl)}</div>
      <div class="muted trunc">${esc(w.lastError?.message || w.lastActivity || w.state)}</div>
    </button>`;
  }).join("");

  const sidebar = `<aside class="agent-rail" aria-label="Worker list">
    ${renderWorkerHeader(liveWorkers.length)}
    <div id="worker-list" class="rail-list">${rail}</div>
    ${renderKilledToggle(killedCount)}
  </aside>`;
  if (!m) {
    const message = killedCount ? emptyBox("No live workers", "Show killed workers to review their history.")
      : emptyBox("No Workers", "Spawn workers to inspect live conversation streams, switch models/providers or reasoning effort, and review Git diffs here.");
    return `<div class="agents-layout">${sidebar}<section class="inspector-pane">${message}</section></div>`;
  }
  const detail = ins.detail?.swarmId === swarmId && ins.detail?.member?.name === m.name ? ins.detail : null;
  const live = isLiveWorker(m);
  const tokStr = m.usageReported && m.usage ? `${fmtNum(m.usage.inputTokens)}/${fmtNum(m.usage.outputTokens)} tok` : "tokens pending";
  const killSafeConfirm = state.confirmKill?.swarmId === swarmId && state.confirmKill?.name === m.name && !state.confirmKill?.discard && Date.now() <= state.confirmKill.until;
  const killDiscardConfirm = state.confirmKill?.swarmId === swarmId && state.confirmKill?.name === m.name && Boolean(state.confirmKill?.discard) && Date.now() <= state.confirmKill.until;
  const resetConfirm = state.confirmReset?.swarmId === swarmId && state.confirmReset?.name === m.name && Date.now() <= state.confirmReset.until;
  const dis = state.busyAction ? " disabled" : "";
  const canReset = live && !m.pure && !m.retrying && m.state !== "working";
  const needsRecovery = Boolean(m.lastError || isPolicyBlocked(m));
  const hasWorktree = m.workspace?.mode === "worktree";

  const actions = [
    live && m.state === "working"
      ? `<button class="btn btn-xs btn-warn" type="button" data-interrupt="${esc(m.name)}" data-swarm-id="${esc(swarmId)}"${dis}>${ICONS.stop}Interrupt</button>`
      : "",
    canReset && caps().resetThread
      ? `<button class="btn btn-xs ${resetConfirm || needsRecovery ? "btn-warn" : ""}" type="button" data-reset-thread="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" title="Reset worker thread so next turn starts a clean session"${dis}>${resetConfirm ? "Confirm Reset" : "Reset Thread"}</button>`
      : "",
    canReset && !caps().resetThread && needsRecovery
      ? `<button class="btn btn-xs btn-warn" type="button" data-reping="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" title="Server v0.7.1: pre-fill composer to re-ping worker">Re-ping</button>`
      : "",
    live
      ? `<button class="btn btn-xs btn-danger" type="button" data-kill="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" title="${hasWorktree ? "Kill worker (retains dirty or ahead worktree safely)" : "Kill worker"}"${dis}>${killSafeConfirm ? "Confirm Kill" : "Kill"}</button>`
      : "",
    live && hasWorktree && caps().discardWorktree
      ? `<button class="btn btn-xs ${killDiscardConfirm ? "btn-danger" : "btn-danger-ghost"}" type="button" data-kill-discard="${esc(m.name)}" data-swarm-id="${esc(swarmId)}" title="Kill worker and permanently discard its worktree changes"${dis}>${killDiscardConfirm ? "Confirm Discard" : "Kill & Discard"}</button>`
      : "",
  ].join("");

  let body = "";
  const items = detail?.transcript || [];
  ins.streamBaseSig = buildStreamBaseSig(swarmId, m, ins, detail);
  if (ins.error) body = `<div class="banner danger"><div class="banner-title">Failed to load worker details</div><div>${esc(ins.error)}</div></div>`;
  else if (!detail && ins.loading) body = emptyBox("", `Loading @${esc(m.name)}…`);
  else if (ins.tab === "stream") {
    const rows = items.map((e, i) => renderStreamEntry(e, i, ins.openFolds));
    if (detail?.liveText) {
      rows.push(`<article class="msg-card"><div class="msg-card-head"><span>Streaming live…</span>${badge("LIVE", "b-info")}</div><div id="live-stream-md" class="md-box">${renderMarkdown(detail.liveText)}</div></article>`);
    }
    body = rows.length ? `<div class="stack-sm">${rows.join("")}</div>` : emptyBox("", "No execution steps or messages yet.");
  } else if (ins.tab === "final") {
    const lastMsg = [...items].reverse().find((e) => (e?.item?.type || e?.type) === "agentMessage");
    const text = detail?.liveText || lastMsg?.item?.text || lastMsg?.text || "";
    body = ins.raw ? `<pre class="raw-box">${esc(text || "No output yet.")}</pre>` : `<div class="msg-card"><div class="md-box">${renderMarkdown(text)}</div></div>`;
  } else if (ins.tab === "git" && !detail?.git && ins.loading) body = emptyBox("", `Loading Git status for @${esc(m.name)}…`);
  else body = renderGitTab(detail?.git);

  const subTabs = [["stream", `Stream (${items.length})`], ["final", "Final Output"], ["git", "Git"]].map(([id, lbl]) =>
    `<button class="seg-btn ${ins.tab === id ? "active" : ""}" type="button" data-inspect-tab-btn="${id}">${esc(lbl)}</button>`
  ).join("");
  const rightTool = ins.tab === "final"
    ? `<button id="btn-toggle-raw" class="btn btn-xs" type="button">${ins.raw ? "Render Markdown" : "View Raw"}</button>`
    : `<div class="row">${ins.tab === "stream" ? `<button id="btn-autoscroll" class="btn btn-xs ${ins.autoScroll ? "btn-active" : ""}" type="button" aria-pressed="${ins.autoScroll}" title="Auto-scroll live output to bottom">Auto-scroll: ${ins.autoScroll ? "On" : "Off"}</button>` : ""}<span class="muted mono">r#${esc(m.read_seq || 0)} · p#${esc(m.last_post_seq || 0)}</span></div>`;

  const notices = [];
  if (m.pure) {
    notices.push(`<div class="notice-bar" role="status">Pure zero-memory mode (${esc(harnessLabel(m.harness))} zero-memory): session is ephemeral and does not support resume follow-ups or model hot-swap.</div>`);
  }
  if (isPolicyBlocked(m)) {
    notices.push(`<div class="notice-bar policy" role="status">Policy blocked (${esc(m.lastError?.code || "cyberPolicy")}): ${caps().resetThread ? "switch to another model/provider (e.g. HF) or click Reset Thread to continue on a fresh session." : "v0.7.1 server — switch model or re-ping via composer to recover."}</div>`);
  } else if (needsRecovery && !caps().resetThread && canReset) {
    notices.push(`<div class="notice-bar" role="status">Worker reported an error. Thread reset requires v0.8 server — click Re-ping or switch model to recover.</div>`);
  }

  return `<div class="agents-layout">
    ${sidebar}
    <section class="inspector-pane">
      <div class="insp-head">
        <div class="row between"><div class="row"><span class="dot d-${esc(m.killed ? "killed" : m.state || "waiting")}"></span><strong>@${esc(m.name)}</strong>${harnessBadge(m.harness)}${providerBadge(m.modelProvider, m.harness)}${policyBadge(m)}${stateBadge(m)}<span class="muted">T${esc(m.turns || 0)} · ${esc(tokStr)}</span></div><div class="row">${actions}</div></div>
        ${renderModelControls(swarmId, m, live)}
        ${renderAccessControls(swarmId, m)}
      </div>
      ${notices.join("")}
      <div class="insp-subnav"><div class="seg">${subTabs}</div>${rightTool}</div>
      <div id="insp-body" class="insp-body">${body}</div>
    </section>
  </div>`;
}

function renderBoardFeed(swarm) {
  const q = state.boardQuery.trim().toLowerCase();
  const posts = swarm.posts.filter((p) => (state.selectedChannel === "*" || (p.channel || "main") === state.selectedChannel) && (!q || `${p.agent} ${p.text}`.toLowerCase().includes(q)));
  return posts.length ? posts.map((p) => {
    const text = String(p.text || ""), isLong = text.length > 360 || text.split("\n").length > 6, expanded = state.expandedPosts.has(p.seq);
    const isFederated = Boolean(
      p.kind === "federated" ||
      p.origin?.system === "antigravity" ||
      (typeof p.agent === "string" && p.agent.startsWith("agy:"))
    );
    const agent = !isFederated && swarm.memberByName.has(p.agent) && p.agent !== "coordinator" ? workerLink(p.agent) : `<strong>@${esc(p.agent)}</strong>`;
    const agyTag = isFederated
      ? `<span class="badge b-agy"${p.origin?.seq ? ` title="Antigravity native #${esc(p.origin.seq)}"` : ""}>AGY</span>`
      : "";
    const kindTag = p.kind && p.kind !== "post" && p.kind !== "federated" ? badge(p.kind, p.kind === "stall" ? "b-warn" : "b-info") : "";
    const head = `<span class="mono">#${esc(p.seq)}</span>${agyTag}${agent}${badge(`#${p.channel || "main"}`)}${kindTag}${p.autoPosted ? badge("auto") : ""}<span class="muted">${esc(fmtTime(p.ts))}</span>`;
    const toggle = isLong ? `<button class="btn btn-xs mt" type="button" data-expand-post="${esc(p.seq)}">${expanded ? "Collapse" : "Expand"}</button>` : "";
    const postCls = isFederated ? "is-federated" : p.kind === "stall" ? "is-stall" : p.kind === "brief" ? "is-brief" : "";
    return `<article class="post ${postCls}"><div class="post-head">${head}</div><div class="post-body">${formatPostText(isLong && !expanded ? `${text.slice(0, 360)}…` : text)}</div>${toggle}</article>`;
  }).join("") : emptyBox("No matching messages");
}

function renderBoard(swarm) {
  const pills = [
    `<button class="pill ${state.selectedChannel === "*" ? "active" : ""}" type="button" data-channel="*">All (${swarm.posts.length})</button>`,
    ...swarm.channels.map((ch) => `<button class="pill ${state.selectedChannel === ch.name ? "active" : ""}" type="button" data-channel="${esc(ch.name)}">#${esc(ch.name)} (${esc(ch.postCount || 0)})${ch.archived ? ` ${badge("Archived")}` : ""}</button>`),
  ].join("");
  return `<div class="scroll-pane"><div class="pill-bar">${pills}<input id="board-search" class="search-box" type="text" value="${esc(state.boardQuery)}" placeholder="Filter messages…" aria-label="Filter messages" /></div><div id="board-feed" class="stack">${renderBoardFeed(swarm)}</div></div>`;
}

function syncComposer() {
  const bar = $("composer-bar"), select = $("composer-channel"), target = $("composer-target"), input = $("composer-input"), btn = $("composer-send");
  if (!bar || !select || !input || !btn || !target) return;
  const key = composerKey();
  if (key !== state.composerKey) {
    if (state.composerKey) {
      if (input.value) state.drafts.set(state.composerKey, input.value);
      else state.drafts.delete(state.composerKey);
    }
    if (state.composerKey || state.drafts.has(key)) input.value = state.drafts.get(key) ?? "";
    state.composerKey = key;
  }
  const swarmId = actionSwarmId();
  const activeWorker = state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker ? state.swarm?.memberByName.get(state.inspector.worker) : null;
  const agentLive = Boolean(activeWorker && isLiveWorker(activeWorker) && !activeWorker.pure);
  const visible = Boolean(swarmId && state.topView === "swarm" && (state.activeTab === "board" || agentLive));
  bar.classList.toggle("hidden", !visible);
  bar.dataset.swarmId = swarmId || "";
  btn.dataset.swarmId = swarmId || "";
  if (!visible) return;
  select.classList.toggle("hidden", agentLive);
  target.classList.toggle("hidden", !agentLive);
  if (agentLive) {
    target.textContent = `@${activeWorker.name}`;
    input.placeholder = `Message @${activeWorker.name}… (steers live if working, wakes if waiting)`;
  } else {
    input.placeholder = "Post to board… (@worker, @#channel, @all)";
    const writable = state.swarm.channels.filter((c) => !c.archived);
    const sig = writable.map((c) => c.name).join(",");
    if (select.dataset.sig !== sig) {
      select.dataset.sig = sig;
      if (!writable.some((c) => c.name === state.composerChannel)) state.composerChannel = writable[0]?.name || "main";
      select.innerHTML = writable.map((c) => `<option value="${esc(c.name)}">#${esc(c.name)}</option>`).join("");
    }
    if (writable.some((c) => c.name === state.composerChannel)) select.value = state.composerChannel;
  }
  select.disabled = input.disabled = btn.disabled = state.busyAction || !state.connected || !state.canCallServer;
}

function updateTopbar(slot) {
  const focus = document.activeElement;
  const menuTop = $("swarm-menu-list")?.scrollTop || 0;
  const chips = $("swarm-chips");
  const left = chips?.scrollLeft || 0;
  const selected = '.swarm-chip[aria-current="true"]';
  const previous = chips?.querySelector(selected)?.dataset.swarmChip;
  if (!updateSlot(slot, state.data ? renderTopbar(state.data) : "")) return;
  const nextChips = $("swarm-chips");
  if (nextChips) {
    nextChips.scrollLeft = left;
    const current = nextChips.querySelector(selected);
    if (current && current.dataset.swarmChip !== previous) current.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (focus?.dataset?.swarmChip) {
      const same = [...nextChips.children].find((el) => el.dataset.swarmChip === focus.dataset.swarmChip);
      same?.focus({ preventScroll: true });
    }
    if (focus?.dataset?.swarmFilter) slot.querySelector('[data-swarm-filter][aria-pressed="true"]')?.focus?.();
  }
  const input = $("swarm-search-input");
  if (focus?.id === "swarm-search-input" && input) {
    input.focus({ preventScroll: true });
    input.setSelectionRange(focus.selectionStart, focus.selectionEnd);
    $("swarm-menu-list").scrollTop = menuTop;
    if (state.menuFocusIdx >= 0) input.setAttribute("aria-activedescendant", `swarm-option-${state.menuFocusIdx}`);
  } else if (focus?.id === "swarm-search-input" || focus?.dataset?.ddPick === "swarm" || focus?.dataset?.ddToggle === "swarm") {
    slot.querySelector('[data-dd-toggle="swarm"]')?.focus?.({ preventScroll: true });
  } else if (focus?.id === "btn-swarm-prev" || focus?.id === "btn-swarm-next" || focus?.id === "btn-storage") {
    $(focus.id)?.focus();
  }
}

function render({ silent = false, scrollStream = false } = {}) {
  const topSlot = $("topbar-slot"), tabsSlot = $("tabs-slot"), mainSlot = $("main-slot");
  if (!topSlot || !tabsSlot || !mainSlot) return;
  const swarm = state.swarm;
  const topMenuOpen = Boolean(state.openMenu && !state.openMenu.startsWith("model:"));
  const topFocused = topMenuOpen || ((document.activeElement?.tagName === "SELECT" || state.editingCap) && topSlot.contains(document.activeElement));
  if (!(silent && topFocused)) updateTopbar(topSlot);
  updateSlot(tabsSlot, renderTabs(state.pendingJump ? null : swarm));

  const modelMenuOpen = Boolean(state.openMenu && state.openMenu.startsWith("model:"));
  const focus = document.activeElement;
  const listControl = ["worker-sort", "btn-toggle-killed", "storage-worktrees-only", "btn-storage-close"].includes(focus?.id);
  const selectionChanged = state.topView === "swarm" && state.activeTab === "agents" &&
    (mainSlot.querySelector(".rail-item.active")?.dataset.inspect || null) !== state.inspector.worker;
  const mainFocused = silent && !selectionChanged && (modelMenuOpen || (!listControl && focus && mainSlot.contains(focus) && ["SELECT", "INPUT", "TEXTAREA"].includes(focus.tagName)));
  const skipMainSilent = silent && (state.topView === "rules" || state.topView === "telemetry");

  if (!mainFocused && !skipMainSilent) {
    const prevScroller = mainSlot.querySelector(".scroll-pane, .insp-body");
    const prevScroll = prevScroller?.scrollTop || 0;
    const prevRail = mainSlot.querySelector(".rail-list");
    const prevRailTop = prevRail?.scrollTop || 0;
    const prevRailLeft = prevRail?.scrollLeft || 0;
    const prevLayoutTop = mainSlot.querySelector(".agents-layout")?.scrollTop || 0;

    let html;
    if (!state.data) {
      html = emptyBox(state.error ? "Connection Failed" : state.connecting ? "Connecting to Codex Swarm…" : "Loading…", esc(state.error || "Syncing swarm status and worker details."), `<button id="btn-retry" class="btn btn-primary" type="button"${state.connecting ? " disabled" : ""}>${state.connecting ? "Connecting…" : "Retry"}</button>`);
    } else if (state.topView === "rules") {
      html = renderRulesView();
    } else if (state.topView === "telemetry") {
      html = renderTelemetryView();
    } else if (state.topView === "fleet") {
      html = renderFleetView(state.data);
    } else if (state.pendingJump) {
      html = emptyBox("Switching swarm…");
    } else if (!swarm) {
      const msg = state.data.selectionSource === "context_unbound"
        ? "This chat is not bound to a Codex Swarm yet. Pick an existing swarm from the top dropdown or start a new one."
        : state.data.selectionError === "SWARM_NOT_FOUND"
          ? "The selected swarm does not exist or has been deleted."
          : "No active Codex Swarm right now.";
      const storage = renderStorageCard();
      const empty = emptyBox("No Bound Swarm", msg, `<button id="btn-empty-refresh" class="btn btn-primary" type="button">Refresh</button>`);
      html = storage ? `<div class="scroll-pane"><div class="stack">${storage}${empty}</div></div>` : empty;
    } else {
      html = state.activeTab === "agents" ? renderAgentsView(swarm) : state.activeTab === "board" ? renderBoard(swarm) : renderOverview(swarm);
    }

    if (updateSlot(mainSlot, html)) {
      const scroller = mainSlot.querySelector(".scroll-pane, .insp-body");
      if (scroller) {
        if (scrollStream && scroller.id === "insp-body" && state.inspector.autoScroll) {
          scroller.scrollTop = scroller.scrollHeight;
        } else {
          scroller.scrollTop = prevScroll;
        }
      }
      const rail = mainSlot.querySelector(".rail-list");
      if (rail) {
        rail.scrollTop = prevRailTop;
        rail.scrollLeft = prevRailLeft;
        if (selectionChanged) rail.querySelector(".active")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        if (prevLayoutTop) mainSlot.querySelector(".agents-layout").scrollTop = prevLayoutTop;
      }
      if (listControl) $(focus.id)?.focus?.({ preventScroll: true });
    }
  }
  syncComposer();
  updateCountdowns();
}

// --- Dropdown Keyboard Navigation ---

function closeOpenMenu(refocusTrigger = false) {
  const prevId = state.openMenu;
  if (!prevId) return;
  state.openMenu = null;
  state.menuFocusIdx = -1;
  state.modelSearch = "";
  state.swarmSearch = "";
  render();
  if (refocusTrigger) {
    const safeId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(prevId) : prevId.replace(/["\\]/g, "\\$&");
    const trigger = document.querySelector(`[data-dd-toggle="${safeId}"]`);
    trigger?.focus?.();
  }
}

function updateMenuFocusHighlight(menuEl, nextIdx) {
  const opts = [...menuEl.querySelectorAll(".dd-opt")];
  if (!opts.length) { state.menuFocusIdx = -1; return; }
  const idx = ((nextIdx % opts.length) + opts.length) % opts.length;
  state.menuFocusIdx = idx;
  opts.forEach((opt, i) => opt.classList.toggle("focused", i === idx));
  opts[idx].scrollIntoView?.({ block: "nearest" });
  if (document.activeElement?.id === "swarm-search-input") {
    document.activeElement.setAttribute("aria-activedescendant", opts[idx].id);
  } else if (document.activeElement?.id !== "model-search-input") {
    opts[idx].focus?.();
  }
}

// --- Event Listeners ---

const shell = $("app-shell");

function updateAccessDraft(el) {
  const field = el.dataset?.accessField;
  const draft = state.accessDraft;
  if (!field || !draft) return;
  const scope = el.closest(".access-editor")?.dataset;
  if (scope?.swarmId !== draft.swarmId || (scope.accessWorker || null) !== draft.name) return;
  if (field === "useDefaultDirs") {
    draft.useDefaultDirs = el.checked;
    render();
  } else if (field === "allowInternet" || field === "fileAccess" || field === "extraDirs") {
    draft[field] = el.value;
  }
}

shell.addEventListener("change", (e) => {
  const el = e.target;
  if (el.id === "storage-worktrees-only") {
    state.storagePanel.worktreesOnly = el.checked;
    return render();
  }
  if (el.id === "worker-sort" && Object.hasOwn(WORKER_SORTS, el.value)) {
    state.workerSort = el.value;
    return render();
  }
  if (el.dataset?.accessField) return updateAccessDraft(el);
  if (el.id === "cap-input") void changeConcurrencyCap(el.value);
  else if (el.id === "composer-channel") state.composerChannel = el.value || "main";
  else if (el.dataset?.effortSwap) runWorkerAction("model", el.dataset.effortSwap, { effort: el.value || null }, el.dataset.swarmId || null);
});

shell.addEventListener("focusin", (e) => {
  if (e.target.id === "cap-input") {
    state.editingCap = true;
    state.capDraft = e.target.value;
  }
});

shell.addEventListener("focusout", (e) => {
  if (e.target.id === "cap-input") {
    state.editingCap = false;
    state.capDraft = null;
  }
});

shell.addEventListener("input", (e) => {
  if (e.target.dataset?.accessField === "extraDirs") return updateAccessDraft(e.target);
  if (e.target.id === "cap-input") {
    state.editingCap = true;
    state.capDraft = e.target.value;
    return;
  }
  if (e.target.id === "rules-editor") {
    cancelRulesLoad();
    state.rules.draftRev++;
    state.rules.draft = e.target.value;
    state.rules.dirty = true;
    state.rules.confirmReset = null;
    syncRulesControls();
    return;
  }
  if (e.target.id === "swarm-search-input") {
    state.swarmSearch = e.target.value;
    state.menuFocusIdx = -1;
    e.target.removeAttribute("aria-activedescendant");
    const list = $("swarm-menu-list");
    if (list) {
      list.innerHTML = renderSwarmMenuOptions(state.data.swarms.map(swarmSummary), state.pendingJump?.swarmId || state.confirmedSwarmId);
      list.scrollTop = 0;
    }
    return;
  }
  if (e.target.id === "model-search-input") {
    state.modelSearch = e.target.value;
    state.menuFocusIdx = 0;
    const workerName = e.target.dataset.modelSearchWorker;
    const swarmId = e.target.dataset.swarmId || state.swarm?.meta?.swarmId || "";
    const member = state.swarm?.memberByName.get(workerName);
    const listEl = $("model-menu-list");
    if (listEl && member) listEl.innerHTML = renderModelMenuOptions(swarmId, member, state.modelSearch);
    return;
  }
  if (e.target.id === "board-search") {
    state.boardQuery = e.target.value;
    clearTimeout(timers.boardSearch);
    timers.boardSearch = setTimeout(() => {
      const feedEl = $("board-feed");
      if (feedEl && state.swarm) feedEl.innerHTML = renderBoardFeed(state.swarm);
    }, 120);
  }
});

shell.addEventListener("keydown", (e) => {
  if (e.target.id === "cap-input" && e.key === "Enter") {
    e.preventDefault();
    void changeConcurrencyCap(e.target.value);
    return;
  }
  if (e.target.id === "rules-editor" && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    void saveRules();
    return;
  }
  if (e.target.id === "model-search-input" && e.key === "Enter") {
    e.preventDefault();
    const menuEl = e.target.closest(".dd-menu");
    const opts = menuEl ? [...menuEl.querySelectorAll(".dd-opt")] : [];
    const targetOpt = (state.menuFocusIdx >= 0 && opts[state.menuFocusIdx]) || opts[0];
    if (targetOpt) {
      targetOpt.click();
    } else if (e.target.value.trim()) {
      const workerName = e.target.dataset.modelSearchWorker;
      const swarmId = e.target.dataset.swarmId || null;
      const slug = e.target.value.trim();
      closeOpenMenu(false);
      handleModelSelection(swarmId, workerName, slug);
    }
    return;
  }
});

shell.addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn || btn.disabled) return;
  const d = btn.dataset;
  if (btn.id === "btn-storage") return showStoragePanel(btn.getAttribute("aria-expanded") !== "true");
  if (btn.id === "btn-storage-close") return showStoragePanel(false);
  if (btn.id === "btn-storage-retry") {
    void loadStorageConfig();
    return render();
  }
  if (d.storageDrive) return void saveStorageDrive(d.storageDrive);
  if (btn.id === "btn-toggle-killed") {
    state.showKilled = !state.showKilled;
    const changed = syncInspectorWorker(state.swarm);
    render();
    if (changed && state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker) void loadWorkerDetail(true);
    return;
  }
  if (d.accessAction) {
    const name = d.accessWorker || null;
    if (d.accessAction === "edit") return editAccess(d.swarmId, name);
    if (d.accessAction === "save") return void saveAccess(d.swarmId, name);
    if (d.accessAction === "cancel") {
      state.accessDraft = null;
      return render();
    }
  }
  if (["btn-refresh", "btn-retry", "btn-empty-refresh"].includes(btn.id)) {
    state.unchangedStreak = 0;
    return void refreshState({ forceFull: true });
  }
  if (btn.id === "btn-follow") return followContext();
  if (d.swarmChip) return requestPin(d.swarmChip);
  if (d.swarmFilter) {
    state.swarmFilter = d.swarmFilter;
    return render();
  }
  if (btn.id === "btn-load-all-swarms") {
    btn.disabled = true;
    return void refreshState({ forceFull: true, loadAll: true }).finally(() => { btn.disabled = false; });
  }
  if (btn.id === "btn-cap-dec") {
    const cur = state.data?.maxConcurrent ?? 24;
    return void changeConcurrencyCap(Math.max(1, cur - 1));
  }
  if (btn.id === "btn-cap-inc") {
    const cur = state.data?.maxConcurrent ?? 24;
    const limit = state.data?.maxConcurrentConfig?.limit ?? 64;
    return void changeConcurrencyCap(Math.min(limit, cur + 1));
  }
  if (btn.id === "btn-cap-reset") return void changeConcurrencyCap(null);
  if (btn.id === "btn-live") {
    state.autoRefresh = !state.autoRefresh;
    if (state.autoRefresh) state.unchangedStreak = 0;
    render();
    return schedulePoll();
  }
  if (btn.id === "btn-toggle-raw") { state.inspector.raw = !state.inspector.raw; return render(); }
  if (btn.id === "btn-autoscroll") {
    state.inspector.autoScroll = !state.inspector.autoScroll;
    render({ scrollStream: state.inspector.autoScroll });
    return;
  }
  if (btn.id === "btn-rules-save") return void saveRules();
  if (btn.id === "btn-rules-reload") return void loadRules();
  if (btn.id === "btn-rules-clear") return clearRules();
  if (btn.id === "btn-tel-refresh") return void loadTelemetry();
  if (btn.id === "btn-tel-compact") return void runCompactLogs();
  if (d.telDays !== undefined) {
    state.telemetry.days = Number(d.telDays);
    return void loadTelemetry();
  }
  if (d.rulesTemplate) return insertRulesTemplate(d.rulesTemplate);
  if (btn.id === "composer-send") return postComposerMessage(d.swarmId || $("composer-bar")?.dataset?.swarmId || null);

  if (d.ddToggle) {
    const opening = state.openMenu !== d.ddToggle;
    state.openMenu = opening ? d.ddToggle : null;
    state.menuFocusIdx = -1;
    state.modelSearch = "";
    state.swarmSearch = "";
    render();
    if (opening && d.ddToggle === "swarm") $("swarm-search-input")?.focus();
    if (opening && d.ddToggle.startsWith("model:")) {
      const searchEl = $("model-search-input");
      if (searchEl) searchEl.focus();
    }
    return;
  }
  if (d.ddPick) {
    const pick = d.ddPick, val = d.ddVal || "";
    if (pick === "swarm") return val ? requestPin(val) : followContext();
    state.openMenu = null;
    state.menuFocusIdx = -1;
    render();
    if (pick === "tier" && val) return void changeQuotaTier(val);
    return;
  }
  if (d.modelPick) {
    const workerName = d.modelPick;
    const swarmId = d.swarmId || null;
    const val = d.modelVal ?? "";
    const provider = d.modelProvider ? d.modelProvider : undefined;
    state.openMenu = null;
    state.menuFocusIdx = -1;
    state.modelSearch = "";
    render();
    return handleModelSelection(swarmId, workerName, val, provider);
  }
  if (d.topView) {
    state.accessDraft = null;
    state.topView = d.topView;
    state.openMenu = null;
    state.unchangedStreak = 0;
    render();
    if (d.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker && !state.inspector.detail) void loadWorkerDetail();
    if (d.topView === "rules" && (!state.rules.loaded || !state.rules.dirty)) void loadRules({ silent: state.rules.loaded });
    if (d.topView === "telemetry") void loadTelemetry({ silent: state.telemetry.loaded });
    schedulePoll();
    return;
  }
  if (d.jumpSwarm) return requestPin(d.jumpSwarm, { worker: d.jumpWorker || null });
  if (d.deleteSwarm) return deleteSwarmAction(d.deleteSwarm);
  if (d.selectSwarm) return requestPin(d.selectSwarm);
  if (d.fold) {
    state.inspector.openFolds.has(d.fold) ? state.inspector.openFolds.delete(d.fold) : state.inspector.openFolds.add(d.fold);
    return render();
  }
  if (d.tab) {
    state.accessDraft = null;
    state.activeTab = d.tab;
    state.openMenu = null;
    state.unchangedStreak = 0;
    render();
    if (d.tab === "agents" && state.inspector.worker) void loadWorkerDetail(!state.inspector.detail);
    return;
  }
  if (d.channel) {
    state.selectedChannel = d.channel;
    const ch = state.swarm?.channels.find((c) => c.name === d.channel && !c.archived);
    if (ch) state.composerChannel = ch.name;
  } else if (d.jumpChannel) { state.activeTab = "board"; state.selectedChannel = state.composerChannel = d.jumpChannel; }
  else if (d.expandPost) { const s = Number(d.expandPost); state.expandedPosts.has(s) ? state.expandedPosts.delete(s) : state.expandedPosts.add(s); }
  else if (d.inspect) return openAgent(d.inspect, d.inspectTab || "stream");
  else if (d.inspectTabBtn) {
    state.inspector.tab = d.inspectTabBtn;
    render();
    if (d.inspectTabBtn === "git" || !state.inspector.detail) void loadWorkerDetail(true);
    return;
  }
  else if (d.interrupt) return runWorkerAction("interrupt", d.interrupt, {}, d.swarmId || null);
  else if (d.resetThread) return runWorkerAction("reset_thread", d.resetThread, {}, d.swarmId || null);
  else if (d.reping) {
    const activeSwarm = actionSwarmId();
    if (!activeSwarm || !d.swarmId || d.swarmId !== activeSwarm) {
      showToast("Swarm changed — action cancelled");
      return;
    }
    const input = $("composer-input");
    if (input) {
      input.value = `Please retry and continue from your last step.`;
      input.focus();
      input.select();
      showToast(`Composer pre-filled for @${d.reping} — press Enter to send`);
    }
    return;
  }
  else if (d.kill) return runWorkerAction("kill", d.kill, { discard: false }, d.swarmId || null);
  else if (d.killDiscard) return runWorkerAction("kill", d.killDiscard, { discard: true }, d.swarmId || null);
  else return;
  render();
});

document.addEventListener("click", (e) => {
  if (state.openMenu && !e.target.closest?.(".dd")) closeOpenMenu(false);
});

document.addEventListener("keydown", (e) => {
  if (!state.openMenu || e.isComposing) return;
  const openDd = document.querySelector(`.dd.open`);
  const menuEl = openDd?.querySelector(".dd-menu");
  if (e.key === "Escape") {
    e.preventDefault();
    closeOpenMenu(true);
    return;
  }
  if (!menuEl) return;
  if (state.openMenu === "swarm") {
    const searching = e.target.id === "swarm-search-input";
    if (e.key === "Tab") {
      if (searching && !e.shiftKey && state.selectionMode === "pinned") return;
      if (!searching && e.shiftKey) return;
      return closeOpenMenu(true);
    }
    if (!searching || e.key === "Home" || e.key === "End") return;
    if (e.key === "Enter") {
      e.preventDefault();
      menuEl.querySelectorAll(".dd-opt")[Math.max(0, state.menuFocusIdx)]?.click();
      return;
    }
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    updateMenuFocusHighlight(menuEl, state.menuFocusIdx + 1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    updateMenuFocusHighlight(menuEl, state.menuFocusIdx <= 0 ? menuEl.querySelectorAll(".dd-opt").length - 1 : state.menuFocusIdx - 1);
  } else if (e.key === "Home" && document.activeElement?.id !== "model-search-input") {
    e.preventDefault();
    updateMenuFocusHighlight(menuEl, 0);
  } else if (e.key === "End" && document.activeElement?.id !== "model-search-input") {
    e.preventDefault();
    updateMenuFocusHighlight(menuEl, menuEl.querySelectorAll(".dd-opt").length - 1);
  } else if (e.key === "Enter" && document.activeElement?.id !== "model-search-input") {
    const opts = [...menuEl.querySelectorAll(".dd-opt")];
    if (state.menuFocusIdx >= 0 && opts[state.menuFocusIdx]) {
      e.preventDefault();
      opts[state.menuFocusIdx].click();
    }
  }
});

$("composer-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    postComposerMessage($("composer-bar")?.dataset?.swarmId || null);
  }
});

document.addEventListener("visibilitychange", () => {
  clearTimeout(timers.poll);
  updateCountdowns();
  if (!document.hidden && state.autoRefresh && state.connected && state.canCallServer) {
    state.unchangedStreak = 0;
    void refreshState({ silent: true });
  }
});

// --- Boot & MCP App Connection ---

async function boot() {
  if (state.connecting) return;
  Object.assign(state, { connecting: true, error: null });
  render();
  const gen = ++seqs.connect;
  await closeInst(app);
  app = null;

  const inst = new App({ name: "Codex Swarm", version: APP_VERSION }, {});
  inst.ontoolinput = ({ arguments: args }) => {
    if (gen !== seqs.connect) return;
    if (args?.showAllSwarms === true) {
      state.showAllSwarms = true;
      state.swarmFilter = "all";
    }
    if (Number.isInteger(args?.limit) && args.limit > 0) state.initialListLimit = { limit: args.limit };
    else if (Number.isInteger(args?.swarmLimit) && args.swarmLimit > 0) state.initialListLimit = { swarmLimit: args.swarmLimit };
    let scopeChanged = false;
    if (typeof args?.contextId === "string" && args.contextId.trim() && args.contextId.trim() !== state.contextId) {
      state.contextId = args.contextId.trim();
      scopeChanged = true;
    }
    if (typeof args?.swarmId === "string" && args.swarmId.trim()) {
      const nextPin = args.swarmId.trim();
      if (state.selectionMode !== "pinned" || state.pinnedSwarmId !== nextPin) {
        state.selectionMode = "pinned";
        state.pinnedSwarmId = nextPin;
        scopeChanged = true;
      }
    }
    if (scopeChanged) {
      state.selectionSeq++;
      seqs.state++;
      invalidateScope();
      state.pendingJump = null;
      state.confirmedSwarmId = null;
      state.swarm = null;
      state.inspector = blankInspector();
      if (state.connected) render();
    }
  };
  inst.ontoolresult = (result) => {
    if (gen !== seqs.connect) return;
    if (result?.isError) {
      state.error = result?.content?.[0]?.text || "Tool call failed";
      state.errorStreak = Math.min(state.errorStreak + 1, 6);
      render();
      return schedulePoll();
    }
    const sc = result?.structuredContent;
    if (!sc) return;
    // P0: Validate contextId, selectionMode, pinnedSwarmId, payload validity & generation BEFORE advancing seqs.state!
    if (!isMatchingToolResult(sc, gen)) return;
    seqs.state++;
    ingestState(sc);
    render();
    if (state.topView === "swarm" && state.activeTab === "agents" && state.inspector.worker) void loadWorkerDetail();
    schedulePoll();
  };
  inst.onhostcontextchanged = (ctx) => { if (gen === seqs.connect) applyHostContext(ctx); };

  let timeoutId = null;
  try {
    await Promise.race([
      inst.connect(),
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("MCP App initialization timed out")), 8000); }),
    ]);
    if (gen !== seqs.connect) return closeInst(inst);
    app = inst;
    state.connected = true;
    state.canCallServer = Boolean(app.getHostCapabilities?.()?.serverTools ?? true);
    applyHostContext(app.getHostContext());
    if (state.data && !isMatchingToolResult(state.data, gen)) {
      invalidateScope();
      state.data = null;
      state.swarm = null;
      state.confirmedSwarmId = null;
    }
    if (!state.data && state.canCallServer) await refreshState({ silent: true, forceFull: true });
    else {
      syncStorageConfig();
      render();
    }
    schedulePoll();
  } catch (err) {
    await closeInst(inst);
    if (gen === seqs.connect) {
      Object.assign(state, { connected: false, error: err instanceof Error ? err.message : String(err) });
      app = null;
      render();
    }
  } finally {
    clearTimeout(timeoutId);
    if (gen === seqs.connect) { state.connecting = false; if (!state.connected) render(); }
  }
}

void boot();
