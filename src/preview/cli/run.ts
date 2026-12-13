import * as NodeNet from "node:net"

import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"

import { CliClient, CommandError } from "../../cli/runtime.ts"
import type { StartPreview, StartedPreview } from "../api.ts"
import { Close, FINAL } from "../protocol.ts"
import { startPreview, stopPreview } from "./api.ts"
import { tunnel } from "./relay.ts"

const host = "127.0.0.1"

// Check explicit ports too, so we don't accidentally share an unrelated listener.
export function freePort(port: number) {
  return Effect.callback<number, CommandError>((resume, signal) => {
    const server = NodeNet.createServer()
    server.once("error", (cause) => resume(Effect.fail(new CommandError({ message: cause.message, cause }))))
    server.listen({ port, host, signal }, () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address !== "string") resume(Effect.succeed(address.port))
        else resume(Effect.fail(new CommandError({ message: "Couldn't find a free loopback port" })))
      })
    })
  })
}

function spawn(command: readonly string[], port: number, { id, url }: StartedPreview, background: boolean) {
  const args = command.map((arg) =>
    arg.replaceAll("{host}", host).replaceAll("{port}", String(port)).replaceAll("{id}", id).replaceAll("{url}", url)
  )
  return Bun.spawn(args, {
    env: { ...process.env, HOST: host, PORT: String(port), PREVIEW_ID: id, PREVIEW_URL: url },
    // Watchers may treat EOF on stdin as a request to stop. Keep the pipe open in the worker.
    stdio: [background ? "pipe" : "inherit", "inherit", "inherit"],
    windowsHide: background,
    detached: true
  })
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    return process.kill(-pid, signal)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false
    throw error
  }
}

// Package managers often leave a grandchild serving requests. Target the whole process group,
// even if its leader already exited.
const shutdown = Effect.fn("Preview.shutdown")(function* (pid: number, signal: NodeJS.Signals) {
  if (process.platform === "win32") {
    yield* Effect.promise(
      () =>
        Bun.spawn(["taskkill", "/T", "/F", "/PID", String(pid)], {
          windowsHide: true,
          stdio: ["ignore", "ignore", "ignore"]
        }).exited
    )
    return
  }
  if (!signalGroup(pid, signal)) return
  for (let i = 0; i < 60; i++) {
    yield* Effect.sleep(50)
    if (!signalGroup(pid, 0)) return
  }
  signalGroup(pid, "SIGKILL")
})

const hangup = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void)
  process.once("SIGHUP", stop)
  return Effect.sync(() => process.off("SIGHUP", stop))
})

export const run = Effect.fn("Preview.run")(
  function* (
    input: StartPreview,
    requestedPort: number,
    command: readonly string[],
    background?: { ready: (preview: StartedPreview) => void; ended: (message: string) => void }
  ) {
    const client = yield* Effect.flatten(CliClient)
    const port = yield* freePort(requestedPort)
    let stopSignal: NodeJS.Signals = "SIGTERM"
    let replaced = false
    // Allow Ctrl-C during the POST. A ticket committed before a lost reply expires without a live tunnel.
    const preview = yield* Effect.acquireRelease(
      startPreview(client, input),
      (lease) =>
        replaced ? Effect.void : stopPreview(client, lease.id).pipe(Effect.timeout("5 seconds"), Effect.ignore),
      { interruptible: true }
    )
    // BunRuntime interrupts the root on SIGINT and SIGTERM. Remember which signal to forward.
    const ctrlC = () => {
      stopSignal = "SIGINT"
    }
    process.prependListener("SIGINT", ctrlC)
    yield* Effect.addFinalizer(() => Effect.sync(() => process.off("SIGINT", ctrlC)))
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () => spawn(command, port, preview, background !== undefined),
        catch: (cause) =>
          new CommandError({ message: cause instanceof Error ? cause.message : "Couldn't start dev server", cause })
      }),
      (child, exit) =>
        shutdown(child.pid, stopSignal).pipe(
          Effect.andThen(
            Exit.hasInterrupts(exit) ? Console.error("sloppa: interrupted; stopped the dev server") : Effect.void
          )
        )
    )
    function connected(reconnect: boolean) {
      if (reconnect) return Console.error(`sloppa: reconnected to ${preview.url}`)
      return Console.error(
        `preview_url: ${preview.url}\npreview_id: ${preview.id}\npreview_port: ${port}\npreview_expires_at: ${preview.expiresAt ?? "never"}`
      )
    }
    const result = yield* Effect.raceAllFirst([
      Effect.map(
        Effect.promise(() => child.exited),
        (code) => ({ type: "exit", code }) as const
      ),
      Effect.as(hangup, { type: "hangup" } as const),
      Effect.map(tunnel(preview, port, connected, background?.ready), (code) => ({ type: "end", code }) as const)
    ])
    switch (result.type) {
      case "exit":
        background?.ended(
          `Dev server exited before it was ready (exit ${result.code}). Run without --background to see dev server output.`
        )
        yield* Console.error(`sloppa: the dev server exited (${result.code}); the preview is gone`)
        process.exitCode = result.code
        break
      case "hangup":
        stopSignal = "SIGHUP"
        yield* Console.error("sloppa: interrupted; stopped the dev server")
        process.exitCode = 129
        break
      case "end":
        replaced = result.code === Close.Replaced
        background?.ended(`Preview ${FINAL[result.code] ?? "closed"} before it was ready`)
        yield* Console.error(`sloppa: preview ${FINAL[result.code] ?? "closed"}; stopped the dev server`)
        if (result.code !== Close.Stopped && result.code !== Close.Expired) process.exitCode = 1
        break
    }
  },
  (effect) => Effect.flatMap(Scope.make("parallel"), (scope) => Scope.use(effect, scope))
)
