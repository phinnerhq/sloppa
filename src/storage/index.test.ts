import { Database } from "bun:sqlite"
import { expect, setSystemTime, test } from "bun:test"
import * as NodeCrypto from "node:crypto"
import * as NodeFS from "node:fs"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"

import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"

import type { ApiError } from "../contract/error.ts"
import { type Entry, MaxEntries, MaxMissing } from "../schema.ts"
import { createStorage } from "./index.ts"

const run = Effect.runPromise

function fixture() {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sloppa-storage-"))
  const scope = Scope.makeUnsafe()
  return {
    dataDir,
    database: NodePath.join(dataDir, "v2", "publications.sqlite"),
    open(s3?: Bun.S3Client) {
      return run(createStorage(s3 ? { dataDir, s3 } : { dataDir }).pipe(Scope.provide(scope)))
    },
    async [Symbol.asyncDispose]() {
      await run(Scope.close(scope, Exit.void))
      NodeFS.rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

function file(path: string, value: string): Entry {
  return {
    path,
    type: "text/plain; charset=utf-8",
    hash: NodeCrypto.createHash("sha256").update(value).digest("hex"),
    size: Buffer.byteLength(value)
  }
}

function stream(...values: string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const value of values) controller.enqueue(Buffer.from(value))
      controller.close()
    }
  })
}

async function rejects<A>(status: number, write: Effect.Effect<A, ApiError>) {
  expect(await run(Effect.flip(write))).toMatchObject({ _tag: "ApiError", status })
}

test("missing hashes keep first-seen order across a full batch and omit stored blobs", async () => {
  await using f = fixture()
  const store = await f.open()
  const hashes = Array.from({ length: MaxMissing - 1 }, (_, i) => file("blob", String(i)).hash)
  await run(store.put(file("blob", "2").hash, stream("2")))
  expect(await run(store.missing([]))).toEqual([])
  expect(await run(store.missing([...hashes, file("blob", "1").hash]))).toEqual(hashes.toSpliced(2, 1))
})

test("multi-chunk uploads, duplicate writers, empty files and interrupted bodies", async () => {
  await using f = fixture()
  const store = await f.open()
  const { hash } = file("index.html", "abcde")
  const empty = file("blank", "")
  expect(await run(store.missing([hash, hash, empty.hash]))).toEqual([hash, empty.hash])
  await Promise.all([run(store.put(hash, stream("ab", "cde"))), run(store.put(hash, stream("abcde")))])
  await run(store.put(empty.hash, stream()))
  expect(await run(store.missing([hash, empty.hash]))).toEqual([])
  expect(await store.blob(hash).slice(1, 4).text()).toBe("bcd")
  expect(await store.blob(empty.hash).text()).toBe("")
  await rejects(400, store.put(hash, stream("invalid")))
  expect(await store.blob(hash).text()).toBe("abcde")
  const aborted = file("uncommitted", "broken")
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("br"))
    },
    pull(controller) {
      controller.error(new Error("aborted"))
    }
  })
  expect(await run(store.put(aborted.hash, body)).catch((error: unknown) => error)).toEqual(new Error("aborted"))
  expect(await run(store.missing([aborted.hash]))).toEqual([aborted.hash])
  expect(new Set(NodeFS.readdirSync(NodePath.join(f.dataDir, "v2", "blobs")))).toEqual(new Set([hash, empty.hash]))
})

test("compare-and-swap is durable across connections, and rollback never reuses a revision", async () => {
  await using f = fixture()
  const store = await f.open()
  const one = file("a.txt", "a")
  const index = file("index.html", "b")
  await run(store.put(one.hash, stream("a")))
  await run(store.put(index.hash, stream("b")))
  const first = await run(store.publish("docs", null, "original", [one, index]))
  const other = await f.open()
  expect(await run(other.manifest("docs", null))).toEqual([one, index])
  await rejects(409, other.publish("docs", null, "", [one]))
  const second = await run(other.publish("docs", first, "revised", [one]))
  await rejects(409, store.publish("docs", first, "", [index]))
  await rejects(409, store.rollback("docs", first, first))
  expect(await run(store.resolve("docs", first, index.path))).toEqual({ ...index, revision: first })
  expect(await run(store.resolve("docs", null, index.path))).toBeNull()
  await run(store.rollback("docs", second, first))
  const [head] = await run(other.history("docs"))
  expect(head).toMatchObject({ name: "docs", collection: "original", entrypoint: index.path, size: 2, count: 2 })
  expect(head?.revision).toBeGreaterThan(second)
  expect(await run(other.manifest("docs", null))).toEqual([one, index])
  expect(await run(other.manifest("docs", second))).toEqual([one])
  await rejects(409, other.publish("docs", first, "", [index]))
})

test("a native v2 catalog retains its pinned bytes, revision sequence and tombstones", async () => {
  await using f = fixture()
  const entry = file("index.html", "old")
  const dir = NodePath.join(f.dataDir, "v2", "blobs")
  NodeFS.mkdirSync(dir, { recursive: true })
  NodeFS.writeFileSync(NodePath.join(dir, entry.hash), "old")
  {
    using db = new Database(f.database)
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE backend (id INTEGER PRIMARY KEY CHECK(id = 1), kind TEXT NOT NULL);
      CREATE TABLE blobs (hash TEXT PRIMARY KEY, size INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE snapshots (snapshot INTEGER PRIMARY KEY, count INTEGER NOT NULL, size INTEGER NOT NULL, entrypoint TEXT NOT NULL);
      CREATE TABLE entries (snapshot INTEGER NOT NULL REFERENCES snapshots, path TEXT NOT NULL,
        hash TEXT NOT NULL REFERENCES blobs, type TEXT NOT NULL, PRIMARY KEY(snapshot, path)) WITHOUT ROWID;
      CREATE TABLE releases (revision INTEGER PRIMARY KEY, name TEXT NOT NULL, collection TEXT NOT NULL,
        updated TEXT NOT NULL, snapshot INTEGER NOT NULL REFERENCES snapshots);
      CREATE TABLE tombstones (name TEXT PRIMARY KEY, revision INTEGER NOT NULL UNIQUE REFERENCES releases) WITHOUT ROWID;
      INSERT INTO backend VALUES(1, 'disk');
      INSERT INTO snapshots VALUES(2, 1, 3, 'index.html');
      INSERT INTO releases VALUES(7, 'docs', 'archive', '2026-03-02T12:00:00.000Z', 2);
      INSERT INTO releases VALUES(8, 'gone', 'archive', '2026-03-02T12:01:00.000Z', 2);
      INSERT INTO tombstones VALUES('gone', 8);
    `)
    db.run("INSERT INTO blobs VALUES(?, ?)", [entry.hash, entry.size])
    db.run("INSERT INTO entries VALUES(2, ?, ?, ?)", [entry.path, entry.hash, entry.type])
  }
  const store = await f.open()
  expect(await run(store.manifest("docs", 7))).toEqual([entry])
  const revision = await run(store.publish("docs", 7, "new", [{ ...entry, path: "other" }]))
  expect(revision).toBe(9)
  const old = await run(store.resolve("docs", 7, entry.path))
  expect(old).toEqual({ ...entry, revision: 7 })
  expect(await store.blob(old?.hash ?? "").text()).toBe("old")
  expect(await run(store.resolve("gone", 8, entry.path))).toBeNull()
  await rejects(410, store.publish("gone", null, "", [entry]))
})

test("cross-publication pins cannot read or activate another site's snapshot", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("index.json", "{}")
  await run(store.put(entry.hash, stream("{}")))
  const a = await run(store.publish("a", null, "", [entry]))
  const b = await run(store.publish("b", null, "", [entry]))
  await rejects(404, store.rollback("a", a, b))
  await rejects(404, store.manifest("a", b))
  await rejects(404, store.history("missing"))
  expect(await run(store.resolve("a", b, entry.path))).toBeNull()
  expect(await run(store.resolve("missing", a, entry.path))).toBeNull()
  expect(await run(store.history("a"))).toHaveLength(1)
})

test("a missing or mismatched blob aborts the whole snapshot", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("index.html", "works")
  const next = file("index.json", "{}")
  await run(store.put(entry.hash, stream("works")))
  const base = await run(store.publish("site", null, "", [entry]))
  await rejects(409, store.publish("site", base, "", [entry, next]))
  await run(store.put(next.hash, stream("{}")))
  await rejects(409, store.publish("site", base, "", [entry, { ...next, size: 1 }]))
  expect(await run(store.history("site"))).toHaveLength(1)
  expect(await run(store.manifest("site", null))).toEqual([entry])
  await run(store.publish("site", base, "", [entry, next]))
  expect(await run(store.manifest("site", null))).toEqual([entry, next])
})

test("an invalid final batch rolls back all entries and the snapshot", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("index.html", "abc")
  await run(store.put(entry.hash, stream("abc")))
  const files = Array.from({ length: 512 }, (_, index) => ({ ...entry, path: String(index) }))
  await rejects(409, store.publish("large", null, "", [...files, { ...entry, size: 2 }]))
  using db = new Database(f.database)
  expect(db.query("SELECT count(*) AS count FROM entries").get()).toEqual({ count: 0 })
  expect(db.query("SELECT count(*) AS count FROM snapshots").get()).toEqual({ count: 0 })
  expect(await run(store.publish("large", null, "", [...files, entry]))).toBe(1)
  expect(await run(store.manifest("large", 1))).toHaveLength(513)
})

test("literal search and pagination only consider current snapshots", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("folder/100%.TXT", "text")
  await run(store.put(entry.hash, stream("text")))
  const base = await run(store.publish("manual", null, "previous", [entry]))
  await run(store.publish("second", null, "docs", [entry]))
  const at = await run(store.publish("manual", base, "draft", [{ ...entry, path: "other" }]))
  expect(await run(store.list("", 0, 1))).toEqual({
    at,
    total: 2,
    rows: (await run(store.history("manual"))).slice(0, 1)
  })
  expect(await run(store.list("", 1, 1))).toEqual({ at, total: 2, rows: await run(store.history("second")) })
  expect((await run(store.list("previous", 0, 10))).total).toBe(0)
  expect((await run(store.list("MAN", 0, 10))).total).toBe(1)
  expect((await run(store.list("doCS", 0, 10))).total).toBe(1)
  expect((await run(store.list("%.txt", 0, 10))).total).toBe(1)
  expect(await run(store.list("", 2, 1))).toEqual({ at, total: 2, rows: [] })
  await rejects(400, store.list("", 0, -1))
})

test("reject malformed names, digests, paths, collisions and oversized batches", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("ok", "text")
  await run(store.put(entry.hash, stream("text")))
  for (const path of [
    "",
    "/",
    "/x",
    "./x",
    "x/.",
    "..",
    "x/../y",
    "x//y",
    "x/",
    "x\\y",
    "a\0b",
    "x\ny",
    "~1/y",
    "é".repeat(513)
  ]) {
    await rejects(400, store.publish("site", null, "", [{ ...entry, path }]))
  }
  for (const name of ["", "-bad", "bad-", "a.b", "a".repeat(51)]) {
    await rejects(400, store.publish(name, null, "", [entry]))
  }
  for (const hash of ["../a", "g".repeat(64), entry.hash.toUpperCase()]) {
    expect(() => store.blob(hash)).toThrow(expect.objectContaining({ _tag: "ApiError", status: 400 }))
    await rejects(400, store.missing([hash]))
    await rejects(400, store.publish("site", null, "", [{ ...entry, hash }]))
  }
  const child = { ...entry, path: "ok/child/data" }
  for (const entries of [[], [entry, entry], [child, entry], [entry, child]]) {
    await rejects(400, store.publish("site", null, "", entries))
  }
  await rejects(400, store.publish("site", null, "", [{ ...entry, type: "text/plain\r\nx: bad" }]))
  await rejects(413, store.missing(Array.from({ length: MaxMissing + 1 }, () => entry.hash)))
  await rejects(
    413,
    store.publish(
      "site",
      null,
      "",
      Array.from({ length: MaxEntries + 1 }, () => entry)
    )
  )
  expect((await run(store.list("", 0, 10))).total).toBe(0)
})

test("S3 stores only verified bytes under v2, and failed writes stay missing", async () => {
  const entry = file("notes", "abcde")
  const failed = file("other", "blocked")
  let uploads = 0
  let bytes = ""
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/test/v2/blobs/" + entry.hash) return new Response(null, { status: 403 })
      if (request.method === "PUT") {
        uploads++
        bytes = await request.text()
        return new Response(null)
      }
      if (request.headers.get("range") === "bytes=1-3") {
        return new Response(bytes.slice(1, 4), { status: 206, headers: { "content-range": "bytes 1-3/5" } })
      }
      return new Response(bytes)
    }
  })
  try {
    await using f = fixture()
    const store = await f.open(
      new Bun.S3Client({
        bucket: "test",
        accessKeyId: "test",
        secretAccessKey: "test",
        endpoint: server.url.origin
      })
    )
    await run(store.put(entry.hash, stream("ab", "cde")))
    await rejects(400, store.put(entry.hash, stream("wrong")))
    expect(uploads).toBe(1)
    expect(await store.blob(entry.hash).text()).toBe("abcde")
    expect(await store.blob(entry.hash).slice(1, 4).text()).toBe("bcd")
    expect(await run(store.put(failed.hash, stream("blocked"))).catch((error: unknown) => error)).toBeInstanceOf(Error)
    expect(await run(store.missing([failed.hash, entry.hash]))).toEqual([failed.hash])
    expect(NodeFS.readdirSync(NodePath.join(f.dataDir, "v2", "blobs"))).toEqual([])
  } finally {
    await server.stop(true)
  }
})

test("disconnecting after S3 accepts the bytes still registers the verified blob", async () => {
  await using f = fixture()
  const controller = new AbortController()
  const entry = file("notes", "committed")
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if ((await request.text()) !== "committed") return new Response(null, { status: 400 })
      controller.abort()
      return new Response(null)
    }
  })
  const store = await f.open(
    new Bun.S3Client({
      bucket: "test",
      accessKeyId: "test",
      secretAccessKey: "test",
      endpoint: server.url.origin
    })
  )
  const exit = await Effect.runPromiseExit(store.put(entry.hash, stream("committed")), { signal: controller.signal })
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(await run(store.missing([entry.hash]))).toEqual([])
  expect(NodeFS.readdirSync(NodePath.join(f.dataDir, "v2", "blobs"))).toEqual([])
})

test("upload pressure is bounded and slots return after failed uploads", async () => {
  await using f = fixture()
  const store = await f.open()
  const { hash } = file("notes", "abc")
  const gate = Promise.withResolvers<void>()
  const uploads = Array.from({ length: 16 }, () =>
    run(
      store.put(
        hash,
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await gate.promise
            controller.close()
          }
        })
      )
    )
  )
  try {
    await rejects(429, store.put(hash, stream("abc")))
  } finally {
    gate.resolve()
    const results = await Promise.allSettled(uploads)
    expect(results.every((result) => result.status === "rejected")).toBe(true)
  }
  await run(store.put(hash, stream("abc")))
  expect(await run(store.missing([hash]))).toEqual([])
})

test("interrupting an upload cancels the reader and cleans up staging", async () => {
  await using f = fixture()
  const store = await f.open()
  const { hash } = file("notes", "abc")
  const reading = Promise.withResolvers<void>()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("a"))
    },
    pull() {
      reading.resolve()
    },
    cancel() {
      cancelled = true
    }
  })
  const uploading = Effect.runFork(store.put(hash, body))
  await reading.promise
  await run(Fiber.interrupt(uploading))
  expect(cancelled).toBe(true)
  expect(body.locked).toBe(false)
  expect(NodeFS.readdirSync(NodePath.join(f.dataDir, "v2", "blobs"))).toEqual([])
  expect(await run(store.missing([hash]))).toEqual([hash])
})

test("the publisher worker serializes concurrent writers and returns typed errors", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("notes", "abc")
  await run(store.put(entry.hash, stream("abc")))
  const first = run(store.publish("site", null, "", [entry]))
  const stale = run(store.publish("site", null, "", [entry])).catch((error: unknown) => error)
  const independent = [run(store.publish("two", null, "", [entry])), run(store.publish("three", null, "", [entry]))]
  const overflow = run(store.publish("four", null, "", [entry])).catch((error: unknown) => error)
  expect(await overflow).toMatchObject({ status: 429 })
  const revision = await first
  await Promise.all(independent)
  expect(await stale).toMatchObject({ _tag: "ApiError", status: 409 })
  const second = await run(store.publish("site", revision, "v2", [entry]))
  expect((await run(store.resolve("site", null, entry.path)))?.revision).toBe(second)
  expect(await run(store.manifest("site", revision))).toEqual([entry])
})

test("reopening a disk catalog as S3 fails before accepting reads or writes", async () => {
  await using f = fixture()
  await f.open()
  const s3 = new Bun.S3Client({
    bucket: "test",
    endpoint: "http://127.0.0.1:1",
    accessKeyId: "test",
    secretAccessKey: "test"
  })
  expect(await f.open(s3).catch((error: unknown) => error)).toMatchObject({
    message: expect.stringContaining("backend changed")
  })
})

test("list pages preserve order, matches and totals across edits, new sites and rollback", async () => {
  await using f = fixture()
  const store = await f.open()
  const empty = await run(store.list("", 0, 1))
  expect(empty).toEqual({ at: 0, total: 0, rows: [] })
  const entry = file("notes", "abc")
  await run(store.put(entry.hash, stream("abc")))
  const a = await run(store.publish("a", null, "docs", [entry]))
  const b = await run(store.publish("b", null, "docs", [entry]))
  const c = await run(store.publish("c", null, "docs", [entry]))
  const page = await run(store.list("docs", 0, 1))
  expect(page.at).toBe(c)
  expect(page.total).toBe(3)
  expect(page.rows.map((row) => row.name)).toEqual(["c"])
  const old = await run(store.list("docs", 1, 2))
  await run(store.publish("b", b, "moved", [entry]))
  await run(store.publish("d", null, "docs", [entry]))
  await run(store.rollback("a", a, a))
  expect(await run(store.list("docs", 1, 2, page.at))).toEqual(old)
  expect(old.rows.map((row) => row.name)).toEqual(["b", "a"])
  expect((await run(store.list("docs", 0, 10))).rows.map((row) => row.name)).toEqual(["a", "d", "c"])
  expect(await run(store.list("", 0, 1, empty.at))).toEqual(empty)
  for (const invalid of [-1, 0.1, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    await rejects(400, store.list("", 0, 1, invalid))
  }
})

test("unpublishing checks the current revision, revokes all pins and permanently reserves the name", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("notes", "abc")
  await run(store.put(entry.hash, stream("abc")))
  const first = await run(store.publish("docs", null, "", [entry]))
  const second = await run(store.publish("docs", first, "next", [entry]))
  const other = await run(store.publish("other", null, "", [entry]))
  const before = await run(store.list("", 0, 10))
  await rejects(409, store.unpublish("docs", first))
  await rejects(409, store.unpublish("docs", other))
  expect((await run(store.resolve("docs", null, entry.path)))?.revision).toBe(second)
  await run(store.unpublish("docs", second))
  const after = await run(store.list("", 0, 10))
  expect(after.at).toBeGreaterThan(other)
  expect(after.rows).toEqual(await run(store.history("other")))
  expect(after.total).toBe(1)
  expect(await run(store.list("", 0, 10, before.at))).toEqual(before)
  for (const pin of [null, first, second, after.at]) {
    expect(await run(store.resolve("docs", pin, entry.path))).toBeNull()
    await rejects(410, store.manifest("docs", pin))
  }
  await rejects(410, store.history("docs"))
  await rejects(410, store.rollback("docs", after.at, first))
  await rejects(410, store.unpublish("docs", second))
  await rejects(410, store.publish("docs", null, "", [entry]))
  await rejects(410, store.publish("docs", after.at, "", [entry]))
  expect(await run(store.missing([entry.hash]))).toEqual([])
  expect(await store.blob(entry.hash).text()).toBe("abc")
  expect((await run(store.resolve("other", null, entry.path)))?.revision).toBe(other)
})

test("stats count current logical bytes, active updates in the last day and newest collections", async () => {
  await using f = fixture()
  const store = await f.open()
  const empty = { total: 0, totalBytes: 0, last24h: 0, lastUploadAt: null, collections: [] }
  expect(await run(store.stats())).toEqual(empty)
  const entry = file("notes", "abc")
  await run(store.put(entry.hash, stream("abc")))
  // The writer's clock belongs to another isolate. Seed historical commit times on disk.
  using db = new Database(f.database)
  const date = db.query("UPDATE releases SET updated = ? WHERE revision = ?")
  try {
    const old = await run(store.publish("old", null, "docs", [entry]))
    const changing = await run(store.publish("moving", null, "previous", [entry]))
    const moved = await run(store.publish("moving", changing, "docs", [entry, { ...entry, path: "same" }]))
    const blank = await run(store.publish("extra", null, "", [entry]))
    date.run("2026-03-01T10:00:00.000Z", old)
    date.run("2026-03-01T10:00:00.000Z", changing)
    date.run("2026-03-02T11:00:00.000Z", moved)
    date.run("2026-03-02T12:00:00.000Z", blank)
    setSystemTime(new Date("2026-03-02T12:00:00Z"))
    expect(await run(store.stats())).toEqual({
      total: 3,
      totalBytes: 12,
      last24h: 2,
      lastUploadAt: "2026-03-02T12:00:00.000Z",
      collections: [
        { collection: "", count: 1 },
        { collection: "docs", count: 2 }
      ]
    })
    await run(store.unpublish("extra", blank))
    expect(await run(store.stats())).toEqual({
      total: 2,
      totalBytes: 9,
      last24h: 1,
      lastUploadAt: "2026-03-02T11:00:00.000Z",
      collections: [{ collection: "docs", count: 2 }]
    })
    await run(store.unpublish("moving", moved))
    await run(store.unpublish("old", old))
    expect(await run(store.stats())).toEqual(empty)
  } finally {
    setSystemTime()
  }
})

test("exact collection filters compose with search, empty labels, moves and cutoffs", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("diagram.svg", "svg")
  await run(store.put(entry.hash, stream("svg")))
  await run(store.publish("a", null, "", [entry]))
  await run(store.publish("b", null, "docs", [entry]))
  const rev = await run(store.publish("c", null, "Docs", [entry]))
  expect((await run(store.list("", 0, 10, undefined, ""))).rows.map((row) => row.name)).toEqual(["a"])
  expect((await run(store.list("svg", 0, 10, undefined, "docs"))).rows.map((row) => row.name)).toEqual(["b"])
  expect((await run(store.list("", 0, 10, undefined, "doc"))).total).toBe(0)
  expect((await run(store.list("missing", 0, 10, undefined, "Docs"))).total).toBe(0)
  await run(store.publish("c", rev, "docs", [entry]))
  expect((await run(store.list("", 0, 10, undefined, "Docs"))).total).toBe(0)
  expect((await run(store.list("", 0, 10, rev, "Docs"))).total).toBe(1)
  expect((await run(store.list("", 1, 1, undefined, "docs"))).rows.map((row) => row.name)).toEqual(["b"])
  await rejects(400, store.list("", 0, 1, undefined, "bad\0label"))
})

test("mosaic pages contain the latest four previews, sorted by revision with stable group counts", async () => {
  await using f = fixture()
  const store = await f.open()
  expect(await run(store.mosaic(0))).toEqual({ total: 0, at: 0, rows: [] })
  const entry = file("notes", "abc")
  await run(store.put(entry.hash, stream("abc")))
  for (let i = 0; i < 24; i++) await run(store.publish("site-" + i, null, "group-" + i, [entry]))
  for (let i = 0; i < 5; i++) await run(store.publish("extra-" + i, null, "", [entry]))
  const first = await run(store.mosaic(0))
  expect(first.total).toBe(25)
  expect(first.rows).toHaveLength(24)
  const preview = (await run(store.list("", 0, 4, first.at, ""))).rows
  if (!preview[0]) throw new Error("Missing preview")
  expect(first.rows[0]).toEqual({ collection: "", count: 5, lastUploadAt: preview[0].updated, preview })
  expect(first.rows.at(-1)?.collection).toBe("group-1")
  expect(first.rows[1]?.collection).toBe("group-23")
  await run(store.unpublish("extra-4", first.at))
  await run(store.publish("added", null, "new", [entry]))
  expect((await run(store.mosaic(0))).rows[1]?.count).toBe(4)
  expect(await run(store.mosaic(0, first.at))).toEqual(first)
  const last = await run(store.mosaic(24, first.at))
  expect(last.total).toBe(25)
  expect(last.rows.map((row) => row.collection)).toEqual(["group-0"])
  expect(await run(store.mosaic(25, first.at))).toEqual({ total: 25, at: first.at, rows: [] })
  await rejects(400, store.mosaic(-1))
  await rejects(400, store.mosaic(0, -1))
})

test("a held SQLite writer lock leaves live reads responsive and all 16 upload slots available", async () => {
  await using f = fixture()
  const store = await f.open()
  const first = file("index.html", "old")
  await run(store.put(first.hash, stream("old")))
  const base = await run(store.publish("docs", null, "", [first]))
  const removed = await run(store.publish("gone", null, "", [first]))
  using lock = new Database(f.database)
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      const current = await run(store.resolve("gone", null, first.path))
      return current ? new Response(store.blob(current.hash)) : new Response(null, { status: 404 })
    }
  })
  const uploads = Array.from({ length: 16 }, (_, i) => file("next", String(i)))
  lock.exec("BEGIN IMMEDIATE")
  const jobs = Promise.all([
    run(store.rollback("docs", base, base)),
    run(store.unpublish("gone", removed)),
    run(store.publish("two", null, "", [first])),
    run(store.publish("three", null, "", [first])),
    ...uploads.map(({ hash }, i) => run(store.put(hash, stream(String(i)))))
  ])
  try {
    await rejects(429, store.publish("overflow", null, "", [first]))
    const response = await fetch(server.url)
    expect(await response.text()).toBe("old")
    expect(await run(store.history("docs"))).toHaveLength(1)
    expect(await run(store.missing(uploads.map((file) => file.hash)))).toHaveLength(16)
  } finally {
    lock.exec("ROLLBACK")
    await server.stop(true)
  }
  await jobs
  expect(await run(store.missing(uploads.map((file) => file.hash)))).toEqual([])
  expect(await run(store.history("docs"))).toHaveLength(2)
  expect(await run(store.resolve("gone", removed, first.path))).toBeNull()
})

test("a database lock timeout preserves queued writes except interrupted requests", async () => {
  await using f = fixture()
  const store = await f.open()
  const entry = file("index.html", "old")
  await run(store.put(entry.hash, stream("old")))
  using lock = new Database(f.database)
  lock.exec("BEGIN IMMEDIATE")
  const blocked = rejects(503, store.publish("blocked", null, "", [entry]))
  const cancelled = Effect.runFork(store.publish("cancelled", null, "", [entry]))
  await run(Fiber.interrupt(cancelled))
  const queued = run(store.publish("queued", null, "", [entry]))
  try {
    await blocked
  } finally {
    lock.exec("ROLLBACK")
  }
  expect(await queued).toBe(1)
  expect(await run(store.resolve("blocked", null, entry.path))).toBeNull()
  expect(await run(store.resolve("cancelled", null, entry.path))).toBeNull()
}, 15_000)

test("a rejected SQLite transaction leaves unrelated writes queued and allows retry", async () => {
  await using f = fixture()
  const store = await f.open()
  const first = file("index.html", "old")
  await run(store.put(first.hash, stream("old")))
  const base = await run(store.publish("docs", null, "", [first]))
  using db = new Database(f.database)
  db.exec(
    "CREATE TRIGGER fault BEFORE INSERT ON releases WHEN NEW.name = 'docs' BEGIN SELECT RAISE(ABORT, 'fixture fault'); END"
  )
  const failures = await Promise.allSettled([
    run(store.publish("docs", base, "next", [first])),
    run(store.unpublish("docs", base)),
    run(store.publish("unrelated", null, "", [first]))
  ])
  expect(failures.map((result) => result.status)).toEqual(["rejected", "rejected", "fulfilled"])
  expect(await run(store.history("unrelated"))).toHaveLength(1)
  expect(await run(store.history("docs"))).toHaveLength(1)
  expect(db.query("SELECT COUNT(*) AS count FROM snapshots").get()).toEqual({ count: 2 })
  db.exec("DROP TRIGGER fault")
  const revision = await run(store.publish("docs", base, "next", [first]))
  expect((await run(store.resolve("docs", null, first.path)))?.revision).toBe(revision)
})
