import { expect, it } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { spawn } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"

it("interoperates with the official MCP TypeScript client over stdio", async () => {
  const directory = join(process.cwd(), `.relay-mcp-daemon-${crypto.randomUUID()}`)
  const databasePath = join(directory, "relay.db")
  const socketPath = join(directory, "relay.sock")
  const daemon = spawn(process.execPath, ["packages/relay-daemon/src/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, RELAY_DB: databasePath, RELAY_SOCKET: socketPath },
    stdio: ["ignore", "ignore", "ignore"]
  })
  const daemonStopped = new Promise<void>(resolve => daemon.once("exit", () => resolve()))
  const waitForSocket = async () => {
    for (let attempt = 0; attempt < 100 && !existsSync(socketPath); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    if (!existsSync(socketPath)) throw new Error("Relay daemon socket did not appear")
  }

  const client = new Client({ name: "relay-mcp-integration-test", version: "0.1.0" })
  const transport = (sessionId = "") => new StdioClientTransport({
    command: process.execPath,
    args: ["packages/relay-mcp/src/main.ts"],
    cwd: process.cwd(),
    env: {
      ...(process.env as Record<string, string>),
      RELAY_DB: databasePath,
      RELAY_SOCKET: socketPath,
      RELAY_SESSION_ID: sessionId
    },
    stderr: "inherit"
  })
  const withSessionClient = async (sessionId: string, check: (client: Client) => Promise<void>) => {
    const configured = new Client({ name: "relay-mcp-configured-session-test", version: "0.1.0" })
    try {
      await configured.connect(transport(sessionId))
      await check(configured)
    } finally {
      await configured.close()
    }
  }

  try {
    await waitForSocket()
    await client.connect(transport())
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toContain("wait_for_event")
    expect(tools.map(tool => tool.name)).toContain("get_metrics")

    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args })
    expect(tools.map(tool => tool.name)).toContain("get_inbox")
    const agentA = await call("register_agent", { agentId: "mcp-a", name: "Agent A" })
    const agentB = await call("register_agent", { agentId: "mcp-b", name: "Agent B" })
    const sessionA = agentA.structuredContent!.id as string
    const sessionB = agentB.structuredContent!.id as string
    expect((await call("discover_agents")).structuredContent!.agents).toHaveLength(2)
    expect(tools.map(tool => tool.name)).toContain("wait_for_inbox")
    expect((await call("wait_for_inbox", { sessionId: sessionB, timeoutMs: 20 })).structuredContent)
      .toEqual({ messages: [] })
    const waitingForMail = call("wait_for_inbox", { sessionId: sessionB, limit: 1, timeoutMs: 5000 })
    await call("send_message", {
      sessionId: sessionB, to: "mcp-a", type: "message", payload: "unrelated mail"
    })
    const requestInput = {
      sessionId: sessionA, to: "mcp-b", type: "request", payload: { question: "ready?" },
      idempotencyKey: "ready-request"
    }
    const sent = await call("send_message", requestInput)
    expect((await call("send_message", requestInput)).structuredContent).toEqual(sent.structuredContent)
    expect(sent.isError).toBe(false)
    const messageId = sent.structuredContent!.id as string
    const mail = await call("get_inbox", { sessionId: sessionB })
    expect((await waitingForMail).structuredContent).toEqual(mail.structuredContent)
    expect((await call("wait_for_inbox", { sessionId: sessionB })).structuredContent).toEqual(mail.structuredContent)
    expect((await call("get_inbox", { sessionId: sessionB, type: "request" })).structuredContent)
      .toEqual(mail.structuredContent)
    expect((await call("wait_for_inbox", { sessionId: sessionB, type: "reply", timeoutMs: 25 })).structuredContent)
      .toEqual({ messages: [] })
    expect((await call("wait_for_inbox", { sessionId: sessionB, afterId: messageId, timeoutMs: 20 })).structuredContent)
      .toEqual({ messages: [] })
    expect((mail.structuredContent!.messages as Array<{ message: { id: string } }>)[0]!.message.id).toBe(messageId)
    await withSessionClient(sessionB, async configured => {
      const { tools } = await configured.listTools()
      const acknowledge = tools.find(tool => tool.name === "acknowledge_message")
      expect(acknowledge?.inputSchema.required).toEqual(["messageId"])
      const getInbox = await configured.callTool({ name: "get_inbox", arguments: {} })
      expect(getInbox.structuredContent).toEqual(mail.structuredContent)
      const override = await configured.callTool({
        name: "get_inbox", arguments: { sessionId: sessionA }
      })
      expect(override.isError).toBe(true)
      const ack = await configured.callTool({ name: "acknowledge_message", arguments: { messageId } })
      expect(ack.structuredContent).toEqual({ acknowledged: true })
      expect(JSON.stringify(ack)).not.toContain(sessionB)
    })
    expect((await call("acknowledge_message", { sessionId: sessionB, messageId })).structuredContent!.acknowledged).toBe(false)
    const invalidSession = 'S-invalid-"configured"'
    await withSessionClient(invalidSession, async configured => {
      const result = await configured.callTool({ name: "get_inbox", arguments: {} })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result)).not.toContain("S-invalid-")
    })
    const inboxWaitCalls = async () => {
      const metrics = await call("get_metrics")
      const rows = metrics.structuredContent!.byTool as Array<{ tool: string; calls: number }>
      return rows.find(row => row.tool === "wait_for_inbox")?.calls
    }
    const completedWaits = await inboxWaitCalls()
    const cancelled = new AbortController()
    const cancelledWait = client.callTool({
      name: "wait_for_inbox", arguments: { sessionId: sessionB, timeoutMs: 500 }
    }, undefined, { signal: cancelled.signal })
    await call("discover_agents")
    cancelled.abort(new Error("cancel inbox wait"))
    await expect(cancelledWait).rejects.toThrow("cancel inbox wait")
    await Bun.sleep(550)
    expect(await inboxWaitCalls()).toBe(completedWaits)
    const waitingForReply = call("wait_for_inbox", {
      sessionId: sessionA, type: "reply", timeoutMs: 5000
    })
    const answerInput = {
      sessionId: sessionB, replyTo: messageId, payload: { answer: "yes" },
      idempotencyKey: "ready-reply"
    }
    const answered = await call("reply_message", answerInput)
    expect((await call("reply_message", answerInput)).structuredContent).toEqual(answered.structuredContent)
    expect(answered.structuredContent!.correlationId).toBe(messageId)
    expect((await waitingForReply).structuredContent).toEqual({
      messages: [{ message: answered.structuredContent, acknowledgedAt: null }]
    })
    expect((await call("get_inbox", { sessionId: sessionA })).structuredContent!.messages).toHaveLength(2)
    expect((await call("trace_messages", { traceId: messageId })).structuredContent!.events).toHaveLength(4)
    const registered = await call("register_repository", {
      name: "mcp-integration", paths: ["/tmp/mcp-integration"]
    })
    const repositoryId = registered.structuredContent!.id as string
    expect(repositoryId).toMatch(/^R-/)
    const repositories = await call("list_repositories")
    expect((repositories.structuredContent!.repositories as Array<{ id: string }>)[0].id)
      .toBe(repositoryId)

    const first = await call("create_task", {
      repositoryId, title: "Database interface", actor: "agent-a"
    })
    const taskId = first.structuredContent!.id as string
    const second = await call("create_task", {
      repositoryId, title: "API integration", dependencies: [taskId], actor: "agent-b"
    })
    const dependentId = second.structuredContent!.id as string
    expect(second.structuredContent!.status).toBe("blocked")

    await call("claim_task", { taskId, actor: "agent-a" })

    // Keep the MCP request blocked while irrelevant progress is published.
    const waiting = call("wait_for_event", {
      taskId, types: ["TaskCompleted"], timeoutMs: 5000
    })
    await call("report_progress", {
      taskId, message: "Repository interface is ready", actor: "agent-a"
    })
    await call("complete_task", { taskId, actor: "agent-a" })

    const completion = await waiting
    expect(completion.isError).toBe(false)
    expect(completion.structuredContent!.event.type).toBe("TaskCompleted")

    const dependent = await call("get_task", { taskId: dependentId })
    expect(dependent.structuredContent!.status).toBe("pending")
    const history = await call("get_events", { afterId: 0 })
    expect((history.structuredContent!.events as Array<{ type: string }>).map(event => event.type))
      .toContain("ProgressReported")

    const failedClaim = await call("claim_task", { taskId: "T-missing", actor: "agent-x" })
    expect(failedClaim.isError).toBe(true)

    const metrics = await call("get_metrics")
    expect(metrics.isError).toBe(false)
    expect(metrics.structuredContent!.calls).toBeGreaterThan(0)
    expect(metrics.structuredContent!.estimatedTokensSaved).toBeGreaterThan(0)
    expect((metrics.structuredContent!.byTool as Array<{ tool: string }>).some(row => row.tool === "get_task"))
      .toBe(true)
  } finally {
    try { await client.close() } finally {
      daemon.kill("SIGTERM")
      await daemonStopped
      rmSync(databasePath, { force: true })
      rmSync(`${databasePath}-wal`, { force: true })
      rmSync(`${databasePath}-shm`, { force: true })
      rmSync(socketPath, { force: true })
      rmSync(directory, { recursive: true, force: true })
    }
  }
}, 15_000)
