# Relay inbox notifications in Claude Code

A Claude Code `UserPromptSubmit` hook can show pending Relay mail at the
start of a user turn. It adds the IDs and types of up to five unread messages
to that turn's context. The model can use the Relay MCP `inspect_message`
tool to read a message when it is relevant.

1. Start the Relay daemon and configure Relay as an MCP server in Claude Code.
2. Register the receiving agent through Relay. Set `RELAY_SESSION_ID` to the
   returned session ID in the environment that launches Claude Code. Keep
   the session ID out of prompts and settings files. Set `RELAY_SOCKET` there
   as well if the daemon uses a custom socket.
3. Add this entry to your Claude Code settings, substituting the absolute
   path to your Relay checkout. Bun must be on Claude Code's `PATH`.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "bun '/absolute/path/to/relay/packages/relay-daemon/src/integrations/claude-inbox.ts'",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

The hook reads the inbox with a one-second deadline and lets the turn
continue if Relay is unavailable. Fetching a notice leaves the message
unacknowledged, so it can appear on later turns until the receiver
acknowledges it. Submitting a user prompt triggers the check.

## Turn-start measurements

On Linux x86-64 with Claude Code 2.1.332 and Bun 1.4.5, we timed each
`claude -p` invocation from process launch until its first request reached a
local model fixture. Each run used 12 measured samples per case in shuffled
blocks after one warm-up block. These timings include process and hook startup
and exclude model inference.

| Case | Median to model request | Median added over disabled hook |
| --- | ---: | ---: |
| Hook disabled | 326 ms | — |
| Empty inbox | 731 ms | 397 ms |
| Five notices surfaced | 713 ms | 396 ms |
| Socket missing | 694 ms | 366 ms |

The added time is the median of within-block differences. With connection
retries enabled, the missing-socket case previously took 2,705 ms to reach
the model. The one-shot hook now skips connection retries and checks again
on the next user turn.
