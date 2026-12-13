import * as NodePath from "node:path"

import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"

import { MaxBlobBytes, MaxEntries, validPath } from "../schema.ts"
import { CommandError } from "./runtime.ts"

export interface Source {
  path: string
  file: string
}

const sensitive =
  /^(?:(?:credentials|secrets?|service[-_]?account)(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx))$/i

function checkName(name: string) {
  if (!name || name.includes("/") || !validPath(name))
    return Effect.fail(new CommandError({ message: `Invalid file name: ${name}` }))
  if ((name.startsWith(".") && name !== ".well-known") || sensitive.test(name)) {
    return Effect.fail(
      new CommandError({ message: `Refusing to publish hidden or potentially sensitive file: ${name}` })
    )
  }
  return Effect.void
}

export const sources = Effect.fn("Files.sources")(function* (
  inputs: readonly string[],
  { tree, stdin }: { tree?: boolean; stdin?: Source } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const files: Source[] = []
  function add(path: string, file: string) {
    if (files.length >= MaxEntries)
      return Effect.fail(new CommandError({ message: `At most ${MaxEntries} files per publication` }))
    files.push({ path, file })
    return Effect.void
  }

  const walk = Effect.fn("Files.walk")(function* (
    directory: string,
    prefix: string
  ): Effect.fn.Return<void, CommandError | PlatformError.PlatformError> {
    for (const { name, type } of yield* fs.readDirectoryEntries(directory)) {
      if (name === "node_modules" || (name.startsWith(".") && name !== ".well-known")) continue
      yield* checkName(name)
      const file = NodePath.join(directory, name)
      const path = prefix + name
      if (type === "Directory") yield* walk(file, path + "/")
      else if (type === "File") yield* add(path, file)
      else return yield* new CommandError({ message: `Refusing symlink or special file: ${file}` })
    }
  })

  for (const input of inputs) {
    if (input === "-") {
      if (!stdin) return yield* new CommandError({ message: "Use artifact upload -c GROUP --name FILE - for stdin" })
      yield* checkName(stdin.path)
      yield* add(stdin.path, stdin.file)
      continue
    }
    const file = NodePath.resolve(input)
    const stat = yield* fs.lstat(file)
    const name = NodePath.basename(file)
    if (stat.type === "Directory" && tree) {
      yield* checkName(name)
      if (name === "node_modules") return yield* new CommandError({ message: `Refusing to publish directory: ${file}` })
      yield* walk(file, "")
    } else if (stat.type === "File") {
      yield* checkName(name)
      yield* add(name, file)
    } else
      return yield* new CommandError({
        message: `Expected a regular file, got a directory, symlink or special file: ${input}`
      })
  }
  if (!files.length) return yield* new CommandError({ message: "No files to publish" })
  // Number a colliding batch without exposing any local directory names.
  const numbered = !tree && new Set(files.map(({ path }) => path)).size !== files.length
  for (const [index, source] of files.entries()) {
    if (numbered) source.path = `${index + 1}/${source.path}`
    if (!validPath(source.path)) return yield* new CommandError({ message: `Invalid publication path: ${source.path}` })
  }
  return files
})

// Check before opening to reject FIFOs, then read and stat the same no-follow handle.
export const openSource = Effect.fn("Files.openSource")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  if ((yield* fs.lstat(file)).type !== "File")
    return yield* new CommandError({ message: `Not a regular file: ${file}` })
  const handle = yield* fs.open(file, { noFollow: process.platform !== "win32" })
  const stat = yield* handle.stat
  if (stat.type !== "File") return yield* new CommandError({ message: `Not a regular file: ${file}` })
  if (stat.size > MaxBlobBytes)
    return yield* new CommandError({ message: `File exceeds ${MaxBlobBytes} bytes: ${file}` })
  let remaining = Number(stat.size)
  const bytes = Stream.fromEffectRepeat(
    Effect.gen(function* () {
      // A native read cannot be cancelled. Let it finish before the scope closes the handle.
      const chunk = yield* Effect.uninterruptible(handle.readAlloc(Math.min(remaining || 1, 512 * 1024)))
      if (Option.isNone(chunk)) {
        if (remaining === 0) return yield* Cause.done()
        return yield* new CommandError({ message: `File changed while reading: ${file}` })
      }
      remaining -= chunk.value.length
      if (remaining < 0) return yield* new CommandError({ message: `File changed while reading: ${file}` })
      return chunk.value
    })
  )
  return { bytes, size: Number(stat.size) }
})

const previewTypes = new Map([
  [".diff", "text/x-diff"],
  [".patch", "text/x-diff"],
  [".ndjson", "application/x-ndjson"],
  [".har", "application/json"]
])

function contentType(path: string) {
  const type = previewTypes.get(NodePath.extname(path).toLowerCase()) ?? Bun.file(path).type
  const text =
    type.startsWith("text/") || ["application/json", "application/x-ndjson", "application/xml"].includes(type)
  return text && !type.includes("charset=") ? type + "; charset=utf-8" : type
}

export const inspect = Effect.fn("Files.inspect")(function* (source: Source) {
  const { bytes, size } = yield* openSource(source.file)
  const hash = yield* Stream.runFold(
    bytes,
    () => new Bun.CryptoHasher("sha256"),
    (hash, chunk) => hash.update(chunk)
  )
  return { path: source.path, hash: hash.digest("hex"), size, type: contentType(source.path) }
}, Effect.scoped)

export const readStdin = Effect.fn("Files.readStdin")(function* () {
  const stdio = yield* Stdio.Stdio
  if (yield* stdio.stdinIsTerminal) return yield* new CommandError({ message: "Pipe data to stdin when using -" })
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.makeTempFileScoped({ prefix: "sloppa-" })
  let size = 0
  yield* stdio.stdin.pipe(
    Stream.tap((chunk) => {
      size += chunk.length
      return size > MaxBlobBytes
        ? Effect.fail(new CommandError({ message: `Stdin exceeds ${MaxBlobBytes} bytes` }))
        : Effect.void
    }),
    Stream.run(fs.sink(file))
  )
  return file
})
