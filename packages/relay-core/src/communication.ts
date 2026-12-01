import { Context, Effect, Layer, Option, PubSub, Queue, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { Conflict, NotFound } from "./errors.js"
import { Store } from "./store.js"

export const Agent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.Number
})
export type Agent = Schema.Schema.Type<typeof Agent>
export const AgentSession = Schema.Struct({
  id: Schema.String,
  agentId: Schema.String,
  createdAt: Schema.Number
})
export type AgentSession = Schema.Schema.Type<typeof AgentSession>
export const MessageType = Schema.Literal("message", "request", "reply")
export type MessageType = Schema.Schema.Type<typeof MessageType>

export const Message = Schema.Struct({
  id: Schema.String,
  traceId: Schema.String,
  causationId: Schema.NullOr(Schema.String),
  correlationId: Schema.NullOr(Schema.String),
  from: Schema.String,
  to: Schema.String,
  type: MessageType,
  payload: Schema.Unknown,
  createdAt: Schema.Number
})
export type Message = Schema.Schema.Type<typeof Message>
export const Mail = Schema.Struct({
  message: Message,
  acknowledgedAt: Schema.NullOr(Schema.Number)
})
export type Mail = Schema.Schema.Type<typeof Mail>
export const CommunicationEvent = Schema.Struct({
  id: Schema.Number,
  type: Schema.Literal("MessagePersisted", "MessageAcknowledged", "RequestResolved"),
  messageId: Schema.String,
  traceId: Schema.String,
  agentId: Schema.String,
  createdAt: Schema.Number
})
export type CommunicationEvent = Schema.Schema.Type<typeof CommunicationEvent>

const PendingRequest = Message.pick("id", "from", "to", "createdAt")
export const CommunicationSnapshot = Schema.Struct({
  events: Schema.Array(CommunicationEvent),
  pendingRequests: Schema.Array(PendingRequest)
})
export type CommunicationSnapshot = Schema.Schema.Type<typeof CommunicationSnapshot>

export const InboxWaitTimeout = Schema.Int.pipe(Schema.between(1, 300_000))

export class Communication extends Context.Tag("relay/Communication")<Communication, {
  readonly register: (agentId: string, name: string) => Effect.Effect<AgentSession, Conflict>
  readonly discover: () => Effect.Effect<ReadonlyArray<Agent>>
  readonly send: (sessionId: string, to: string, type: "message" | "request", payload: unknown, idempotencyKey?: string) =>
    Effect.Effect<Message, NotFound | Conflict>
  readonly reply: (sessionId: string, replyTo: string, payload: unknown, idempotencyKey?: string) =>
    Effect.Effect<Message, NotFound | Conflict>
  readonly inbox: (sessionId: string, afterId?: string, limit?: number, type?: MessageType) =>
    Effect.Effect<ReadonlyArray<Mail>, NotFound | Conflict>
  readonly waitForInbox: (sessionId: string, timeoutMs: number, afterId?: string, limit?: number, type?: MessageType) =>
    Effect.Effect<ReadonlyArray<Mail>, NotFound | Conflict>
  readonly acknowledge: (sessionId: string, messageId: string) =>
    Effect.Effect<boolean, NotFound | Conflict>
  readonly history: (afterId?: number, limit?: number) => Effect.Effect<ReadonlyArray<CommunicationEvent>, Conflict>
  readonly snapshot: () => Effect.Effect<CommunicationSnapshot>
  readonly trace: (traceId: string, limit?: number) => Effect.Effect<ReadonlyArray<CommunicationEvent>, Conflict>
  readonly inspect: (id: string) => Effect.Effect<Message, NotFound>
}>() {}

export const CommunicationLive = Layer.effect(Communication, Effect.gen(function* () {
  const store = yield* Store
  const inboxChanges = yield* PubSub.sliding<void>(1)
  const agentFor = (sessionId: string) => Effect.flatMap(store.agentForSession(sessionId), agentId =>
    agentId ? Effect.succeed(agentId) : Effect.fail(new NotFound({ entity: "session", id: sessionId })))
  const bounded = (limit = 50) =>
    Number.isInteger(limit) && limit >= 1 && limit <= 100
      ? Effect.succeed(limit)
      : Effect.fail(new Conflict({ message: "limit must be between 1 and 100" }))
  const checkedPayload = (payload: unknown) => Effect.try({
    try: () => {
      const json = JSON.stringify(payload)
      if (json === undefined || json.length > 65_536)
        throw new Error("payload must be JSON and at most 65536 characters")
      return JSON.parse(json) as unknown
    },
    catch: () => new Conflict({ message: "payload must be JSON and at most 65536 characters" })
  })
  const inboxReader = (sessionId: string, afterId?: string, limit?: number, type?: MessageType) => Effect.gen(function* () {
    const agentId = yield* agentFor(sessionId)
    if (afterId) {
      const cursor = yield* store.getMessage(afterId)
      if (!cursor || cursor.to !== agentId)
        return yield* Effect.fail(new NotFound({ entity: "mail cursor", id: afterId }))
    }
    const count = yield* bounded(limit)
    return store.inbox(agentId, afterId, count, type)
  })
  const saveMessage = (message: Message, idempotencyKey?: string) => {
    if (idempotencyKey !== undefined && (!idempotencyKey.trim() || idempotencyKey.length > 128)) {
      return Effect.fail(new Conflict({ message: "idempotencyKey must contain 1 to 128 characters and cannot be blank" }))
    }
    return store.saveMessage(message, idempotencyKey).pipe(
      Effect.tap(({ inserted }) => inserted ? PubSub.publish(inboxChanges, undefined) : Effect.void),
      Effect.map(({ message }) => message),
      Effect.uninterruptible
    )
  }
  return Communication.of({
    register: (agentId, name) => Effect.gen(function* () {
      if (!agentId.trim() || !name.trim()) return yield* Effect.fail(new Conflict({ message: "agent ID and name are required" }))
      return yield* store.registerAgent(agentId, name, `S-${randomUUID()}`, Date.now())
    }),
    discover: () => store.listAgents(),
    send: (sessionId, to, type, payload, idempotencyKey) => Effect.gen(function* () {
      const from = yield* agentFor(sessionId)
      const content = yield* checkedPayload(payload)
      const recipient = yield* store.getAgent(to)
      if (!recipient) return yield* Effect.fail(new NotFound({ entity: "agent", id: to }))
      const id = `M-${randomUUID()}`
      return yield* saveMessage({
        id, traceId: id, causationId: null, correlationId: type === "request" ? id : null,
        from, to, type, payload: content, createdAt: Date.now()
      }, idempotencyKey)
    }),
    reply: (sessionId, replyTo, payload, idempotencyKey) => Effect.gen(function* () {
      const from = yield* agentFor(sessionId)
      const content = yield* checkedPayload(payload)
      const parent = yield* store.getMessage(replyTo)
      if (!parent) return yield* Effect.fail(new NotFound({ entity: "message", id: replyTo }))
      if (parent.type !== "request" || parent.to !== from)
        return yield* Effect.fail(new Conflict({ message: "reply target must be a request addressed to this agent" }))
      return yield* saveMessage({
        id: `M-${randomUUID()}`, traceId: parent.traceId, causationId: parent.id,
        correlationId: parent.correlationId, from, to: parent.from, type: "reply",
        payload: content, createdAt: Date.now()
      }, idempotencyKey)
    }),
    inbox: (sessionId, afterId, limit, type) => Effect.flatten(inboxReader(sessionId, afterId, limit, type)),
    waitForInbox: (sessionId, timeoutMs, afterId, limit, type) => Effect.scoped(Effect.gen(function* () {
      const read = yield* inboxReader(sessionId, afterId, limit, type)
      // Subscribe before reading. A single queued signal suffices because each read
      // sees all committed mail and the mailbox is the source of truth.
      const changes = yield* PubSub.subscribe(inboxChanges)
      const pending = yield* read
      if (pending.length > 0) return pending
      const arrived = yield* Queue.take(changes).pipe(
        Effect.zipRight(read),
        Effect.repeat({ until: mail => mail.length > 0 }),
        Effect.timeoutOption(timeoutMs)
      )
      return Option.getOrElse(arrived, () => [])
    })),
    acknowledge: (sessionId, messageId) => Effect.gen(function* () {
      const agentId = yield* agentFor(sessionId)
      const message = yield* store.getMessage(messageId)
      if (!message || message.to !== agentId)
        return yield* Effect.fail(new NotFound({ entity: "mail", id: messageId }))
      return yield* store.acknowledge(agentId, messageId, Date.now())
    }),
    history: (afterId, limit) => Effect.flatMap(bounded(limit), n => store.communicationEvents(afterId, n)),
    snapshot: () => store.communicationSnapshot(),
    trace: (traceId, limit) => Effect.flatMap(bounded(limit), n => store.traceEvents(traceId, n)),
    inspect: id => Effect.flatMap(store.getMessage(id), message =>
      message ? Effect.succeed(message) : Effect.fail(new NotFound({ entity: "message", id })))
  })
}))
