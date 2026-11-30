import type { CommunicationSnapshot } from "relay-core/communication"
import type { RelayEvent, Repository, Task } from "relay-core/domain"

export type View = "board" | "events" | "details" | "communication" | "pending"
export type AppState = {
  view: View
  repositories: ReadonlyArray<Repository>
  tasks: ReadonlyArray<Task>
  events: ReadonlyArray<RelayEvent>
  communication: CommunicationSnapshot | null
  communicationError: string
  communicationOffset: number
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
