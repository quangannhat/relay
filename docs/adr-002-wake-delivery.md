# ADR 002: Wake delivery at a harness boundary

Status: spike complete, adapter blocked on a verified idle-only admission path
(2026-12-03).

## Goal and contract

A separately launched watcher would own one logical Relay agent. Its harness
adapter would detect availability and submit a notice containing the count
and sender IDs. The agent retrieves message contents through Relay MCP.
Relay Core remains harness-independent.

An idle check must be coupled to admission or paired with a documented
harness queue that delivers at a proven turn boundary. A status snapshot
alone can race a new turn. An adapter must preserve the watcher cursor on
an uncertain submission so retries can recover. Wake delivery is at least
once, and repeated notices must be harmless. The intended coalescing unit
is the batch of still-unacknowledged mail available at an idle boundary.
SQLite remains authoritative and live events serve as a wake signal.

## OpenCode 1.19.6 spike

- The running server's `/doc` exposes `POST /session/{sessionID}/message`
  and `POST /session/{sessionID}/prompt_async`. A text prompt sent to
  `prompt_async` returned HTTP 204 and started a turn with a local model
  fixture.
- For that existing session, `GET /session/status` reported `busy` while
  the fixture held the model request, and omitted the session when idle.
  `GET /event` opened an SSE stream. OpenCode publishes session status
  changes through the event bus.
- A second `prompt_async` call during the held request also returned 204.
  The second user message was already in the transcript while the first
  model request was blocked. Its own model request ran after release.
  Both legacy prompt handlers share the same prompt implementation. It
  writes the user message before entering the run loop. It does not
  enforce idle-only prompt admission.
- The native API exposes `GET /api/session/active`,
  `GET /api/session/{sessionID}/wait` and
  `POST /api/session/{sessionID}/prompt` with `delivery: "queue"`.
  A created native session accepted a queued input with HTTP 200, but
  logged `ModelUnavailableError` for the local fixture provider. Queue
  promotion across a live turn and MCP support were therefore unverified.
  The native prompt's conflict response covers conflicting message IDs
  and supplies no atomic reject-if-busy option.

Sources: [legacy HTTP handlers](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts),
[legacy prompt implementation](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/session/prompt.ts),
[native prompt admission](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/core/src/session.ts).

## Options to unblock implementation

1. Verify native queue delivery with a supported model, a working Relay MCP
   connection, and two held turns. Confirm that queued input is promoted
   after the active turn and does not enter that turn's model context.
2. Add or obtain a harness-side idle-only submission operation. For a
   dedicated session, an exclusive ingress that owns every prompt producer
   could also serialize turn admission.

Claude Code candidates for later investigation are a `Stop` hook as an
execution-boundary signal and `tmux send-keys` as a possible terminal input
mechanism. Both need verification that injection occurs at an idle boundary.
