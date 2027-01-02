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

Use `codex_swarm_ops` for the following requests. Specify the Codex `swarmId` on each call when handling several swarms. Outbox IDs belong to one Codex swarm and differ from board sequence numbers. [Switching the dashboard view](tools-and-telemetry.md#switch-swarms) leaves the link and cursors intact.

### Link and sync

Link the active Antigravity conversation. The default cursor starts at the current native head. Set `fromSeq: 0` to include earlier posts or pass `nativeSwarmDir` in place of `conversationId` for a custom location.

```json
{
  "action": "link_native",
  "swarmId": "<codex-swarm-id>",
  "conversationId": "<antigravity-conversation-id>",
  "channel": "main",
  "mirrorAll": false
}
```

Sync new mentions. Optional fields include `limit`, `mirrorAll`, `channel`, `useCoordinatorAgent`, `compact`, `maxMirrorChars`, `maxPostChars` and `maxTotalBytes`.

```json
{
  "action": "sync_native",
  "swarmId": "<codex-swarm-id>",
  "compact": true,
  "maxMirrorChars": 2000
}
```

- Park on `codex_swarm_wait{since}` for `@coordinator` posts and outbound `@agy:` or `@native:` mentions. Use an ordinary board wait for relays. [Wave barriers](tools-and-telemetry.md#wait-for-a-wave) track worker outcomes.
- Inspect the native roster, head, cursor and pending count with `native_status` and `compact: true`. Add `includePosts: true` for recent native posts.

### Batch outbound relays

In v0.8.4, `batch_pull_outbox` fetches one page of pending relays without sending or acknowledging them. The example shows the defaults.

```json
{
  "action": "batch_pull_outbox",
  "swarmId": "<codex-swarm-id>",
  "afterId": 0,
  "limit": 50,
  "maxPostChars": 2000,
  "maxTotalBytes": 8000
}
```

| Option | How it limits the page |
| --- | --- |
| `afterId` | Nonnegative integer. Selects pending IDs strictly greater than this cursor. |
| `limit` | 1–500 entries before applying the byte budget. |
| `maxPostChars` | Positive integer. Caps each formatted `relayText`, including the routing prefix. |
| `maxTotalBytes` | UTF-8 byte budget for the JSON `entries` array, including escaping, brackets and separators. The response metadata is separate. Increase the budget if even a stub cannot fit. |

The result includes `swarmId`, a one-line `digest`, `totalPending`, `headId`, `ackedOutboxUpToId`, `entries`, `confirmAckIds`, `refetchIds`, `nextAfterId` and `hasMore`. `renderedBytes` measures the returned array, `truncatedCount` counts stubs and `droppedCount` counts rows deferred from this page.

A complete entry is `{ id, relayText }`. The original `text` is omitted. An entry too large for its own page or over the character cap becomes `{ id, truncated: true, refetchId, totalBytes }`. Entries that fit on a fresh page but exceed the remaining budget wait for that page.

1. For each complete entry, send `entry.relayText` unchanged using Antigravity's native `post_message`. `confirmAckIds` lists the complete entries. Keep only the IDs the destination confirms.
2. For each ID in `refetchIds`, use `pull_native_outbox` with `ids` and `full: true`. Skip already acknowledged entries. Relay only the complete text. Never send or acknowledge a stub or preview.
3. Use `ack_native_outbox` with the confirmed `ids`. Use `upToId` only when **every** entry through that ID has been delivered. Acknowledgements persist across unlinking and relinking.
4. While `hasMore` is true, resume with `afterId: nextAfterId` after confirming deliveries. This cursor stops before the first stub. If a delivery failed, retry from the previous cursor or `0` so the failed ID remains visible. Previously acknowledged IDs are skipped.

**Example with a gap.** A page has IDs 7, 8 and 9, with `confirmAckIds: [7,9]`, `refetchIds: [8]` and `nextAfterId: 7`. If the destination confirmed both complete posts, acknowledge just those two.

```json
{ "action": "ack_native_outbox", "swarmId": "<codex-swarm-id>", "ids": [7, 9] }
```

Refetch ID 8 separately. After successful native delivery, acknowledge `ids: [8]`. Using `upToId: 9` before this step would silently skip 8.

```json
{ "action": "pull_native_outbox", "swarmId": "<codex-swarm-id>", "ids": [8], "full": true, "compact": true }
```

### Attribution and unlinking

For direct attribution on the Codex board, `codex_post_message` accepts `fromAgent` and `originSystem`, for example `fromAgent: "auditor-neon"` and `originSystem: "antigravity"`. To disconnect, call `codex_swarm_ops{action:"unlink_native", swarmId:"<codex-swarm-id>"}`. This removes `native-bridge.json` and keeps the outbox and its acknowledgement history.

## Phase A Compact Federation Options (v0.8.1)

To prevent dual-swarm payload amplification without breaking legacy callers:
- `native_status` supports `compact`, `includePosts`, `maxPostChars` and `maxTotalBytes`. Omitting `includePosts` includes recent posts in full mode and omits them in compact mode.
- `sync_native`: in `compact: true` mode returns concise `{ nativeSeq, codexSeq, agent, channel }` mappings instead of duplicating full translated bodies; `maxMirrorChars` caps oversized inbound mirrored post previews (pointing to native `#seq`).
- In compact mode, `pull_native_outbox` emits `relayText` once. Page with `afterId`, `includeAcked`, and `limit`. When an entry exceeds `maxPostChars` or the escaped JSON byte budget `maxTotalBytes`, the refetch stub contains at least `{ id, truncated: true, refetchId: id, totalBytes }`. It may include `codexSeq`, `fromAgent`, `acked`, and a `preview` if they fit. Never relay a preview. Use `ids: [id], full: true` for each ID in `refetchIds`. If the stub itself cannot fit, increase `maxTotalBytes` and retry from the same cursor.
- Markdown code-span safety: `parseCrossSwarmMentions`, `translateInboundToCodex`, and `formatRelayText` mask CRLF/LF backtick (```` ``` ````) and tilde (`~~~`) fenced blocks plus inline backtick spans, and `enqueueOutbound` respects `routing.suppressProseMentions` / `kind: "brief"` so quoted handles never leak into outbox relays.

## Dashboard Visibility

Linked swarms display an `AGY` badge (with pending outbox count), a read-only Antigravity Native Swarm card on Overview (live members, head/cursor, outbox count), native `plan.json` fallback when no local Codex plan exists, and `AGY` badges on federated board posts.
