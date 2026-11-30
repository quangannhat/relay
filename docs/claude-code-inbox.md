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

## Read and acknowledge validation

In Claude Code 2.1.332 with local Qwen3-4B-Instruct-2507, the turn-start
notice led the model to retrieve the correct message through Relay MCP.
In two runs, the model claimed acknowledgement without calling the
acknowledgement tool. An extra hint in the hook did not change that result.

In a resumed turn that explicitly requested `acknowledge_message`, the
model called the tool for the correct message and Relay persisted one
`MessageAcknowledged` event. A subsequent resumed turn reached a local
model fixture with no new notice for the acknowledged message. The earlier
notice remained in conversation history.

A fresh run completed the read and acknowledgement in one turn when the
initial prompt named `acknowledge_message` and asked the model to report
success only after the tool succeeded. The model read the payload, invoked
the acknowledgement tool for that message, and received a successful result.
SQLite recorded exactly one acknowledgement event and the next resumed turn
carried no fresh notice. This was one successful run with explicit prompting.

For a similar workflow, ask Claude Code to read the message from the notice
and then call `acknowledge_message` with the session ID returned by its Relay
registration. Ask it to confirm acknowledgement from the tool result.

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
