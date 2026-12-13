import { afterAll, beforeAll, expect, test } from "bun:test"
import * as NodeFSP from "node:fs/promises"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"

import { BunFileSystem } from "@effect/platform-bun"
import * as Effect from "effect/Effect"

import { legacy } from "./index.ts"

// The v1 raw and metadata fixtures used these bytes and timestamps.
const id = "f1f8369a-8ed1-466c-afbd-39d7e7cc7c67"
const other = "00000000-0000-4000-8000-000000000000"
const publicUrl = "https://sloppa.example"
const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sloppa-legacy-"))
const files = NodePath.join(dataDir, "files")
const hello = "hello world\n"
const file = {
  name: "hello.txt",
  contentType: "text/plain",
  size: 12,
  createdMs: Date.parse("2026-10-18T22:38:28.495Z"),
  collection: "owner/repo #43"
}
const raw = "/f/" + id
const serve = legacy({ dataDir, publicUrl })
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => Effect.runPromise(serve(request).pipe(Effect.provide(BunFileSystem.layer)))
})
const get = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), init)

beforeAll(async () => {
  await NodeFSP.mkdir(files)
  await NodeFSP.writeFile(NodePath.join(files, id), hello)
  await NodeFSP.writeFile(NodePath.join(files, id + ".json"), JSON.stringify(file))
})

afterAll(async () => {
  await server.stop(true)
  await NodeFSP.rm(dataDir, { recursive: true, force: true })
})

test("v1 raw bytes, immutable headers and sandbox survive both old URL shapes", async () => {
  for (const path of [raw, raw + "/hello.txt", raw + "/different%2Fname"]) {
    const response = await get(path)
    expect(response.status).toBe(200)
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "accept-ranges": "bytes",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=31536000, immutable",
      "content-disposition": "inline; filename=\"hello.txt\"; filename*=UTF-8''hello.txt",
      "content-length": "12",
      "content-security-policy":
        "sandbox allow-scripts allow-popups allow-forms allow-downloads; frame-ancestors 'self'",
      "content-type": "text/plain",
      "x-content-type-options": "nosniff"
    })
    expect(await response.text()).toBe(hello)
  }
})

test("v1 ranges include suffixes, open ends, clamped ends and full-file fallback", async () => {
  const cases: ReadonlyArray<[string, number, number]> = [
    ["bytes=0-4", 0, 4],
    ["bytes=6-", 6, 11],
    ["bytes=-2", 10, 11],
    ["bytes=6-1000", 6, 11],
    ["bytes=-999", 0, 11],
    ["bytes=11-11", 11, 11]
  ]
  for (const [range, start, end] of cases) {
    for (const method of ["GET", "HEAD"]) {
      const response = await get(raw, { method, headers: { range } })
      expect(response.status).toBe(206)
      expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/12`)
      expect(response.headers.get("content-length")).toBe(String(end - start + 1))
      expect(await response.text()).toBe(method === "HEAD" ? "" : hello.slice(start, end + 1))
    }
  }

  for (const range of ["bytes=-", "bytes=-0", "bytes=12-", "bytes=6-5", "bytes=0-1,4-5", "invalid"]) {
    const response = await get(raw, { headers: { range } })
    expect(response.status).toBe(200)
    expect(response.headers.has("content-range")).toBe(false)
    expect(await response.text()).toBe(hello)
  }
})

test("the public metadata endpoint uses canonical URLs, preserving v1 creation times and collection", async () => {
  const response = await get("/api/artifacts/" + id)
  expect(await response.json()).toEqual({
    id,
    name: "hello.txt",
    contentType: "text/plain",
    size: 12,
    createdAt: "2026-10-18T22:38:28.495Z",
    collection: "owner/repo #43",
    url: publicUrl + "/a/" + id,
    rawUrl: publicUrl + raw + "/hello.txt"
  })
})

test("no mutation routes, missing files or unrelated paths", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    expect((await get(raw, { method })).status).toBe(405)
  }
  for (const path of ["/a/nope", "/t/" + other, "/f/" + other, "/f/" + id + "/x/y", "/f/..%2F" + id]) {
    expect((await get(path)).status).toBe(404)
  }
  const response = await get("/api/artifacts/" + other)
  expect(response.status).toBe(404)
  expect(await response.json()).toEqual({ code: "artifact_not_found", id: other, message: "No artifact " + other })
})

test("old collections, empty files, Unicode names and an isolated HTML viewer", async () => {
  const name = 'Résumé "📌" <img>.html'
  const html = "text/html; charset=utf-8"
  await NodeFSP.writeFile(NodePath.join(files, other), "")
  await NodeFSP.writeFile(
    NodePath.join(files, other + ".json"),
    JSON.stringify({ name, contentType: html, size: 0, createdMs: 42 })
  )
  expect(await (await get("/api/artifacts/" + other)).json()).toMatchObject({ collection: "unknown", name })
  const rawPath = "/f/" + other + "/" + encodeURIComponent(name)
  const response = await get(rawPath + "?download", { headers: { range: "bytes=0-4" } })
  expect(response.status).toBe(200)
  expect(response.headers.get("content-disposition")).toBe(
    `attachment; filename="R_sum_ ____ <img>.html"; filename*=UTF-8''${encodeURIComponent(name)}`
  )
  expect(await response.text()).toBe("")
  const viewer = await get("/a/" + other)
  const body = await viewer.text()
  expect(body).toContain('sandbox="allow-scripts allow-popups allow-forms allow-downloads"')
  expect(body).toContain(`href="${rawPath}?download"`)
  expect(body).toContain("&lt;img&gt;")
  expect(body).not.toContain("<img>")
  expect(viewer.headers.get("content-security-policy")).toContain("default-src 'none'")
})

test("cached WebP bytes are served directly and cache misses redirect to the original", async () => {
  const path = "/t/" + id
  const redirect = await get(path, { redirect: "manual" })
  expect(redirect.status).toBe(302)
  expect(redirect.headers.get("location")).toBe(raw)
  await NodeFSP.mkdir(NodePath.join(dataDir, "thumbs"))
  await NodeFSP.writeFile(NodePath.join(dataDir, "thumbs", id + ".webp"), "webp-bytes")
  const response = await get(path)
  expect(response.headers.get("content-type")).toBe("image/webp")
  expect(await response.text()).toBe("webp-bytes")
})

test("damaged legacy files fail without exposing local paths or stale content", async () => {
  const uuid = crypto.randomUUID()
  const path = NodePath.join(files, uuid)
  const error = async () => {
    const response = await get("/f/" + uuid)
    expect(response.status).toBe(502)
    expect(await response.text()).toBe("Couldn't read the file from storage")
  }
  await NodeFSP.writeFile(path + ".json", "{}")
  await error()
  await NodeFSP.writeFile(path + ".json", JSON.stringify(file))
  await error()
  await NodeFSP.symlink(NodePath.join(files, id), path)
  await error()
})

test("v1 metadata rejects broken JSON and symlinks with the same public error", async () => {
  const uuid = crypto.randomUUID()
  const path = NodePath.join(files, uuid + ".json")
  const error = async () => {
    const response = await get("/api/artifacts/" + uuid)
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ code: "storage_error", message: "Couldn't read the file from storage" })
  }
  await NodeFSP.writeFile(path, "{")
  await error()
  await NodeFSP.unlink(path)
  await NodeFSP.symlink(NodePath.join(files, id + ".json"), path)
  await error()
})

test("S3 objects retain v1 names, collections, timestamps and byte ranges without a local index", async () => {
  const name = "Démo / 100%.png"
  const calls: string[] = []
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (!url.searchParams.has("X-Amz-Signature")) return new Response(null, { status: 403 })
      calls.push(request.method + " " + url.pathname + " " + (request.headers.get("range") ?? ""))
      if (url.pathname === "/archive/artifacts/" + other) {
        return new Response(null, {
          headers: {
            "Content-Length": "12",
            "X-Amz-Meta-Name": "%invalid",
            "Last-Modified": "Mon, 14 Aug 2023 08:10:20 GMT"
          }
        })
      }
      if (url.pathname !== "/archive/artifacts/" + id) return new Response(null, { status: 404 })
      if (request.method === "HEAD") {
        return new Response(null, {
          headers: {
            "Content-Length": "12",
            "Content-Type": "image/png",
            "X-Amz-Meta-Name": encodeURIComponent(name),
            "X-Amz-Meta-Collection": encodeURIComponent(file.collection),
            "X-Amz-Meta-Uploaded-At": String(file.createdMs)
          }
        })
      }
      if (request.headers.get("range") === "bytes=6-11") {
        return new Response(hello.slice(6), { status: 206, headers: { "Content-Range": "bytes 6-11/12" } })
      }
      return new Response(hello)
    }
  })
  const s3 = new Bun.S3Client({
    bucket: "archive",
    endpoint: upstream.url.origin,
    accessKeyId: "fixture",
    secretAccessKey: "fixture",
    region: "auto"
  })
  const handler = legacy({ dataDir, publicUrl, s3 })
  const read = (path: string, init?: RequestInit) =>
    Effect.runPromise(handler(new Request(publicUrl + path, init)).pipe(Effect.provide(BunFileSystem.layer)))
  try {
    expect(await (await read("/api/artifacts/" + id)).json()).toMatchObject({
      name,
      collection: file.collection,
      createdAt: "2026-10-18T22:38:28.495Z",
      rawUrl: publicUrl + raw + "/" + encodeURIComponent(name),
      thumbUrl: publicUrl + "/t/" + id
    })
    const response = await read(raw, { headers: { range: "bytes=-6" } })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe(hello.slice(6))
    expect(await (await read(raw, { method: "HEAD" })).text()).toBe("")
    expect(calls).toEqual([
      "HEAD /archive/artifacts/" + id + " ",
      "HEAD /archive/artifacts/" + id + " ",
      "GET /archive/artifacts/" + id + " bytes=6-11",
      "HEAD /archive/artifacts/" + id + " "
    ])
    expect(await (await read(raw)).text()).toBe(hello)
    expect(await (await read("/api/artifacts/" + other)).json()).toMatchObject({
      name: "%invalid",
      collection: "unknown",
      createdAt: "2023-08-14T08:10:20.000Z"
    })
    expect((await read("/f/" + crypto.randomUUID())).status).toBe(404)
    expect((await read(raw, { headers: { range: "bytes=0-4" } })).status).toBe(502)
  } finally {
    await upstream.stop(true)
  }
})
