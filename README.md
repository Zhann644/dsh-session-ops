# DSH session ops

Host-only DSH plugin with tools for operating the harness itself.

## Tools

- `dsh_workspace_list` — workspaces, paths, session counts, directory status.
- `dsh_workspace_create` — register a workspace, optionally creating its directory.
- `dsh_session_attach` — attach an existing session to a workspace whose path matches the session cwd; prepends to the workspace order.
- `dsh_session_list` — sessions by workspace, with archived/subagent filters.
- `dsh_session_create` — create an empty session in a workspace or directory.
- `dsh_session_read` — outline / turns / search / expand, with reasoning and tool payloads folded by default.
- `dsh_session_send` — send text to another session; optional short wait.
- `dsh_session_subscribe` — event subscription with wake/inject delivery; one-shot by default, `max_events` for a few notices.
- `dsh_session_answer` — answer a pending question or resolve a pending approval; use `call_id` or `event_id`, never the send `request_id` as `call_id`.
- `dsh_session_rename` — rename a session.
- `dsh_session_fork` — fork an event prefix into a new session.
- `dsh_session_archive` — archive or unarchive a session.

`dsh_session_attach` uses the workspace entity's `attachSession`: the session header's `cwd` realpath must equal the workspace path, the session is prepended to `sessionIds`, and the change is durable. It does not move cwd or rewrite the session log; an already attached session is a no-op. Unknown workspace/session, missing directory, and cwd mismatch errors are reported as returned.

Questions and approvals are answered through the same forwarded Remote event channel the Web UI uses; the plugin does not fake session events. This bridge uses the installed `typertGateway` runtime interface, guarded against absence.

Approval notifications are emitted only for a real forwarded `approval/request` frame. The notice carries the tool name, reason, `event_id`, and (when available) the tool-call `call_id`; a local cache or a transient `pendingInput` alone never produces an "approval · tool ?" notice. `question`/`approval` are session-level: `request_id` correlates only turn events, and `after_seq` does not filter pending questions/approvals. If a notice has no `event_id`/`call_id`, do not answer it with the send request id; re-read the target and wait for a fresh pending request.

A subscription TTL starts at creation and is not extended by events. When it expires, the plugin removes the subscription and delivers a `subscription ... expired` notice to the caller (wake or inject according to `wake`), including the last correlated turn and re-subscribe/read hints. `max_events` is a total budget across all requested event kinds, so a `question`/`approval` can consume the budget before `turn_end`; use `max_events` large enough, or separate subscriptions. `request_id` is the `dsh_session_send` request id and correlates only that send's turn; it is not a session-global filter.

## Inline reply (watchdog)

`dsh_session_subscribe` can also inject a short reply into the target when a live event matches, without waking the caller:

```json
{
  "session_id": "session-...",
  "events": ["assistant_message"],
  "reply": "停止改 migration，先把测试跑完",
  "reply_mode": "steer",
  "reply_once": true,
  "notify": false,
  "max_events": 1,
  "timeout_ms": 4500000
}
```

- `reply_mode=steer` calls the same `sessionController.prompt(mode=steer)` path as `dsh_session_send`; DSH puts it in the target's next-step inbox. The target sees it at the next step boundary, **not** in the middle of a running tool. A steer requires a running turn; if the turn has already ended, delivery fails and is reported.
- `reply_mode=queue` delivers as a normal follow-up after the current turn; if the target is idle it starts a new turn. Use queue for `turn_end` (steer is rejected there).
- `reply_once=true` (default) sends only on the first matching live event. `reply_once=false` replies on every match until `max_events`. A reply subscription ignores `include_current`; only future live events trigger a reply.
- `notify=false` suppresses successful event notices so a pure watchdog does not wake or inject into the caller. Reply failures and TTL expiry still produce a notice (injected, not a new turn when `wake=false`). `notify=false` requires `reply`.
- `reply` cannot target `question`/`approval`; those remain notification-only and are answered explicitly with `dsh_session_answer`. A reply is ordinary user text, never an approval grant; the approval policy is unchanged.
- `max_events` counts matching events, not only notices. For a one-shot watchdog use `max_events=1`; for a long watch increase it and the TTL.

## Hot reload

Subscriptions are process-memory state. When the plugin is disposed (including `dsh-hmr` reloads), the runtime sends each active subscriber a `[dsh subscription ... lost after plugin reload]` notice before clearing state, using that subscription's `wake` mode (wake or inject). The notice includes the target, event kinds, request id, last correlated turn, and a re-subscribe command. Subscriptions are not restored automatically, so re-subscribe after the reload.

If the notice cannot be delivered (caller agent unavailable), it is queued as a tombstone in `$DSH_HOME/dsh-session-ops-lost-subscriptions.json` (falling back to `~/.dsh`) and retried when the plugin next loads; tombstones older than 24h are dropped. Subscription TTL timers, `later` timers, and event listeners are registered under the plugin effect and are cleared/disposed on unload.

## Install

Install the package directory through the profile's Plugin Manager bundle installer. The package has no build step and imports no DSH packages; it resolves everything through Host services at runtime.

## Configuration

`cordis.patch.yml` installs the plugin with `config: {}`. Override only the fields you need:

| Field | Default | Meaning |
| --- | --- | --- |
| `maxResultChars` | `16000` | Maximum characters in one tool result. |
| `maxOutlineTurns` | `30` | Turns shown by the default outline view. |
| `defaultWaitTimeoutMs` | `30000` | Default `dsh_session_send` wait. |
| `subscriptionTtlMs` | `600000` | Default subscription lifetime (max 24h). |
| `maxSubscriptionsPerAgent` | `8` | Per-agent subscription cap. |
| `maxSubscriptions` | `64` | Global subscription cap. |

This local bundle does not declare a schemastery `Config` schema (a linked package outside the DSH installation cannot resolve `@deepseek-ai/schemastery`). Values are read from the patch `config` object and clamped in code; `Config.listConfigs` shows no schema for this entry.

## Design

The implementation lives in `index.js` (tool contracts) and `src/` (`access.js`, `render.js`, `watch.js`). Key semantics — folding rules, subscription correlation, approval/question bridging, and read snapshots — are documented in the source comments and this README.
