import { Database } from "bun:sqlite"
import { Context, Effect, Layer } from "effect"
import { Conflict } from "./errors.js"
import type { McpMetrics, McpToolMetric, RelayEvent, Repository, Task, TaskId } from "./domain.js"
import type { Agent, AgentSession, CommunicationEvent, CommunicationSnapshot, Mail, Message, MessageType } from "./communication.js"

type TaskRow = Omit<Task, "dependencies" | "progress" | "artifacts"> & {
  dependencies: string; progress: string; artifacts: string
}
export type TaskMutation = {
  readonly task: Task
  readonly event: Omit<RelayEvent, "id">
  readonly expectedRevision?: number
}
const taskFromRow = (row: TaskRow): Task => ({
  id: row.id,
  repositoryId: (row as any).repository_id,
  title: row.title,
  description: row.description,
  status: row.status,
  priority: row.priority,
  assignee: row.assignee,
  dependencies: JSON.parse(row.dependencies),
  progress: JSON.parse(row.progress),
  artifacts: JSON.parse(row.artifacts),
  revision: row.revision,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
})

export class Store extends Context.Tag("relay/Store")<Store, {
  readonly addRepository: (repository: Repository) => Effect.Effect<void>
  readonly listRepositories: () => Effect.Effect<ReadonlyArray<Repository>>
  readonly saveTaskAndEvent: (task: Task, event: Omit<RelayEvent, "id">, expectedRevision?: number) => Effect.Effect<RelayEvent | undefined>
  readonly saveTasksAndEvents: (mutations: ReadonlyArray<TaskMutation>) => Effect.Effect<ReadonlyArray<RelayEvent> | undefined>
  readonly listTasks: () => Effect.Effect<ReadonlyArray<Task>>
  readonly getTask: (id: TaskId) => Effect.Effect<Task | undefined>
  readonly claimTask: (id: TaskId, actor: string, now: number) => Effect.Effect<{ task: Task; event: RelayEvent } | undefined>
  readonly listEvents: (afterId?: number) => Effect.Effect<ReadonlyArray<RelayEvent>>
  readonly recordMcpToolCall: (tool: string, requestCharacters: number, responseCharacters: number, now: number) => Effect.Effect<void>
    readonly getMcpMetrics: () => Effect.Effect<McpMetrics>
    readonly registerAgent: (id: string, name: string, sessionId: string, now: number) => Effect.Effect<AgentSession>
    readonly listAgents: () => Effect.Effect<ReadonlyArray<Agent>>
    readonly getAgent: (id: string) => Effect.Effect<Agent | undefined>
    readonly agentForSession: (id: string) => Effect.Effect<string | undefined>
    readonly saveMessage: (message: Message, idempotencyKey?: string) =>
      Effect.Effect<{ message: Message; inserted: boolean }, Conflict>
    readonly getMessage: (id: string) => Effect.Effect<Message | undefined>
    readonly inbox: (agentId: string, afterId: string | undefined, limit: number, type?: MessageType) => Effect.Effect<ReadonlyArray<Mail>>
    readonly acknowledge: (agentId: string, messageId: string, now: number) => Effect.Effect<boolean>
    readonly communicationEvents: (afterId: number | undefined, limit: number) => Effect.Effect<ReadonlyArray<CommunicationEvent>>
    readonly communicationSnapshot: () => Effect.Effect<CommunicationSnapshot>
    readonly traceEvents: (traceId: string, limit: number) => Effect.Effect<ReadonlyArray<CommunicationEvent>>
}>() {}

export const StoreLive = (file = "relay.db") => Layer.scoped(
  Store,
  Effect.acquireRelease(
    Effect.sync(() => {
      const db = new Database(file)
      db.exec("PRAGMA journal_mode = WAL")
      db.exec(`
        CREATE TABLE IF NOT EXISTS repositories (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, paths TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
          status TEXT NOT NULL, priority TEXT NOT NULL, assignee TEXT, dependencies TEXT NOT NULL,
          progress TEXT NOT NULL, artifacts TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (repository_id) REFERENCES repositories(id)
        );
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, task_id TEXT NOT NULL,
          actor TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mcp_tool_metrics (
          tool TEXT PRIMARY KEY,
          calls INTEGER NOT NULL,
          request_characters INTEGER NOT NULL,
          response_characters INTEGER NOT NULL,
          estimated_request_tokens INTEGER NOT NULL,
          estimated_response_tokens INTEGER NOT NULL,
          estimated_workspace_baseline_tokens INTEGER NOT NULL,
          estimated_tokens_saved INTEGER NOT NULL,
          last_called_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agents (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_sessions (
          id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id), created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
          trace_id TEXT NOT NULL, causation_id TEXT, correlation_id TEXT,
          sender TEXT NOT NULL REFERENCES agents(id), recipient TEXT NOT NULL REFERENCES agents(id),
          type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_idempotency (
          sender TEXT NOT NULL REFERENCES agents(id),
          key TEXT NOT NULL,
          message_id TEXT NOT NULL REFERENCES messages(id),
          PRIMARY KEY (sender, key)
        );
        CREATE INDEX IF NOT EXISTS messages_reply_parent
          ON messages(causation_id) WHERE type = 'reply';
        CREATE INDEX IF NOT EXISTS messages_request_sequence
          ON messages(sequence) WHERE type = 'request';
        CREATE TABLE IF NOT EXISTS mailboxes (
          message_id TEXT PRIMARY KEY REFERENCES messages(id), agent_id TEXT NOT NULL REFERENCES agents(id),
          acknowledged_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS mailboxes_agent ON mailboxes(agent_id, acknowledged_at);
        CREATE TABLE IF NOT EXISTS communication_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL,
          message_id TEXT NOT NULL REFERENCES messages(id), trace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS communication_events_trace ON communication_events(trace_id, id);
      `)
      const taskColumns = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>
      if (!taskColumns.some(column => column.name === "revision")) {
        db.exec("ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0")
      }
      return db
    }),
    db => Effect.sync(() => db.close())
  ).pipe(Effect.map(db => {
    const addRepository = (value: Repository) => Effect.sync(() => {
      db.query("INSERT OR REPLACE INTO repositories VALUES (?, ?, ?, ?)").run(
        value.id, value.name, JSON.stringify(value.paths), value.createdAt)
    })
    const listRepositories = () => Effect.sync(() =>
      db.query("SELECT id, name, paths, created_at as createdAt FROM repositories ORDER BY name")
        .all().map((r: any) => ({ ...r, paths: JSON.parse(r.paths) })))
    const saveTasksAndEvents = (mutations: ReadonlyArray<TaskMutation>) => Effect.sync(() => {
      const staleRevision = Symbol("stale revision")
      const transaction = db.transaction(() => {
        const savedEvents: Array<RelayEvent> = []
        for (const { task, event, expectedRevision } of mutations) {
          if (expectedRevision === undefined) {
            db.query(`
              INSERT INTO tasks
                (id, repository_id, title, description, status, priority, assignee, dependencies, progress, artifacts, created_at, updated_at, revision)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(task.id, task.repositoryId, task.title, task.description, task.status, task.priority,
              task.assignee, JSON.stringify(task.dependencies), JSON.stringify(task.progress),
              JSON.stringify(task.artifacts), task.createdAt, task.updatedAt, task.revision)
          } else {
            const result = db.query(`
              UPDATE tasks SET repository_id = ?, title = ?, description = ?, status = ?, priority = ?,
                assignee = ?, dependencies = ?, progress = ?, artifacts = ?, updated_at = ?, revision = ?
              WHERE id = ? AND revision = ?
            `).run(task.repositoryId, task.title, task.description, task.status, task.priority,
              task.assignee, JSON.stringify(task.dependencies), JSON.stringify(task.progress),
              JSON.stringify(task.artifacts), task.updatedAt, task.revision, task.id, expectedRevision)
            if (result.changes === 0) throw staleRevision
          }
          const inserted = db.query("INSERT INTO events (type, task_id, actor, payload, created_at) VALUES (?, ?, ?, ?, ?)")
            .run(event.type, event.taskId, event.actor, JSON.stringify(event.payload), event.createdAt)
          savedEvents.push({ ...event, id: Number(inserted.lastInsertRowid) })
        }
        return savedEvents
      })
      try {
        return transaction()
      } catch (error) {
        if (error === staleRevision) return undefined
        throw error
      }
    })
    const saveTaskAndEvent = (task: Task, event: Omit<RelayEvent, "id">, expectedRevision?: number) =>
      Effect.map(saveTasksAndEvents([{ task, event, expectedRevision }]), events => events?.[0])
    const listTasks = () => Effect.sync(() =>
      db.query("SELECT *, created_at as createdAt, updated_at as updatedAt FROM tasks ORDER BY updated_at DESC")
        .all().map((r: any) => taskFromRow(r)))
    const getTask = (id: TaskId) => Effect.sync(() => {
      const row = db.query("SELECT *, created_at as createdAt, updated_at as updatedAt FROM tasks WHERE id = ?").get(id) as TaskRow | undefined
      return row && taskFromRow(row)
    })
    const claimTask = (id: TaskId, actor: string, now: number) => Effect.sync(() => {
      const transaction = db.transaction(() => {
        const result = db.query("UPDATE tasks SET status = 'in_progress', assignee = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND status = 'pending' AND assignee IS NULL")
          .run(actor, now, id)
        if (result.changes === 0) return undefined
        const row = db.query("SELECT *, created_at as createdAt, updated_at as updatedAt FROM tasks WHERE id = ?").get(id) as TaskRow
        const input = { type: "TaskClaimed" as const, taskId: id, actor, payload: { assignee: actor }, createdAt: now }
        const inserted = db.query("INSERT INTO events (type, task_id, actor, payload, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(input.type, input.taskId, input.actor, JSON.stringify(input.payload), input.createdAt)
        return { task: taskFromRow(row), event: { ...input, id: Number(inserted.lastInsertRowid) } }
      })
      return transaction()
    })
    const listEvents = (afterId = 0) => Effect.sync(() =>
      db.query("SELECT id, type, task_id as taskId, actor, payload, created_at as createdAt FROM events WHERE id > ? ORDER BY id")
        .all(afterId).map((r: any) => ({ ...r, payload: JSON.parse(r.payload) })))
    const recordMcpToolCall = (tool: string, requestCharacters: number, responseCharacters: number, now: number) =>
      Effect.gen(function* () {
        const workspace = {
          repositories: yield* listRepositories(),
          tasks: yield* listTasks(),
          events: yield* listEvents()
        }
        const requestTokens = Math.ceil(requestCharacters / 4)
        const responseTokens = Math.ceil(responseCharacters / 4)
        const baselineTokens = Math.ceil(JSON.stringify(workspace).length / 4)
        const tokensSaved = Math.max(0, baselineTokens - requestTokens - responseTokens)
        yield* Effect.sync(() => {
          db.query(`
            INSERT INTO mcp_tool_metrics (
              tool, calls, request_characters, response_characters,
              estimated_request_tokens, estimated_response_tokens,
              estimated_workspace_baseline_tokens, estimated_tokens_saved, last_called_at
            ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tool) DO UPDATE SET
              calls = calls + 1,
              request_characters = request_characters + excluded.request_characters,
              response_characters = response_characters + excluded.response_characters,
              estimated_request_tokens = estimated_request_tokens + excluded.estimated_request_tokens,
              estimated_response_tokens = estimated_response_tokens + excluded.estimated_response_tokens,
              estimated_workspace_baseline_tokens = estimated_workspace_baseline_tokens + excluded.estimated_workspace_baseline_tokens,
              estimated_tokens_saved = estimated_tokens_saved + excluded.estimated_tokens_saved,
              last_called_at = excluded.last_called_at
          `).run(tool, requestCharacters, responseCharacters, requestTokens, responseTokens, baselineTokens, tokensSaved, now)
        })
      })
    const getMcpMetrics = () => Effect.sync(() => {
      const byTool = db.query(`
        SELECT tool, calls, request_characters as requestCharacters,
          response_characters as responseCharacters,
          estimated_request_tokens as estimatedRequestTokens,
          estimated_response_tokens as estimatedResponseTokens,
          estimated_workspace_baseline_tokens as estimatedWorkspaceBaselineTokens,
          estimated_tokens_saved as estimatedTokensSaved,
          last_called_at as lastCalledAt
        FROM mcp_tool_metrics ORDER BY calls DESC, tool
      `).all() as Array<McpToolMetric>
      return byTool.reduce<McpMetrics>((total, metric) => ({
        calls: total.calls + metric.calls,
        requestCharacters: total.requestCharacters + metric.requestCharacters,
        responseCharacters: total.responseCharacters + metric.responseCharacters,
        estimatedRequestTokens: total.estimatedRequestTokens + metric.estimatedRequestTokens,
        estimatedResponseTokens: total.estimatedResponseTokens + metric.estimatedResponseTokens,
        estimatedWorkspaceBaselineTokens: total.estimatedWorkspaceBaselineTokens + metric.estimatedWorkspaceBaselineTokens,
        estimatedTokensSaved: total.estimatedTokensSaved + metric.estimatedTokensSaved,
        byTool: [...total.byTool, metric]
      }), {
        calls: 0,
        requestCharacters: 0,
        responseCharacters: 0,
        estimatedRequestTokens: 0,
        estimatedResponseTokens: 0,
        estimatedWorkspaceBaselineTokens: 0,
        estimatedTokensSaved: 0,
        byTool: []
      })
    })
    const messageFromRow = (row: any): Message => ({
      id: row.id, traceId: row.trace_id, causationId: row.causation_id,
      correlationId: row.correlation_id, from: row.sender, to: row.recipient,
      type: row.type, payload: JSON.parse(row.payload), createdAt: row.created_at
    })
    const registerAgent = (id: string, name: string, sessionId: string, now: number) => Effect.sync(() => {
      db.transaction(() => {
        db.query("INSERT INTO agents (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name").run(id, name, now)
        db.query("INSERT INTO agent_sessions VALUES (?, ?, ?)").run(sessionId, id, now)
      })()
      return { id: sessionId, agentId: id, createdAt: now }
    })
    const listAgents = () => Effect.sync(() =>
      db.query("SELECT id, name, created_at AS createdAt FROM agents ORDER BY id").all() as Agent[])
    const getAgent = (id: string) => Effect.sync(() =>
      db.query("SELECT id, name, created_at AS createdAt FROM agents WHERE id = ?").get(id) as Agent | undefined)
    const agentForSession = (id: string) => Effect.sync(() =>
      (db.query("SELECT agent_id FROM agent_sessions WHERE id = ?").get(id) as { agent_id: string } | null)?.agent_id)
    const getMessage = (id: string) => Effect.sync(() => {
      const row = db.query("SELECT * FROM messages WHERE id = ?").get(id)
      return row ? messageFromRow(row) : undefined
    })
    const appendCommunicationEvent = (type: CommunicationEvent["type"], message: Message, agentId: string, now: number) =>
      db.query("INSERT INTO communication_events (type, message_id, trace_id, agent_id, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(type, message.id, message.traceId, agentId, now)
    const saveMessage = (message: Message, idempotencyKey?: string) => Effect.suspend(() => {
      const result = db.transaction(() => {
        if (idempotencyKey !== undefined) {
          const row = db.query(`
            SELECT m.* FROM message_idempotency AS k
            JOIN messages AS m ON m.id = k.message_id
            WHERE k.sender = ? AND k.key = ?
          `).get(message.from, idempotencyKey)
          if (row) {
            const previous = messageFromRow(row)
            const matches = previous.to === message.to &&
              previous.type === message.type &&
              previous.causationId === message.causationId &&
              Bun.deepEquals(previous.payload, message.payload, true)
            return matches ? { message: previous, inserted: false } : undefined
          }
        }
        db.query(`INSERT INTO messages
          (id, trace_id, causation_id, correlation_id, sender, recipient, type, payload, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(message.id, message.traceId, message.causationId,
          message.correlationId, message.from, message.to, message.type, JSON.stringify(message.payload), message.createdAt)
        if (idempotencyKey !== undefined) {
          db.query("INSERT INTO message_idempotency (sender, key, message_id) VALUES (?, ?, ?)")
            .run(message.from, idempotencyKey, message.id)
        }
        db.query("INSERT INTO mailboxes VALUES (?, ?, NULL)").run(message.id, message.to)
        appendCommunicationEvent("MessagePersisted", message, message.from, message.createdAt)
        if (message.type === "reply" && message.causationId &&
          (db.query("SELECT COUNT(*) AS count FROM messages WHERE causation_id = ? AND type = 'reply'")
            .get(message.causationId) as { count: number }).count === 1) {
          const original = db.query("SELECT * FROM messages WHERE id = ?").get(message.causationId)
          if (original) appendCommunicationEvent("RequestResolved", messageFromRow(original), message.from, message.createdAt)
        }
        return { message, inserted: true }
      }).immediate()
      return result
        ? Effect.succeed(result)
        : Effect.fail(new Conflict({ message: "idempotencyKey was already used for a different message" }))
    })
    const inbox = (agentId: string, afterId: string | undefined, limit: number, type?: MessageType) => Effect.sync(() => {
      const cursor = afterId
        ? (db.query("SELECT sequence FROM messages WHERE id = ?").get(afterId) as { sequence: number } | null)?.sequence
        : 0
      // Unknown cursors must not silently skip or rewind mail.
      if (cursor === undefined) return []
      return db.query(`SELECT m.*, b.acknowledged_at FROM messages m JOIN mailboxes b ON b.message_id = m.id
        WHERE b.agent_id = ? AND b.acknowledged_at IS NULL AND m.sequence > ?
          AND (? IS NULL OR m.type = ?)
        ORDER BY m.sequence LIMIT ?`).all(agentId, cursor, type ?? null, type ?? null, limit)
        .map((row: any) => ({ message: messageFromRow(row), acknowledgedAt: row.acknowledged_at })) as Mail[]
    })
    const acknowledge = (agentId: string, messageId: string, now: number) => Effect.sync(() => db.transaction(() => {
      const changed = db.query("UPDATE mailboxes SET acknowledged_at = ? WHERE message_id = ? AND agent_id = ? AND acknowledged_at IS NULL")
        .run(now, messageId, agentId)
      if (!changed.changes) return false
      const row = db.query("SELECT * FROM messages WHERE id = ?").get(messageId)
      appendCommunicationEvent("MessageAcknowledged", messageFromRow(row), agentId, now)
      return true
    })())
    const communicationEvents = (afterId: number | undefined, limit: number) => Effect.sync(() =>
      db.query(`SELECT id, type, message_id AS messageId, trace_id AS traceId,
        agent_id AS agentId, created_at AS createdAt FROM communication_events
        WHERE id > ? ORDER BY id LIMIT ?`).all(afterId ?? 0, limit) as CommunicationEvent[])
    const traceEvents = (traceId: string, limit: number) => Effect.sync(() =>
      db.query(`SELECT id, type, message_id AS messageId, trace_id AS traceId,
        agent_id AS agentId, created_at AS createdAt FROM communication_events
        WHERE trace_id = ? ORDER BY id LIMIT ?`).all(traceId, limit) as CommunicationEvent[])
    const communicationSnapshot = () => Effect.sync(() => db.transaction((): CommunicationSnapshot => {
      const events = db.query<CommunicationEvent, []>(`
        SELECT id, type, message_id AS messageId, trace_id AS traceId,
          agent_id AS agentId, created_at AS createdAt
        FROM communication_events ORDER BY id DESC LIMIT 30
      `).all()
      const pendingRequests = db.query<CommunicationSnapshot["pendingRequests"][number], []>(`
        SELECT request.id, request.sender AS "from", request.recipient AS "to",
          request.created_at AS createdAt
        FROM messages AS request
        WHERE request.type = 'request' AND NOT EXISTS (
          SELECT 1 FROM messages AS reply
          WHERE reply.causation_id = request.id AND reply.type = 'reply'
        )
        ORDER BY request.sequence LIMIT 30
      `).all()
      return { events, pendingRequests }
    })())
    return Store.of({
      addRepository, listRepositories, saveTaskAndEvent, saveTasksAndEvents, listTasks, getTask, claimTask, listEvents,
      recordMcpToolCall, getMcpMetrics, registerAgent, listAgents, getAgent, agentForSession,
      saveMessage, getMessage, inbox, acknowledge, communicationEvents, communicationSnapshot, traceEvents
    })
  }))
)
