---
name: relay-setup
description: Set up or troubleshoot a local Relay daemon, connect OpenCode or Claude Code over MCP, and register or reconnect a Relay agent. Use when installing Relay from a checkout, configuring a harness, or recovering access to an existing inbox.
---

# Set up Relay locally

## Locate the checkout and daemon

1. Identify the Relay checkout and the harness project directory. Confirm the checkout contains `package.json` and `packages/relay-mcp/src/main.ts`.
2. Check `bun --version`. In the Relay checkout, run `bun install --frozen-lockfile` if dependencies are missing. Bun 1.4.5 is verified with this checkout's lockfile.
3. Reuse the daemon and database the user already configured. With the default setup, run `bun run daemon` from the Relay checkout in a separate terminal or a managed background process. Starting the daemon again against the same socket reports when one is already running.
4. Keep the daemon and clients on the same socket. If the harness runs from another directory, use the absolute database path in `RELAY_DB` for both processes, or share an explicit `RELAY_SOCKET`. The default socket is derived from the absolute database path.

## Connect the harness

Inspect the existing `relay` MCP entry first and preserve other MCP servers and settings.

**OpenCode.** When launched from the Relay checkout, OpenCode can use the checked-in `opencode.json`. For another project, merge the following entry into its OpenCode configuration and substitute the absolute paths. Use the existing daemon's actual database path.

```json
{
  "mcp": {
    "servers": {
      "relay": {
        "type": "local",
        "command": ["bun", "/absolute/path/to/relay/packages/relay-mcp/src/main.ts"],
        "environment": {
          "RELAY_DB": "/absolute/path/to/relay/relay.db"
        }
      }
    }
  }
}
```

Add `RELAY_SOCKET` to `environment` if the daemon uses an explicit socket. Run `opencode mcp list` from the harness project.

**Claude Code.** From the harness project, check `claude mcp list`. If there is no Relay entry, add a local-scope entry. Set the path variables to the appropriate absolute paths first.

```sh
claude mcp add --scope local --transport stdio relay \
  -e "RELAY_DB=$relay_database" -- bun "$relay_checkout/packages/relay-mcp/src/main.ts"
```

For a custom socket, add another `-e "RELAY_SOCKET=$relay_socket"` before `--`. Check `claude mcp list` again. Reload or restart the harness if the current session has not picked up the MCP entry.

## Register or resume the agent

1. Call Relay's `discover_agents` to verify that MCP can reach the daemon. Seeing a listed identity confirms registration.
2. If the MCP server already uses a valid `RELAY_SESSION_ID`, call `get_inbox` with `limit: 1` and omit `sessionId`. Otherwise call `register_agent` with the user's stable `agentId` and display `name`. Ask which identity to use if the user may be reconnecting to an existing inbox and the ID is unknown. Use the returned `id` as `sessionId` for this run and verify it with `get_inbox`. An empty inbox is a successful check.
3. Reuse the same agent ID on later runs to get a fresh session and the same durable inbox. Keep the stable agent ID in the project's local launch setup. Treat session IDs as local credentials. Keep them out of chat summaries, tracked files, and literal command examples. Use a private launcher environment when the user wants to reuse an existing session.
4. If the user wants Claude Code turn-start notices, follow [the inbox hook guide](../../../docs/claude-code-inbox.md). The hook and MCP server need the same configured session and socket. OpenCode can check mail with `get_inbox` or `wait_for_inbox`.

## Install the user-facing messaging skill

1. Use the Relay checkout's `.claude/skills/relay-message/SKILL.md` as the
   source. In the harness project, ensure the same relative path exists
   and contains the `relay-message` skill. Both Claude Code and OpenCode
   discover this project skill directory.
2. If the harness project is the Relay checkout, the skill is already
   present. Otherwise, copy the `relay-message` directory into the
   project's `.claude/skills/`. Preserve any existing project-specific
   version of the skill and check that it supports the register/resume
   and send/receive flow before reporting setup complete.
3. Tell the user how to invoke it. In Claude Code, use
   `/relay-message Check my inbox for replies`. In OpenCode, ask it to
   load `relay-message` and give it the same instruction. Restart the
   harness if it has not picked up the new skill.

Report the daemon and MCP status, the agent ID, whether inbox verification
passed, and where the messaging skill is available. Leave existing messages
pending during the setup check.

## Troubleshoot

- If MCP is missing, check the project directory, the server entry, and whether the harness has reloaded its configuration.
- If MCP connects but tools fail to reach Relay, compare the two socket settings and confirm the daemon is running. Use an absolute database path when the processes have different working directories.
- If Relay rejects the session, confirm that it belongs to the same daemon database. If needed, register again with the same stable agent ID and update the private launcher environment.
