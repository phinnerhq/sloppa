import { SqliteClient } from "@effect/sql-sqlite-bun"
import * as Effect from "effect/Effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Schema from "effect/Schema"
import type { SqlClient } from "effect/sql"

import { ApiError, validate } from "../contract/error.ts"
import { type Entry, MaxMissing, type Summary } from "../schema.ts"
import { createDashboard, fields } from "./dashboard.ts"
import { checkHash, checkName, checkPath } from "./validation.ts"

const encodeHashes = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))

export type Backend = "disk" | "s3"

// Revisions are append-only. Rollback and unpublish reuse the previous bytes.
// A tombstone is the final revision of its name and revokes even older pins.
const initialize = Effect.fn("Catalog.initialize")(function* (filename: string, backend: Backend) {
  const sql = yield* SqliteClient.make({ filename })
  yield* sql`PRAGMA synchronous = FULL`
  yield* sql`PRAGMA foreign_keys = ON`
  const schema = sql.batch([
    sql`CREATE TABLE IF NOT EXISTS backend (
      id INTEGER PRIMARY KEY CHECK (id = 1), kind TEXT NOT NULL
    )`,
    sql`CREATE TABLE IF NOT EXISTS blobs (
      hash TEXT PRIMARY KEY, size INTEGER NOT NULL
    ) WITHOUT ROWID`,
    sql`CREATE TABLE IF NOT EXISTS snapshots (
      snapshot INTEGER PRIMARY KEY, count INTEGER NOT NULL, size INTEGER NOT NULL, entrypoint TEXT NOT NULL
    )`,
    sql`CREATE TABLE IF NOT EXISTS entries (
      snapshot INTEGER NOT NULL REFERENCES snapshots, path TEXT NOT NULL,
      hash TEXT NOT NULL REFERENCES blobs, type TEXT NOT NULL, PRIMARY KEY (snapshot, path)
    ) WITHOUT ROWID`,
    sql`CREATE TABLE IF NOT EXISTS releases (
      revision INTEGER PRIMARY KEY, name TEXT NOT NULL, collection TEXT NOT NULL, updated TEXT NOT NULL,
      snapshot INTEGER NOT NULL REFERENCES snapshots
    )`,
    sql`CREATE TABLE IF NOT EXISTS tombstones (
      name TEXT PRIMARY KEY, revision INTEGER NOT NULL UNIQUE REFERENCES releases
    ) WITHOUT ROWID`,
    sql`CREATE INDEX IF NOT EXISTS by_name ON releases(name, revision DESC)`,
    sql`CREATE INDEX IF NOT EXISTS by_collection ON releases(collection, revision DESC, name)`,
    sql`CREATE VIEW IF NOT EXISTS summaries AS
      SELECT name, revision, count, size, updated, collection, entrypoint, snapshot
      FROM releases JOIN snapshots USING(snapshot)`,
    sql`INSERT OR IGNORE INTO backend VALUES(1, ${backend})`
  ])
  yield* sql.withTransaction(schema)
})

// Only initialization can create a catalog or switch to WAL. A restarted worker
// must find the same database. Read-only clients use BEGIN, avoiding the driver's
// default BEGIN IMMEDIATE that would block live reads behind a publisher.
const connect = Effect.fn("Catalog.connect")(function* (filename: string, backend: Backend, role: "reader" | "writer") {
  const readonly = role === "reader"
  if (readonly) yield* Effect.scoped(initialize(filename, backend))
  const sql = yield* SqliteClient.make({ filename, readonly, create: false, disableWAL: true })
  if (!readonly) yield* sql`PRAGMA synchronous = FULL`
  yield* sql`PRAGMA foreign_keys = ON`
  if (readonly) yield* sql`PRAGMA query_only = ON`
  const matches = yield* sql`SELECT 1 FROM backend WHERE kind = ${backend}`
  if (!matches.length) {
    return yield* Effect.die(
      new Error("Publication storage backend changed. Restore the original configuration before starting.")
    )
  }
  return sql
}, Effect.provide(Reactivity.layer))

function revisions(sql: SqlClient.SqlClient) {
  const checkPublished = Effect.fn("Catalog.checkPublished")(function* (name: string) {
    const rows = yield* sql`SELECT 1 FROM tombstones WHERE name = ${name}`
    if (rows.length) return yield* new ApiError(410, "Publication was unpublished")
  })

  const current = Effect.fn("Catalog.current")(function* (name: string) {
    const [row] = yield* sql<{ revision: number }>`
      SELECT revision FROM releases WHERE name = ${name} ORDER BY revision DESC LIMIT 1
    `
    return row?.revision ?? null
  })

  const lookup = Effect.fn("Catalog.lookup")(function* (name: string, revision: number | null) {
    const id = revision ?? (yield* current(name))
    if (id === null) return null
    const [row] = yield* sql<{ snapshot: number; collection: string; revision: number }>`
      SELECT snapshot, collection, revision FROM releases WHERE name = ${name} AND revision = ${id}
    `
    return row ?? null
  })

  return { current, checkPublished, lookup }
}

export const openWriter = Effect.fn("Catalog.openWriter")(function* (path: string, backend: Backend) {
  const sql = yield* connect(path, backend, "writer")
  return { sql, ...revisions(sql) }
})

export const openCatalog = Effect.fn("Catalog.open")(function* (path: string, backend: Backend) {
  const sql = yield* connect(path, backend, "reader").pipe(Effect.orDie)
  const { checkPublished, lookup } = revisions(sql)

  const missing = Effect.fn("Catalog.missing")(function* (hashes: readonly string[]) {
    if (hashes.length > MaxMissing) return yield* new ApiError(413, "Too many hashes in one request")
    const unique = [...new Set(hashes)]
    yield* validate(() => unique.forEach(checkHash))
    const data = yield* encodeHashes(unique).pipe(Effect.orDie)
    const rows = yield* sql<{ hash: string }>`
      SELECT value AS hash FROM json_each(${data})
      WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE hash = value) ORDER BY key
    `.pipe(Effect.orDie)
    return rows.map((row) => row.hash)
  })

  function readSnapshot<A, E>(read: Effect.Effect<A, E>, name: string) {
    return Effect.andThen(
      validate(() => checkName(name)),
      sql.withTransaction(read)
    )
  }

  const history = Effect.fn("Catalog.history")(
    function* (name: string) {
      yield* checkPublished(name)
      const rows = yield* sql<Summary>`
        SELECT ${fields} FROM summaries WHERE name = ${name} ORDER BY revision DESC
      `
      if (!rows.length) return yield* new ApiError(404, "Publication not found")
      return rows
    },
    readSnapshot,
    Effect.catchTag("SqlError", Effect.die)
  )

  const manifest = Effect.fn("Catalog.manifest")(
    function* (name: string, revision: number | null) {
      yield* checkPublished(name)
      const target = yield* lookup(name, revision)
      if (!target) return yield* new ApiError(404, "Revision not found")
      return yield* sql<Entry>`
        SELECT path, hash, size, type FROM entries JOIN blobs USING(hash)
        WHERE snapshot = ${target.snapshot} ORDER BY path
      `
    },
    readSnapshot,
    Effect.catchTag("SqlError", Effect.die)
  )

  const resolve = Effect.fn("Catalog.resolve")(function* (name: string, revision: number | null, path: string) {
    yield* validate(() => {
      checkName(name)
      checkPath(path)
    })
    // Resolve the release before looking up its path. A path missing from the
    // current release must never fall back to an older snapshot.
    const [entry] = yield* sql<Entry & { revision: number }>`
      SELECT path, hash, size, type, revision
      FROM releases JOIN entries USING(snapshot) JOIN blobs USING(hash)
      WHERE name = ${name} AND path = ${path}
        AND revision = COALESCE(${revision}, (SELECT max(revision) FROM releases WHERE name = ${name}))
        AND NOT EXISTS (SELECT 1 FROM tombstones WHERE name = ${name})
    `.pipe(Effect.orDie)
    return entry ?? null
  })

  return { missing, ...createDashboard(sql), history, manifest, resolve }
})
