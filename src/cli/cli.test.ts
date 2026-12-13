import { afterEach, beforeEach, expect, test } from "bun:test"
import * as NodeAssert from "node:assert/strict"
import * as NodeFSP from "node:fs/promises"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"

import * as BunCrypto from "@effect/platform-bun/BunCrypto"
import * as BunServices from "@effect/platform-bun/BunServices"
import type { SecureRandom } from "effect/crypto"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"

import { interruptible } from "../../tests/signals.ts"
import { type Client, createClient } from "../client.ts"
import { ApiError, PublicationBusy } from "../contract/error.ts"
import { fileUrl } from "../links.ts"
import { runCli } from "../main.ts"
import { type Entry, type Summary } from "../schema.ts"
import { inspect, sources } from "./files.ts"
import { move, publish, pull, rollback, unpublish } from "./publications.ts"

function execute<A, E>(program: Effect.Effect<A, E, BunServices.BunServices | SecureRandom.SecureRandom>) {
  return Effect.runPromise(Effect.provide(program, [BunServices.layer, BunCrypto.layerSecureRandom]))
}

let directory: string
beforeEach(async () => {
  directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sloppa-cli-"))
})
afterEach(async () => {
  await NodeFSP.rm(directory, { recursive: true, force: true })
})

test("walk a site, keeping .well-known and skipping hidden files and dependencies", async () => {
  for (const name of [".well-known", ".git", "node_modules"]) {
    await NodeFSP.mkdir(NodePath.join(directory, name))
    await NodeFSP.writeFile(NodePath.join(directory, name, "file"), "data")
  }
  await NodeFSP.writeFile(NodePath.join(directory, ".env"), "")
  await NodeFSP.writeFile(NodePath.join(directory, "index.json"), "{}")
  const files = await execute(sources([directory], { tree: true }))
  expect(files.map(({ path }) => path).sort()).toEqual([".well-known/file", "index.json"])
  const [entry] = await execute(sources([NodePath.join(directory, "index.json")]))
  if (!entry) throw new Error("Missing entry")
  expect(await execute(inspect(entry))).toMatchObject({
    path: "index.json",
    size: 2,
    type: Bun.file("index.json").type
  })
})

test("reject secrets, symlinks and invalid input before sending a request", async () => {
  let calls = 0
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++
      return new Response(null, { status: 500 })
    }
  })
  const client = createClient(server.url.origin, "test")
  const file = NodePath.join(directory, "chart.jpg")
  await NodeFSP.writeFile(file, "chart")
  await NodeFSP.writeFile(NodePath.join(directory, ".env"), "")
  await NodeFSP.writeFile(NodePath.join(directory, "private.pem"), "")
  const upload = (...args: string[]) => runCli(["artifact", "upload", "-c", "group", ...args], client)
  await NodeAssert.rejects(upload(file, NodePath.join(directory, "missing")), /NotFound.*missing/)
  await NodeAssert.rejects(upload("-"), /--name/)
  await NodeAssert.rejects(upload("-", "-"), /only once/)
  await NodeAssert.rejects(upload(file, "--name", "other.jpg"), /only for stdin/)
  await NodeAssert.rejects(runCli(["artifact", "upload", "-c", "  ", file], client), /Provide a collection/)
  await NodeAssert.rejects(upload(NodePath.join(directory, ".env")), /sensitive/)
  await NodeAssert.rejects(runCli(["publish", file, file], client), /Unexpected positional/)
  await NodeAssert.rejects(runCli(["publish", file, "--name", "bad/name"], client), /Invalid publication name/)
  await NodeAssert.rejects(runCli(["publish", directory], client), /sensitive/)
  await NodeFSP.rm(NodePath.join(directory, "private.pem"))
  await NodeFSP.symlink(file, NodePath.join(directory, "link"))
  await NodeAssert.rejects(runCli(["publish", directory], client), /symlink/)
  await NodeAssert.rejects(upload(NodePath.join(directory, "link")), /symlink/)
  expect(calls).toBe(0)
})

test("global actions cannot hide missing values or accept negated switches", async () => {
  const client = createClient("", "")
  for (const args of [
    ["publish", "hello.txt", "-c", "--help"],
    ["ls", "--search", "--version"],
    ["move", "study", "-c", "-v"],
    ["agents", "instructions", "show", "-m", "--help"]
  ])
    await NodeAssert.rejects(runCli(args, client), /Missing value for flag/)
  for (const arg of ["--no-help", "--no-version", "--version=false", "--help=false"]) {
    await NodeAssert.rejects(runCli([arg], client), /flag|without a value/)
  }
})

test("reject invalid selectors, revisions and confirmations before accessing a publication", async () => {
  let calls = 0
  const client = {
    url: "http://localhost",
    token: "test",
    async request() {
      calls++
      throw new Error("Unexpected request")
    }
  }
  const cli = (...args: string[]) => runCli(args, client)
  await NodeAssert.rejects(cli("ls", "--revision", "1"), /requires a publication name/)
  await NodeAssert.rejects(cli("ls", "study", "--search", ""), /--search/)
  await NodeAssert.rejects(cli("ls", "study", "--revision", "01"), /positive revision/)
  await NodeAssert.rejects(cli("rollback", "study", "9007199254740992"), /positive revision/)
  await NodeAssert.rejects(cli("cat", "study/../private"), /NAME\/PATH/)
  await NodeAssert.rejects(cli("cat", "study/index.html", "--json"), /--json/)
  await NodeAssert.rejects(cli("move", "study"), /--collection/)
  await NodeAssert.rejects(cli("unpublish", "study", "--yes=false"), /--yes/)
  expect(calls).toBe(0)
})

const hashOf = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex")
const entry: Entry = { path: "index.html", type: Bun.file("index.html").type, size: 3, hash: hashOf("old") }
const summary: Summary = {
  name: "study",
  revision: 3,
  count: 1,
  entrypoint: entry.path,
  size: entry.size,
  collection: "group",
  updated: "2026-01-01T00:00:00.000Z"
}

test("unchanged publish sends nothing, changed publish deduplicates bytes and checks the base revision", async () => {
  const writes: unknown[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const origin = "https://sites.example.test"
      if (pathname === "/api/session") return Response.json({ origin, username: "test", machineId: "cli" })
      if (pathname.endsWith("/history")) return Response.json([summary])
      if (pathname.endsWith("/manifest/3")) return Response.json([entry])
      if (request.method === "PUT") {
        writes.push([pathname, await request.text()])
        return new Response(null, { status: 204 })
      }
      writes.push(await request.json())
      if (pathname === "/api/blobs/missing") return Response.json({ missing: [hashOf("new")] })
      return Response.json({ revision: 4, origin })
    }
  })
  const client = createClient(server.url.origin, "test")
  const site = () =>
    execute(Effect.flatMap(sources([directory], { tree: true }), (files) => publish(client, files, summary.name)))
  await NodeFSP.writeFile(NodePath.join(directory, entry.path), "old")
  expect((await site()).result).toMatchObject({ unchanged: true, revision: 3 })
  const shared = await run(server.url.origin, ["publish", directory, "--name=study/", "-cgroup"])
  expect(shared.toString()).toBe("https://study.sites.example.test/index.html\n")
  expect(writes).toEqual([])
  await NodeFSP.writeFile(NodePath.join(directory, "copy.html"), "new")
  await NodeFSP.writeFile(NodePath.join(directory, entry.path), "new")
  const { result } = await site()
  expect(result).toMatchObject({ unchanged: false, revision: 4, collection: "group" })
  expect(result.url).toBe("https://study.sites.example.test/index.html")
  expect(result.pinnedUrl).toBe("https://r4--study.sites.example.test/index.html")
  expect(writes).toEqual([
    { hashes: [hashOf("new")] },
    ["/api/blobs/" + hashOf("new"), "new"],
    expect.objectContaining({
      base: 3,
      collection: "group",
      entries: expect.arrayContaining([
        expect.objectContaining({ path: "index.html" }),
        expect.objectContaining({ path: "copy.html" })
      ])
    })
  ])
})

test("setup omits tracing headers when exchanging a pairing code", async () => {
  const calls: Headers[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls.push(request.headers)
      return new Response(null, { status: 401 })
    }
  })
  await NodeAssert.rejects(runCli(["setup", server.url.origin + "/setup#sample", "test"]), /Pairing failed/)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.has("traceparent")).toBe(false)
  expect(calls[0]?.has("b3")).toBe(false)
})

test("pull verifies pinned bytes before installing and never sends the token to the public site", async () => {
  const seen: [string, string | null, string | null][] = []
  let bytes = "bad"
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session")
        return Response.json({ origin: url.origin + "/p", username: "test", machineId: "cli" })
      seen.push([request.url, request.headers.get("authorization"), request.headers.get("traceparent")])
      return new Response(bytes)
    }
  })
  const client = createClient(server.url.origin, "test")
  const path = "nested/a b.html"
  const snapshot = { name: "study", revision: 3, entries: [{ ...entry, path }] }
  const dest = NodePath.join(directory, "download")
  await NodeAssert.rejects(execute(pull(client, snapshot, dest)), /Corrupt/)
  expect(await NodeFSP.readdir(directory)).toEqual([])
  bytes = "old"
  await execute(pull(client, snapshot, dest))
  expect(await Bun.file(NodePath.join(dest, path)).text()).toBe(bytes)
  expect(seen).toEqual(Array(2).fill([fileUrl(server.url.origin + "/p", "study", 3, path), null, null]))
  await NodeAssert.rejects(execute(pull(client, snapshot, dest)), /already exists/)
})

test("pull cancels an in-flight sibling before removing a corrupt snapshot", async () => {
  const started = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session")
        return Response.json({ origin: url.origin + "/p", username: "test", machineId: "cli" })
      if (url.pathname.endsWith("/manifest/3")) return Response.json([entry, { ...entry, path: "nested/slow" }])
      if (url.pathname.endsWith("/slow")) {
        request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
        started.resolve()
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([0]))
            }
          })
        )
      }
      await started.promise
      return new Response("bad")
    }
  })
  const dest = NodePath.join(directory, "download")
  const client = createClient(server.url.origin, "test")
  await NodeAssert.rejects(runCli(["pull", "study", dest, "--revision", "3"], client), /Corrupt/)
  expect(await NodeFSP.readdir(directory)).toEqual([])
  await aborted.promise
})

function launch(url: string, args: string[], input = "") {
  return Bun.spawn([process.execPath, "--no-env-file", "src/main.ts", ...args], {
    env: { ...process.env, SLOPPA_URL: url, SLOPPA_TOKEN: "test" },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe"
  })
}

test("the CLI includes the OS error code and file name on stderr", async () => {
  const proc = launch("http://127.0.0.1:0", ["publish", NodePath.join(directory, "absent.txt")])
  expect(await proc.exited).toBe(1)
  expect(await new Response(proc.stdout).text()).toBe("")
  const error = await new Response(proc.stderr).text()
  expect(error).toContain("ENOENT")
  expect(error).toContain("absent.txt")
})

for (const [signal, status] of [
  ["SIGINT", 130],
  ["SIGTERM", 143]
] as const) {
  test(`${signal} releases staged files before the CLI exits with ${status}`, async () => {
    const started = Promise.withResolvers<void>()
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/session")
          return Response.json({ origin: url.origin + "/p", username: "test", machineId: "cli" })
        if (url.pathname.endsWith("/manifest/3")) return Response.json([entry])
        started.resolve()
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([0]))
            }
          })
        )
      }
    })
    const { child: proc, interrupt } = interruptible(server.url.origin, [
      "pull",
      "study",
      NodePath.join(directory, "out"),
      "--revision",
      "3"
    ])
    try {
      await Promise.race([started.promise, proc.exited])
      expect(await NodeFSP.readdir(directory)).toHaveLength(1)
      interrupt(signal)
      expect(await proc.exited).toBe(status)
      expect(await NodeFSP.readdir(directory)).toEqual([])
    } finally {
      if (proc.exitCode === null) proc.kill()
    }
  })
}

async function run(url: string, args: string[], input = "") {
  const proc = launch(url, args, input)
  const [exit, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text()
  ])
  expect(err).toBe("")
  expect(exit).toBe(0)
  return Buffer.from(out)
}

test("PR upload combines stdin and files in input order and prints pinned Markdown", async () => {
  const name = "chart (1).png"
  const file = NodePath.join(directory, name)
  await NodeFSP.writeFile(file, "chart")
  const input = "hello".repeat(45_000)
  let publication = ""
  let commit: unknown
  const uploads = new Map<string, string>()
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/blobs/missing") {
        return Response.json({ missing: [hashOf("chart"), hashOf(input)] })
      }
      if (request.method === "PUT") {
        uploads.set(url.pathname, await request.text())
        return new Response(null, { status: 204 })
      }
      publication = url.pathname.slice("/api/publications/".length)
      commit = await request.json()
      return Response.json({ origin: url.origin + "/p", revision: 1 })
    }
  })
  const out = await run(
    server.url.origin,
    ["artifact", "upload", "-c", "repo #42", file, "--name", "log.txt", "-"],
    input
  )
  expect(commit).toMatchObject({
    base: null,
    collection: "repo #42",
    entries: [expect.objectContaining({ path: name }), expect.objectContaining({ path: "log.txt", size: input.length })]
  })
  expect(uploads.get("/api/blobs/" + hashOf(input))).toBe(input)
  expect(uploads.get("/api/blobs/" + hashOf("chart"))).toBe("chart")
  const base = `${server.url.origin}/p/${publication}/~1/`
  expect(out.toString()).toBe(`![${name}](${base}chart%20%281%29.png)\n[log.txt](${base}log.txt)\n`)
})

test("cat selects the requested revision and preserves binary bytes without extra output", async () => {
  const content = Buffer.from([255, 0, 0, 10, 0, 1])
  const binary = {
    ...entry,
    path: "data.bin",
    hash: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
    size: content.length
  }
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/session")
        return Response.json({ origin: url.origin + "/p", username: "test", machineId: "cli" })
      if (url.pathname === "/api/publications/study/manifest/2") return Response.json([binary])
      if (url.pathname === "/p/study/~2/data.bin") return new Response(content)
      return new Response(null, { status: 404 })
    }
  })
  const output = await run(server.url.origin, ["cat", "study/data.bin", "--revision", "2"])
  expect(output).toEqual(content)
})

test("list follows search pages and rollback submits the current base", async () => {
  const next = { ...summary, name: "another" }
  let payload: unknown
  const snapshots: (string | null)[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/publications" && url.searchParams.get("q") === "a b") {
        snapshots.push(url.searchParams.get("at"))
        return Response.json({ total: 2, at: 47, rows: [url.searchParams.get("cursor") === "0" ? summary : next] })
      }
      if (url.pathname === "/api/publications/study/history") return Response.json([summary])
      if (url.pathname === "/api/publications/study/rollback") {
        payload = await request.json()
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 404 })
    }
  })
  const rows = await run(server.url.origin, ["ls", "--search", "a b", "--json"])
  expect(JSON.parse(rows.toString())).toEqual([summary, next])
  expect(snapshots).toEqual([null, "47"])
  const result = await run(server.url.origin, ["rollback", "study/", "--json", "1"])
  expect(JSON.parse(result.toString())).toEqual({ name: "study", restored: 1 })
  expect(payload).toEqual({ base: 3, revision: 1 })
})

test("interrupting rollback aborts history and a late response cannot trigger the write", async () => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>()
  const response = Promise.withResolvers<Response>()
  const requests: string[] = []
  const client: Client = {
    url: "http://localhost",
    token: "test",
    request(path, init) {
      requests.push(path)
      started.resolve(init?.signal)
      return response.promise
    }
  }
  const controller = new AbortController()
  const pending = runCli(["rollback", "study", "1"], client, controller.signal)
  const signal = await started.promise
  controller.abort()
  await NodeAssert.rejects(pending)
  expect(signal?.aborted).toBe(true)
  response.resolve(Response.json([summary]))
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(requests).toEqual(["/api/publications/study/history"])
})

test("interrupting a response after headers aborts the unfinished management body", async () => {
  const reading = Promise.withResolvers<AbortSignal | null | undefined>()
  const body = Promise.withResolvers<ArrayBuffer>()
  const client: Client = {
    url: "http://localhost",
    token: "test",
    async request(_path, init) {
      const response = Response.json([])
      response.arrayBuffer = () => {
        reading.resolve(init?.signal)
        return body.promise
      }
      return response
    }
  }
  const controller = new AbortController()
  const pending = runCli(["rollback", "study", "1"], client, controller.signal)
  const signal = await reading.promise
  controller.abort()
  await NodeAssert.rejects(pending)
  body.resolve(new ArrayBuffer(0))
  expect(signal?.aborted).toBe(true)
})

test("preview MIME types preserve UTF-8 for text formats and keep binary types intact", async () => {
  const file = NodePath.join(directory, "fixture")
  await NodeFSP.writeFile(file, "sample")
  for (const [path, expected] of Object.entries({
    "test.DIFF": "text/x-diff; charset=utf-8",
    "test.patch": "text/x-diff; charset=utf-8",
    "test.har": "application/json; charset=utf-8",
    "test.ndjson": "application/x-ndjson; charset=utf-8",
    "test.md": "text/markdown; charset=utf-8",
    "test.csv": "text/csv; charset=utf-8",
    "test.xml": "application/xml; charset=utf-8",
    "test.png": "image/png"
  })) {
    expect((await execute(inspect({ file, path }))).type).toBe(expected)
  }
})

test("artifact PR links preserve duplicate basenames without disclosing local folders", async () => {
  const paths = []
  for (const name of ["before", "after"]) {
    await NodeFSP.mkdir(NodePath.join(directory, name))
    const path = NodePath.join(directory, name, "shot.png")
    await NodeFSP.writeFile(path, name)
    paths.push(path)
  }
  let publication = ""
  let commit: unknown
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/blobs/missing") return Response.json({ missing: [] })
      publication = url.pathname.slice("/api/publications/".length)
      commit = await request.json()
      return Response.json({ origin: url.origin + "/p", revision: 1 })
    }
  })
  const out = await run(server.url.origin, ["artifact", "upload", "-c", "group", ...paths])
  expect(commit).toMatchObject({
    entries: [
      expect.objectContaining({ path: "1/shot.png", hash: hashOf("before") }),
      expect.objectContaining({ path: "2/shot.png", hash: hashOf("after") })
    ]
  })
  const base = `${server.url.origin}/p/${publication}/~1/`
  expect(out.toString()).toBe(`![shot.png](${base}1/shot.png)\n![shot.png](${base}2/shot.png)\n`)
})

test("an early upload refusal joins an outstanding file read before closing the handle", async () => {
  const file = NodePath.join(directory, "data.bin")
  const data = new Uint8Array(2 * 1024 * 1024)
  await NodeFSP.writeFile(file, data)
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const events: string[] = []
  let uploading = false
  const client: Client = {
    url: "http://localhost",
    token: "test",
    async request(path, init) {
      if (path === "/api/blobs/missing") {
        uploading = true
        return Response.json({ missing: [new Bun.CryptoHasher("sha256").update(data).digest("hex")] })
      }
      const reader = new Response(init?.body).body?.getReader()
      await reader?.read()
      await started.promise
      init?.signal?.addEventListener("abort", () => setImmediate(finish.resolve), { once: true })
      throw new ApiError(413, "refused")
    }
  }
  const operation = publish(client, [{ path: "data.bin", file }]).pipe(
    Effect.updateService(FileSystem.FileSystem, (fs) => ({
      ...fs,
      open: Effect.fn("Test.open")(function* (path, options) {
        const handle = yield* fs.open(path, options)
        if (!uploading) return handle
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            events.push("close")
          })
        )
        const read = handle.readAlloc.bind(handle)
        let reads = 0
        return Object.assign(handle, {
          readAlloc(size: number) {
            if (++reads !== 2) return read(size)
            return Effect.promise(async () => {
              started.resolve()
              await finish.promise
              events.push("read")
            }).pipe(Effect.andThen(read(size)))
          }
        })
      })
    }))
  )
  await NodeAssert.rejects(execute(operation), /refused/)
  expect(events).toEqual(["read", "close"])
})

test("busy uploads and commits retry with fresh bytes and the same publication identity", async () => {
  const file = NodePath.join(directory, "index.html")
  await NodeFSP.writeFile(file, "old")
  const bytes: string[] = []
  const lengths: (string | null)[] = []
  const commits: [string, string][] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, origin } = new URL(request.url)
      if (pathname === "/api/blobs/missing") return Response.json({ missing: [entry.hash] })
      if (request.method === "PUT") {
        lengths.push(request.headers.get("content-length"))
        bytes.push(await request.text())
        return new Response(null, { status: bytes.length === 1 ? 429 : 204 })
      }
      commits.push([pathname, await request.text()])
      if (commits.length === 1) return Response.json({ error: PublicationBusy }, { status: 503 })
      return Response.json({ origin: origin + "/p", revision: 1 })
    }
  })
  const files = await execute(sources([file]))
  const { result } = await execute(publish(createClient(server.url.origin, "test"), files))
  expect(bytes).toEqual(["old", "old"])
  expect(lengths).toEqual(["3", "3"])
  expect(commits).toHaveLength(2)
  expect(commits[0]).toEqual(commits[1])
  expect(commits[0]?.[0]).toBe("/api/publications/" + result.name)
})

test("persistent throttling stops after four retries and conflicts fail immediately", async () => {
  const file = NodePath.join(directory, "index.html")
  await NodeFSP.writeFile(file, "old")
  const files = await execute(sources([file]))
  for (const status of [429, 409, 503]) {
    let count = 0
    const client = {
      url: "http://localhost",
      token: "test",
      async request(path: string) {
        if (path === "/api/blobs/missing") return Response.json({ missing: [] })
        count++
        throw new ApiError(status, "failure")
      }
    }
    await NodeAssert.rejects(execute(publish(client, files)), /failure/)
    expect(count).toBe(status === 429 ? 5 : 1)
  }
})

test("queued revision commands retry only a refusal, with the original checked base", async () => {
  let reads = 0
  const attempts: [string, unknown][] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "GET") return Response.json([{ ...summary, revision: ++reads }])
      attempts.push([request.method, await request.json()])
      if (attempts.length % 2 === 1) return new Response(null, { status: 429 })
      if (request.method === "DELETE") return Response.json({ error: "Newer revision" }, { status: 409 })
      return new Response(null, { status: 204 })
    }
  })
  const client = createClient(server.url.origin, "test")
  await execute(rollback(client, "study", 1))
  await NodeAssert.rejects(execute(unpublish(client, "study")), /Newer revision/)
  expect(reads).toBe(2)
  expect(attempts).toEqual([
    ["POST", { base: 1, revision: 1 }],
    ["POST", { base: 1, revision: 1 }],
    ["DELETE", { base: 2 }],
    ["DELETE", { base: 2 }]
  ])
})

test("move reuses files and preserves the entrypoint, unpublish requires confirmation and checks the base", async () => {
  const first = { ...entry, path: "z.txt" }
  const second = { ...entry, path: "a.txt" }
  const head = { ...summary, entrypoint: first.path, count: 2 }
  const writes: unknown[] = []
  let reads = 0
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, origin } = new URL(request.url)
      if (pathname === "/api/publications/study/history") {
        reads++
        return Response.json([head])
      }
      if (pathname === "/api/publications/study/manifest/3") return Response.json([second, first])
      if (pathname !== "/api/publications/study") return new Response(null, { status: 404 })
      writes.push([request.method, await request.json()])
      if (request.method === "DELETE") return new Response(null, { status: 204 })
      return Response.json({ origin: origin + "/p", revision: 4 })
    }
  })
  const client = createClient(server.url.origin, "test")
  await NodeAssert.rejects(runCli(["unpublish", "study"], client), /--yes/)
  expect(reads).toBe(0)
  expect(await execute(move(client, "study", "group"))).toMatchObject({ unchanged: true, revision: 3 })
  expect(writes).toEqual([])
  const moved = await run(server.url.origin, ["move", "study", "-c", "new", "--json"])
  expect(JSON.parse(moved.toString())).toEqual({ name: "study", revision: 4, collection: "new", unchanged: false })
  const cleared = await run(server.url.origin, ["move", "study", "--collection", ""])
  expect(cleared.toString()).toBe("study\t\n")
  const unpublished = await run(server.url.origin, ["unpublish", "study", "--yes", "--json"])
  expect(JSON.parse(unpublished.toString())).toEqual({ name: "study", unpublished: true })
  expect(writes).toEqual([
    ["POST", { base: 3, collection: "new", entries: [first, second] }],
    ["POST", { base: 3, collection: "", entries: [first, second] }],
    ["DELETE", { base: 3 }]
  ])
})
