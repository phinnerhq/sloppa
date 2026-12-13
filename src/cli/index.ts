import { Argument, Command, Flag } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"

import { validName, validPath, type Summary } from "../schema.ts"
import { readStdin, sources } from "./files.ts"
import { cat, history, list, move, publish, pull, rollback, snapshot, unpublish } from "./publications.ts"
import { invalid, json, printJson, switchFlag, withClient } from "./runtime.ts"

function nameOf(input: string) {
  const name = input.replace(/\/$/, "")
  if (!validName(name)) return invalid(`Invalid publication name: ${input}`)
  return Effect.succeed(name)
}

function revisionOf(input: string) {
  const revision = Number(input)
  if (!/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(revision))
    return invalid("Expected a positive revision number")
  return Effect.succeed(revision)
}

function summaryLine(item: Summary) {
  return [item.name, item.revision, item.count, item.size, item.updated, item.collection].join("\t")
}

function printRows<T>(rows: readonly T[], asJson: boolean, line: (row: T) => string) {
  return asJson ? printJson(rows) : Effect.forEach(rows, (row) => Console.log(line(row)), { discard: true })
}

function markdown({ name, rawUrl }: { name: string; rawUrl: string }) {
  const image = /\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(name)
  const label = name.replace(/[\\[\]]/g, "\\$&")
  const url = rawUrl.replaceAll("(", "%28").replaceAll(")", "%29")
  return `${image ? "!" : ""}[${label}](${url})`
}

const publicationName = Argument.String("name").pipe(
  Argument.withDescription("Publication name"),
  Argument.mapEffect(nameOf)
)
const collectionFlag = Flag.String("collection").pipe(
  Flag.withAlias("c"),
  Flag.withDescription("Collection name"),
  Flag.map((value) => value.trim())
)
const revisionFlag = Flag.String("revision").pipe(
  Flag.withDescription("Read a specific revision instead of the latest"),
  Flag.mapEffect(revisionOf),
  Flag.withDefault(undefined)
)

const share = Command.make(
  "publish",
  {
    source: Argument.String("source").pipe(
      Argument.withDescription("File or directory. Skips hidden files (except .well-known) and node_modules.")
    ),
    name: Flag.String("name").pipe(
      Flag.withDescription("Create a named site or replace its entire file list"),
      Flag.mapEffect(nameOf),
      Flag.withDefault(undefined)
    ),
    collection: collectionFlag.pipe(Flag.withDefault(undefined)),
    json
  },
  ({ source, name, collection, json }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const files = yield* sources([source], { tree: true })
        const { result } = yield* publish(client, files, name, collection)
        yield* json ? printJson(result) : Console.log(result.url)
      })
    )
).pipe(Command.withDescription("Share a snapshot or replace a named site"))

const ls = Command.make(
  "ls",
  {
    name: publicationName.pipe(Argument.withDefault(undefined)),
    revision: revisionFlag,
    search: Flag.String("search").pipe(Flag.withDescription("Filter publications"), Flag.withDefault(undefined)),
    json
  },
  ({ name, revision, search, json }) =>
    withClient((client) =>
      Effect.gen(function* () {
        if (name === undefined) return yield* printRows(yield* list(client, search ?? ""), json, summaryLine)
        const selected = yield* snapshot(client, name, revision)
        yield* printRows(selected.entries, json, (entry) => [entry.path, entry.size, entry.type].join("\t"))
      })
    )
).pipe(
  Command.withDescription("List publications or the files in a named publication"),
  Command.validate(({ name, revision, search }) => {
    if (name === undefined && revision !== undefined) return invalid("--revision requires a publication name")
    if (name !== undefined && search !== undefined) return invalid("Use --search without a publication name")
    return Effect.void
  })
)

function fileOf(target: string) {
  const slash = target.indexOf("/")
  const path = target.slice(slash + 1)
  if (slash < 1 || !validPath(path)) return invalid("Usage: sloppa cat NAME/PATH [--revision N]")
  return Effect.map(nameOf(target.slice(0, slash)), (name) => ({ name, path }))
}

const read = Command.make(
  "cat",
  { file: Argument.String("name/path").pipe(Argument.mapEffect(fileOf)), revision: revisionFlag },
  ({ file, revision }) =>
    withClient((client) =>
      Effect.flatMap(snapshot(client, file.name, revision), (selected) => cat(client, selected, file.path))
    )
).pipe(Command.withDescription("Write a file to stdout"))

const download = Command.make(
  "pull",
  {
    name: publicationName,
    directory: Argument.String("directory").pipe(Argument.withDescription("New destination directory")),
    revision: revisionFlag,
    json
  },
  ({ name, directory, revision, json }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const result = yield* pull(client, yield* snapshot(client, name, revision), directory)
        yield* json ? printJson(result) : Console.log(result.directory)
      })
    )
).pipe(Command.withDescription("Download a complete revision"))

const revisions = Command.make("history", { name: publicationName, json }, ({ name, json }) =>
  withClient((client) => Effect.flatMap(history(client, name), (rows) => printRows(rows, json, summaryLine)))
).pipe(Command.withDescription("List revisions, newest first"))

const restore = Command.make(
  "rollback",
  {
    name: publicationName,
    revision: Argument.String("revision").pipe(Argument.mapEffect(revisionOf)),
    json
  },
  ({ name, revision, json }) =>
    withClient((client) =>
      Effect.gen(function* () {
        yield* rollback(client, name, revision)
        yield* json ? printJson({ name, restored: revision }) : Console.log(`Restored ${name} to revision ${revision}`)
      })
    )
).pipe(Command.withDescription("Restore a revision, keeping history"))

const changeCollection = Command.make(
  "move",
  { name: publicationName, collection: collectionFlag, json },
  ({ name, collection, json }) =>
    withClient((client) =>
      Effect.gen(function* () {
        const result = yield* move(client, name, collection)
        yield* json ? printJson(result) : Console.log(`${result.name}\t${result.collection}`)
      })
    )
).pipe(Command.withDescription('Change collection, use -c "" to clear'))

const retire = Command.make(
  "unpublish",
  {
    name: publicationName,
    yes: switchFlag("yes").pipe(Flag.withDescription("Confirm permanent retirement of the name and all revisions")),
    json
  },
  ({ name, json }) =>
    withClient((client) =>
      Effect.gen(function* () {
        yield* unpublish(client, name)
        yield* json ? printJson({ name, unpublished: true }) : Console.log(`Unpublished ${name}`)
      })
    )
).pipe(
  Command.withDescription("Retire the publication and name permanently"),
  Command.validate(({ name, yes }) =>
    yes ? Effect.void : invalid(`Pass --yes to permanently retire ${name} and all its revisions`)
  )
)

const upload = Command.make(
  "upload",
  {
    inputs: Argument.String("file").pipe(
      Argument.withDescription("File to upload or - for stdin"),
      Argument.atLeast(1)
    ),
    name: Flag.String("name").pipe(Flag.withDescription("File name for stdin"), Flag.withDefault(undefined)),
    collection: collectionFlag,
    json
  },
  ({ inputs, name, collection, json }) =>
    withClient((client) =>
      Effect.scoped(
        Effect.gen(function* () {
          const file = inputs.includes("-") ? yield* readStdin() : undefined
          const files = yield* sources(inputs, file && name ? { stdin: { path: name, file } } : {})
          const { artifacts } = yield* publish(client, files, undefined, collection)
          yield* printRows(artifacts(), json, markdown)
        })
      )
    )
).pipe(
  Command.withDescription("Print Markdown links for a PR"),
  Command.withExamples([
    { command: 'sloppa artifact upload -c "repo #42" screenshot.png run.log' },
    { command: 'sloppa artifact upload -c "repo #42" --name log.txt -', description: "Read a file from stdin" }
  ]),
  Command.validate(({ inputs, name, collection }) => {
    if (!collection) return invalid("Provide a collection with -c COLLECTION")
    const stdinCount = inputs.filter((arg) => arg === "-").length
    if (stdinCount > 1) return invalid("Stdin can be read only once")
    if (stdinCount === 1 && !name) return invalid("Provide --name FILE for stdin")
    if (!stdinCount && name !== undefined) return invalid("--name is only for stdin (-)")
    return Effect.void
  })
)

const artifact = Command.make("artifact").pipe(
  Command.withDescription("Upload files for a PR"),
  Command.withSubcommands([upload])
)

export const publications = [share, ls, read, download, revisions, restore, changeCollection, retire, artifact] as const
