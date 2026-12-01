import { expect, it } from "bun:test"
import { Effect, Schedule } from "effect"
import { spawn } from "node:child_process"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { RelayRpcClient, RelayRpcClientLive } from "../src/client.js"

it("exchanges correlated messages between independent clients and recovers unread mail after restart", async () => {
  const directory = join(process.cwd(), `.relay-daemon-${crypto.randomUUID()}`)
  const socket = join(directory, "relay.sock")
  const database = join(directory, "relay.db")
  const start = () => spawn(process.execPath, ["packages/relay-daemon/src/main.ts"], {
    cwd: process.cwd(), env: { ...process.env, RELAY_SOCKET: socket, RELAY_DB: database },
    stdio: ["ignore", "ignore", "ignore"]
  })
  const stop = async (child: ReturnType<typeof start>) => {
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()))
    child.kill("SIGTERM")
    await exited
  }
  const client = <A>(fn: (relay: typeof RelayRpcClient.Service) => Effect.Effect<A, any, never>) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const relay = yield* RelayRpcClient
      return yield* fn(relay)
    }).pipe(Effect.provide(RelayRpcClientLive(socket)))))
  const ready = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.retry({ schedule: Schedule.spaced("100 millis").pipe(Schedule.compose(Schedule.recurs(30))) }))
  let daemon = start()
  try {
    const alice = await client(relay => ready(relay.RegisterAgent({ agentId: "alice", name: "Alice" })))
    const bob = await client(relay => relay.RegisterAgent({ agentId: "bob", name: "Bob" }))
    const send = {
      sessionId: alice.id, to: "bob", type: "request" as const,
      payload: { question: "status?", options: ["brief"] }, idempotencyKey: "status-request"
    }
    // Discard the RPC response, then observe the committed message as the recipient.
    const [{ message: request }] = await client(relay => Effect.gen(function* () {
      expect((yield* relay.DiscoverAgents(undefined)).map(agent => agent.id)).toEqual(["alice", "bob"])
      yield* relay.SendMessage(send, { discard: true })
      return yield* relay.WaitForInbox({ sessionId: bob.id, timeoutMs: 2000 })
    }))
    const sends = await Promise.all([
      client(relay => relay.SendMessage(send)),
      client(relay => relay.SendMessage({ ...send, payload: { options: ["brief"], question: "status?" } }))
    ])
    expect(sends).toEqual([request, request])
    const recipientReads = await Promise.all([
      client(relay => relay.GetInbox({ sessionId: bob.id })),
      client(relay => relay.GetInbox({ sessionId: bob.id }))
    ])
    expect(recipientReads.map(mail => mail.map(item => item.message.id))).toEqual([[request.id], [request.id]])
    const changed = await client(relay => relay.SendMessage({ ...send, payload: "changed" }).pipe(Effect.either))
    expect(changed._tag === "Left" && changed.left._tag).toBe("Conflict")
    const invalid = await client(relay => relay.SendMessage({ ...send, idempotencyKey: " " }).pipe(Effect.either))
    expect(invalid._tag === "Left" && invalid.left._tag).toBe("Conflict")
    expect(request.correlationId).toBe(request.id)
    const runHook = (socketPath = socket, noticeType = "") => Bun.spawnSync(
      [process.execPath, "packages/relay-daemon/src/integrations/claude-inbox.ts"],
      { env: { ...process.env, RELAY_SOCKET: socketPath, RELAY_SESSION_ID: bob.id, RELAY_NOTICE_TYPE: noticeType } }
    )
    const notice = runHook()
    expect(notice.exitCode).toBe(0)
    const context = JSON.parse(notice.stdout.toString()).hookSpecificOutput.additionalContext
    const [summary] = context.split("\n").slice(-1)
    expect(JSON.parse(summary)).toEqual([{ id: request.id, type: "request" }])
    expect(context).not.toContain(bob.id)
    expect(context).not.toContain("status?")
    const unavailable = runHook(join(directory, "missing.sock"))
    expect(unavailable.exitCode).toBe(0)
    expect(unavailable.stdout.toString()).toBe("")
    expect(unavailable.stderr.toString()).toContain("Relay inbox notification unavailable.")
    const replyInput = {
      sessionId: bob.id, replyTo: request.id, payload: { answer: "ready" },
      idempotencyKey: "status-request"
    }
    await client(relay => Effect.gen(function* () {
      const inbox = yield* relay.GetInbox({ sessionId: bob.id, limit: 1 })
      expect(inbox.map(mail => mail.message.id)).toEqual([request.id])
      expect((yield* relay.GetInbox({ sessionId: bob.id }))[0]?.message.id).toBe(request.id)
      const invalidLimit = yield* relay.GetInbox({ sessionId: bob.id, limit: 101 }).pipe(Effect.either)
      expect(invalidLimit._tag).toBe("Left")
      const wrongReply = yield* relay.ReplyMessage({
        sessionId: alice.id, replyTo: request.id, payload: "not addressed to me"
      }).pipe(Effect.either)
      expect(wrongReply._tag).toBe("Left")
      const denied = yield* relay.AcknowledgeMessage({ sessionId: alice.id, messageId: request.id }).pipe(Effect.either)
      expect(denied._tag).toBe("Left")
      const ack = { sessionId: bob.id, messageId: request.id }
      const acknowledgements = yield* Effect.all([
        relay.AcknowledgeMessage(ack), relay.AcknowledgeMessage(ack)
      ], { concurrency: "unbounded" })
      expect(acknowledgements.sort()).toEqual([false, true])
      expect(runHook().stdout.toString()).toBe("")
      const pending = yield* relay.CommunicationSnapshot(undefined)
      expect(pending.pendingRequests).toEqual([{
        id: request.id, from: "alice", to: "bob", createdAt: request.createdAt
      }])
      expect(pending.events.map(event => event.type)).toEqual(["MessageAcknowledged", "MessagePersisted"])
    }))
    const [reply, repeatedReply] = await Promise.all([
      client(relay => relay.ReplyMessage(replyInput)),
      client(relay => relay.ReplyMessage(replyInput))
    ])
    expect(repeatedReply).toEqual(reply)
    expect(reply.traceId).toBe(request.traceId)
    expect(reply.causationId).toBe(request.id)
    expect(reply.correlationId).toBe(request.id)
    await stop(daemon)
    daemon = start()
    await client(relay => Effect.gen(function* () {
      const reconnected = yield* ready(relay.RegisterAgent({ agentId: "alice", name: "Alice" }))
      const reconnectedBob = yield* relay.RegisterAgent({ agentId: "bob", name: "Bob" })
      expect(yield* relay.SendMessage({ ...send, sessionId: reconnected.id })).toEqual(request)
      expect(yield* relay.ReplyMessage({ ...replyInput, sessionId: reconnectedBob.id })).toEqual(reply)
      expect(yield* relay.GetInbox({ sessionId: bob.id })).toEqual([])
      const inbox = yield* relay.GetInbox({ sessionId: reconnected.id })
      expect(inbox.map(mail => mail.message.id)).toEqual([reply.id])
      const snapshot = yield* relay.CommunicationSnapshot(undefined)
      expect(snapshot.pendingRequests).toEqual([])
      expect(snapshot.events.map(event => event.type)).toEqual([
        "RequestResolved", "MessagePersisted", "MessageAcknowledged", "MessagePersisted"
      ])
      const trace = yield* relay.TraceMessages({ traceId: request.traceId })
      expect((yield* relay.InspectMessage({ messageId: reply.id })).payload).toEqual({ answer: "ready" })
      expect((yield* relay.GetInbox({ sessionId: reconnected.id, afterId: reply.id }))).toEqual([])
      expect(trace.map(event => event.type)).toEqual([
        "MessagePersisted", "MessageAcknowledged", "MessagePersisted", "RequestResolved"
      ])
      expect((yield* relay.CommunicationHistory({ afterId: trace[1]!.id, limit: 2 })).map(event => event.id))
        .toEqual(trace.slice(2).map(event => event.id))
      yield* relay.AcknowledgeMessage({ sessionId: reconnected.id, messageId: reply.id })
      expect(yield* relay.GetInbox({ sessionId: reconnected.id })).toEqual([])

      const moreMail = yield* Effect.forEach([1, 2, 3, 4, 5, 6], number => relay.SendMessage({
        sessionId: alice.id, to: "bob", type: number === 6 ? "request" : "message", payload: { number }
      }))
      const overflow = runHook()
      expect(overflow.exitCode).toBe(0)
      const overflowContext = JSON.parse(overflow.stdout.toString()).hookSpecificOutput.additionalContext
      expect(overflowContext).toContain("More messages are pending.")
      expect(overflowContext).toContain("afterId")
      expect(JSON.parse(overflowContext.split("\n").at(-1))).toEqual(
        moreMail.slice(0, 5).map(({ id, type }) => ({ id, type }))
      )
      const filtered = runHook(socket, "request")
      const filteredContext = JSON.parse(filtered.stdout.toString()).hookSpecificOutput.additionalContext
      expect(filteredContext).toContain('with type "request"')
      expect(filteredContext).not.toContain("More messages are pending.")
      expect(JSON.parse(filteredContext.split("\n").at(-1))).toEqual([{ id: moreMail[5]!.id, type: "request" }])
      const invalidFilter = runHook(socket, "invalid")
      expect(invalidFilter.stdout.toString()).toBe("")
      expect(invalidFilter.stderr.toString()).toContain("RELAY_NOTICE_TYPE")
      const nextPage = yield* relay.GetInbox({ sessionId: bob.id, afterId: moreMail[4]!.id })
      expect(nextPage.map(mail => mail.message.id)).toEqual([moreMail[5]!.id])
      yield* relay.AcknowledgeMessage({ sessionId: bob.id, messageId: moreMail[0]!.id })
      const fullPage = JSON.parse(runHook().stdout.toString()).hookSpecificOutput.additionalContext
      expect(fullPage).not.toContain("More messages are pending.")
      expect(JSON.parse(fullPage.split("\n").at(-1))).toEqual(
        moreMail.slice(1).map(({ id, type }) => ({ id, type }))
      )
    }))
  } finally {
    if (daemon.exitCode === null) await stop(daemon)
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)
