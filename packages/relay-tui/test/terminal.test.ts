import { expect, it } from "bun:test"
import { Effect } from "effect"
import { RelayRpcClient, RelayRpcClientLive } from "relay-daemon/client"

it("switches communication views and quits in an interactive Bun pseudo-terminal", async () => {
  const cwd = process.cwd()
  const directory = `/tmp/relay-tui-${crypto.randomUUID()}`
  const socketPath = `${directory}/relay.sock`
  const databasePath = `${directory}/relay.db`
  await Bun.$`mkdir -p ${directory}`.quiet()

  const daemon = Bun.spawn(["bun", "run", "packages/relay-daemon/src/main.ts"], {
    cwd,
    env: { ...Bun.env, RELAY_SOCKET: socketPath, RELAY_DB: databasePath },
    stdout: "ignore",
    stderr: "ignore"
  })

  let output = ""
  let terminal: Bun.Terminal | undefined
  let step = 0
  let update: Promise<void> | undefined
  const exchange = Effect.scoped(Effect.gen(function* () {
    const relay = yield* RelayRpcClient
    const sender = yield* relay.RegisterAgent({ agentId: "sender", name: "Sender" })
    const recipient = yield* relay.RegisterAgent({ agentId: "recipient", name: "Recipient" })
    const request = yield* relay.SendMessage({
      sessionId: sender.id, to: recipient.agentId, type: "request", payload: "ping"
    })
    yield* Effect.tryPromise(async () => {
      for (let attempt = 0; attempt < 60; attempt++) {
        if (output.includes("sender → recipient")) return
        await Bun.sleep(50)
      }
      throw new Error("Pending request did not appear after sending")
    })
    yield* relay.ReplyMessage({ sessionId: recipient.id, replyTo: request.id, payload: "pong" })
  }).pipe(Effect.provide(RelayRpcClientLive(socketPath))))
  const tui = Bun.spawn(["bun", "run", "packages/relay-tui/src/main.ts"], {
    cwd,
    env: { ...Bun.env, RELAY_SOCKET: socketPath, RELAY_DB: databasePath },
    terminal: {
      cols: 100,
      rows: 30,
      data: (pty, data) => {
        output += new TextDecoder().decode(data)
        terminal = pty
        if (step === 0 && output.includes("\u001b[?25l")) {
          step++
          pty.write("c")
        } else if (step === 1 && output.includes("No communication events yet.")) {
          step++
          pty.write("p")
        } else if (step === 2 && output.includes("No requests awaiting a reply.")) {
          step++
          update = Effect.runPromise(exchange)
          void update.catch(() => pty.write("q"))
        } else if (step === 3 && output.includes("sender → recipient") &&
          output.lastIndexOf("No requests awaiting a reply.") > output.lastIndexOf("sender → recipient")) {
          step++
          pty.write("bq")
        }
      }
    }
  })
  terminal = tui.terminal

  try {
    await Promise.race([
      tui.exited,
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error(`TUI did not exit after q; output: ${JSON.stringify(output)}`)),
        8000
      ))
    ])
    await update
    expect(step).toBe(4)
    expect(tui.exitCode).toBe(0)
    expect(output).toContain("TASK BOARD")
    expect(output).toContain("COMMUNICATION TIMELINE")
    expect(output).toContain("PENDING REQUESTS")
    expect(output).toContain("Shutting down")
    const interactiveOutput = output.slice(output.indexOf("\u001b[?25l"))
    expect(interactiveOutput).toContain("\r\n")
  } finally {
    if (tui.exitCode === null) tui.kill("SIGTERM")
    if (daemon.exitCode === null) {
      daemon.kill("SIGTERM")
      await daemon.exited
    }
    terminal?.close()
    await Bun.$`rm -rf ${directory}`.quiet()
  }
}, 12_000)
