import * as NodeWorkerThreads from "node:worker_threads"

import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Queue from "effect/Queue"
import type { SqlError } from "effect/sql"

import { ApiError, validate, PublicationBusy } from "../contract/error.ts"
import { openWriter, type Backend } from "./catalog.ts"
import type { Write, WriteResult } from "./publisher.ts"
import { checkName, checkText, describe } from "./validation.ts"

const port = NodeWorkerThreads.parentPort
if (!port) throw new Error("Publication worker needs a parent")
const { path, backend }: { path: string; backend: Backend } = NodeWorkerThreads.workerData
const batchSize = 250

// withTransaction only returns typed errors after cleanup. A failed rollback
// is a defect and stops the worker instead of reusing an unsafe connection.
function failure(error: ApiError | SqlError.SqlError): WriteResult {
  if (error._tag === "ApiError") return { status: error.status, message: error.message }
  if (error.reason._tag === "LockTimeoutError") return { status: 503, message: PublicationBusy }
  const cause = error.reason.cause
  const code = cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : "SQLITE_ERROR"
  return { databaseError: code }
}

const run = Effect.gen(function* () {
  const requests = yield* Queue.unbounded<Write | null>()
  port.on("message", (request: Write | null) => Queue.offerUnsafe(requests, request))
  const { sql, current, checkPublished, lookup } = yield* openWriter(path, backend)

  const compare = Effect.fn("Writer.compare")(function* (name: string, base: number | null) {
    yield* checkPublished(name)
    const head = yield* current(name)
    if (head !== base) return yield* new ApiError(409, `Publication changed, current revision is ${head}`)
  })

  const release = Effect.fn("Writer.release")(function* (name: string, collection: string, snapshot: number) {
    const updated = DateTime.formatIso(yield* DateTime.now)
    const [row] = yield* sql<{ revision: number }>`
      INSERT INTO releases(name, collection, updated, snapshot)
      VALUES (${name}, ${collection}, ${updated}, ${snapshot}) RETURNING revision
    `
    if (!row) return yield* Effect.die(new Error("Missing release revision"))
    return row.revision
  })

  const publish = Effect.fn("Writer.publish")(function* (
    { name, base, collection, entries }: Extract<Write, { type: "publish" }>,
    { entrypoint, size }: ReturnType<typeof describe>
  ) {
    yield* compare(name, base)
    const [row] = yield* sql<{ snapshot: number }>`
      INSERT INTO snapshots(count, size, entrypoint) VALUES (${entries.length}, ${size}, ${entrypoint})
      RETURNING snapshot
    `
    if (!row) return yield* Effect.die(new Error("Missing snapshot ID"))
    for (let i = 0; i < entries.length; i += batchSize) {
      const batch = entries.slice(i, i + batchSize)
      // Only placeholders are generated. Bind the entire batch in one fragment
      // and read paths back only on failure, even for a 30,000-file manifest.
      const values = sql.unsafe(
        batch.map(() => "(?,?,?,?)").join(","),
        batch.flatMap(({ path, type, hash, size }) => [path, type, hash, size])
      )
      const items = sql`WITH items(path, type, hash, size) AS (VALUES ${values})`
      yield* sql`
        ${items}
        INSERT INTO entries(snapshot, path, type, hash)
        SELECT ${row.snapshot}, path, type, hash FROM items JOIN blobs USING(hash, size)
      `
      const [result] = yield* sql<{ count: number }>`SELECT changes() AS count`
      if (result?.count !== batch.length) {
        const [missing] = yield* sql<{ path: string }>`
          ${items}
          SELECT path FROM items LEFT JOIN blobs USING(hash, size) WHERE blobs.hash IS NULL LIMIT 1
        `
        if (!missing) return yield* Effect.die(new Error("Incomplete snapshot"))
        return yield* new ApiError(409, `Missing blob or size mismatch for ${missing.path}`)
      }
    }
    return yield* release(name, collection, row.snapshot)
  }, sql.withTransaction)

  const repoint = Effect.fn("Writer.repoint")(function* (request: Extract<Write, { type: "rollback" | "unpublish" }>) {
    const { name, base } = request
    yield* compare(name, base)
    const target = yield* lookup(name, request.type === "rollback" ? request.revision : base)
    if (!target) return yield* new ApiError(404, "Revision not found")
    const revision = yield* release(name, target.collection, target.snapshot)
    if (request.type === "unpublish") {
      yield* sql`INSERT INTO tombstones(name, revision) VALUES (${name}, ${revision})`
    }
  }, sql.withTransaction)

  const execute = Effect.fn("Writer.execute")(function* (request: Write) {
    if (request.type === "remember") {
      yield* sql`INSERT OR IGNORE INTO blobs(hash, size) VALUES (${request.hash}, ${request.size})`
      return {}
    }
    yield* validate(() => checkName(request.name))
    if (request.type === "publish") {
      const summary = yield* validate(() => {
        checkText(request.collection, 256)
        return describe(request.entries)
      })
      return { revision: yield* publish(request, summary) }
    }
    yield* repoint(request)
    return {}
  })

  while (true) {
    const request = yield* Queue.take(requests)
    if (request === null) return
    const result = yield* Effect.match(execute(request), { onFailure: failure, onSuccess: (value) => value })
    port.postMessage(result)
  }
})

await Effect.runPromise(Effect.scoped(run))
port.close()
