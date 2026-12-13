import * as NodePath from "node:path"

import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

import { CommandError, diagnostic } from "../../cli/runtime.ts"
import { StartPreview } from "../api.ts"
import { run } from "./run.ts"

export const workerFlag = "--sloppa-preview-worker"

const Launch = Schema.Struct({
  input: StartPreview,
  port: Schema.Int,
  command: Schema.Array(Schema.String)
})
const isLaunch = Schema.is(Launch)
const isReady = Schema.is(
  Schema.Struct({ url: Schema.String, id: Schema.String, expiresAt: Schema.NullOr(Schema.String) })
)

function send(worker: Bun.Subprocess, message: typeof Launch.Type | "keep") {
  return Effect.try({
    try: () => worker.send(message),
    catch: (cause) => new CommandError({ message: "Lost contact with the preview worker", cause })
  })
}

// The launcher owns the worker until it confirms handoff. Closing a Bun IPC channel
// immediately after send() can discard queued writes.
export const background = Effect.fn("Preview.background")(function* (
  input: StartPreview,
  port: number,
  command: readonly string[]
) {
  const reply = Promise.withResolvers<unknown>()
  const kept = Promise.withResolvers<boolean>()
  const args = Bun.isStandaloneExecutable ? [] : ["--no-env-file", NodePath.resolve(import.meta.dir, "../../main.ts")]
  let started = false
  const worker = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([process.execPath, ...args, workerFlag], {
          env: process.env,
          windowsHide: true,
          detached: true,
          stdio: ["ignore", "ignore", "ignore"],
          ipc(message: unknown) {
            if (message === true) kept.resolve(true)
            else reply.resolve(message)
          },
          onDisconnect() {
            reply.resolve("Preview worker exited before startup")
            kept.resolve(false)
          }
        }),
      catch: (cause) => new CommandError({ message: diagnostic(cause), cause })
    }),
    (child) =>
      Effect.gen(function* () {
        child.disconnect()
        if (!started)
          yield* Effect.promise(() => child.exited).pipe(
            Effect.timeoutOrElse({
              duration: "10 seconds",
              orElse: () => Effect.sync(() => child.kill("SIGKILL"))
            })
          )
        child.unref()
      })
  )
  yield* send(worker, { input, port, command })
  const result = yield* Effect.promise(() => reply.promise).pipe(
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () =>
        Effect.fail(
          new CommandError({
            message: "Preview was not ready within 60 seconds. Run without --background to see dev server output."
          })
        )
    })
  )
  if (!isReady(result))
    return yield* new CommandError({ message: typeof result === "string" ? result : "Invalid preview worker response" })
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      yield* send(worker, "keep")
      started = yield* Effect.promise(() => kept.promise).pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(false) })
      )
      if (!started) return yield* new CommandError({ message: "Preview worker did not confirm startup" })
      yield* Console.error(
        `preview_id: ${result.id}\npreview_expires_at: ${result.expiresAt ?? "never"}\npreview_pid: ${worker.pid}`
      )
      yield* Console.log(result.url)
    })
  )
}, Effect.scoped)

// If the launcher dies before it accepts the URL, unwind the normal preview scope.
const abandoned = Effect.callback<void>((resume) => {
  const close = () => resume(Effect.void)
  const accept = (message: unknown) => {
    if (message !== "keep") return
    process.off("disconnect", close)
    process.off("message", accept)
    process.send?.(true)
  }
  process.once("disconnect", close)
  process.on("message", accept)
  if (!process.connected) close()
  return Effect.sync(() => {
    process.off("disconnect", close)
    process.off("message", accept)
  })
})

const launch = Effect.callback<typeof Launch.Type, CommandError>((resume) => {
  process.once("message", (message: unknown) => {
    resume(
      isLaunch(message) ? Effect.succeed(message) : Effect.fail(new CommandError({ message: "Invalid preview launch" }))
    )
  })
})

export const previewWorker = Effect.gen(function* () {
  const { input, port, command } = yield* launch
  yield* run(input, port, command, {
    ready({ url, id, expiresAt }) {
      process.send?.({ url, id, expiresAt })
    },
    ended(message) {
      if (process.connected) process.send?.(message)
    }
  })
}).pipe(
  Effect.tapCause((cause) =>
    Effect.sync(() => {
      if (process.connected) process.send?.(diagnostic(Cause.squash(cause)))
    })
  ),
  Effect.raceFirst(abandoned)
)
