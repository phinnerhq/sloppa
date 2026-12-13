import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { type SqlClient, Statement } from "effect/sql"

import { ApiError, validate } from "../contract/error.ts"
import type { Summary } from "../schema.ts"
import { checkText } from "./validation.ts"

export const fields = Statement.fragment([
  Statement.literal("name, revision, count, size, updated, collection, entrypoint")
])
type Totals = { collection: string; count: number; bytes: number; recent: number; newest: number }

export function createDashboard(sql: SqlClient.SqlClient) {
  function checkCursor(cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new ApiError(400, "Invalid cursor")
  }

  const cutoff = Effect.fn("Dashboard.cutoff")(function* (at?: number) {
    const [latest] = yield* sql<{ revision: number }>`SELECT COALESCE(MAX(revision), 0) AS revision FROM releases`
    const head = latest?.revision ?? 0
    if (at === undefined) return head
    if (!Number.isSafeInteger(at) || at < 0 || at > head) return yield* new ApiError(400, "Invalid revision cutoff")
    return at
  })

  // Search only the latest revision per name at the cutoff. The inner lookup must
  // include edits outside the requested collection, otherwise moved sites resurface.
  const active = (at: number) => sql`
    s.revision <= ${at} AND s.revision NOT IN (SELECT revision FROM tombstones)
    AND NOT EXISTS (
      SELECT 1 FROM releases newer
      WHERE newer.name = s.name AND newer.revision > s.revision AND newer.revision <= ${at}
    )`

  const list = Effect.fn("Dashboard.list")(
    function* (q: string, cursor: number, limit: number, revision?: number, collection?: string) {
      const at = yield* cutoff(revision)
      // Distinct SQL for exact collections keeps the collection index usable.
      const filter = sql`
        FROM summaries AS s WHERE ${active(at)}
          ${collection === undefined ? sql`` : sql`AND collection = ${collection}`}
          AND (${q} = '' OR instr(lower(name), lower(${q})) OR instr(lower(collection), lower(${q}))
            OR EXISTS (SELECT 1 FROM entries e WHERE e.snapshot = s.snapshot AND instr(lower(path), lower(${q}))))
      `
      const [count] = yield* sql<{ total: number }>`SELECT count(*) AS total ${filter}`
      const rows =
        yield* sql<Summary>`SELECT ${fields} ${filter} ORDER BY revision DESC LIMIT ${limit} OFFSET ${cursor}`
      return { total: count?.total ?? 0, rows, at }
    },
    sql.withTransaction,
    (read, q, cursor, limit, _revision?: number, collection?: string) =>
      Effect.andThen(
        validate(() => {
          checkCursor(cursor)
          checkText(q, 1024)
          if (collection !== undefined) checkText(collection, 256)
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new ApiError(400, "Invalid pagination")
        }),
        read
      ),
    Effect.catchTag("SqlError", Effect.die)
  )

  const stats = Effect.fn("Dashboard.stats")(
    function* () {
      const since = DateTime.formatIso(DateTime.subtractDuration(yield* DateTime.now, "24 hours"))
      const at = yield* cutoff()
      const groups = yield* sql<Totals>`
        SELECT collection, count(*) AS count, sum(size) AS bytes, sum(updated >= ${since}) AS recent, max(revision) AS newest
        FROM summaries s WHERE ${active(at)} GROUP BY collection ORDER BY newest DESC
      `
      let total = 0,
        totalBytes = 0,
        last24h = 0
      const collections = groups.map(({ collection, count, bytes, recent }) => {
        total += count
        totalBytes += bytes
        last24h += recent
        return { collection, count }
      })
      let lastUploadAt = null
      if (groups[0]) {
        const [latest] = yield* sql<{
          updated: string
        }>`SELECT updated FROM releases WHERE revision = ${groups[0].newest}`
        lastUploadAt = latest?.updated ?? null
      }
      return { total, totalBytes, last24h, lastUploadAt, collections }
    },
    sql.withTransaction,
    Effect.catchTag("SqlError", Effect.die)
  )

  const mosaic = Effect.fn("Dashboard.mosaic")(
    function* (cursor: number, revision?: number) {
      const at = yield* cutoff(revision)
      const page = yield* sql<{ collection: string | null; count: number | null; total: number }>`
        WITH groups AS (
          SELECT collection, count(*) AS count, max(revision) AS newest
          FROM releases s WHERE ${active(at)} GROUP BY collection
        )
        SELECT collection, count, total FROM (SELECT count(*) AS total FROM groups)
        LEFT JOIN (SELECT * FROM groups ORDER BY newest DESC LIMIT 24 OFFSET ${cursor})
        ORDER BY newest DESC
      `
      // Fetch only four rows per group using by_collection, without ranking the
      // full catalog. The left join above keeps total available past the last page.
      const rows = []
      for (const { collection, count } of page) {
        if (collection === null || count === null) continue
        const preview = yield* sql<Summary>`
          SELECT ${fields} FROM summaries s
          WHERE collection = ${collection} AND ${active(at)} ORDER BY revision DESC LIMIT 4
        `
        const first = preview[0]
        if (!first) return yield* Effect.die(new Error("Missing collection preview"))
        rows.push({ collection, count, lastUploadAt: first.updated, preview })
      }
      return { total: page[0]?.total ?? 0, at, rows }
    },
    (read, cursor, _revision?: number) =>
      Effect.andThen(
        validate(() => checkCursor(cursor)),
        sql.withTransaction(read)
      ),
    Effect.catchTag("SqlError", Effect.die)
  )

  return { list, stats, mosaic }
}
