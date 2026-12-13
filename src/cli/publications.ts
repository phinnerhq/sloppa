import * as NodePath from "node:path"

import * as Array from "effect/Array"
import * as Context from "effect/Context"
import { SecureRandom } from "effect/crypto"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { FetchHttpClient, HttpClient } from "effect/http"
import type * as PlatformError from "effect/PlatformError"
import * as Schedule from "effect/Schedule"
import type * as Sink from "effect/Sink"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"

import { type Client, getSession, call, request, routes } from "../client.ts"
import { ApiError, PublicationBusy } from "../contract/error.ts"
import { BlobPrefix } from "../contract/management.ts"
import { fileUrl } from "../links.ts"
import { type Entry, MaxMissing, type Publish, type Summary, validPath } from "../schema.ts"
import { inspect, type Source, openSource } from "./files.ts"
import { CommandError } from "./runtime.ts"

const publications = routes.publications
const concurrency = 4

export const list = Effect.fn("Publications.list")(function* (client: Client, q: string) {
  const rows: Summary[] = []
  let at: number | undefined
  for (;;) {
    const query = { q, cursor: rows.length, ...(at !== undefined && { at }) }
    const result = yield* call(client, publications.list({ query }))
    at ??= result.at
    if (result.at !== at) return yield* new CommandError({ message: "Publication listing changed while paging" })
    rows.push(...result.rows)
    if (!result.rows.length || rows.length >= result.total) return rows
  }
})

export function history(client: Client, name: string) {
  return call(client, publications.history({ params: { name } }))
}

const current = Effect.fn("Publications.current")(function* (client: Client, name: string) {
  const [head] = yield* history(client, name)
  if (!head) return yield* new CommandError({ message: `No revisions of ${name}` })
  return head
})

// These two responses guarantee that the server did not commit the write.
const backoff = Schedule.exponential("100 millis").pipe(Schedule.jittered)
function retryBusy<A, E, R>(operation: Effect.Effect<A, E, R>) {
  return Effect.retry(operation, {
    schedule: backoff,
    times: 4,
    while: (error) =>
      error instanceof ApiError && (error.status === 429 || (error.status === 503 && error.message === PublicationBusy))
  })
}

export const rollback = Effect.fn("Publications.rollback")(function* (client: Client, name: string, revision: number) {
  const head = yield* current(client, name)
  yield* call(client, publications.rollback({ params: { name }, payload: { base: head.revision, revision } })).pipe(
    retryBusy
  )
})

export const unpublish = Effect.fn("Publications.unpublish")(function* (client: Client, name: string) {
  const head = yield* current(client, name)
  yield* call(client, publications.unpublish({ params: { name }, payload: { base: head.revision } })).pipe(retryBusy)
})

export const move = Effect.fn("Publications.move")(function* (client: Client, name: string, collection: string) {
  yield* checkCollection(collection)
  const head = yield* current(client, name)
  if (head.collection === collection) return { name, revision: head.revision, collection, unchanged: true }
  const entries = yield* entriesAt(client, name, head.revision)
  // Manifests are sorted by path. Keep the original first file for non-HTML uploads.
  const first = entries.find((entry) => entry.path === head.entrypoint)
  if (!first) return yield* new CommandError({ message: "Missing publication entrypoint" })
  const { revision } = yield* commit(client, name, {
    base: head.revision,
    collection,
    entries: [first, ...entries.filter((entry) => entry !== first)]
  })
  return { name, revision, collection, unchanged: false }
})

function entriesAt(client: Client, name: string, revision: number) {
  return call(client, publications.manifest({ params: { name, revision } }))
}

function commit(client: Client, name: string, payload: typeof Publish.Type) {
  return call(client, publications.publish({ params: { name }, payload })).pipe(retryBusy)
}

const put = Effect.fn("Publications.put")(
  function* (client: Client, hash: string, file: string) {
    const { bytes, size } = yield* openSource(file)
    // The Web Stream aborts without joining its producer. Keep file reads in the upload scope.
    const queue = yield* Stream.toQueue(bytes, { capacity: 1 })
    const body = Stream.toReadableStreamWith(Stream.fromQueue(queue), Context.empty(), {
      signal: yield* Effect.abortSignal
    })
    yield* request(client, BlobPrefix + hash, { method: "PUT", headers: { "content-length": String(size) }, body })
  },
  Effect.scoped,
  retryBusy
)

const upload = Effect.fn("Publications.upload")(function* (client: Client, files: Source[], entries: Entry[]) {
  const unique = new Map<string, string>()
  files.forEach(({ file }, i) => {
    const entry = entries[i]
    if (entry) unique.set(entry.hash, file)
  })
  for (const hashes of Array.chunksOf([...unique.keys()], MaxMissing)) {
    const { missing } = yield* call(client, publications.missing({ payload: { hashes } }))
    yield* Effect.forEach(
      missing,
      (hash) => {
        const file = unique.get(hash)
        if (!file) return Effect.fail(new CommandError({ message: "Unexpected hash in missing blob response" }))
        return put(client, hash, file)
      },
      { concurrency, discard: true }
    )
  }
})

function sameFiles(previous: readonly Entry[], entries: Entry[]) {
  if (previous.length !== entries.length) return false
  const byPath = new Map(previous.map((entry) => [entry.path, entry]))
  return entries.every(({ path, hash, type, size }) => {
    const old = byPath.get(path)
    return old?.hash === hash && old.type === type && old.size === size
  })
}

function checkCollection(collection?: string) {
  if (collection && (Buffer.byteLength(collection) > 256 || /\p{Cc}/u.test(collection))) {
    return Effect.fail(new CommandError({ message: "Collection must fit in 256 bytes without control characters" }))
  }
  return Effect.void
}

export const publish = Effect.fn("Publications.publish")(function* (
  client: Client,
  files: Source[],
  requested?: string,
  collection?: string
) {
  yield* checkCollection(collection)
  const random = yield* SecureRandom.SecureRandom
  const name = requested ?? `p-${yield* random.uuidV4()}`
  const head = requested
    ? yield* current(client, name).pipe(
        Effect.catchIf(
          (error) => error instanceof ApiError && error.status === 404,
          () => Effect.void
        )
      )
    : undefined
  const entries = yield* Effect.forEach(files, inspect, { concurrency })
  const entrypoint = entries.find((entry) => entry.path === "index.html") ?? entries[0]
  if (!entrypoint) return yield* new CommandError({ message: "No files to publish" })
  const group = collection ?? head?.collection ?? ""
  const unchanged =
    head !== undefined && head.collection === group && sameFiles(yield* entriesAt(client, name, head.revision), entries)
  if (!unchanged) yield* upload(client, files, entries)
  const { origin, revision } = unchanged
    ? { origin: (yield* getSession(client)).origin, revision: head.revision }
    : yield* commit(client, name, { base: head?.revision ?? null, collection: group, entries })
  const pinnedUrl = fileUrl(origin, name, revision, entrypoint.path)
  const url = requested ? fileUrl(origin, name, null, entrypoint.path) : pinnedUrl
  return {
    result: { name, revision, collection: group, url, pinnedUrl, unchanged },
    artifacts: () =>
      entries.map(({ path, type, size }) => {
        const rawUrl = fileUrl(origin, name, revision, path)
        return {
          id: name + "/" + path,
          name: NodePath.basename(path),
          collection: group,
          url: rawUrl,
          rawUrl,
          contentType: type,
          size
        }
      })
  }
})

export const snapshot = Effect.fn("Publications.snapshot")(function* (client: Client, name: string, revision?: number) {
  const selected = revision ?? (yield* current(client, name)).revision
  return { name, revision: selected, entries: yield* entriesAt(client, name, selected) }
})

// Use a separate public client so credentials and trace headers never reach a publication.
const download = Effect.fn("Publications.download")(
  function* (url: string, entry: Entry, destination: Sink.Sink<void, Uint8Array, never, PlatformError.PlatformError>) {
    const http = HttpClient.withScope(yield* HttpClient.HttpClient)
    const response = yield* http.get(url)
    if (response.status < 200 || response.status >= 300)
      return yield* new CommandError({ message: `Could not download ${entry.path} (HTTP ${response.status})` })
    const hash = new Bun.CryptoHasher("sha256")
    let size = 0
    yield* response.stream.pipe(
      Stream.tap((chunk) => {
        size += chunk.length
        if (size > entry.size) return Effect.fail(new CommandError({ message: `Unexpected size for ${entry.path}` }))
        hash.update(chunk)
        return Effect.void
      }),
      Stream.run(destination)
    )
    if (size !== entry.size || hash.digest("hex") !== entry.hash)
      return yield* new CommandError({ message: `Corrupt download: ${entry.path}` })
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerPropagationEnabled, false)
)

type Snapshot = Effect.Success<ReturnType<typeof snapshot>>

export const cat = Effect.fn("Publications.cat")(function* (
  client: Client,
  { name, revision, entries }: Snapshot,
  path: string
) {
  const entry = entries.find((e) => e.path === path)
  if (!entry) return yield* new CommandError({ message: `No such file: ${path}` })
  const { origin } = yield* getSession(client)
  const stdio = yield* Stdio.Stdio
  yield* download(fileUrl(origin, name, revision, path), entry, stdio.stdout())
})

export const pull = Effect.fn("Publications.pull")(function* (
  client: Client,
  { name, revision, entries }: Snapshot,
  directory: string
) {
  const fs = yield* FileSystem.FileSystem
  const dest = NodePath.resolve(directory)
  if (yield* fs.exists(dest)) return yield* new CommandError({ message: `Destination already exists: ${dest}` })
  for (const { path } of entries)
    if (!validPath(path)) return yield* new CommandError({ message: `Invalid publication path: ${path}` })
  const { origin } = yield* getSession(client)
  const stage = yield* fs.makeTempDirectoryScoped({
    directory: NodePath.dirname(dest),
    prefix: NodePath.basename(dest) + ".partial-"
  })
  yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* () {
        const file = NodePath.join(stage, entry.path)
        // A pending recursive mkdir could recreate the stage after cleanup.
        yield* Effect.uninterruptible(fs.makeDirectory(NodePath.dirname(file), { recursive: true }))
        yield* download(fileUrl(origin, name, revision, entry.path), entry, fs.sink(file, { flag: "wx" }))
      }),
    { concurrency, discard: true }
  )
  yield* Effect.uninterruptible(fs.rename(stage, dest))
  return { name, revision, directory: dest, count: entries.length }
}, Effect.scoped)
