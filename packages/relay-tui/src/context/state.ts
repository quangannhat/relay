import type { CommunicationSnapshot } from "relay-core/communication"
import { TaskPriority, TaskStatus, type RelayEvent, type Repository, type Task } from "relay-core/domain"

export type View = "board" | "events" | "details" | "communication" | "pending"
export type AppState = {
  view: View
  repositories: ReadonlyArray<Repository>
  tasks: ReadonlyArray<Task>
  events: ReadonlyArray<RelayEvent>
  communication: CommunicationSnapshot | null
  communicationError: string
  communicationOffset: number
  repositoryId: string | undefined
  status: TaskStatus | undefined
  priority: TaskPriority | undefined
  selected: number
  message: string
  loading: boolean
  running: boolean
  titleInput: string | null
}

export const createState = (): AppState => ({
  view: "board",
  repositories: [],
  tasks: [],
  events: [],
  communication: null,
  communicationError: "",
  communicationOffset: 0,
  repositoryId: undefined,
  status: undefined,
  priority: undefined,
  selected: 0,
  message: "Connecting to Relay daemon…",
  loading: true,
  running: true,
  titleInput: null
})

export const isCommunicationView = (view: View) => view === "communication" || view === "pending"

export const communicationPageSize = () => Math.max(1, Math.min(30, (process.stdout.rows || 30) - 9))

export const maxCommunicationOffset = (state: AppState) => {
  const items = state.view === "communication" ? state.communication?.events : state.communication?.pendingRequests
  return Math.max(0, (items?.length ?? 0) - communicationPageSize())
}

export const visibleTasks = (state: AppState) => state.tasks.filter(task =>
  (state.repositoryId === undefined || task.repositoryId === state.repositoryId) &&
  (state.status === undefined || task.status === state.status) &&
  (state.priority === undefined || task.priority === state.priority)
)

export const selectedRepository = (state: AppState) =>
  state.repositories.find(repository => repository.id === state.repositoryId)

const cycle = <T>(options: ReadonlyArray<T>, current: T | undefined, direction = 1) => {
  const values = [undefined, ...options]
  const index = Math.max(0, values.indexOf(current))
  return values[(index + direction + values.length) % values.length]
}

export const changeTaskFilter = (state: AppState, key: string) => {
  switch (key) {
    case "s": state.status = cycle(TaskStatus.literals, state.status); break
    case "f": state.priority = cycle(TaskPriority.literals, state.priority); break
    case "[":
    case "]":
      state.repositoryId = cycle(state.repositories.map(repository => repository.id), state.repositoryId, key === "[" ? -1 : 1)
      break
    default: return
  }
  state.selected = 0
  state.view = "board"
}
