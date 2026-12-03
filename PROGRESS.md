# Relay implementation progress

Last updated: 2026-12-01

Use this file as the pickup note for future sessions. The project brief and
implementation roadmap are in the conversation that initiated the project;
this note records the current repository state and the next bounded work.

## Next development phase

### Verified branch audit

- `feat/communication-foundation` at `9434c6e` built and passed all
  16 tests with Bun 1.4.5 before this change. The daemon tests cover
  correlation and restart recovery. The MCP test covers cancelling an
  inbox wait. Previous model and hook experiments are historical results.
- `feat/relay-bench` at `d7eff63` built and passed all 23 tests in an
  isolated checkout. Its compiled CLI ran `--help`. The tests exercise
  task-based coordination and the CLI. No model efficiency claim follows
  from the branch tests.
- The benchmark branch has reusable seeded fixture generation and graders
  (`scripts/bench/services.ts`, `handoff.ts`, `fanout.ts`), run isolation,
  outer wall-clock timing and JSONL output (`run.ts`), and a Claude Code
  transcript parser (`usage.ts`) that deduplicates usage by model message
  ID. Its `direct` arm uses a model coordinator to forward a full catalog.
  Its Relay arms use task artifacts or the task CLI. Adapt the pieces
  rather than merging either path into the communication protocol.
- Confirmed on the foundation branch: a status-only task update with omitted
  title and description failed with a SQLite `NOT NULL` violation. The
  benchmark branch includes a tested fix to evaluate separately. The
  foundation README also advertises binary scripts that only exist on the
  benchmark branch.
- Risks confirmed in source: MCP token estimates rebuild the task/event
  snapshot on each tool call. Communication TUI views poll every two
  seconds. Session IDs are local bearer credentials and re-registering a
  known agent ID issues a fresh session. Trace and message inspection
  are available to local RPC clients. Treat access to the daemon socket
  as trusted and treat received content as external data.

### Prioritized implementation

1. **Reliability.** Implemented optional idempotency keys for sends and replies
   across MCP, RPC, and SQLite. The transaction associates the key with the
   sender and the original message. Equivalent retry returns that message.
   The integration tests discard a send response, retry from independent
   clients, verify concurrent reads and acknowledgements, and replay
   after a restart with new sessions. The post-change build and all 16 tests
   passed. A separate upgrade check reopened a database written by the
   baseline revision and verified old mail and sessions before a keyed send
   and replay. Next, evaluate whether a recipient
   needs an opt-in processing lease based on real concurrent consumers.
   Keep retrieval and acknowledgement separate until processing semantics
   can be verified. Address the confirmed task patch defect independently.
2. **Benchmark.** Port fixture seeding, grading, transcript accounting, and
   isolated trial orchestration first. Compare independent agents using
   shared work artifacts, a conventional model coordinator that forwards
   handoffs, and independently launched agents using Relay messages.
   Pilot implementation followed by review, then add dependent components,
   partial handoffs, and information requests. Use the same repository
   snapshots, role instructions, tool budgets, model versions, sampling
   parameters, and per-trial seeds wherever the comparison permits.
   Record exact prompts and harness configs, interleave arms using the same
   fixture seeds, and predeclare repeated-trial counts and graders. Log
   actual model input, cache and output counts, model requests and tool
   calls across all participants, wall-clock time, communication events and
   overhead, correctness, timeouts, and recovery outcomes. Keep failed runs
   and missing measurements visible. Report Relay's character-based
   estimates separately from measured provider usage.
3. **Harness lifecycle.** Use an inbox wait while a client can explicitly
   idle. Probe safe between-request and execution boundaries with captured
   Claude Code and OpenCode requests. An active tool can continue to run.
   A disconnected agent remains reachable through its durable mailbox.
   Prototype event-driven delivery where the harness exposes a hook and
   keep background inference out of these experiments.
4. **Observability.** Start with read-only trace inspection, payloads, and
   durable acknowledgement and first-reply timing. Verify trace navigation
   and pending states through the daemon and terminal integration tests.
   Distinguish MCP estimates from actual model usage when exposing metrics.

## Current state

The five-stage communication foundation is complete. See the ADR for the
completion criteria, evidence, and delivery policies.

- Communication-first foundation: see
  [docs/adr-001-communication-foundation.md](./docs/adr-001-communication-foundation.md).
  A separate `Communication` Effect service stores logical agents, execution
  sessions, immutable messages, mailbox acknowledgements and lifecycle events
  in the daemon-owned SQLite database. Task APIs are preserved.
- Daemon RPC and MCP expose registration/discovery, direct messages, requests,
  correlated replies, bounded unacknowledged inbox retrieval, acknowledgements,
  bounded lifecycle history, traces and message inspection without a task.
  Session IDs are local bearer capabilities; no presence or session revocation
  is claimed. Reading mail does not acknowledge or wake an agent.
- Independent daemon RPC clients are exercised in
  `packages/relay-daemon/test/communication.test.ts`, including daemon restart
  and unread-reply recovery; the official MCP stdio client also exercises the
  communication tools.
- Verification: `bun run build` and `bun test` (16 passing) after the
  selective-delivery change. Existing task tests continue to pass.
- `wait_for_inbox` returns pending mail immediately or waits for new mail
  until the deadline or cancellation. It subscribes before reading SQLite
  and coalesces notifications in a one-slot buffer. The stdio integration
  test covers timeout, cursor filtering, message and reply wake-up, and
  cancellation.
- Cross-harness smoke check passed with OpenCode 1.19.6 and Claude Code
  2.1.332. Each launched its own stdio MCP server against the same Relay
  daemon. OpenCode waited in its inbox, Claude Code sent a task-free request,
  OpenCode replied, and Claude Code retrieved the reply. SQLite confirmed
  that the reply referenced the original request and shared its trace and
  correlation IDs. The initial run used scripted model responses.
- A subsequent model-driven exchange passed with the same harness versions
  and a local Qwen3-4B-Instruct-2507 model served by llama.cpp (b12855).
  Both harnesses chose their Relay tools and arguments automatically from
  five tools exposed for the exercise. Claude Code sent a request,
  OpenCode received it through `wait_for_inbox` and called `reply_message`,
  and Claude Code received the expected reply in its own inbox wait.
  The SQLite records confirmed causation, trace, and correlation IDs.
- The TUI shows a bounded communication timeline (`c`) and the oldest
  requests awaiting a reply (`p`). Both views refresh from the daemon while
  open. Acknowledging a request leaves it pending until the first reply.

- Bun/TypeScript monorepo with `relay-core`, `relay-daemon`, `relay-mcp`, and
  `relay-tui`.
- Effect 3 is used for domain schemas, services, Layers, PubSub, queues, and
  scoped lifetimes. The lockfile resolves Effect 3.22.5.
- Persistence currently uses Bun's built-in `bun:sqlite`, not Effect SQL.
  Keep SQLite as the source of truth; the current dependency set does not
  include an Effect SQL driver.
- Core code:
  - `packages/relay-core/src/domain.ts`: repository, task, and event schemas.
  - `packages/relay-core/src/store.ts`: SQLite schema and persistence adapter.
  - `packages/relay-core/src/engine.ts`: coordination service and live event
    delivery.
  - `packages/relay-core/src/main.ts`: simulated-agent demo.
  - `packages/relay-core/test/engine.test.ts`: behavior tests.
  - `packages/relay-daemon/src/rpc.ts`: typed Effect RPC contract.
  - `packages/relay-daemon/src/server.ts`: Unix socket RPC server, SQLite owner.
  - `packages/relay-daemon/src/client.ts`: scoped RPC client layer.
  - `packages/relay-daemon/src/main.ts`: independently runnable daemon.
  - `packages/relay-tui/src/main.ts`: keyboard-driven RPC client.
  - `packages/relay-tui/src/context/state.ts`: TUI app state.
  - `packages/relay-tui/src/component/render.ts`: board/details/event rendering.
- `README.md` has the quick-start commands and architecture summary.

## Completed

- Phase 1 vertical slice: repository registration; task creation/listing;
  atomic task claiming; task transitions; durable task/event storage; live
  event publication.
- Reactive coordination basics: filtered subscriptions, condition-based task
  waiting, incremental event retrieval, dependency blocking/unblocking.
- Restart test verifies task state and event history survive reopening SQLite.
- Task mutations, progress reports, and artifact publications now save their
  state and corresponding event in one SQLite transaction. The event is
  broadcast only after commit.
- Task rows now carry an optimistic `revision`. Updates use a conditional SQL
  write, so a stale writer gets a conflict and does not append an event. The
  store migrates existing databases by adding the revision column.
- Waiter interruption has a behavior test.
- Completing a task and unblocking all newly-ready dependents now runs in a
  single transaction. A stale revision in any dependent rolls the whole
  operation back; live notifications are sent only after commit.
- Last verification: `bun test` (12 passing, including daemon and MCP
  integration flows) and `bun run build` (all packages pass).

## MCP integration test

- `packages/relay-mcp/test/stdio.test.ts` launches the actual stdio server,
  connects with the official `@modelcontextprotocol/sdk` 1.32.2 client,
  discovers tools, registers a repository, creates dependent tasks, claims a
  task, waits only for completion while progress arrives, completes it,
  verifies deterministic unblocking, and retrieves persisted events.
- Tool errors are returned as MCP `isError` results with structured details.
- The official client exposed that top-level arrays/null are not valid
  `structuredContent`; list and wait tools now return object envelopes.
- `@modelcontextprotocol/sdk` is a test-only dependency. The production
  adapter remains on Effect MCP.
- Last verification after the client round trip: `bun test` (12 passing) and
  `bun run build` (all packages pass).
- OpenCode v2.3.2 connected to the project-configured local server and
  discovered all 12 tools. Host calls to `list_tasks`, `get_events`, and a
  1-second bounded `wait_for_event` succeeded (`{ event: null }` on timeout).
  `opencode.json` keeps this project-local configuration.

## Phase 4: daemon and local RPC

- Uses `@effect/rpc` 0.76.4 with Effect 3.22.5 and
  `@effect/platform-node` 0.108.0. Unix domain sockets carry NDJSON RPC.
- `bun run daemon` starts a daemon that owns the SQLite connection and core
  `Coordination` service. `RELAY_DB` and `RELAY_SOCKET` configure its database
  and socket; clients must use matching environment values.
- MCP and TUI are now RPC clients; they do not open SQLite themselves.
- `packages/relay-daemon/test/daemon.test.ts` checks real socket RPC, typed
  domain errors, task lifecycle/events, daemon shutdown/restart, and durable
  recovery through a new client.
- OpenCode's configured MCP client was tested against the daemon-backed
  server: tools connected, read-only calls worked, and bounded event waiting
  returned its timeout result.

## Phase 5: structured terminal client

- Replaced the readline command loop with a raw-key, full-screen task board.
- Followed OpenCode's app/context/component separation at Relay's smaller
  scale: app lifecycle and input in `main.ts`, data/view state in
  `context/state.ts`, and board/details/event rendering in `component/render.ts`.
- Added task navigation, task details (including ownership, dependencies,
  progress, and artifacts), a durable event stream, task creation, periodic
  refresh, and terminal cleanup on exit.
- The TUI is still intentionally dependency-light and consumes only daemon
  RPC; it does not own SQLite or coordination logic.
- TUI keyboard input uses Bun's `process.stdin` terminal events with a small
  escape-sequence parser; no Node modules or readline layer are used. Raw
  terminal mode is restored on exit.
- Verification: `bun run build`, `bun test` (13 passing, including a Bun PTY
  test that sends `q` and verifies clean process exit), and `git diff --check`.
- Kept terminal output processing enabled in raw input mode (`opost`) so
  newline rendering remains aligned; PTY test checks CRLF output after raw mode
  is active.

## Next steps

The daemon integration suite verifies stale socket recovery and that an
already-open RPC client resumes its task event stream across a daemon restart.

The task board supports combined status, priority, and repository filters.
New tasks use the selected repository when one is selected.

The opt-in [Claude Code inbox hook](./docs/claude-code-inbox.md) surfaces
pending message IDs and types at user prompt submission. A Claude Code
2.1.332 smoke check captured the notice in the model request on two turns and
verified that the session ID and payload stayed out of the request. The hook
leaves acknowledgement to the receiver. A turn-start benchmark measured
about 400 ms of median overhead for a healthy inbox. Skipping retries in the
one-shot hook reduced median time to the model request from 2,705 ms to
694 ms when the socket was missing. Model-driven retrieval worked from the
notice. An initial prompt that explicitly named `acknowledge_message`
completed the read and acknowledgement in one turn in a controlled run.
The durable acknowledgement cleared the notice on the next resumed turn.
The MCP server can now share the hook's configured `RELAY_SESSION_ID`, so
mailbox tools can operate without prompting the model for a session ID. The
stdio integration verifies inbox retrieval, acknowledgement, rejection of
session overrides, and redaction of invalid configured IDs.
The turn-start notice flags additional unread mail beyond its first five
entries and points to the inbox cursor for the next page. Optional
message-type selection works for MCP reads, waits, and Claude Code notices.
See the hook guide for the validation details.

## Resume commands

```sh
bun install --frozen-lockfile
bun test
bun run build
bun run core
bun run daemon
bun run mcp
```

`bun run core` uses `relay.db` in the current directory. Tests use in-memory
SQLite except for the explicit restart/recovery test.

## MCP integration notes

- Uses `@effect/ai` 0.37.0 and `@effect/platform-node` 0.108.0, compatible
  with the repository's Effect 3.22.5. This keeps protocol and stdio
  lifecycle in Effect rather than adding a separate MCP runtime.
- `bun run mcp` serves stdio and honors `RELAY_DB`.
- `bun run daemon` is a separate process. Start it before MCP or TUI; local
  clients connect to its Unix socket. Socket path defaults are derived from
  the resolved database path, so a custom database and socket configuration
  must match across processes.
- Effect MCP v3 in this package currently returns `notImplemented` for
  `resources/subscribe` and `resources/unsubscribe`. Relay therefore exposes
  `wait_for_event` with a 30-second default / 5-minute maximum; cancellation
  releases its scoped subscription. Use `get_events(afterId)` to reconnect
  without losing missed durable events.
- The stdio smoke check confirmed initialize, repository registration, and
  repository listing. Logs must remain on stderr.

## OpenCode wake delivery spike

The OpenCode 1.19.6 legacy status endpoint reported busy and idle correctly
in a held-turn test. The legacy prompt endpoint admitted a second user
message into the active transcript. Native queued prompt admission worked,
but the fixture model was unavailable in that runtime, so its turn-boundary
behavior and MCP path remain unverified. Watcher implementation is paused
at Step 0. See [ADR 002](./docs/adr-002-wake-delivery.md).
