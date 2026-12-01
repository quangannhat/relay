# ADR 001: Durable communication beside task coordination

Status: accepted and implemented (2026-11-30)

## Context and decision

Relay currently has one SQLite-owning daemon, Effect RPC over a Unix socket,
Effect MCP and a task-board TUI. `Coordination` owns task operations and
publishes task-shaped events through PubSub after SQLite commits. Task events
require a task ID, so they cannot represent independent conversations.

Keep task APIs and storage unchanged. Add a `Communication` Effect service,
backed by the same daemon-owned SQLite store, with separate agents, sessions,
immutable messages, mutable delivery state, and durable lifecycle events.
Expose bounded inbox and history through RPC and explicit MCP tools. Do not
make a task, repository, model, or harness mandatory for messaging.

## Protocol and lifecycle

- A logical `agentId` is caller-chosen and durable; registration creates a new
  execution `sessionId`. Re-registering a known ID reconnects it. Local
  session IDs are bearer capabilities, not remote authentication.
- A direct message has a server-generated ID and trace ID, sender, recipient,
  kind (`message`, `request`, `reply`), JSON payload, optional `replyTo`,
  optional correlation ID, and creation timestamp. A reply must reference a
  request addressed to its sender; the server derives its trace/correlation
  from that request rather than trusting the caller.
- One mailbox row per message tracks `pending` or `acknowledged`. Sending
  atomically saves content, mailbox state, and a `MessagePersisted` event.
  Acknowledging atomically changes state and emits `MessageAcknowledged`.
  The first reply emits `RequestResolved` for its parent in the same transaction;
  later replies remain possible and retain the same correlation.
- A send or reply can carry an optional idempotency key. SQLite scopes the
  key to the durable sender identity and commits it with the message,
  mailbox row, and events. Equivalent retries return the original message
  without writing another event or waking inbox waiters. Reusing the key
  for a different recipient, type, reply target, or JSON payload conflicts.
  This works across sessions and restarts. Callers must retain the key
  before attempting a write whose outcome may be uncertain.
- Inbox retrieval is ordered by durable insertion sequence, bounded, and repeatable until
  explicit acknowledgement. History and lifecycle events are cursor-based
  and bounded for human inspection; message lookup exposes immutable content.
  JSON payloads are limited to 65,536 characters. Disconnection does not
  remove unread mail.
- Concurrent reads and waits can return the same pending message. Retrieval
  leaves mailbox state unchanged and supplies no proof of processing.
  Processing happens in the recipient. Acknowledgement is an explicit,
  atomic update that clears the message for all sessions of the recipient.
  The first acknowledgement succeeds and subsequent acknowledgements return
  false. Stable IDs let consumers deduplicate their own work. Keyed write
  retries and acknowledgement do not guarantee exactly-once processing.

## Boundaries and risks

The store is the source of truth; live notification is an optimization, never
the recovery channel. The inbox wait subscribes before its initial durable read.
It coalesces post-commit wake-up signals in a one-slot sliding buffer and
queries SQLite again on each wake-up using the original mailbox cursor. `get_events` and task
subscriptions are currently unbounded; task completion through `updateTask`
can bypass dependent unblocking; tasks created with completed dependencies
can remain blocked; task ownership is not reclaimed. These are existing task
risks, not prerequisites for the communication slice.

The installed Effect MCP integration does not implement resource
subscribe/unsubscribe. MCP offers explicit inbox reads (level 1) and a bounded,
cancellable inbox wait (level 2). Harness adapters must own any level 3
execution-boundary delivery. The core must not interpret messages as instructions or invoke
shell commands. No external telemetry service is required.

## Roadmap completion

| Stage | Delivered and verified |
| --- | --- |
| 1. Communication primitives | Durable agents and sessions, direct messages, requests, replies, and explicit acknowledgement in SQLite. |
| 2. Delivery and recovery | Typed daemon RPC and MCP, cancellable inbox waits, and restart tests that recover unread mail. |
| 3. Cross-harness exchange | OpenCode and Claude Code selected Relay tools through their real MCP clients and exchanged a correlated request and reply using a local model. |
| 4. Communication visibility | TUI lifecycle timeline and pending requests, MCP history and trace inspection, and measurements of turn-start notice overhead. |
| 5. Harness-boundary delivery | An opt-in Claude Code hook surfaces pending notices at user prompt submission, with optional message-type selection and a cursor for the next page. A configured MCP session supports reading and explicitly acknowledging a notice in the same turn. |

The hook delegates delivery timing to Claude Code and shares its session with
the MCP server when configured. Notice selection filters on message type
without changing mailbox state. The recipient makes the acknowledgement
explicitly. The local Qwen test successfully completed the loop when the
user prompt named `acknowledge_message`. Generic prompts did not reliably
invoke that tool. The [hook guide](./claude-code-inbox.md) records the test
conditions and measurements.

The validated workflows use registration as durable identity, keep unread
mail across disconnects, and deliver notice context when the user starts a
turn. Presence leases, automatic expiry, unsolicited background wake-up, and
exactly-once processing are future extensions. They need workflows that can
define when a recipient is online, when a message is safe to discard, or
when a harness is authorized to start work on its own.
