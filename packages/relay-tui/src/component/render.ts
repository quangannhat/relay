import { communicationPageSize, isCommunicationView, maxCommunicationOffset, selectedRepository, visibleTasks } from "../context/state.js"
import type { AppState } from "../context/state.js"

const esc = "\u001b["
const bold = (text: string) => `\u001b[1m${text}\u001b[0m`
const dim = (text: string) => `\u001b[2m${text}\u001b[0m`

const terminalLine = (text: string, width: number) => {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
  if (Bun.stringWidth(clean) <= width) return clean
  let result = ""
  let columns = 0
  for (const character of clean) {
    columns += Bun.stringWidth(character)
    if (columns >= width) break
    result += character
  }
  return `${result}…`
}
const time = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")

const renderCommunication = (state: AppState, width: number) => {
  const timeline = state.view === "communication"
  const rows = communicationPageSize()
  const start = Math.min(state.communicationOffset, maxCommunicationOffset(state))
  console.log(`\n  ${bold(timeline ? "COMMUNICATION TIMELINE" : "PENDING REQUESTS")}  ${dim(timeline ? "newest first · UTC" : "oldest first · UTC")}\n`)
  if (!state.communication) {
    console.log(state.communicationError ? "  Communication data unavailable." : "  Loading communication data…")
    return
  }
  const lines = timeline
    ? state.communication.events.map(event =>
      `  ${time(event.createdAt)}  ${event.type}  ${event.messageId}  @${event.agentId}`)
    : state.communication.pendingRequests.map(request =>
      `  ${time(request.createdAt)}  ${request.id}  ${request.from} → ${request.to}`)
  if (!lines.length) console.log(timeline ? "  No communication events yet." : "  No requests awaiting a reply.")
  for (const line of lines.slice(start, start + rows)) console.log(terminalLine(line, width))
}

export const render = (state: AppState) => {
  const width = Math.max(50, process.stdout.columns ?? 80)
  const tasks = visibleTasks(state)
  const selected = tasks[state.selected]
  const rule = "─".repeat(width)
  process.stdout.write(`${esc}2J${esc}H`)
  console.log(`${bold(" ◈ RELAY")} ${dim("coordination workspace")}`)
  console.log(dim(rule))
  if (isCommunicationView(state.view)) {
    renderCommunication(state, width)
  } else if (state.view === "events") {
    console.log(`\n  ${bold("EVENT STREAM")}  ${dim("latest 30")}\n`)
    if (state.events.length === 0) console.log("  No events yet.")
    for (const event of state.events.slice(-30).reverse()) {
      console.log(`  #${String(event.id).padEnd(4)} ${event.type.padEnd(18)} ${event.taskId}  ${dim(`@${event.actor}`)}`)
    }
  } else if (state.view === "details" && selected) {
    console.log(`\n  ${bold(selected.title)}\n`)
    console.log(`  ${dim("ID")}           ${selected.id}`)
    console.log(`  ${dim("STATUS")}       ${selected.status}`)
    console.log(`  ${dim("PRIORITY")}     ${selected.priority}`)
    console.log(`  ${dim("ASSIGNEE")}     ${selected.assignee ?? "unassigned"}`)
    console.log(`  ${dim("REPOSITORY")}   ${state.repositories.find(repo => repo.id === selected.repositoryId)?.name ?? selected.repositoryId}`)
    console.log(`  ${dim("DEPENDENCIES")} ${selected.dependencies.join(", ") || "none"}`)
    console.log(`\n  ${dim(selected.description || "No description.")}`)
    console.log(`\n  ${bold("PROGRESS")}`)
    for (const update of selected.progress) console.log(`  · ${update}`)
    if (!selected.progress.length) console.log(`  ${dim("No progress reported.")}`)
    console.log(`\n  ${bold("ARTIFACTS")}`)
    for (const artifact of selected.artifacts) console.log(`  · ${artifact}`)
    if (!selected.artifacts.length) console.log(`  ${dim("No artifacts published.")}`)
  } else {
    console.log(`\n  ${bold("TASK BOARD")}  ${dim(`${tasks.length} of ${state.tasks.length} tasks`)}`)
    const repository = selectedRepository(state)?.name ?? "all"
    console.log(`  ${terminalLine(`[ ] Repository ${repository}`, width - 2)}`)
    console.log(`  s Status ${state.status ?? "all"} · f Priority ${state.priority ?? "all"}\n`)
    if (!tasks.length) console.log(`  ${dim(state.tasks.length ? "No tasks match these filters." : "No tasks yet. Press n to create one.")}`)
    for (const [index, task] of tasks.entries()) {
      const marker = index === state.selected ? "›" : " "
      const status = task.status.toUpperCase().padEnd(11)
      const owner = task.assignee ? ` @${task.assignee}` : ""
      const title = task.title.length > width - 42 ? `${task.title.slice(0, width - 45)}…` : task.title
      console.log(`  ${marker} ${status} ${task.priority.padEnd(7)} ${title}${dim(owner)}`)
    }
  }
  console.log(`\n${dim(rule)}`)
  if (state.titleInput !== null) {
    const repository = selectedRepository(state) ?? state.repositories[0]
    console.log(`  ${terminalLine(`New task in ${repository?.name ?? "repository"}: ${state.titleInput}█`, width - 2)}`)
    console.log(dim("  Enter create   Esc cancel"))
  } else if (isCommunicationView(state.view)) {
    console.log(`  ${state.running ? state.communicationError : state.message}`)
    console.log(dim("  ↑/↓ scroll   c timeline   p pending   b board   r refresh   q quit"))
  } else {
    console.log(`  ${state.message || (state.loading ? "Refreshing…" : "Connected")}`)
    console.log(dim("  ↑/↓ navigate   enter details   n new task   e events   c timeline   p pending   r refresh   q quit"))
  }
}
