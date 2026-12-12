# DSH session ops

Host-only DSH plugin with tools for operating the harness itself.

## Tools

- `dsh_workspace_list` — workspaces, paths, session counts, directory status.
- `dsh_workspace_create` — register a workspace, optionally creating its directory.
- `dsh_session_list` — sessions by workspace, with archived/subagent filters.
- `dsh_session_create` — create an empty session in a workspace or directory.
- `dsh_session_read` — outline / turns / search / expand, with reasoning and tool payloads folded by default.
- `dsh_session_send` — send text to another session; optional short wait.
- `dsh_session_subscribe` — event subscription with wake/inject delivery; one-shot by default, `max_events` for a few notices.
- `dsh_session_answer` — answer a pending question or resolve a pending approval; use `call_id` or `event_id`, never the send `request_id` as `call_id`.
- `dsh_session_rename` — rename a session.
- `dsh_session_fork` — fork an event prefix into a new session.
- `dsh_session_archive` — archive or unarchive a session.

Questions and approvals are answered through the same forwarded Remote event channel the Web UI uses; the plugin does not fake session events. This bridge uses the installed `typertGateway` runtime interface, guarded against absence.

Approval notifications are emitted only for a real forwarded `approval/request` frame. The notice carries the tool name, reason, `event_id`, and (when available) the tool-call `call_id`; a local cache or a transient `pendingInput` alone never produces an "approval · tool ?" notice. `question`/`approval` are session-level: `request_id` correlates only turn events, and `after_seq` does not filter pending questions/approvals. If a notice has no `event_id`/`call_id`, do not answer it with the send request id; re-read the target and wait for a fresh pending request.

A subscription TTL starts at creation and is not extended by events. When it expires, the plugin removes the subscription and delivers a `subscription ... expired` notice to the caller (wake or inject according to `wake`), including the last correlated turn and re-subscribe/read hints. `max_events` is a total budget across all requested event kinds, so a `question`/`approval` can consume the budget before `turn_end`; use `max_events` large enough, or separate subscriptions. `request_id` is the `dsh_session_send` request id and correlates only that send's turn; it is not a session-global filter.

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
