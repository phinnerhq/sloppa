import { ApiError } from "../contract/error.ts"
import { type Entry, MaxBlobBytes, MaxEntries, validName, validPath } from "../schema.ts"

export function checkHash(hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new ApiError(400, "Expected a lowercase SHA-256 digest")
}

export function checkName(name: string) {
  if (!validName(name)) {
    throw new ApiError(400, "Invalid publication name")
  }
}

export function checkText(value: string, maxBytes: number) {
  if (!value.isWellFormed() || /\p{Cc}/u.test(value) || Buffer.byteLength(value) > maxBytes) {
    throw new ApiError(400, "Invalid or oversized text")
  }
}

export function checkPath(path: string) {
  if (!validPath(path)) throw new ApiError(400, "Invalid file path")
}

export function describe(entries: readonly Entry[]) {
  const first = entries[0]
  if (!first) throw new ApiError(400, "A publication needs at least one file")
  if (entries.length > MaxEntries) throw new ApiError(413, "A publication can contain up to 30,000 files")
  const paths = new Set<string>()
  let size = 0
  for (const { path, hash, size: bytes, type } of entries) {
    checkPath(path)
    checkHash(hash)
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ApiError(400, "Invalid file size")
    if (bytes > MaxBlobBytes) throw new ApiError(413, "A file can be up to 1 GiB")
    if (type.length > 256 || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:;[ -~]+)?$/.test(type)) {
      throw new ApiError(400, "Invalid content type")
    }
    if (paths.has(path)) throw new ApiError(400, "Duplicate file path")
    paths.add(path)
    size += bytes
  }

  // Check every ancestor after collecting all paths so input order cannot hide a collision.
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (paths.has(path.slice(0, slash))) throw new ApiError(400, "A file cannot also be a directory")
    }
  }
  return { size, entrypoint: paths.has("index.html") ? "index.html" : first.path }
}
