import * as NodeCrypto from "node:crypto"
import * as NodePath from "node:path"

import type { S3Client } from "bun"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Stream from "effect/Stream"

import { ApiError, validate } from "../contract/error.ts"
import { MaxBlobBytes } from "../schema.ts"
import { checkHash } from "./validation.ts"

export function createBlobs(
  fs: FileSystem.FileSystem,
  dir: string,
  remember: (hash: string, size: number) => Effect.Effect<void, ApiError>,
  s3?: S3Client
) {
  const stage = Effect.fn("Blobs.stage")(function* (temp: string, body: ReadableStream<Uint8Array>, hash: string) {
    const file = yield* fs.open(temp, { flag: "wx", mode: 0o600 })
    // Effect's digest API needs the whole input. Hash each chunk as it goes to disk.
    const digest = NodeCrypto.createHash("sha256")
    let size = 0
    yield* Stream.fromReadableStream({ evaluate: () => body, onError: (error) => error }).pipe(
      Stream.orDie,
      Stream.runForEach((chunk) => {
        size += chunk.byteLength
        if (size > MaxBlobBytes) return Effect.fail(new ApiError(413, "A file can be up to 1 GiB"))
        digest.update(chunk)
        return Effect.uninterruptible(file.writeAll(chunk)).pipe(Effect.orDie)
      })
    )
    if (digest.digest("hex") !== hash) return yield* new ApiError(400, "Blob checksum mismatch")
    yield* Effect.uninterruptible(file.sync)
    return size
  }, Effect.scoped)

  const key = (hash: string) => `v2/blobs/${hash}`
  return {
    blob: (hash: string): Blob => {
      checkHash(hash)
      return s3 ? s3.file(key(hash)) : Bun.file(NodePath.join(dir, hash))
    },

    // Stage and verify even for S3. A bad upload must never overwrite a live object.
    write: Effect.fn("Blobs.write")(
      function* (hash: string, body: ReadableStream<Uint8Array>) {
        yield* validate(() => checkHash(hash))
        const staging = yield* fs.makeTempDirectoryScoped({ directory: dir, prefix: ".upload-" })
        const temp = NodePath.join(staging, hash)
        const size = yield* stage(temp, body, hash)
        // A disconnect must neither remove the source of a pending S3 write nor
        // skip registration after the bytes have reached durable storage.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (s3) {
              yield* Effect.promise(() => s3.write(key(hash), Bun.file(temp), { partSize: 8 << 20, queueSize: 2 }))
            } else {
              yield* fs.rename(temp, NodePath.join(dir, hash))
              // Windows supports flushing the staged file, but not a directory handle.
              if (process.platform !== "win32") {
                const parent = yield* fs.open(dir)
                yield* parent.sync
              }
            }
            yield* remember(hash, size)
          })
        )
      },
      Effect.scoped,
      Effect.catchTag("PlatformError", Effect.die)
    )
  }
}
