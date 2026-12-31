import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getMaxConcurrent } from "./quota-tiers.mjs";

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 5_000;
const DRAIN_LOCK_WAIT_MS = 1_500;
const POLL_MS = 400;
const RETRYABLE_RENAME = new Set(["EPERM", "EBUSY", "EACCES"]);
const IS_CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

/**
 * Reads a JSON file distinguishing missing vs corrupt.
 * Falls back to `<file>.bak` (last-known-good) ONLY when the primary is missing.
 */
function readJsonState(filePath, { retryRead = false } = {}) {
  let raw;
  const maxAttempts = retryRead ? 4 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      raw = fs.readFileSync(filePath, "utf8");
      break;
    } catch (err) {
      if (err?.code === "ENOENT") {
        try {
          const bakVal = JSON.parse(fs.readFileSync(`${filePath}.bak`, "utf8"));
          if (isPlainObject(bakVal) && (bakVal.slots === undefined || isPlainObject(bakVal.slots))) {
            return { status: "bak", value: bakVal };
          }
        } catch {}
        return { status: "missing", value: null };
      }
      if (retryRead && RETRYABLE_RENAME.has(err?.code) && attempt + 1 < maxAttempts) {
        sleepSync(10);
        continue;
      }
      return { status: "unreadable", value: null, error: err };
    }
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || (parsed.slots !== undefined && !isPlainObject(parsed.slots))) {
      return { status: "corrupt", value: null, error: new Error("Invalid slot registry JSON shape.") };
    }
    return { status: "ok", value: parsed };
  } catch (error) {
    return { status: "corrupt", value: null, error };
  }
}

/**
 * Atomic tmp+rename writer with bounded Windows retry. Never falls back to a non-atomic
 * in-place overwrite: on persistent failure the previous file stays intact and the error is thrown.
 * Keeps a best-effort atomically-updated `.bak` copy of the previous valid primary (last-known-good).
 */
function writeJsonAtomic(filePath, data, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const tmp = `${filePath}.${process.pid}.${rand}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmp, payload, "utf8");
  if (backup) {
    const bakTmp = `${filePath}.bak.${process.pid}.${rand}.tmp`;
    try {
      const prev = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(prev);
      if (isPlainObject(parsed)) {
        fs.writeFileSync(bakTmp, prev, "utf8");
        fs.renameSync(bakTmp, `${filePath}.bak`);
      }
    } catch {
      try { fs.rmSync(bakTmp, { force: true }); } catch {}
    }
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (RETRYABLE_RENAME.has(err?.code)) {
        sleepSync(Math.min(50, 5 + attempt * 5));
        continue;
      }
      break;
    }
  }
  try { fs.rmSync(tmp, { force: true }); } catch {}
  throw lastErr || new Error(`Failed to write ${filePath}`);
}

/**
 * Cross-process atomic mkdir file lock with dead-owner reclamation.
 */
export function withFileLock(lockPath, fn, { waitMs = LOCK_WAIT_MS } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  const token = crypto.randomBytes(8).toString("hex");
  const ownerFile = path.join(lockPath, "owner.json");
  let acquired = false;

  do {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (err?.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockPath);
          const owner = readJsonSafe(ownerFile);
          const ownerAlive = owner?.pid ? isPidAlive(owner.pid) : false;
          const corruptAndStale = (!owner?.pid && Date.now() - stat.mtimeMs > LOCK_STALE_MS)
            || (owner?.pid === process.pid && owner?.ts && Date.now() - owner.ts > LOCK_STALE_MS);
          if ((owner?.pid && !ownerAlive) || corruptAndStale) {
            const claim = path.join(lockPath, ".reaping");
            try {
              fs.mkdirSync(claim);
            } catch (claimErr) {
              if (claimErr?.code === "EEXIST" && Date.now() - fs.statSync(claim).mtimeMs > LOCK_STALE_MS) {
                try { fs.rmdirSync(claim); } catch {}
              }
              sleepSync(20);
              continue;
            }
            const fresh = readJsonSafe(ownerFile);
            const stillStale = !isPidAlive(fresh?.pid)
              || (fresh?.pid === process.pid && fresh?.ts && Date.now() - fresh.ts > LOCK_STALE_MS);
            if (fs.statSync(lockPath).ino === stat.ino && fresh?.token === owner?.token && stillStale) {
              const retired = `${lockPath}.${token}.stale`;
              try {
                fs.renameSync(lockPath, retired);
                fs.rmSync(retired, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
              } catch {
                try { fs.rmdirSync(claim); } catch {}
                sleepSync(20);
              }
            } else {
              try { fs.rmdirSync(claim); } catch {}
            }
            continue;
          }
        } catch {
          sleepSync(20);
          continue;
        }
        sleepSync(20);
        continue;
      }
      throw err;
    }
  } while (Date.now() < deadline);

  if (!acquired) {
    throw Object.assign(new Error(`Timed out acquiring lock: ${lockPath}`), { code: "LOCK_TIMEOUT" });
  }

  try {
    return fn();
  } finally {
    try {
      const currentOwner = readJsonSafe(ownerFile);
      if (currentOwner?.token === token) {
        fs.rmSync(lockPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
      }
    } catch { /* ignore */ }
  }
}

function canonicalRootKey(root) {
  if (!root || typeof root !== "string") return null;
  let resolved = path.resolve(root);
  if (resolved.length > path.parse(resolved).root.length) resolved = resolved.replace(/[\\/]+$/, "");
  return IS_CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

function errorReason(err) {
  if (err?.code === "LOCK_TIMEOUT") return "lock_timeout";
  if (err?.code === "SLOTS_CORRUPT") return "slots_corrupt";
  return "lock_error";
}

/**
 * Cross-process concurrency & write-checkout slot registry backed by `.budget.lock` + `.slots.json`.
 * Shares the global 1..64 concurrency budget across Antigravity windows, MCP servers, and CLI runs,
 * serializes concurrent writers targeting the same non-Git directory, and atomically excludes two
 * writers on the same canonical checkout root (unless allowSharedCheckout).
 *
 * Reads (`stats()`, `listGlobalSlots()`, `findActiveWriterConflict()`) are lock-free and filter dead
 * PIDs in memory; all mutations go through `.budget.lock` and prune dead PIDs on disk.
 */
export class CrossProcessSlotPool {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.lockPath = path.join(this.dataDir, ".budget.lock");
    this.slotsFile = path.join(this.dataDir, ".slots.json");
    this.localActive = new Set();
    this.pendingReleases = new Set();
    this.waiters = [];
    this._pollTimer = null;
    this._draining = false;
    this._drainAgain = false;
  }

  max() {
    return getMaxConcurrent(this.dataDir);
  }

  // ---------- lock-free read path ----------

  _readLiveSlotsUnlocked() {
    const state = readJsonState(this.slotsFile, { retryRead: true });
    const slots = state.value?.slots && typeof state.value.slots === "object" ? state.value.slots : {};
    const live = {};
    for (const [k, entry] of Object.entries(slots)) {
      if (entry && isPidAlive(entry.pid)) live[k] = entry;
    }
    return live;
  }

  listGlobalSlots() {
    try {
      return Object.values(this._readLiveSlotsUnlocked());
    } catch {
      return [];
    }
  }

  findActiveWriterConflict(canonicalRoot, { excludeKey = null } = {}) {
    const wanted = canonicalRootKey(canonicalRoot);
    if (!wanted) return null;
    try {
      for (const [key, entry] of Object.entries(this._readLiveSlotsUnlocked())) {
        if (excludeKey && key === excludeKey) continue;
        if (!entry.isWriter) continue;
        if (canonicalRootKey(entry.checkoutRoot) === wanted) return entry;
      }
    } catch { /* ignore */ }
    return null;
  }

  stats() {
    const globalSlots = this.listGlobalSlots();
    let max;
    try { max = this.max(); } catch { max = null; }
    return {
      active: globalSlots.length,
      localActive: this.localActive.size,
      max,
      queued: this.waiters.length,
      pendingReleases: this.pendingReleases.size,
    };
  }

  // ---------- locked mutation path ----------

  _readLiveSlotsLocked() {
    const state = readJsonState(this.slotsFile);
    if (state.status === "corrupt" || state.status === "unreadable") {
      throw Object.assign(
        new Error(`Slot registry ${this.slotsFile} is ${state.status}; refusing to mutate (fail closed). Remove it manually if no workers are running.`),
        { code: "SLOTS_CORRUPT", cause: state.error },
      );
    }
    const raw = state.value;
    const slots = raw?.slots && typeof raw.slots === "object" ? { ...raw.slots } : {};
    let pruned = state.status === "bak";
    for (const [k, entry] of Object.entries(slots)) {
      if (!entry || !isPidAlive(entry.pid)) {
        delete slots[k];
        pruned = true;
      }
    }
    return { slots, pruned };
  }

  _writeSlotsLocked(slots) {
    writeJsonAtomic(this.slotsFile, { schemaVersion: 1, slots, updatedAt: new Date().toISOString() });
  }

  /** Pure claim evaluation against an in-memory slot map. Mutates `slots` on success. */
  _evaluateClaim(slots, entry, cap) {
    const existing = slots[entry.key];
    if (existing && existing.pid === process.pid) return { claimed: true, reason: null, refreshed: true };
    // Never overwrite another live PID's lease for the same key (dead PIDs were already pruned).
    if (existing) return { claimed: false, reason: "key_leased_by_other_process" };
    if (Object.keys(slots).length >= cap) return { claimed: false, reason: "global_capacity" };
    if (entry.serializeDir) {
      const dirKey = canonicalRootKey(entry.serializeDir);
      for (const [k, s] of Object.entries(slots)) {
        if (k !== entry.key && s.isWriter && canonicalRootKey(s.serializeDir) === dirKey) {
          return { claimed: false, reason: "serialized_non_git_writer" };
        }
      }
    }
    if (entry.isWriter && !entry.allowSharedCheckout && entry.checkoutRoot) {
      const rootKey = canonicalRootKey(entry.checkoutRoot);
      for (const [k, s] of Object.entries(slots)) {
        if (k !== entry.key && s.isWriter && canonicalRootKey(s.checkoutRoot) === rootKey) {
          return { claimed: false, reason: "writer_checkout_conflict" };
        }
      }
    }
    slots[entry.key] = {
      key: entry.key,
      pid: process.pid,
      swarmId: entry.swarmId || null,
      name: entry.name || null,
      isWriter: Boolean(entry.isWriter),
      allowSharedCheckout: Boolean(entry.allowSharedCheckout),
      checkoutRoot: entry.checkoutRoot || null,
      serializeDir: entry.serializeDir || null,
      startedAt: new Date().toISOString(),
    };
    return { claimed: true, reason: null, refreshed: false };
  }

  /**
   * Plans pending releases against `slots` without clearing `this.pendingReleases` yet.
   * Caller must only delete `settled` from `this.pendingReleases` AFTER `_writeSlotsLocked` succeeds.
   */
  _planPendingReleasesLocked(slots) {
    let changed = false;
    const settled = [];
    for (const k of this.pendingReleases) {
      settled.push(k);
      if (this.localActive.has(k)) continue; // re-acquired since: release is obsolete
      if (slots[k] && slots[k].pid === process.pid) {
        delete slots[k];
        changed = true;
      }
    }
    return { changed, settled };
  }

  _tryClaim(entry, { waitMs = LOCK_WAIT_MS } = {}) {
    return withFileLock(this.lockPath, () => {
      const { slots, pruned } = this._readLiveSlotsLocked();
      const pending = this._planPendingReleasesLocked(slots);
      let dirty = pending.changed || pruned;
      const res = this._evaluateClaim(slots, entry, this.max());
      if (res.claimed && !res.refreshed) dirty = true;
      if (dirty) this._writeSlotsLocked(slots);
      for (const k of pending.settled) this.pendingReleases.delete(k);
      if (res.claimed) this.localActive.add(entry.key);
      return { claimed: res.claimed, reason: res.reason };
    }, { waitMs });
  }

  /**
   * Batched drain: ONE lock acquisition per drain cycle. Grants FIFO up to cap and stops at the
   * first capacity refusal; entries blocked only by per-directory/checkout exclusion are skipped
   * so later independent waiters can still proceed.
   */
  _drainLocked(waiters) {
    return withFileLock(this.lockPath, () => {
      const { slots, pruned } = this._readLiveSlotsLocked();
      const pending = this._planPendingReleasesLocked(slots);
      let dirty = pending.changed || pruned;
      const cap = this.max();
      const granted = [], reasons = new Map();
      let full = false;
      for (const entry of waiters) {
        if (entry.signal?.aborted) continue;
        if (full) { reasons.set(entry, "global_capacity"); continue; }
        const res = this._evaluateClaim(slots, entry, cap);
        if (res.claimed) {
          if (!res.refreshed) dirty = true;
          granted.push(entry);
        } else {
          if (res.reason === "global_capacity") full = true;
          reasons.set(entry, res.reason);
        }
      }
      if (dirty) this._writeSlotsLocked(slots);
      for (const k of pending.settled) this.pendingReleases.delete(k);
      for (const entry of granted) this.localActive.add(entry.key);
      return { granted, reasons };
    }, { waitMs: DRAIN_LOCK_WAIT_MS });
  }

  acquire(key, signal, meta = {}) {
    if (signal?.aborted) return Promise.reject(new Error("Aborted"));
    const descriptor = { key, ...meta };
    let initialReason = "global_capacity", attempted = false;
    if (!this.waiters.length) {
      attempted = true;
      try {
        const attempt = this._tryClaim(descriptor);
        if (attempt.claimed) return Promise.resolve();
        initialReason = attempt.reason || initialReason;
      } catch (err) {
        // Transient lock contention / corrupt registry: queue and retry instead of aborting the turn.
        initialReason = errorReason(err);
      }
    }
    return new Promise((resolve, reject) => {
      const entry = {
        ...descriptor,
        signal,
        reason: initialReason,
        resolve,
        onAbort: () => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          this._syncPollTimer();
          reject(new Error("Aborted"));
        },
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.waiters.push(entry);
      this._syncPollTimer();
      if (!attempted) this.drain();
    });
  }

  _releaseKeys(keys) {
    try {
      withFileLock(this.lockPath, () => {
        const { slots, pruned } = this._readLiveSlotsLocked();
        const pending = this._planPendingReleasesLocked(slots);
        let changed = pending.changed || pruned;
        for (const k of keys) {
          if (this.localActive.has(k)) continue;
          if (slots[k] && slots[k].pid === process.pid) {
            delete slots[k];
            changed = true;
          }
        }
        if (changed) this._writeSlotsLocked(slots);
        for (const k of pending.settled) this.pendingReleases.delete(k);
        for (const k of keys) this.pendingReleases.delete(k);
      });
      return true;
    } catch {
      // Preserve failed releases; retried on the next drain / poll tick / release.
      for (const k of keys) if (!this.localActive.has(k)) this.pendingReleases.add(k);
      this._syncPollTimer();
      return false;
    }
  }

  release(key) {
    this.localActive.delete(key);
    this._releaseKeys([key]);
    this.drain();
  }

  releaseAllLocal() {
    const keys = [...new Set([...this.localActive, ...this.pendingReleases])];
    this.localActive.clear();
    if (keys.length) this._releaseKeys(keys);
    if (!this.waiters.length && !this.pendingReleases.size && this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  queueReasonFor(key) {
    const w = this.waiters.find((entry) => entry.key === key);
    return w ? w.reason : null;
  }

  drain() {
    if (this._draining) { this._drainAgain = true; return; }
    this._draining = true;
    try {
      do {
        this._drainAgain = false;
        this.waiters = this.waiters.filter((w) => !w.signal?.aborted);
        if (!this.waiters.length) {
          if (this.pendingReleases.size) this._releaseKeys([...this.pendingReleases]);
          break;
        }
        let result;
        try {
          result = this._drainLocked(this.waiters);
        } catch (err) {
          const reason = errorReason(err);
          for (const w of this.waiters) w.reason = reason;
          break;
        }
        const grantedSet = new Set(result.granted);
        this.waiters = this.waiters.filter((w) => !grantedSet.has(w) && !w.signal?.aborted);
        for (const w of this.waiters) w.reason = result.reasons.get(w) || w.reason || "global_capacity";
        for (const entry of result.granted) {
          entry.signal?.removeEventListener("abort", entry.onAbort);
          entry.resolve();
        }
      } while (this._drainAgain);
    } finally {
      this._draining = false;
      this._syncPollTimer();
    }
  }

  _syncPollTimer() {
    const needed = this.waiters.length > 0 || this.pendingReleases.size > 0;
    if (needed && !this._pollTimer) {
      this._pollTimer = setInterval(() => this.drain(), POLL_MS);
      this._pollTimer.unref?.();
    } else if (!needed && this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}
