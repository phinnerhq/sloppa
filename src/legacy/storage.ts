import * as NodePath from "node:path"

import type { S3Client } from "bun"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { FetchHttpClient } from "effect/http"
import * as Schema from "effect/Schema"

export class LegacyError extends Data.TaggedError("LegacyError")<{ message: string }> {}

export interface Options {
  readonly dataDir: string
  readonly publicUrl: string
  readonly s3?: S3Client
}

const Sidecar = Schema.Struct({
  name: Schema.String,
  contentType: Schema.String,
  size: Schema.Int,
  createdMs: Schema.Finite,
  collection: Schema.optionalKey(Schema.NullOr(Schema.String))
})

export type Metadata = Omit<typeof Sidecar.Type, "collection"> & { readonly collection: string }

export interface ByteRange {
  readonly start: number
  readonly end: number
}

// The Go store used os.Root. Keep its file boundary when reading an old volume.
const ordinaryFile = Effect.fn("Legacy.ordinaryFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const stat = yield* fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void))
  if (!stat) return false
  if (stat.type !== "File") return yield* new LegacyError({ message: "Expected an ordinary legacy file" })
  return true
})

export const localFile = Effect.fn("Legacy.localFile")(function* (path: string) {
  return (yield* ordinaryFile(path)) ? Bun.file(path) : undefined
})

const decodeSidecar = Schema.decodeEffect(Schema.fromJsonString(Sidecar))

const diskMetadata = Effect.fn("Legacy.diskMetadata")(function* (path: string) {
  if (!(yield* ordinaryFile(path))) return undefined
  const fs = yield* FileSystem.FileSystem
  const sidecar = yield* decodeSidecar(yield* fs.readFileString(path))
  return { ...sidecar, collection: sidecar.collection ?? "unknown" }
})

function decode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

// Send the presigned URL unchanged and hand the native body to Bun.
const s3Request = Effect.fn("Legacy.s3Request")(function* (
  s3: S3Client,
  id: string,
  method: "HEAD" | "GET",
  signal: AbortSignal,
  range?: ByteRange
) {
  const url = s3.presign("artifacts/" + id, { method, expiresIn: 60 })
  const send = yield* FetchHttpClient.Fetch
  return yield* Effect.tryPromise((abort) =>
    send(url, {
      method,
      signal: AbortSignal.any([signal, abort]),
      redirect: "error",
      headers: range ? { Range: `bytes=${range.start}-${range.end}` } : {}
    })
  )
})

// Bun's stat omits the custom x-amz-meta-* headers that v1 used as its index.
const s3Metadata = Effect.fn("Legacy.s3Metadata")(function* (s3: S3Client, id: string, signal: AbortSignal) {
  const { status, headers } = yield* s3Request(s3, id, "HEAD", signal)
  if (status === 404) return undefined
  if (status !== 200 || !headers.has("content-length"))
    return yield* new LegacyError({ message: "Cannot read legacy metadata" })
  const uploaded = Number(headers.get("x-amz-meta-uploaded-at"))
  return {
    name: decode(headers.get("x-amz-meta-name") ?? id),
    contentType: headers.get("content-type") ?? "application/octet-stream",
    size: Number(headers.get("content-length")),
    createdMs:
      Number.isFinite(uploaded) && uploaded !== 0 ? uploaded : Date.parse(headers.get("last-modified") ?? "") || 0,
    collection: decode(headers.get("x-amz-meta-collection") ?? "unknown")
  }
})

export function metadata(options: Options, id: string, signal: AbortSignal) {
  return options.s3
    ? s3Metadata(options.s3, id, signal)
    : diskMetadata(NodePath.join(options.dataDir, "files", id + ".json"))
}

export const content = Effect.fn("Legacy.content")(function* (
  options: Options,
  id: string,
  request: Request,
  size: number,
  range?: ByteRange
) {
  if (options.s3) {
    if (request.method === "HEAD") return null
    const response = yield* s3Request(options.s3, id, "GET", request.signal, range)
    const length = response.headers.get("content-length")
    if (
      response.status !== (range ? 206 : 200) ||
      (length !== null && Number(length) !== (range ? range.end - range.start + 1 : size)) ||
      (range && response.headers.get("content-range") !== `bytes ${range.start}-${range.end}/${size}`)
    ) {
      const body = response.body
      if (body) yield* Effect.tryPromise(() => body.cancel())
      return yield* new LegacyError({ message: "Cannot read legacy data" })
    }
    return response.body
  }

  const file = yield* localFile(NodePath.join(options.dataDir, "files", id))
  if (!file || file.size !== size) return yield* new LegacyError({ message: "Missing or incomplete legacy data" })
  if (request.method === "HEAD") return null
  if (range) return file.slice(range.start, range.end + 1).stream()
  // Bun automatically answers Range on native file streams. Hide only a rejected
  // Range from that optimization so Bun doesn't replace the v1 fallback with 416.
  const stream = file.stream()
  return request.headers.has("range") ? stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>()) : stream
})
