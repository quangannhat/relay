# ADR 001: Durable communication beside task coordination

Status: accepted for the first vertical slice (2026-11-30)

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
  Reading is not acknowledgement or proof of processing.
- Inbox retrieval is ordered by creation/ID, bounded, and repeatable until
  explicit acknowledgement. History and lifecycle events are cursor-based
  and bounded for human inspection; message lookup exposes immutable content.
  JSON payloads are limited to 65,536 characters. Disconnection does not
  remove unread mail.
- Delivery is **at least once by retrieval**: duplicate reads are expected,
  stable IDs allow idempotent consumers. The first slice does not implement
  dispatch, push inference, expiry, retries, or exactly-once processing.

## Boundaries and risks

The store is the source of truth; live notification is an optimization, never
the recovery channel. Later live waits must subscribe before reading history
and deduplicate by durable cursor. Bounded queues or explicit backpressure
will be required before adding broadcast delivery. `get_events` and task
subscriptions are currently unbounded; task completion through `updateTask`
can bypass dependent unblocking; tasks created with completed dependencies
can remain blocked; task ownership is not reclaimed. These are existing task
risks, not prerequisites for the communication slice.

The installed Effect MCP integration does not implement resource
subscribe/unsubscribe. MCP inbox retrieval is level 1 only; it neither wakes
an agent nor injects content into its context. A later cancellable wait can
provide level 2, and harness adapters must own any level 3 execution-boundary
delivery. The core must not interpret messages as instructions or invoke
shell commands. No external telemetry service is required.

## Incremental plan

1. Persist agents, sessions, messages, mailbox state and lifecycle events;
   implement register, discover, send, inbox, acknowledge, reply and trace.
2. Add typed daemon RPC and MCP explicit tools; test two clients, recovery,
   correlation and task regression.
3. Validate real independent harness sessions, then add cancellable inbox
   waits with subscribe-before-read and bounded queues where supported.
4. Add timeline/pending-request TUI views, measurements, selective delivery
   and debugger controls only after actual communication usage validates them.
