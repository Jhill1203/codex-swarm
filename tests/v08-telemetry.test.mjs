import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  TELEMETRY_SCHEMA_VERSION,
  compactHistoricalLogs,
  formatTelemetrySummary,
  recordOpTelemetry,
  recordRuntimeTurnTelemetry,
  sanitizeErrorMessage,
  summarizeTelemetry,
  telemetryDir,
} from "../server/telemetry.mjs";

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "csw-v08-tel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const iso = (offsetMs) => new Date(Date.now() - 60_000 + offsetMs).toISOString();

test("schema version bumped to 3", () => {
  assert.equal(TELEMETRY_SCHEMA_VERSION, 3);
});

test("delta usage records are summed directly", (t) => {
  const dataDir = tempDataDir(t);
  for (let turn = 1; turn <= 3; turn++) {
    recordRuntimeTurnTelemetry(dataDir, {
      swarmId: "s1", workerName: "w", turn, threadId: "th1", finishedAt: iso(turn * 1000),
      usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
      cumulativeUsage: { inputTokens: 100 * turn, outputTokens: 10 * turn },
      usageIsDelta: true, modelProvider: "openai", compress: false,
    });
  }
  const s = summarizeTelemetry(dataDir, { days: 1 });
  assert.equal(s.tokens.inputTokens, 300);
  assert.equal(s.tokens.cachedTokens, 150);
  assert.equal(s.tokens.outputTokens, 30);
  assert.deepEqual(s.providers, { openai: 3 });
  assert.deepEqual(s.providerTokens.openai, { turns: 3, inputTokens: 300, outputTokens: 30 });
  const rec = JSON.parse(fs.readFileSync(path.join(telemetryDir(dataDir), fs.readdirSync(telemetryDir(dataDir))[0]), "utf8").split("\n")[0]);
  assert.equal(rec.usageIsDelta, true);
  assert.deepEqual(rec.cumulativeUsage, { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 });
});

test("legacy cumulative runtime records are de-duplicated per thread", (t) => {
  const dataDir = tempDataDir(t);
  const cum = [[100, 10], [250, 25], [400, 40], [30, 3]]; // last one resets (new baseline)
  cum.forEach(([inp, out], i) => {
    recordRuntimeTurnTelemetry(dataDir, {
      swarmId: "s1", workerName: "w", turn: i + 1, threadId: "th1", finishedAt: iso((i + 1) * 1000),
      usage: { input_tokens: inp, output_tokens: out }, compress: false,
    });
  });
  // Different thread for another worker: independent baseline.
  recordRuntimeTurnTelemetry(dataDir, {
    swarmId: "s1", workerName: "x", turn: 1, threadId: "th2", finishedAt: iso(5000),
    usage: { input_tokens: 70, output_tokens: 7 }, modelProvider: "anthropic", compress: false,
  });
  // Legacy exec ledger record (recordTurnTelemetry shape: no backend/harness) is per-turn.
  fs.appendFileSync(path.join(telemetryDir(dataDir), `turns-${new Date().toISOString().slice(0, 10)}.jsonl`),
    `${JSON.stringify({ source: "ledger", ts: iso(6000), swarmId: "s0", workerName: "old", turn: 2, mode: "resume", usage: { input_tokens: 5, output_tokens: 1 } })}\n`);
  const s = summarizeTelemetry(dataDir, { days: 1 });
  // th1: 100 + 150 + 150 + 30 (reset) = 430; th2: 70; legacy: 5
  assert.equal(s.tokens.inputTokens, 430 + 70 + 5);
  assert.equal(s.tokens.outputTokens, 43 + 7 + 1);
  assert.equal(s.providerTokens.unset.turns, 5);
  assert.equal(s.providerTokens.unset.inputTokens, 435);
  assert.deepEqual(s.providerTokens.anthropic, { turns: 1, inputTokens: 70, outputTokens: 7 });
});

test("slotGrantedAt drives queueDelayMs/durationMs; policyBlocked + errorMessage recorded", (t) => {
  const dataDir = tempDataDir(t);
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  const at = (ms) => new Date(base + ms).toISOString();
  const secret = `hf_${"A".repeat(30)}`;
  const entry = recordRuntimeTurnTelemetry(dataDir, {
    swarmId: "s1", workerName: "w", queuedAt: at(0), startedAt: at(100), slotGrantedAt: at(2000),
    finishedAt: at(7000), outcome: "failed", errorKind: "policy_blocked", policyBlocked: true,
    errorMessage: `token ${secret} ${"x".repeat(500)}`, compress: false,
  });
  assert.equal(entry.queueDelayMs, 2000);
  assert.equal(entry.durationMs, 5000);
  assert.equal(entry.slotGrantedAt, at(2000));
  assert.equal(entry.policyBlocked, true);
  assert.equal(entry.errorMessage.length, 240);
  assert.ok(!entry.errorMessage.includes(secret));
  assert.ok(entry.errorMessage.startsWith("token [REDACTED] x"));

  const fallback = recordRuntimeTurnTelemetry(dataDir, {
    swarmId: "s1", workerName: "w", turn: 2, queuedAt: at(0), startedAt: at(100), finishedAt: at(1100), compress: false,
  });
  assert.equal(fallback.queueDelayMs, 100);
  assert.equal(fallback.durationMs, 1000);
  assert.equal(fallback.errorMessage, null);
  assert.equal(fallback.usageIsDelta, false);

  const s = summarizeTelemetry(dataDir, { days: 0 });
  assert.equal(s.policyBlocked, 1);
  assert.equal(s.errorKinds.policy_blocked, 1);
  assert.match(formatTelemetrySummary(s), /policyBlocked=1/);
});

test("op errorMessage truncation/redaction and wireBytes", (t) => {
  const dataDir = tempDataDir(t);
  assert.equal(sanitizeErrorMessage(null), null);
  assert.equal(sanitizeErrorMessage("y".repeat(300)).length, 240);
  recordOpTelemetry(dataDir, { tool: "codex_swarm", durationMs: 5, ok: false, errorCode: "E", errorMessage: `bad hf_${"b".repeat(25)}`, wireBytes: 120 });
  recordOpTelemetry(dataDir, { tool: "codex_swarm", durationMs: 5, ok: false, errorMessage: `bad hf_${"c".repeat(25)}` });
  recordOpTelemetry(dataDir, { tool: "codex_swarm", durationMs: 5, ok: true, errorMessage: "ignored", wireBytes: 80 });
  const lines = fs.readFileSync(path.join(telemetryDir(dataDir), fs.readdirSync(telemetryDir(dataDir))[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].errorMessage, "bad [REDACTED]");
  assert.equal(lines[0].wireBytes, 120);
  assert.ok(!("wireBytes" in lines[1]));
  assert.ok(!("errorMessage" in lines[2]));
  const s = summarizeTelemetry(dataDir, { days: 1 });
  assert.deepEqual(s.ops.errorMessages, { "bad [REDACTED]": 2 });
  assert.equal(s.ops.wireBytes, 200);
  assert.equal(s.counts.opErrors, 2);
});

test("compactHistoricalLogs gzips aged ops files and summarize still reads them", (t) => {
  const dataDir = tempDataDir(t);
  const tDir = telemetryDir(dataDir);
  fs.mkdirSync(tDir, { recursive: true });
  const oldOps = path.join(tDir, "ops-2020-01-01.jsonl");
  const rows = [];
  for (let i = 0; i < 50; i++) {
    rows.push(JSON.stringify({ ts: "2020-01-01T00:00:00.000Z", tool: "swarm_dashboard", ok: i % 10 !== 0, errorMessage: i % 10 === 0 ? "boom" : undefined, durationMs: i, responseBytes: 10 }));
  }
  fs.writeFileSync(oldOps, `${rows.join("\n")}\n`);
  const turnsFile = path.join(tDir, "turns-2020-01-01.jsonl");
  fs.writeFileSync(turnsFile, `${JSON.stringify({ ts: "2020-01-01T00:00:00.000Z", swarmId: "s", workerName: "w", turn: 1, note: "y".repeat(4000) })}\n`);
  recordOpTelemetry(dataDir, { tool: "codex_swarm", durationMs: 1 }); // today's file: must stay raw

  const dry = compactHistoricalLogs(dataDir, { minBytes: 256, dryRun: true });
  assert.equal(dry.opsCompressed, 1);
  assert.ok(fs.existsSync(oldOps));

  const res = compactHistoricalLogs(dataDir, { minBytes: 256 });
  assert.equal(res.opsScanned, 2);
  assert.equal(res.opsCompressed, 1);
  assert.equal(res.compressed, 0);
  assert.ok(res.rawBytes > 0 && res.savedBytes > 0);
  assert.ok(!fs.existsSync(oldOps));
  assert.ok(fs.existsSync(`${oldOps}.gz`));
  assert.ok(fs.existsSync(turnsFile), "turns ledgers are never compacted");
  const today = `ops-${new Date().toISOString().slice(0, 10)}.jsonl`;
  assert.ok(fs.existsSync(path.join(tDir, today)));

  const s = summarizeTelemetry(dataDir, { days: 0 });
  assert.equal(s.counts.ops, 51);
  assert.equal(s.counts.opErrors, 5);
  assert.equal(s.ops.errorMessages.boom, 5);

  const skip = compactHistoricalLogs(dataDir, { minBytes: 256, includeOps: false });
  assert.equal(skip.opsScanned, 0);
});
