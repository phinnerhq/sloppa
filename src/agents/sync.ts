import { SqliteClient } from "@effect/sql-sqlite-bun"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"

import { CommandError, diagnostic, writePrivate } from "../cli/runtime.ts"
import { inspectSkill, installedHash, readSkill, stat, writeSkill } from "./files.ts"
import { Name, type Plan, type SkillContent } from "./model.ts"

const State = Schema.Struct({
  machineId: Schema.String,
  instructions: Schema.optionalKey(Schema.Boolean),
  skills: Schema.Record(Name, Schema.Struct({ hash: Schema.String, local: Schema.optionalKey(Schema.String) }))
})
const decodeState = Schema.decodeEffect(Schema.fromJsonString(State))
const encodeState = Schema.encodeEffect(Schema.fromJsonString(State))
const isName = Schema.is(Name)

type SyncOptions = {
  home: string
  env?: Record<string, string | undefined>
  dryRun: boolean
  fetchSkill: (name: string) => Effect.Effect<SkillContent, Error>
}

const directory = Effect.fn("Sync.directory")(function* (path: string) {
  const info = yield* stat(path)
  if (info && info.type !== "Directory")
    return yield* new CommandError({ message: `Expected a real directory at ${path}` })
  return !!info
})

// Harness config folders can be symlinks. Resolve the parent only, never
// a skill or an instruction file in it, since those are the links we manage.
const harness = Effect.fn("Sync.harness")(function* (path: string) {
  if (!(yield* stat(path))) return undefined
  const fs = yield* FileSystem.FileSystem
  const resolved = yield* fs.realPath(path)
  yield* directory(resolved)
  return resolved
})

const readState = Effect.fn("Sync.readState")(function* (path: string, machineId: string) {
  const fs = yield* FileSystem.FileSystem
  const manifest = yield* stat(path)
  if (manifest && manifest.type !== "File")
    return yield* new CommandError({ message: "Expected a regular sync state file" })
  const stored = manifest ? yield* decodeState(yield* fs.readFileString(path)) : undefined
  // An empty plan on a new server must never retire another installation's files.
  const empty: typeof State.Type = { machineId, skills: {} }
  return stored?.machineId === machineId ? stored : empty
})

const installation = Effect.fn("Sync.installation")(function* ({ home: input, env = {}, dryRun }: SyncOptions) {
  const fs = yield* FileSystem.FileSystem
  const paths = yield* Path.Path
  const home = yield* fs.realPath(input)
  const root = paths.join(home, ".agents")
  const skills = paths.join(root, "skills")
  const backups = paths.join(root, ".sloppa-backups")
  const claude = env.CLAUDE_CONFIG_DIR || paths.join(home, ".claude")
  const harnesses = [
    [claude, "CLAUDE.md"],
    [env.CODEX_HOME || paths.join(home, ".codex"), "AGENTS.md"],
    [paths.join(env.XDG_CONFIG_HOME || paths.join(home, ".config"), "opencode"), "AGENTS.md"],
    // GEMINI_HOME is ignored on purpose: T3 Code points it at a per-account
    // profile, and links AGENTS.md from ~/.gemini into each of those itself.
    [paths.join(home, ".gemini"), "AGENTS.md"]
  ] as const
  const changes: string[] = []
  let backup = ""

  const preserve = Effect.fn("Sync.preserve")(function* (path: string, rel: string) {
    if (!backup) {
      if (!(yield* directory(backups))) yield* fs.makeDirectory(backups, { mode: 0o700 })
      backup = yield* fs.makeTempDirectory({ directory: backups, prefix: `${yield* Clock.currentTimeMillis}-` })
    }
    const dest = paths.join(backup, rel.startsWith("..") ? paths.join("outside-home", path) : rel)
    yield* fs.makeDirectory(paths.dirname(dest), { recursive: true })
    if (yield* stat(dest)) return yield* new CommandError({ message: "Backup destination already exists" })
    yield* fs.rename(path, dest)
    return dest
  })

  // Finish each local swap (or restore its backup) before honoring cancellation.
  // Downloads stay interruptible. Only our temporary directories are removed.
  const replace = Effect.fn("Sync.replace")(
    function* <E = never, R = never>(path: string, create?: (tmp: string) => Effect.Effect<void, E, R>) {
      const exists = !!(yield* stat(path))
      if (!exists && !create) return
      const rel = paths.relative(home, path)
      changes.push(`${create ? (exists ? "replace" : "install") : "retire"} ${rel}`)
      if (dryRun) return
      if (!create) {
        yield* preserve(path, rel)
        return
      }
      const parent = paths.dirname(path)
      yield* fs.makeDirectory(parent, { recursive: true })
      const temp = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".sloppa-" })
      const staged = paths.join(temp, "item")
      yield* create(staged)
      const prior = exists ? yield* preserve(path, rel) : undefined
      yield* fs.rename(staged, path).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            if (prior && !(yield* stat(path))) yield* fs.rename(prior, path)
          })
        )
      )
    },
    Effect.scoped,
    Effect.uninterruptible
  )

  const matches = Effect.fn("Sync.matches")(function* (path: string, target: string) {
    return (
      (yield* stat(path))?.type === "SymbolicLink" &&
      paths.resolve(paths.dirname(path), yield* fs.readLink(path)) === target
    )
  })

  const link = Effect.fn("Sync.link")(function* (path: string, target: string, enabled: boolean) {
    if (paths.resolve(path) === paths.resolve(target)) return
    if ((yield* matches(path, target)) === enabled) return
    yield* replace(path, enabled ? (tmp) => fs.symlink(target, tmp) : undefined)
  })

  const instructions = Effect.fn("Sync.instructions")(function* (content: string) {
    const target = paths.join(root, "AGENTS.md")
    if (!content) yield* replace(target)
    else if (
      (yield* stat(target))?.type !== "File" ||
      Buffer.from(yield* fs.readFile(target)).toString("utf8") !== content
    ) {
      yield* replace(target, (tmp) => fs.writeFileString(tmp, content, { flag: "wx", mode: 0o600 }))
    }
    for (const [dir, file] of harnesses) {
      const config = (yield* harness(dir)) ?? (content ? dir : undefined)
      if (config) yield* link(paths.join(config, file), target, !!content)
    }
  })

  const linkSkill = Effect.fn("Sync.linkSkill")(function* (name: string, target: string, enabled: boolean) {
    const config = (yield* harness(claude)) ?? (enabled ? claude : undefined)
    if (!config) return
    const path = paths.join(config, "skills")
    // A first dry run can see a link to the skills folder before it exists.
    if (yield* matches(path, skills)) return
    yield* link(paths.join((yield* harness(path)) ?? path, name), target, enabled)
  })

  return {
    root,
    skills,
    changes,
    get backup() {
      return backup
    },
    replace,
    instructions,
    linkSkill
  }
})

type Installation = Effect.Success<ReturnType<typeof installation>>

const installSkill = Effect.fn("Sync.installSkill")(function* (
  target: string,
  name: string,
  hash: string,
  files: Installation,
  options: SyncOptions,
  previous: (typeof State.Type.skills)[string] | undefined
) {
  const current = yield* installedHash(target)
  if (current === hash) return { hash }
  if (previous?.hash === hash && previous.local && previous.local === current) return previous
  if (options.dryRun) {
    yield* files.replace(target, () => Effect.void)
    return { hash }
  }
  const content = yield* options.fetchSkill(name)
  if (content.name !== name || content.hash !== hash || (yield* inspectSkill(content.files)).hash !== hash)
    return yield* new CommandError({ message: `Unexpected version of ${name}, sync again` })
  // Windows has no POSIX execute bit. Verify the downloaded bytes and paths
  // with the modes the filesystem can represent, retaining the remote hash for updates.
  const local =
    process.platform === "win32"
      ? (yield* inspectSkill(content.files.map((file) => ({ ...file, executable: false })))).hash
      : hash
  yield* files.replace(target, (tmp) =>
    Effect.gen(function* () {
      yield* writeSkill(tmp, content.files)
      if ((yield* readSkill(tmp)).hash !== local)
        return yield* new CommandError({ message: `Skill ${name} could not be written exactly on this filesystem` })
    })
  )
  return local === hash ? { hash } : { hash, local }
})

const applyPlan = Effect.fn("Sync.applyPlan")(function* (
  plan: Plan,
  options: SyncOptions,
  files: Installation,
  problem: (error: Error) => Effect.Effect<void>
) {
  const path = yield* Path.Path
  const statePath = path.join(files.root, ".sloppa-v2-sync.json")
  const previous = yield* readState(statePath, plan.machineId)
  let instructions = previous.instructions ?? false
  if (plan.instructions || instructions) {
    instructions = yield* files.instructions(plan.instructions).pipe(
      Effect.as(!!plan.instructions),
      Effect.catch((error) => Effect.as(problem(error), instructions))
    )
  }
  const installed = new Map(Object.entries(previous.skills))
  const wanted = new Map(plan.skills.map((ref) => [ref.name, ref.hash]))
  for (const name of new Set([...wanted.keys(), ...installed.keys()])) {
    yield* Effect.gen(function* () {
      if (!isName(name)) return yield* new CommandError({ message: "Invalid skill name" })
      const target = path.join(files.skills, name)
      const hash = wanted.get(name)
      if (hash) {
        installed.set(name, yield* installSkill(target, name, hash, files, options, installed.get(name)))
      } else yield* files.replace(target)
      yield* files.linkSkill(name, target, !!hash)
      if (!hash) installed.delete(name)
    }).pipe(Effect.catch(problem))
  }
  if (!options.dryRun)
    yield* writePrivate(
      statePath,
      yield* encodeState({ machineId: plan.machineId, instructions, skills: Object.fromEntries(installed) })
    )
})

export const sync = Effect.fn("Sync.run")(function* (plan: Plan, options: SyncOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* installation(options)
  const problems: string[] = []
  const problem = (error: Error) =>
    Effect.sync(() => {
      problems.push(diagnostic(error, "report"))
    })
  yield* Effect.gen(function* () {
    yield* directory(files.root)
    yield* directory(files.skills)
    const apply = applyPlan(plan, options, files, problem)
    if (options.dryRun) return yield* apply

    // BEGIN IMMEDIATE holds the OS lock across downloads. Never unlink the shared lock file.
    yield* fs.makeDirectory(files.root, { recursive: true })
    const filename = path.join(files.root, ".sloppa-v2-sync.lock.sqlite")
    const info = yield* stat(filename)
    if (info && info.type !== "File") return yield* new CommandError({ message: "Expected a regular sync lock file" })
    yield* SqliteClient.SqliteClient.use((lock) => lock.withTransaction(apply)).pipe(
      Effect.provide(SqliteClient.layer({ filename, busyTimeout: 0, disableWAL: true })),
      Effect.catchReason("SqlError", "LockTimeoutError", () => new CommandError({ message: "Another sync is running" }))
    )
  }).pipe(Effect.catch(problem))
  return {
    fingerprint: plan.fingerprint,
    dryRun: options.dryRun,
    changes: files.changes,
    problems,
    backup: files.backup
  }
})
