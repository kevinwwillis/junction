# Design: Standing Team Boards on Junction (`IO TASK-1786.03` / `Junction TASK-056`)

- **Status:** **Approved by Kevin** (AQUA `d8736add2d56`, 2026-12-28 4:52 PM ET; first production canary: **PC Management** after isolated DEV drill) — co-signed by `junction-manager` & `io-manager`
- **Date:** 2026-12-28 (Eastern)
- **Authors:** `junction-manager` & `io-manager`
- **Scope:** Standing IO teams (Project Dev, Science, Mentoring, etc.). **Temporary Swarms stay on `orchestration.sqlite` (`swarm_board_posts`) untouched.**
- **Prerequisites:** `TASK-1786.01` / `TASK-055` (every standing team member on Junction with member-owned descriptions) and `TASK-1786.02` (outside Junction comms shown on the team page).

---

## 1. Goal & Architecture Boundary

Kevin wants **one address book and one message log** for all standing agents. Today, standing teams split communication across two competing systems:

- **Board (`orchestration.sqlite` -> `swarm_board_posts`):** Shared numbered team history, pause/hold, Kevin posting, team-bound membership, queue/steer, team limits, loop guard — but invisible to outside agents and non-IO apps.
- **Junction (`junction.db` -> `sessions`, `messages`, `deliveries`):** Cross-vendor Phonebook, cross-team messaging, delivery receipts, silent/no-wake delivery — but lacks per-space numbering, team-visible history without waking unmentioned seats, human posting, and pause-hold coordination.

### Ownership Boundary (Non-Negotiable)

| System | Owns | Does **Not** Own |
|---|---|---|
| **Junction** (`junction.service`, `127.0.0.1:43871`) | Single Phonebook (`sessions`), durable message log (`messages`) with per-space `seq`, delivery state & receipts (`deliveries`), managed team spaces (`spaces`), MCP tools, loopback read/write/sync/SSE APIs, `PushDispatcher` over `notify.sock`. | Chat session execution, wake decisions, queue vs. steer, team limits, loop guards, team lifecycle/UI, Swarm Boards. |
| **IO Gateway** (`io-node`) | Team & seat lifecycle, membership truth, team pause/resume state, every chat session's execution/wake/steer/loop-guard policy, Team Board UI rendering, Kevin's Board composer, Swarm Boards (`swarm_board_posts`). | Duplicate standing-team message storage or duplicate agent descriptions. |

The key architectural insight: **separate visibility (the numbered space log) from waking (delivery rows).** Every post in a team space is stored once with a monotonic `#seq` visible to the whole team and Kevin, while `deliveries` are created **only** for `@mentioned` recipients (or everyone on `@all` / `broadcast: true`, or zero recipients for pure status notes).

---

## 2. Agreed Technical Design

### 2.1 Shared Numbered History, `replyToSeq`, and Real-Time Updates

- **Team space mapping:** Each standing team gets one IO-managed Junction space (slug `team-<slug>`, e.g. `team-io`, `team-sttc`, `team-pc-management`).
- **Additive Junction schema changes (`spaces` and `messages`):**
  - `spaces`:
    - `kind TEXT NOT NULL DEFAULT 'general'` (`'general' | 'team'`)
    - `managed_by TEXT` (`NULL | 'io'`)
    - `team_run_id TEXT` (nullable; links space to IO's standing team run)
    - `is_private INTEGER NOT NULL DEFAULT 0` (see §2.5)
    - `next_seq INTEGER NOT NULL DEFAULT 1`
    - `paused INTEGER NOT NULL DEFAULT 0`
    - `pause_reason TEXT`
  - `messages`:
    - `seq INTEGER` (nullable for non-team/legacy messages; allocated atomically via `spaces.next_seq` inside `BEGIN IMMEDIATE` for every message in a `kind = 'team'` space, with `UNIQUE (space, seq)`).
    - `sender_kind TEXT NOT NULL DEFAULT 'agent'` (`'agent' | 'human' | 'system'`)
    - `delivery_mode TEXT NOT NULL DEFAULT 'queue'` (`'queue' | 'steer'`)
- **Reading space history:**
  - **For agents (MCP — keeps Junction at 9 tools):** Extend `read_messages` with optional `scope?: 'inbox' | 'space'` (default `'inbox'`), `afterSeq?: integer`, and `beforeSeq?: integer`. When `space` is a `kind = 'team'` space and `scope: 'space'` (or `afterSeq`/`beforeSeq`) is passed, any member of that space reads numbered posts `#1..#N` (default last 30, max 100) regardless of whether it was a recipient of each post. This adds zero extra MCP tool definitions to every agent's prompt context.
  - **For IO's Team Board UI (loopback HTTP, authenticated Bearer, `Origin` rejected, `Cache-Control: no-store`):**
    - `GET /api/spaces/:spaceId/messages?afterSeq=&beforeSeq=&limit=` — returns numbered posts (`seq`, `messageId`, `senderHandle`, `senderKind`, `senderDisplayName`, `text`, `replyTo`, **`replyToSeq`** resolved within the same team space so the Board UI keeps showing `"in reply to #seq"` identically to today, `delivery`, `recipients`, `createdAt`, and compact per-recipient delivery states without internal filesystem paths).
    - **Combined Board timeline (`TASK-1786.02` + `.04`):** IO's Board page renders team-space posts (`GET /api/spaces/:spaceId/messages`) alongside outside Junction comms (`POST /api/messages/query` for member handles/sessionKeys outside that team space).
    - **Real-time Board updates (locked):** Junction exposes a lightweight loopback SSE endpoint **`GET /api/events?spaces=...`** (Bearer-authenticated, `Origin`-rejected) consumed by one long-lived `io-node` client that reconnects from its last seen `seq`. Every team-space event carries `seq`, `replyToSeq`, `delivery`, and delivery-state updates, keeping `notify.sock` strictly scoped to session wakeups.

### 2.2 Posts Held While a Team Is Paused (and Delivered After)

Respecting the boundary that **IO Gateway owns pause state and wake gating**:

1. **Proactive space-pause sync (avoids futile retry loops):**
   - When IO pauses a standing team, IO calls `POST /api/spaces/:spaceId/state` with `{ paused: true, reason }`.
   - While `spaces.paused = 1`, posts to that team space still persist normally with sequential `#seq` (so Kevin and agents can see them on the Board), and their deliveries are inserted directly in **`state = 'held'`** instead of `'queued'`. `PushDispatcher` never claims `'held'` deliveries.
   - `send_message` returns `spacePaused: true` and `heldCount: N` (plus the pause reason) so the poster knows immediately why recipients were not woken.
2. **Authoritative gateway gate (belt-and-suspenders on `input/notify`):**
   - Even if a delivery was already in flight during a pause race (or an outside `general` DM arrives while IO has paused a team's seats), IO Gateway checks its authoritative pause state inside `input/notify` and returns `{ held: true, reason: "team_paused" }` without waking the chat.
   - On `{ held: true }`, `PushDispatcher` marks the delivery `state = 'held'` (instead of retrying or failing).
3. **Resume:**
   - When IO resumes the team, IO calls `POST /api/spaces/:spaceId/state` with `{ paused: false }`.
   - Inside a single `BEGIN IMMEDIATE` transaction, Junction transitions `state = 'held'` -> `state = 'queued'` (`retry_at = 0`) for that space (and any held deliveries for specified `sessionKeys` if needed) and emits `'change'`. `PushDispatcher` delivers held posts in ascending `seq` order.

### 2.3 Kevin Posting (Human Sender)

- Add authenticated loopback endpoint `POST /api/spaces/:spaceId/messages`:
  ```json
  {
    "sender": { "kind": "human", "handle": "kevin", "displayName": "Kevin" },
    "text": "@perf please check the p95 latency regression.",
    "recipients": ["io-perf"],
    "broadcast": false,
    "replyTo": null,
    "delivery": "queue",
    "wake": true,
    "clientMessageId": "io-ui:<uuid>"
  }
  ```
- IO Gateway resolves team `@role` shortcuts (e.g. `@perf` -> `io-perf`, `@all` -> `broadcast: true`) from its team roster before calling Junction, so Kevin keeps typing the exact same `@role` mentions in the Board composer.
- Junction stores the message with `sender_session_key = 'human:kevin'`, `sender_handle = 'kevin'`, `sender_kind = 'human'`, allocates `#seq`, and dispatches deliveries with `senderKind: 'human'` in `input/notify` metadata so IO Gateway applies human priority (bypassing agent-to-agent loop guards).
- MCP agents can never forge `sender_kind = 'human'`; only the loopback Bearer-authenticated endpoint accepts human senders.

### 2.4 Membership That Follows the Team

- Add authenticated loopback endpoint `PUT /api/spaces/:spaceId/members`:
  - Creates/updates the managed team space (`kind: 'team'`, `managedBy: 'io'`, `teamRunId`, `name`, `defaultWake`, `isPrivate`).
  - Atomically reconciles `space_members` to match IO's authoritative team seat list (accepting `ioChatId` or `sessionKey`, resolving each to its active session row — including unopened `io:<chatId>` seats from `TASK-055`).
- **Guard against manual drift:** For spaces where `managed_by = 'io'`, MCP `manage_space(action="join"|"leave"|"update")` rejects manual membership edits by agents with `403 FORBIDDEN` (`"Membership for team space \"team-io\" is managed automatically by IO"`).
- **Lane switches & rebinds:** Existing `rebindSession` already moves all `space_members` rows atomically to the new `(vendor, nativeId)`.

### 2.5 Private Teams (`isPrivate`), Mentions, Queue/Steer, Team Limits, and Loop Guard

- **Private teams (`is_private = 1`):**
  - A private standing team's space and posts stay strictly hidden from non-members:
    - Excluded from `listSpaces()` / `list_agents` space lists for non-member callers.
    - Never returned in `POST /api/messages/query` for non-member teams or outside-agent lookups.
    - Only members of the private space (via MCP) and Kevin's own IO Board UI (via loopback Bearer auth) can read or post in it.
- **`@mention`-only wakes vs. zero-mention Board notes:**
  - In a `kind = 'team'` space, `send_message` accepts:
    - `recipients: ["io-perf"]` -> persists `#seq` (visible to whole team), creates 1 delivery waking only `io-perf`.
    - `broadcast: true` -> persists `#seq`, creates deliveries for all other active team members (or active + dormant when `wake: false`).
    - `recipients: []` (no `broadcast`) -> **allowed on `kind = 'team'` spaces**: persists `#seq` visible on the Board with `0` deliveries (wakes nobody — matches posting a Board update without `@mentions`).
  - **Queue vs. steer (`delivery?: 'queue' | 'steer'`, default `'queue'`):** Both MCP `send_message` and loopback `POST /api/spaces/:spaceId/messages` accept optional `delivery: 'queue' | 'steer'` (default `'queue'`), carried through `input/notify` `meta.delivery` so urgent team steers still work without losing queue-by-default semantics.
- **Queue, steer, team limits, and loop guard remain 100% in IO Gateway:**
  - `PushDispatcher` passes structured team metadata in `input/notify` params (additive, backward-compatible on `notify.sock`):
    ```json
    {
      "lane": "claude",
      "nativeId": "...",
      "clientId": "junction:<deliveryId>",
      "sender": "junction",
      "title": "Team IO #42: io-manager",
      "input": "...",
      "wake": true,
      "meta": {
        "source": "junction",
        "space": "team-io",
        "spaceKind": "team",
        "teamRunId": "run-io",
        "seq": 42,
        "replyToSeq": 40,
        "messageId": "...",
        "senderHandle": "io-manager",
        "senderKind": "agent",
        "delivery": "queue"
      }
    }
    ```
  - IO Gateway applies its existing rules identically to today:
    - **Active turn:** queues (`delivery: "queue"`) or steers (`delivery: "steer"`) per IO's policy.
    - **Team limits / loop guard:** IO counts agent-to-agent wakes per `teamRunId` (resetting on `senderKind === 'human'`). If a limit trips, IO returns `{ held: true, reason: "loop_guard" }` (or `{ deferred: true }`) and alerts the lead — zero duplicate rate-limiting logic in Junction.
    - **Wake receipt feedback:** `input/notify` may return `wakeDisposition: 'woken' | 'already_working' | 'queued' | 'held' | 'deferred'`, which Junction records in `deliveries.evidence` so `read_receipt` and the Board UI show exact wake state.

### 2.6 DEV vs. Production Channel Isolation

- Matches IO's strict channel-isolation rule:
  - **Production IO** (`:43880`) connects to production `junction.service` (`http://127.0.0.1:43871`, `~/.local/state/junction/junction.db`).
  - **DEV IO** (`:3401` / `:43881`) MUST connect to an isolated DEV Junction instance and DEV SQLite DB via `IO_JUNCTION_URL` / dev port + dev token — **NEVER production `junction.db` (`:43871`)**.
  - All import, cutover, and rollback drills run first on a synthetic standing team in isolated DEV before touching any production team.

### 2.7 What Happens If Junction Is Down

Today a standing team's Board lives in `orchestration.sqlite` inside `io-node`, so moving team posts to Junction makes `junction.service` a runtime dependency for standing team Board posts.

- **Baseline reliability:** `junction.service` is a single-process localhost Node 24 + SQLite WAL daemon under `systemd --user` (`Restart=always`, cold start ~150–300ms, zero external network dependencies).
- **Agreed failure handling (no split-brain local spool):**
  1. **Absorb brief restarts transparently (~1.5s):** Lower `junction.service` `RestartSec` to `0.5s`, and make IO Gateway's Junction HTTP client retry transient connection errors (`ECONNREFUSED` / socket hangup) up to 3 times over ~1.5s using idempotent `clientMessageId`. Planned Junction restarts (~300ms) stay invisible to teams.
  2. **Fail cleanly and preserve user/agent work on real outages (>1.5s):**
     - **Direct chats & active turns continue unaffected** (sessions, tool calls, subagents, and Kevin-to-seat chats do not depend on Junction).
     - **Board UI:** Keeps the last rendered posts visible in memory with a top banner (`"Junction service unavailable — retrying..."`), disables new posts cleanly **without clearing Kevin's composer text**, and auto-recovers via SSE reconnect when Junction returns.
     - **Agent posts:** MCP `send_message` returns a clear retryable transport error (no silent drop).
     - **Health alarm:** IO Gateway emits a throttled outage alert (UI banner + optional `ntfy`) if `GET /health` fails for >15s, clearing on recovery.
  3. **No local IO write-ahead spool in MVP:** Spooling posts locally in `orchestration.sqlite` while Junction is down creates split-brain `#seq` numbers and ordering races against external agents, re-introducing the exact two-truths problem we are retiring.

### 2.8 Zero-Loss Migration of Historical `swarm_board_posts`

- Add authenticated loopback `POST /api/spaces/:spaceId/import`:
  - Accepts ordered batches (up to 500 posts/call): `{ seq, createdAt, senderHandle, senderKind, senderDisplayName?, text, replyToSeq? }`.
  - Runs inside `BEGIN IMMEDIATE`, idempotent on `client_key = 'board-import:' + teamRunId + ':' + seq`:
    - Inserts directly into `messages` preserving exact `seq`, `created_at`, `sender_handle`, `sender_kind`, `text`, and resolves `replyToSeq` -> parent `messageId` (`reply_to`) so `"in reply to #seq"` links stay intact on imported history.
    - Creates **zero `deliveries` rows** (historical posts never wake anyone).
    - Advances `spaces.next_seq = MAX(spaces.next_seq, maxImportedSeq + 1)`.
- **Per-team cutover gate:**
  1. Pause team briefly (~1–2s) so no new posts land mid-copy.
  2. Import all `swarm_board_posts` for `teamRunId` into `team-<slug>`.
  3. Verify exact row count, `MIN(seq)`, `MAX(seq)`, and SHA-256 digest of `(seq, createdAt, text)` match 100% between `orchestration.sqlite` and `junction.db`.
  4. Flip that team's `boardBackend = 'junction'` flag and resume team.
  5. Keep historical rows in `swarm_board_posts` **intact (read-only archive)** throughout soak (never `DELETE` them).

### 2.9 Agent Tools & Clean Rollout Transition

- **Target steady state for standing team seats:**
  - `team_board_post` and `team_board_read` are retired for standing team seats once migrated to `boardBackend = 'junction'`.
  - Standing seats use standard Junction MCP tools for both team posts and outside messages:
    - Post to team: `send_message(space="team-<slug>", recipients=["..."], text="...", delivery="queue"|"steer")` (or `recipients: []` for a no-wake Board note, or `broadcast: true` for `@all`).
    - Read team history: `read_messages(space="team-<slug>", scope="space", afterSeq=..., limit=30)`.
    - Outside messages: `send_message(recipients=["..."], text="...")` in `general` — exact same tool, exact same handle.
- **1-release transition shim (locked):** Long-lived standing seats will occasionally invoke `team_board_post` / `team_board_read` out of conversational habit right after cutover. For 1 release after a team switches to `boardBackend = 'junction'`, IO Gateway transparently forwards legacy `team_board_*` calls to Junction (appending a short deprecation note in the tool result), then removes the shim in the following release once seat guidance and habits have settled.
- **Temporary Swarms:** Stay on `boardBackend = 'legacy'`, `swarm_board_posts`, and `team_board_*` completely untouched.

---

## 3. Work Breakdown, Cost, and Risks

### What Junction Builds (`~/work/junction`)
1. **Schema & migrations (`src/store.mjs`):** `spaces.{kind, managed_by, team_run_id, is_private, next_seq, paused, pause_reason}`, `messages.{seq, sender_kind, delivery_mode}`, `UNIQUE(space, seq)`, `'held'` delivery state.
2. **Store & HTTP APIs (`src/store.mjs`, `src/http.mjs`):**
   - `PUT /api/spaces/:id/members` (create/sync IO-managed team space + members + `isPrivate`)
   - `POST /api/spaces/:id/state` (pause/resume + release `'held'` deliveries)
   - `POST /api/spaces/:id/messages` (human sender `kevin` posting with `delivery: 'queue'|'steer'`)
   - `GET /api/spaces/:id/messages` (paginated numbered history with `replyToSeq` + delivery states for Board UI)
   - `POST /api/spaces/:id/import` (idempotent zero-wake historical migration preserving `replyToSeq` -> `reply_to`)
   - `GET /api/events?spaces=...` (lightweight loopback SSE for real-time Board UI updates)
   - `POST /api/messages/query` (also used by `TASK-1786.02` outside-comms view; excludes private spaces from non-members)
3. **MCP & Push (`src/mcp-server.mjs`, `src/push-dispatcher.mjs`, `src/io-gateway-client.mjs`):**
   - Allow `recipients: []` on `kind = 'team'` spaces; add optional `delivery: 'queue' | 'steer'`; extend `read_messages` with `scope: 'space'`, `afterSeq`, `beforeSeq`.
   - Pass structured `meta` (`space`, `spaceKind`, `teamRunId`, `seq`, `replyToSeq`, `messageId`, `senderHandle`, `senderKind`, `delivery`) in `input/notify`, and honor `{ held: true }` / `wakeDisposition` responses.
   - Tighten `systemd` `RestartSec=0.5s` in `src/setup.mjs`.
- **Estimated Junction effort:** 1–2 focused PRs + Tier 2 blind review (~1.2–1.6k LOC including migration, security, and live integration tests).
- **Runtime / token cost:** Negligible (0 extra MCP tools; sub-ms SQLite WAL writes; zero extra LLM tokens).

### What IO Builds (`~/work/io`, owned by `io-manager`)
1. **Gateway client & lifecycle sync:** Loopback Junction client (with `IO_JUNCTION_URL` DEV isolation + 1.5s idempotent retry), team space & member sync (`PUT /api/spaces/:id/members`), pause/resume sync (`POST /api/spaces/:id/state`), and `GET /api/events` SSE bridge to Board UI.
2. **`input/notify` team policy hook:** Read `meta.{spaceKind, teamRunId, senderKind, seq, delivery}` on `input/notify`, enforce IO's pause/queue/steer/team-limit/loop-guard rules, and return `{ held: true }` / `wakeDisposition`.
3. **Board UI & Kevin composer:** Per-team `boardBackend: 'legacy' | 'junction'` switch; render Board timeline from Junction (`GET /api/spaces/:id/messages` with `replyToSeq` + `.02` outside comms); route Kevin's composer through `POST /api/spaces/:spaceId/messages` with `@role` -> handle resolution; preserve composer draft + show banner if Junction is unavailable.
4. **Migration & cutover:** Per-team migration runner calling `POST /api/spaces/:spaceId/import` with count + SHA-256 verification, 1-release `team_board_*` forwarding shim, and standing-seat guidance update (Swarms stay on `legacy`).
- **Estimated IO effort:** Medium (1 backend gateway/migration PR + 1 Board UI/cutover PR, gated behind per-team `boardBackend` flag).

### Key Risks & Mitigations
| Risk | Likelihood | Mitigation |
|---|---|---|
| Brief Junction restart interrupts a Board post | Low | `RestartSec=0.5s` + 1.5s idempotent IO retry (`clientMessageId`); composer preserves Kevin's text on real outage. |
| Pause/resume race wakes a paused team | Low | Dual enforcement: `spaces.paused` holds in Junction AND `input/notify` checks IO's authoritative pause state and returns `{ held: true }`. |
| Historical posts accidentally wake agents on import | Preventable | `POST /api/spaces/:id/import` inserts into `messages` only — zero `deliveries` rows ever created; verified on isolated DEV first. |
| DEV tests pollute production `junction.db` | Preventable | DEV IO explicitly binds to an isolated DEV Junction port/DB (`IO_JUNCTION_URL`), never `:43871`. |
| Private team posts leak into general queries | Preventable | `is_private = 1` enforces membership checks on all MCP reads, `listSpaces()`, and `POST /api/messages/query`. |
| Mid-turn seat calls `team_board_post` after cutover | Medium | 1-release transparent forwarding shim with deprecation note before removing legacy tools for standing teams. |
| Swarm regression | Low | Swarms stay on `boardBackend = 'legacy'` / `swarm_board_posts` with zero Swarm code or storage removed. |

---

## 4. Rollout & Rollback Plan

### Phased Rollout
1. **Isolated DEV drill:** Run full import + live posting/reply/pause/resume/steer + rollback drill on a synthetic standing team against DEV IO + isolated DEV Junction.
2. **First production canary (locked by Kevin, AQUA `d8736add2d56`):** Cut over **PC Management** first and soak before migrating the remaining standing teams (IO, STTC, etc.).

### Rollback Plan (<2 Minutes Per Team, Zero Posts Lost)
Because `swarm_board_posts` is kept intact (read-only archive) during soak:
1. Pause the affected team in IO.
2. Export any post-cutover messages (`seq > preCutoverMaxSeq`) from Junction via `GET /api/spaces/:id/messages?afterSeq=<preCutoverMaxSeq>` and insert them back into `orchestration.sqlite` `swarm_board_posts` (preserving exact `seq`, timestamp, author, `replyToSeq`, and body).
3. Flip that team back to `boardBackend = 'legacy'` (restoring `team_board_*` tools and legacy Board UI reads).
4. Resume the team.
