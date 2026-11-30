import { Effect, Schedule, Stream } from "effect"
import { RelayRpcClient, RelayRpcClientLive, subscribeTaskEvents } from "relay-daemon/client"
import { relaySocketPath } from "relay-daemon/socket"
import { changeTaskFilter, createState, isCommunicationView, maxCommunicationOffset, selectedRepository, visibleTasks } from "./context/state.js"
import { render } from "./component/render.js"

const state = createState()
const stty = (args: string[]) => Bun.spawnSync({
  cmd: ["stty", ...args],
  stdin: "inherit",
  stdout: "pipe",
  stderr: "ignore"
})

const program = Effect.gen(function* () {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return yield* Effect.fail(new Error("Relay TUI requires an interactive terminal"))
  }
  const relay = yield* RelayRpcClient
  let refreshing = false
  let refreshQueued = false
  let eventCursor = 0
  const refresh = async () => {
    if (refreshing) {
      refreshQueued = true
      return
    }
    refreshing = true
    state.loading = true
    state.message = "Refreshing from daemon…"
    render(state)
    try {
      do {
        refreshQueued = false
        const data = await Effect.runPromise(Effect.gen(function* () {
          const repositories = yield* relay.ListRepositories(undefined)
          const tasks = yield* relay.ListTasks(undefined)
          const events = yield* relay.GetEvents({ afterId: eventCursor })
          return { repositories, tasks, events }
        }))
        const selectedId = visibleTasks(state)[state.selected]?.id
        state.repositories = data.repositories
        if (!selectedRepository(state)) state.repositoryId = undefined
        state.tasks = data.tasks
        const tasks = visibleTasks(state)
        const previousIndex = tasks.findIndex(task => task.id === selectedId)
        state.selected = previousIndex >= 0 ? previousIndex : Math.min(state.selected, Math.max(0, tasks.length - 1))
        if (state.view === "details" && previousIndex < 0) state.view = "board"
        for (const event of data.events) {
          if (event.id <= eventCursor) continue
          eventCursor = event.id
          state.events = [...state.events, event].slice(-500)
        }
      } while (refreshQueued && state.running)
      state.message = ""
    } catch (error) {
      state.message = `Daemon unavailable: ${error instanceof Error ? error.message : String(error)}`
    } finally {
      state.loading = false
      refreshing = false
      if (state.running) render(state)
    }
  }
  let communicationRefreshing = false
  const refreshCommunication = Effect.suspend(() => {
    if (communicationRefreshing) return Effect.void
    communicationRefreshing = true
    return relay.CommunicationSnapshot(undefined).pipe(
      Effect.timeout("5 seconds"),
      Effect.match({
        onSuccess: snapshot => {
          state.communication = snapshot
          state.communicationOffset = Math.min(state.communicationOffset, maxCommunicationOffset(state))
          state.communicationError = ""
        },
        onFailure: () => {
          state.communicationError = "Communication refresh failed. Retrying…"
        }
      }),
      Effect.ensuring(Effect.sync(() => {
        communicationRefreshing = false
        if (state.running && isCommunicationView(state.view)) render(state)
      }))
    )
  })
  yield* Effect.forkScoped(
    Effect.suspend(() => isCommunicationView(state.view) ? refreshCommunication : Effect.void)
      .pipe(Effect.repeat(Schedule.spaced("2 seconds")))
  )
  render(state)
  void refresh()
  const watchEvents = Effect.suspend(() => Stream.runForEach(
    subscribeTaskEvents(relay, eventCursor),
    event => Effect.gen(function* () {
      if (event.id <= eventCursor) return
      eventCursor = event.id
      state.events = [...state.events, event].slice(-500)
      yield* Effect.promise(refresh)
    })
  )).pipe(
    Effect.catchAllCause(cause => Effect.sync(() => {
      if (state.running) {
        state.message = `Event subscription failed: ${String(cause)}`
        render(state)
      }
    }))
  )
  yield* Effect.forkScoped(watchEvents)

  const handleKey = (key: string) => Effect.gen(function* () {
    if (state.titleInput !== null) {
      if (key === "\r" || key === "\n") {
        const title = state.titleInput.trim()
        state.titleInput = null
        const repository = selectedRepository(state) ?? state.repositories[0]
        if (title && repository) {
          yield* relay.CreateTask({ repositoryId: repository.id, title, actor: "human" })
          state.message = "Task created."
          yield* Effect.promise(refresh)
        }
      } else if (key === "\u001b") state.titleInput = null
      else if (key === "\u007f" || key === "\b") state.titleInput = state.titleInput.slice(0, -1)
      else if (key.length === 1 && key >= " ") state.titleInput += key
      render(state)
      return
    }
    if (key === "q" || key === "\u0003") {
      state.running = false
      state.message = "Shutting down…"
      render(state)
      return
    }
    if (key === "c" || key === "p") {
      const view = key === "c" ? "communication" : "pending"
      state.view = state.view === view ? "board" : view
      state.communicationOffset = 0
      render(state)
      if (isCommunicationView(state.view)) yield* refreshCommunication
      return
    }
    if (isCommunicationView(state.view)) {
      if (key === "r") yield* refreshCommunication
      else if (key === "b" || key === "\u001b") state.view = "board"
      else if (key === "e") state.view = "events"
      else if (key === "\u001b[A" || key === "k") {
        state.communicationOffset = Math.max(0, state.communicationOffset - 1)
      } else if (key === "\u001b[B" || key === "j") {
        state.communicationOffset = Math.min(maxCommunicationOffset(state), state.communicationOffset + 1)
      }
      render(state)
      return
    }
    const tasks = visibleTasks(state)
    if (key === "\u001b[A" || key === "k") state.selected = Math.max(0, state.selected - 1)
    else if (key === "\u001b[B" || key === "j") state.selected = Math.min(Math.max(0, tasks.length - 1), state.selected + 1)
    else if (key === "\r" && tasks.length) state.view = state.view === "details" ? "board" : "details"
    else if (key === "e") state.view = state.view === "events" ? "board" : "events"
    else if (key === "r") yield* Effect.promise(refresh)
    else if (key === "n") {
      if (!state.repositories.length) state.message = "Register a repository before creating tasks."
      else state.titleInput = ""
    } else if (key === "b" || key === "\u001b") state.view = "board"
    else if (state.view === "board" || state.view === "details") changeTaskFilter(state, key)
    render(state)
  })
  const onKey = (key: string) => {
    Effect.runPromise(handleKey(key)).catch(error => {
      state.message = error instanceof Error ? error.message : String(error)
      render(state)
    })
  }
  let pending = ""
  const decoder = new TextDecoder()
  const onData = (data: Uint8Array) => {
    pending += decoder.decode(data, { stream: true })
    while (pending.length) {
      if (pending.startsWith("\u001b")) {
        if (pending.length < 3) break
        const sequence = pending.slice(0, 3)
        if (sequence === "\u001b[A" || sequence === "\u001b[B") {
          onKey(sequence)
          pending = pending.slice(3)
          continue
        }
        onKey("\u001b")
        pending = pending.slice(1)
        continue
      }
      const [character] = Array.from(pending)
      onKey(character)
      pending = pending.slice(character.length)
    }
  }
  let terminalSettings = ""
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const saved = stty(["-g"])
      if (saved.exitCode !== 0) throw new Error("Unable to read terminal settings (stty -g failed)")
      terminalSettings = saved.stdout.toString().trim()
      const raw = stty(["raw", "-echo", "opost"])
      if (raw.exitCode !== 0) throw new Error("Unable to enable terminal key input (stty raw failed)")
      process.stdin.on("data", onData)
      process.stdin.resume()
    }),
    () => Effect.sync(() => {
      process.stdin.off("data", onData)
      if (terminalSettings) stty([terminalSettings])
      process.stdout.write("\u001b[?25h")
    })
  )
  process.stdout.write("\u001b[?25l")

  while (state.running) {
    yield* Effect.promise<void>(() => new Promise(resolve => {
      const check = setInterval(() => {
        if (!state.running) {
          clearInterval(check)
          resolve()
        }
      }, 100)
    }))
  }
})

Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(RelayRpcClientLive(relaySocketPath())))))
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error)
    process.exitCode = 1
  })
