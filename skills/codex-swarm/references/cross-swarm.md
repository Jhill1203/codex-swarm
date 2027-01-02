# Codex Swarm — Antigravity Native `/swarm` <-> Codex Swarm Federation

Back to [SKILL.md](../SKILL.md).

Coordinate a native Antigravity `/swarm` and a Codex Swarm together safely with zero writes to Antigravity's internal files and strict anti-loop guarantees.

## Architecture & Security Invariants

- **Strictly READ-ONLY on Antigravity**: `server/cross-swarm.mjs` only reads `<appDataDir>/brain/<conversationId>/.system_generated/swarm/` (`board.jsonl`, `members.json`, `swarm.json`, `plan.json`; `appDataDir` defaults to `AGY_APP_DATA_DIR` or `~/.gemini/antigravity`). It **never** writes, creates, or modifies any file in Antigravity's directory.
- **Durable Codex-side state**:
  - `<sessionDir>/native-bridge.json` (atomic with `.bak`): active link config, `inboundCursorSeq`, `mirroredNativeSeqs`, and mirrored ack state.
  - `<sessionDir>/native-outbox.jsonl`: outbound relay entries plus durable `{ type: "ack", upToId, ids, ackedAt }` records so acknowledged entries stay acknowledged across `unlink_native` and re-`link_native` (preventing duplicate relays).
- **Loop-proof protocol & routing envelopes**:
  - Inbound (`sync_native`) passes explicit `routing: { kind: "federation", suppressProseMentions: true, wakeTargets, all }` so incidental prose `@handles` inside mirrored text never misfire. It skips posts with `originSystem: "codex-swarm"`, `[codex-relay:` markers, or existing `[agy:#<seq> @agy:<agent>]` prefixes, and deduplicates via `mirroredNativeSeqs`.
  - Outbound (`enqueueOutbound`) skips `kind: "federated"`, `origin.system === "antigravity"`, `agy:`/`native:` senders, `[agy:#...` prefixes, `[codex-relay:` markers, and duplicate `codexSeq`.

## Cross-Swarm Mention Routing

| Direction | Syntax in Message | Resulting Delivery |
| --- | --- | --- |
| **Antigravity -> Codex** (pulled by `sync_native`) | `@codex:<worker>`, `@cs:<worker>`, `@codex:#<channel>`, `@codex:all`, `@codex:#main`, `[handoff]`, `[codex-sync]` (or all posts when `mirrorAll: true`) | Mirrored onto the Codex board as `agent: "agy:<agent>"` (or `"coordinator"` with `useCoordinatorAgent: true`), `kind: "federated"`, text `[agy:#<seq> @agy:<agent>] <rewritten>` (`@codex:<w>` -> `@<w>`, `@codex:#<ch>` -> `@#<ch>`, `@codex:all`/`@codex:#main` -> `@all`), waking targeted Codex workers. |
| **Codex -> Antigravity** (auto-enqueued to `native-outbox.jsonl`) | `@agy:<worker>`, `@native:<worker>`, `@agy:all`, `@native:all` | Automatically queued in `native-outbox.jsonl` with ready-to-post `relayText`: `@<target> [codex-relay:#<seq> from @<worker>] <message>`. Also immediately wakes `codex_swarm_wait` so the coordinator can relay without polling. |

## Coordinator Federation Workflow

1. **Link the Codex swarm** to the active Antigravity conversation's native `/swarm` (`inboundCursorSeq` initializes to current native `head` unless `fromSeq` is passed, avoiding replay of old posts):
```json
// codex_swarm_ops
{
  "action": "link_native",
  "swarmId": "<codex-swarm-id>",
  "conversationId": "<antigravity-conversation-id>",
  "channel": "main",
  "mirrorAll": false
}
```
   *(Pass `nativeSwarmDir` instead of `conversationId` for a custom path, or `fromSeq: 0` to sync from post `#1`.)*

2. **Sync inbound messages** from Antigravity to Codex:
```json
// codex_swarm_ops
{
  "action": "sync_native",
  "swarmId": "<codex-swarm-id>",
  "compact": true,
  "maxMirrorChars": 2000
}
```
   *(Optional params: `limit`, `mirrorAll`, `channel`, `useCoordinatorAgent`, `compact`, `maxMirrorChars`.)*

3. **Wait & monitor**:
   - Park on `codex_swarm_wait{since}` — it wakes on `@coordinator` posts **and** whenever any Codex worker posts `@agy:<target>` or `@native:<target>`.
   - Inspect live native roster, head, cursor, and pending outbox count via `codex_swarm_ops{action:"native_status", swarmId:"<codex-swarm-id>", compact:true}` (pass `includePosts: true` to include recent native posts).

4. **Relay outbound messages** from Codex to Antigravity using Antigravity's sanctioned `post_message` tool:
```json
// codex_swarm_ops — pull pending entries
{
  "action": "pull_native_outbox",
  "swarmId": "<codex-swarm-id>",
  "compact": true,
  "maxTotalBytes": 12000,
  "limit": 50
}
```
   - For each complete entry (has `relayText` and `!entry.truncated`), call Antigravity's native `post_message` tool with `text: entry.relayText`.
   - For an oversized entry, `pullOutbox` returns a refetch stub with `truncated: true` and no `relayText`. Its ID appears in `refetchIds`, and `nextAfterId` stays before the stub. Fetch the complete entry before relaying or acknowledging it. This example recovers ID 4.
```json
// codex_swarm_ops — recover full oversized outbox entry before relaying
{
  "action": "pull_native_outbox",
  "swarmId": "<codex-swarm-id>",
  "ids": [4],
  "full": true
}
```
   - Acknowledge confirmed relayed entries so they are never duplicated:
```json
// codex_swarm_ops — ack relayed entries
{
  "action": "ack_native_outbox",
  "swarmId": "<codex-swarm-id>",
  "upToId": 3
}
```
   *(Pass `ids: [1, 2]` to acknowledge non-contiguous entries.)*

5. **Direct federated injection** (optional): `codex_post_message` accepts optional `fromAgent` and `originSystem` (e.g. `fromAgent: "auditor-neon"`, `originSystem: "antigravity"`) to attribute an explicit federated post on the Codex board.

6. **Unlink when done**: `codex_swarm_ops{action:"unlink_native", swarmId:"<codex-swarm-id>"}` removes `native-bridge.json` while preserving `native-outbox.jsonl` (including durable ack history).

## Phase A Compact Federation Options (v0.8.1)

To prevent dual-swarm payload amplification without breaking legacy callers:
- `native_status`: supports opt-in `compact: true`, `includePosts` (omit/false for metadata-only snapshots), `maxPostChars`, and `maxTotalBytes`.
- `sync_native`: in `compact: true` mode returns concise `{ nativeSeq, codexSeq, agent, channel }` mappings instead of duplicating full translated bodies; `maxMirrorChars` caps oversized inbound mirrored post previews (pointing to native `#seq`).
- In compact mode, `pull_native_outbox` emits `relayText` once. Page with `afterId`, `includeAcked`, and `limit`. When an entry exceeds `maxPostChars` or the escaped JSON byte budget `maxTotalBytes`, the refetch stub contains at least `{ id, truncated: true, refetchId: id, totalBytes }`. It may include `codexSeq`, `fromAgent`, `acked`, and a `preview` if they fit. Never relay a preview. Use `ids: [id], full: true` for each ID in `refetchIds`. If the stub itself cannot fit, increase `maxTotalBytes` and retry from the same cursor.
- Markdown code-span safety: `parseCrossSwarmMentions`, `translateInboundToCodex`, and `formatRelayText` mask CRLF/LF backtick (```` ``` ````) and tilde (`~~~`) fenced blocks plus inline backtick spans, and `enqueueOutbound` respects `routing.suppressProseMentions` / `kind: "brief"` so quoted handles never leak into outbox relays.

## Dashboard Visibility

Linked swarms display an `AGY` badge (with pending outbox count), a read-only Antigravity Native Swarm card on Overview (live members, head/cursor, outbox count), native `plan.json` fallback when no local Codex plan exists, and `AGY` badges on federated board posts.
