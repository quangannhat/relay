# Relay TUI

A keyboard-driven terminal client for the Relay daemon.

Start `bun run daemon` in another terminal, then run `bun run tui`.

## Keys

- `↑` / `↓` or `j` / `k`: move through tasks or scroll the communication views
- `Enter`: open/close task details
- `e`: show/hide the durable task event stream
- `c`: show/hide the communication timeline
- `p`: show/hide requests awaiting a reply
- `b`: return to the task board
- `[` / `]`: select a repository or show all repositories
- `s`: cycle task status
- `f`: cycle task priority
- `n`: create a task in the selected repository, or the first registered repository from the all-repositories view
- `r`: refresh
- `q` or `Ctrl+C`: quit

The TUI takes an initial snapshot, then subscribes to the daemon's event
stream. It refreshes repository/task views when events arrive; `r` requests a
manual refresh. After a daemon restart, the same TUI session resubscribes
from the last event it received and catches up from SQLite. Set `RELAY_DB` and `RELAY_SOCKET` consistently
for both daemon and TUI when using non-default locations.

The communication views refresh every two seconds while open. The timeline
shows the newest lifecycle events first. The pending view shows the oldest
requests that have yet to receive a reply, including acknowledged requests.
Each snapshot contains up to 30 rows per view, with the visible rows limited by
terminal height. Timestamps are in UTC.

Keyboard input uses Bun's `process.stdin` terminal events in raw mode, so
single-key navigation works without Enter. No Node modules or readline layer
are used.

## Structure

- `src/main.ts`: app lifecycle, RPC connection, input dispatch, refresh loop
- `src/context/state.ts`: local view and data state
- `src/component/render.ts`: terminal rendering for board, details, and events
