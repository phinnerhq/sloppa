import * as NodeWorkerThreads from "node:worker_threads"

import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"

import { ApiError } from "../contract/error.ts"
import type { Entry } from "../schema.ts"
import type { Backend } from "./catalog.ts"

// Bun resolves embedded worker URLs relative to the compiled main entrypoint.
declare const SLOPPA_PUBLISH_WORKER: string
const script = typeof SLOPPA_PUBLISH_WORKER === "string" ? SLOPPA_PUBLISH_WORKER : "./publish.worker.ts"

export type Write =
  | { type: "remember"; hash: string; size: number }
  | { type: "publish"; name: string; base: number | null; collection: string; entries: readonly Entry[] }
  | { type: "rollback"; name: string; base: number; revision: number }
  | { type: "unpublish"; name: string; base: number }

export type WriteResult = { revision?: number } | { status: number; message: string } | { databaseError: string }

export const createPublisher = Effect.fn("Publisher.make")(function* (path: string, backend: Backend) {
  const queue = yield* Semaphore.make(1)
  const revisions = yield* Semaphore.make(4)
  let worker: NodeWorkerThreads.Worker | undefined
  let reply: ((response: Effect.Effect<number | undefined, ApiError>) => void) | undefined
  let closed = false

  function start() {
    const target = new NodeWorkerThreads.Worker(new URL(script, import.meta.url), { workerData: { path, backend } })
    let fault: Error | undefined
    target.on("error", (error: Error) => {
      fault = error
    })
    target.on("exit", () => {
      const resume = reply
      worker = undefined
      reply = undefined
      resume?.(Effect.die(fault ?? new Error("Publication worker stopped")))
    })
    target.on("message", (result: WriteResult) => {
      const resume = reply
      reply = undefined
      if ("status" in result) resume?.(Effect.fail(new ApiError(result.status, result.message)))
      else if ("databaseError" in result)
        resume?.(Effect.die(Object.assign(new Error("Publication write failed"), { code: result.databaseError })))
      else resume?.(Effect.succeed(result.revision))
    })
    return target
  }

  // Waiting for the worker is cancellable. Once posted, hold the permit through
  // commit or rollback so neither interruption nor shutdown can detach a write.
  function send(request: Write) {
    return Effect.callback<number | undefined, ApiError>((resume) => {
      if (closed) return resume(Effect.die(new Error("Storage is closed")))
      worker ??= start()
      worker.postMessage(request)
      reply = resume
    }).pipe(Effect.uninterruptible, Semaphore.withPermit(queue))
  }

  yield* Effect.addFinalizer(() => {
    closed = true
    return queue.withPermit(
      Effect.callback<void>((resume) => {
        if (!worker) return resume(Effect.void)
        worker.once("exit", () => resume(Effect.void))
        worker.postMessage(null)
      })
    )
  })

  // Blob registrations already hold one of the 16 upload slots.
  const revise = Effect.fn("Publisher.revise")(function* (request: Write) {
    const result = yield* revisions.withPermitsIfAvailable(1)(send(request))
    if (Option.isNone(result)) return yield* new ApiError(429, "Too many pending publications")
    return result.value
  })

  const publish = Effect.fn("Publisher.publish")(function* (
    name: string,
    base: number | null,
    collection: string,
    entries: readonly Entry[]
  ) {
    const revision = yield* revise({ type: "publish", name, base, collection, entries })
    if (revision === undefined) return yield* Effect.die(new Error("Publication worker returned no revision"))
    return revision
  })

  return {
    publish,
    rollback: (name: string, base: number, revision: number) =>
      Effect.asVoid(revise({ type: "rollback", name, base, revision })),
    unpublish: (name: string, base: number) => Effect.asVoid(revise({ type: "unpublish", name, base })),
    remember: (hash: string, size: number) => Effect.asVoid(send({ type: "remember", hash, size }))
  }
})
