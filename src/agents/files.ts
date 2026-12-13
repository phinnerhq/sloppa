import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"

import { CommandError } from "../cli/runtime.ts"
import { ApiError, validate } from "../contract/error.ts"
import type { Files } from "./model.ts"
import { header, inspect, limit } from "./skill.ts"

export const stat = Effect.fn("Skills.stat")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void))
})

export const skillFolders = Effect.fn("Skills.folders")(function* (input: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(input)
  if ((yield* stat(path.join(root, "SKILL.md")))?.type === "File") return [root]
  const found: string[] = []
  for (const entry of yield* fs.readDirectoryEntries(root)) {
    if (entry.type !== "Directory") continue
    const folder = path.join(root, entry.name)
    if ((yield* stat(path.join(folder, "SKILL.md")))?.type === "File") found.push(folder)
  }
  if (!found.length) return yield* new CommandError({ message: `No skill folders in ${input}` })
  return found
})

export function inspectSkill(files: Files) {
  return validate(() => inspect(files))
}

export const readSkill = Effect.fn("Skills.read")(function* (folder: string, push = false) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Files[number][] = []
  let size = 0
  const visit = Effect.fn("Skills.visit")(function* (
    prefix: string
  ): Effect.fn.Return<void, ApiError | PlatformError.PlatformError> {
    for (const name of yield* fs.readDirectory(path.join(folder, prefix))) {
      if (push && [".git", "node_modules", ".DS_Store"].includes(name)) continue
      const relative = prefix + name
      const full = path.resolve(folder, relative)
      const info = yield* fs.lstat(full)
      if (info.type === "Directory") yield* visit(relative + "/")
      else if (info.type === "File") {
        size += Number(info.size)
        yield* validate(() => limit(files.length + 1, size))
        const content = Buffer.from(yield* fs.readFile(full)).toString("base64")
        files.push({ path: relative, executable: !!(info.mode & 0o100), content })
      } else return yield* new ApiError(400, `Skill contains a link or special file at ${relative}`)
    }
  })
  yield* visit("")
  const { markdown, hash } = yield* inspectSkill(files)
  return { files, hash, name: header(markdown, path.basename(folder)).name }
})

// Invalid local content is drift. Filesystem errors should still stop the replacement.
export const installedHash = Effect.fn("Skills.installedHash")(function* (folder: string) {
  if ((yield* stat(folder))?.type !== "Directory") return undefined
  const skill = yield* readSkill(folder).pipe(Effect.catchTag("ApiError", () => Effect.void))
  return skill?.hash
})

export const writeSkill = Effect.fn("Skills.write")(function* (dir: string, files: Files) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(dir, { mode: 0o700 })
  for (const file of files) {
    const target = path.join(dir, file.path)
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.writeFile(target, Buffer.from(file.content, "base64"), {
      flag: "wx",
      mode: file.executable ? 0o755 : 0o644
    })
  }
})
