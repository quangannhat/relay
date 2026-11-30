import { expect, it } from "bun:test"
import { RepositoryId, TaskId, type Task } from "relay-core/domain"
import { changeTaskFilter, createState, selectedRepository, visibleTasks } from "../src/context/state.js"

it("combines board filters and cycles back to all repositories", () => {
  const state = createState()
  const alpha = RepositoryId.make("alpha")
  const beta = RepositoryId.make("beta")
  state.repositories = [
    { id: alpha, name: "Alpha", paths: [], createdAt: 0 },
    { id: beta, name: "Beta", paths: [], createdAt: 0 }
  ]
  const task: Task = {
    id: TaskId.make("matching"), repositoryId: beta, title: "Matching",
    description: "", priority: "low", status: "pending", assignee: null,
    dependencies: [], progress: [], artifacts: [], revision: 0, createdAt: 0, updatedAt: 0
  }
  state.tasks = [
    { ...task, id: TaskId.make("wrong-repository"), repositoryId: alpha },
    { ...task, id: TaskId.make("wrong-status"), status: "completed" },
    { ...task, id: TaskId.make("wrong-priority"), priority: "high" },
    task
  ]
  state.selected = 3
  state.view = "details"
  changeTaskFilter(state, "[")
  changeTaskFilter(state, "s")
  changeTaskFilter(state, "f")
  expect(selectedRepository(state)?.id).toBe(beta)
  expect(visibleTasks(state)).toEqual([task])
  expect(state.selected).toBe(0)
  expect(state.view).toBe("board")

  changeTaskFilter(state, "]")
  expect(selectedRepository(state)).toBeUndefined()
  expect(visibleTasks(state).map(task => task.id)).toEqual(["wrong-repository", "matching"])
})
