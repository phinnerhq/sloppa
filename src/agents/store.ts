import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SqlClient, type SqlError } from "effect/sql"

import { ApiError, validate } from "../contract/error.ts"
import { Files, LastSync, Skill, type Report, type Settings } from "./model.ts"
import { compose, header, inspect, plan } from "./skill.ts"

const skillJson = Schema.fromJsonString(Skill)
const reportJson = Schema.fromJsonString(LastSync)
const filesJson = Schema.fromJsonString(Files)
const decodeSkill = Schema.decodeEffect(skillJson)
const decodeLastSync = Schema.decodeEffect(reportJson)
const decodeFiles = Schema.decodeEffect(filesJson)
const encodeSkill = Schema.encodeEffect(skillJson)
const encodeLastSync = Schema.encodeEffect(reportJson)
const encodeFiles = Schema.encodeEffect(filesJson)
const now = Effect.map(DateTime.now, DateTime.formatIso)

type Machine = { id: string; name: string; content: string; report: string | null }
type Origin = Pick<Skill, "source" | "sourcePath" | "sourceRef">

export const openStore = Effect.fn("Agents.openStore")(function* (db: SqlClient.SqlClient) {
  yield* db
    .batch([
      db`CREATE TABLE IF NOT EXISTS agents_shared(id INTEGER PRIMARY KEY CHECK(id=1), content TEXT NOT NULL)`,
      db`CREATE TABLE IF NOT EXISTS agents_machines (
      id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
      content TEXT NOT NULL DEFAULT '', report TEXT
    )`,
      db`CREATE TABLE IF NOT EXISTS agents_skills (
      name TEXT PRIMARY KEY, metadata TEXT NOT NULL, files TEXT NOT NULL
    )`
    ])
    .pipe(db.withTransaction, Effect.orDie)

  const write = <A>(operation: Effect.Effect<A, ApiError | SqlError.SqlError | Schema.SchemaError>) =>
    db.withTransaction(operation).pipe(Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die }))

  // The Bun driver defaults to BEGIN IMMEDIATE. Read snapshots don't need the writer lock.
  const snapshot = <A, E>(operation: Effect.Effect<A, E>) =>
    db.withTransaction(operation).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"))

  const machines = db<Machine>`SELECT id, name, coalesce(content,'') AS content, report
    FROM machines LEFT JOIN agents_machines USING(id) ORDER BY created_ms DESC, id`
  const machine = Effect.fn("Agents.machine")(function* (id: string) {
    const [found] = yield* db<{ content: string }>`SELECT coalesce(content,'') AS content
      FROM machines LEFT JOIN agents_machines USING(id) WHERE id=${id}`
    if (!found) return yield* new ApiError(404, "Unknown machine")
    return found
  })
  const shared = db<{ content: string }>`SELECT content FROM agents_shared`.pipe(
    Effect.map(([row]) => row?.content ?? "")
  )
  const skills = db<{ metadata: string }>`SELECT metadata FROM agents_skills ORDER BY name`.pipe(
    Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeSkill(row.metadata))),
    Effect.orDie
  )
  const lookup = Effect.fn("Agents.lookup")(function* (name: string) {
    const [row] = yield* db<{ metadata: string }>`SELECT metadata FROM agents_skills WHERE name=${name}`
    return row ? yield* decodeSkill(row.metadata) : undefined
  }, Effect.orDie)
  const skill = Effect.fn("Agents.skill")(function* (name: string) {
    const item = yield* lookup(name)
    if (!item) return yield* new ApiError(404, `Unknown skill ${name}`)
    return item
  })
  const overview = Effect.gen(function* () {
    const instructions = yield* shared
    const rows = yield* machines
    const ids = new Set(rows.map((m) => m.id))
    const all = (yield* skills).map((skill) => ({ ...skill, disabledOn: skill.disabledOn.filter((id) => ids.has(id)) }))
    const devices = []
    for (const { id, name, content, report } of rows) {
      devices.push({
        machineId: id,
        name,
        instructions: content,
        fingerprint: plan(id, compose(instructions, content), all).fingerprint,
        ...(report === null ? {} : { lastSync: yield* decodeLastSync(report) })
      })
    }
    return { instructions, skills: all, machines: devices }
  }).pipe(snapshot, Effect.orDie)

  const sync = Effect.fn("Agents.sync")(
    function* (id: string) {
      const own = yield* machine(id)
      return plan(id, compose(yield* shared, own.content), yield* skills)
    },
    snapshot,
    Effect.catchTag("SqlError", Effect.die)
  )

  const setInstructions = Effect.fn("Agents.setInstructions")(function* (id: string | undefined, content: string) {
    if (Buffer.byteLength(content) > 256 * 1024) return yield* new ApiError(413, "Instructions are limited to 256 KiB")
    if (id === undefined) {
      yield* write(db`INSERT OR REPLACE INTO agents_shared VALUES(1,${content})`)
      return
    }
    yield* write(
      Effect.gen(function* () {
        yield* machine(id)
        yield* db`INSERT INTO agents_machines(id,content) VALUES(${id},${content})
          ON CONFLICT(id) DO UPDATE SET content=excluded.content`
      })
    )
  })

  const report = Effect.fn("Agents.report")(function* (id: string, value: typeof Report.Type) {
    yield* machine(id)
    const saved = yield* encodeLastSync({ ...value, cliVersion: value.cliVersion ?? "", at: yield* now })
    yield* db`INSERT INTO agents_machines(id,report) VALUES(${id},${saved})
      ON CONFLICT(id) DO UPDATE SET report=excluded.report`
  }, write)

  const files = Effect.fn("Agents.files")(
    function* (name: string) {
      const [row] = yield* db<{
        metadata: string
        files: string
      }>`SELECT metadata, files FROM agents_skills WHERE name=${name}`
      if (!row) return yield* new ApiError(404, "Unknown skill")
      return { name, hash: (yield* decodeSkill(row.metadata)).hash, files: yield* decodeFiles(row.files) }
    },
    Effect.catchTags({ SqlError: Effect.die, SchemaError: Effect.die })
  )

  const persist = Effect.fn("Agents.persist")(function* (
    name: string,
    input: Files,
    origin: Origin = { source: "", sourceRef: "", sourcePath: "" },
    expected?: Skill
  ) {
    const prior = yield* lookup(name)
    if (
      expected &&
      (expected.hash !== prior?.hash || expected.source !== prior.source || expected.sourceRef !== prior.sourceRef)
    ) {
      return yield* new ApiError(409, "Skill changed during update. Try again.")
    }
    const { files, hash, size, markdown } = yield* validate(() => inspect(input))
    const item: Skill = {
      name,
      hash,
      size,
      description: header(markdown, name).description,
      files: files.length,
      ...origin,
      updatedAt: prior?.hash === hash ? prior.updatedAt : yield* now,
      enabled: prior?.enabled ?? true,
      disabledOn: prior?.disabledOn ?? []
    }
    yield* db`INSERT OR REPLACE INTO agents_skills VALUES(${name},${yield* encodeSkill(item)},${yield* encodeFiles(files)})`
    return item
  })
  const save = (...args: Parameters<typeof persist>) => write(persist(...args))
  const saveAll = (items: readonly { name: string; files: Files; origin: Origin }[]) =>
    write(Effect.forEach(items, (item) => persist(item.name, item.files, item.origin)))

  const configure = Effect.fn("Agents.configure")(function* (name: string, settings: typeof Settings.Type) {
    const current = yield* skill(name)
    const known = new Set((yield* machines).map((m) => m.id))
    const { enabled, disabledOn, enable = [], disable = [] } = settings
    for (const id of [...(disabledOn ?? []), ...enable, ...disable])
      if (!known.has(id)) return yield* new ApiError(404, "Unknown machine")
    const excluded = new Set([...(disabledOn ?? current.disabledOn), ...disable])
    const item = {
      ...current,
      enabled: enabled ?? current.enabled,
      disabledOn: [...excluded].filter((id) => known.has(id) && !enable.includes(id)).sort()
    }
    yield* db`UPDATE agents_skills SET metadata=${yield* encodeSkill(item)} WHERE name=${name}`
    return item
  }, write)
  const remove = Effect.fn("Agents.remove")(function* (name: string) {
    const deleted = yield* db`DELETE FROM agents_skills WHERE name=${name} RETURNING name`.pipe(Effect.orDie)
    if (!deleted.length) return yield* new ApiError(404, "Unknown skill")
  })
  return { skills, skill, overview, setInstructions, report, files, save, saveAll, configure, remove, sync }
})
export type Store = Effect.Success<ReturnType<typeof openStore>>
