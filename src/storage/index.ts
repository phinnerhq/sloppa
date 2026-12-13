import * as NodePath from "node:path"

import { BunFileSystem } from "@effect/platform-bun"
import type { S3Client } from "bun"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"

import { ApiError } from "../contract/error.ts"
import { createBlobs } from "./blobs.ts"
import { openCatalog } from "./catalog.ts"
import { createPublisher } from "./publisher.ts"

const maxUploads = 16

export type SiteReader = Pick<Effect.Success<ReturnType<typeof createStorage>>, "resolve" | "blob">

export const createStorage = Effect.fn("Storage.make")(function* ({ dataDir, s3 }: { dataDir: string; s3?: S3Client }) {
  const dir = NodePath.join(dataDir, "v2", "blobs")
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie)
  const path = NodePath.join(dataDir, "v2", "publications.sqlite")
  const backend = s3 ? "s3" : "disk"
  const catalog = yield* openCatalog(path, backend)
  const publisher = yield* createPublisher(path, backend)
  const blobs = createBlobs(fs, dir, publisher.remember, s3)
  const uploads = yield* Semaphore.make(maxUploads)
  const put = Effect.fn("Storage.put")(function* (hash: string, body: ReadableStream<Uint8Array>) {
    const result = yield* blobs.write(hash, body).pipe(uploads.withPermitsIfAvailable(1))
    if (Option.isNone(result)) return yield* new ApiError(429, "Too many concurrent uploads")
  })

  return {
    ...catalog,
    publish: publisher.publish,
    rollback: publisher.rollback,
    unpublish: publisher.unpublish,
    blob: blobs.blob,
    put
  }
}, Effect.provide(BunFileSystem.layer))
