import { expect, test } from "bun:test"
import * as NodeEvents from "node:events"
import * as NodeHttp from "node:http"

import { BunCrypto, BunHttpServer } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import * as Context from "effect/Context"
import { Digest } from "effect/crypto"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import * as Layer from "effect/Layer"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import { WebSocket } from "ws"

import { PreviewsApi } from "../contract/previews.ts"
import { Actor, apiRequests } from "../server/http.ts"
import { PreviewList, StartedPreview, type StartPreview } from "./api.ts"
import { tunnel } from "./cli/relay.ts"
import { previewHandlers } from "./handlers.ts"
import { createPreviews, type Gateway } from "./index.ts"
import { Close } from "./protocol.ts"

const host = "127.0.0.1"
const publicUrl = "http://dashboard.localhost"
const path = publicUrl + "/api/previews"
const decodeList = Schema.decodeUnknownSync(PreviewList)
const decodeStarted = Schema.decodeUnknownSync(StartedPreview)

function management(gateway: Gateway | null) {
  return HttpRouter.toWebHandler(
    HttpApiBuilder.layer(PreviewsApi).pipe(
      Layer.provide(previewHandlers(gateway)),
      Layer.provide(apiRequests),
      Layer.provide(BunHttpServer.layerHttpServices)
    ),
    { disableLogger: true }
  )
}

async function fixture(beforeDigest = Effect.void) {
  const scope = Scope.makeUnsafe()
  const db = await Effect.runPromise(
    SqliteClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer), Scope.provide(scope))
  )
  await Effect.runPromise(
    db.batch([
      db`PRAGMA foreign_keys=ON`,
      db`CREATE TABLE machines(id TEXT PRIMARY KEY)`,
      db`INSERT INTO machines VALUES ('laptop')`
    ])
  )
  const controller = new AbortController()
  let connected = Promise.withResolvers<string>()
  let listener = Scope.forkUnsafe(scope, "sequential")
  const run = (port = 0) =>
    Effect.runPromise(
      createPreviews({ db, host, port, origin: `http://preview.localhost:${port}` }).pipe(
        Effect.updateService(Digest.Digest, (digest) => ({
          ...digest,
          digestHex: (algorithm, bytes) => Effect.andThen(beforeDigest, digest.digestHex(algorithm, bytes))
        })),
        Scope.provide(listener),
        Effect.provide(BunCrypto.layer)
      )
    )
  let gateway = await run()
  let api = management(gateway)
  const startRequest = (body: BodyInit, machine: string | null = null) =>
    api.handler(new Request(path, { method: "POST", body }), Context.make(Actor, { id: machine, session: null }))
  const post = (body: unknown, machine?: string) => startRequest(JSON.stringify(body), machine)
  async function list() {
    return decodeList(await (await api.handler(new Request(path))).json()).previews
  }
  return {
    list,
    post,
    startRequest,
    async start(input: StartPreview = {}, machine?: string) {
      const response = await post(input, machine)
      expect(response.status).toBe(201)
      return decodeStarted(await response.json())
    },
    async wait(id: string) {
      expect(await connected.promise).toBe(id)
      connected = Promise.withResolvers<string>()
    },
    async restart() {
      await api.dispose()
      await Effect.runPromise(Scope.close(listener, Exit.void))
      listener = Scope.forkUnsafe(scope, "sequential")
      gateway = await run(gateway.port)
      api = management(gateway)
    },
    connect: (ticket: StartedPreview, port: number) =>
      Effect.runPromise(
        tunnel(ticket, port, () => Effect.sync(() => connected.resolve(ticket.id))),
        { signal: controller.signal }
      ),
    stop: (key: string) => api.handler(new Request(`${path}/${key}`, { method: "DELETE" })),
    async revoke(machine: string) {
      await Effect.runPromise(db`DELETE FROM machines WHERE id=${machine}`)
      gateway.revoke(machine)
    },
    async expireSoon(id: string) {
      await Effect.runPromise(db`UPDATE preview_tickets SET expires=${Date.now() + 400} WHERE id=${id}`)
    },
    fetch: (ticket: StartedPreview, pathname = "/", init?: RequestInit) =>
      fetch(`http://${host}:${gateway.port}${pathname}`, {
        ...init,
        redirect: "manual",
        headers: { host: new URL(ticket.url).host, ...Object.fromEntries(new Headers(init?.headers)) },
        signal: AbortSignal.timeout(6000)
      }),
    async [Symbol.asyncDispose]() {
      controller.abort()
      await api.dispose()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }
}

test("disabled previews have an empty inventory and reject mutations", async () => {
  const api = management(null)
  try {
    expect(await (await api.handler(new Request(path))).json()).toEqual({ previews: [] })
    for (const request of [
      new Request(path, { method: "POST", body: "{}" }),
      new Request(path + "/example", { method: "DELETE" })
    ]) {
      const response = await api.handler(request)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: "Previews are disabled" })
    }
  } finally {
    await api.dispose()
  }
})

test("creation enforces the request limit and rejects unknown fields", async () => {
  await using f = await fixture()
  expect((await f.post({ unknown: true })).status).toBe(400)
  expect((await f.startRequest("{")).status).toBe(400)
  expect((await f.startRequest(" ".repeat(8190) + "{}")).status).toBe(201)
  const oversized = await f.startRequest(" ".repeat(8191) + "{}")
  expect(oversized.status).toBe(413)
  expect(await oversized.json()).toEqual({ error: "Request too large" })
})

test("forwards a real CLI relay, rewrites redirects and scopes response cookies", async () => {
  await using f = await fixture()
  using dev = Bun.serve({
    hostname: host,
    port: 0,
    fetch(req) {
      const headers = new Headers({ location: `http://localhost:${dev.port}/app?x=5#home` })
      headers.append("set-cookie", "a=1; Domain=.preview.localhost; Path=/")
      headers.append("set-cookie", "b=2; HttpOnly")
      return new Response(req.headers.get("x-forwarded-host"), { status: 302, headers })
    }
  })
  const ticket = await f.start({ name: "demo" })
  expect((await f.fetch(ticket, "/", { headers: { host: "dashboard.localhost" } })).status).toBe(404)
  const session = f.connect(ticket, Number(dev.port))
  await f.wait(ticket.id)
  const response = await f.fetch(ticket)
  expect(response.status).toBe(302)
  expect(await response.text()).toBe(new URL(ticket.url).host)
  expect(response.headers.get("location")).toBe(ticket.url + "app?x=5#home")
  expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; HttpOnly"])
  expect((await f.list())[0]?.requests).toBe(1)
  expect((await f.stop(ticket.label)).status).toBe(204)
  expect(await session).toBe(Close.Stopped)
  expect((await f.fetch(ticket)).status).toBe(404)
})

test("the default stays 8h and a year-long lease stays live beyond the native timer range", async () => {
  await using f = await fixture()
  using dev = Bun.serve({ hostname: host, port: 0, fetch: () => new Response("live") })
  for (const input of [{}, { ttlSeconds: 365 * 86400 }]) {
    const before = Date.now()
    const ticket = await f.start(input)
    const duration = (input.ttlSeconds ?? 8 * 3600) * 1000
    const end = Date.parse(ticket.expiresAt ?? "")
    expect(end).toBeGreaterThanOrEqual(before + duration)
    expect(end).toBeLessThanOrEqual(Date.now() + duration)
    const session = f.connect(ticket, Number(dev.port))
    await f.wait(ticket.id)
    expect(await (await f.fetch(ticket)).text()).toBe("live")
    expect((await f.list())[0]?.expiresAt).toBe(ticket.expiresAt)
    await f.stop(ticket.id)
    expect(await session).toBe(Close.Stopped)
  }
})

test("lease survives listener restart, stopping a machine invalidates its tickets including pending starts", async () => {
  await using f = await fixture()
  using dev = Bun.serve({ hostname: host, port: 0, fetch: () => new Response("ok") })
  const ticket = await f.start({ name: "reconnect", ttlSeconds: null }, "laptop")
  expect(ticket.expiresAt).toBeNull()
  const session = f.connect(ticket, Number(dev.port))
  await f.wait(ticket.id)
  await f.restart()
  await f.wait(ticket.id)
  expect((await f.list())[0]?.expiresAt).toBeNull()
  expect(await (await f.fetch(ticket)).text()).toBe("ok")
  const body = new TransformStream<Uint8Array, Uint8Array>()
  const writer = body.writable.getWriter()
  const pending = f.startRequest(body.readable, "laptop")
  await writer.write(new TextEncoder().encode("{"))
  await f.revoke("laptop")
  await writer.write(new TextEncoder().encode("}"))
  await writer.close()
  const denied = await pending
  expect(denied.status).toBe(403)
  expect(await denied.json()).toEqual({ error: "Machine revoked" })
  expect(await session).toBe(Close.Stopped)
  expect(await f.connect(ticket, Number(dev.port))).toBe(Close.Ticket)
  expect(await f.list()).toEqual([])
})

test("revoking a machine during a control handshake prevents the pending lease", async () => {
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let pause = false
  await using f = await fixture(
    Effect.promise(async () => {
      if (!pause) return
      started.resolve()
      await resume.promise
    })
  )
  const ticket = await f.start({ name: "pending" }, "laptop")
  pause = true
  const session = f.connect(ticket, 3000)
  await started.promise
  await f.revoke("laptop")
  resume.resolve()
  expect(await session).toBe(Close.Ticket)
  expect(await f.list()).toEqual([])
})

test("validates names and lifetimes, gates requests and strips Basic before proxying", async () => {
  await using f = await fixture()
  for (const body of [
    { name: "-no" },
    { name: "UPPER" },
    { name: "xn--no" },
    { ttlSeconds: 59 },
    { ttlSeconds: 60.5 },
    { ttlSeconds: 9000000000000 },
    { password: "" }
  ]) {
    expect((await f.post(body)).status).toBe(400)
  }
  using dev = Bun.serve({
    hostname: host,
    port: 0,
    fetch: (req) => new Response(req.headers.has("authorization") ? "leaked" : "hello")
  })
  const ticket = await f.start({ name: "protected", password: "pass:word", ttlSeconds: 60 })
  const session = f.connect(ticket, Number(dev.port))
  await f.wait(ticket.id)
  const get = (password: string) =>
    f.fetch(ticket, "/", { headers: { authorization: "Basic " + btoa("dev:" + password) } })
  const challenge = await f.fetch(ticket)
  expect(challenge.status).toBe(401)
  expect(challenge.headers.get("www-authenticate")).toContain("Basic")
  expect((await get("bad")).status).toBe(401)
  const accepted = await get("pass:word")
  expect(await accepted.text()).toBe("hello")
  expect(accepted.headers.get("cache-control")).toBe("no-store")
  expect((await f.list())[0]?.protected).toBe(true)
  expect((await f.stop(ticket.id)).status).toBe(204)
  expect(await session).toBe(Close.Stopped)
})

test("pools across requests and streams a slow multi-frame upload while serving concurrent requests", async () => {
  await using f = await fixture()
  const uploading = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  using dev = Bun.serve({
    hostname: host,
    port: 0,
    async fetch(req) {
      if (!req.body) return new Response("ok")
      let bytes = 0
      for await (const chunk of req.body) {
        uploading.resolve()
        await resume.promise
        bytes += chunk.byteLength
      }
      return new Response(String(bytes))
    }
  })
  const ticket = await f.start()
  const session = f.connect(ticket, Number(dev.port))
  await f.wait(ticket.id)
  const data = Buffer.alloc(4 * 1024 * 1024, 65)
  const send = f.fetch(ticket, "/slow", { method: "POST", body: data })
  try {
    await uploading.promise
    const reads = await Promise.all(Array.from({ length: 12 }, async () => (await f.fetch(ticket)).text()))
    expect(reads.every((r) => r === "ok")).toBe(true)
  } finally {
    resume.resolve()
  }
  expect(await (await send).text()).toBe(String(data.byteLength))
  const warnings: string[] = []
  const warn = (error: Error) => {
    if (error.name === "MaxListenersExceededWarning") warnings.push(error.message)
  }
  process.on("warning", warn)
  try {
    for (let i = 0; i < 32; i++) expect(await (await f.fetch(ticket)).text()).toBe("ok")
    expect(warnings).toEqual([])
  } finally {
    process.off("warning", warn)
  }
  expect((await f.list())[0]?.requests).toBe(45)
  await f.stop(ticket.id)
  expect(await session).toBe(Close.Stopped)
})

test("HMR WebSockets flow in both directions and close when a name is replaced", async () => {
  await using f = await fixture()
  using dev = Bun.serve({
    hostname: host,
    port: 0,
    fetch(req, server) {
      return server.upgrade(req) ? undefined : new Response("ok")
    },
    websocket: {
      message(socket, data) {
        socket.send(data)
      }
    }
  })
  const ticket = await f.start({ name: "hmr", ttlSeconds: null })
  const session = f.connect(ticket, Number(dev.port))
  await f.wait(ticket.id)
  const url = new URL(ticket.url)
  const socket = new WebSocket(`ws://${host}:${url.port}/hmr`, { headers: { host: url.host } })
  await NodeEvents.once(socket, "open")
  const answer = NodeEvents.once(socket, "message")
  socket.send("ping")
  const [message] = await answer
  expect(Buffer.isBuffer(message) ? message.toString() : message).toBe("ping")
  const closed = NodeEvents.once(socket, "close")
  const replacement = await f.start({ name: ticket.label })
  expect(replacement.url).toBe(ticket.url)
  expect(await session).toBe(Close.Replaced)
  await closed
  expect(await f.connect(ticket, Number(dev.port))).toBe(Close.Ticket)
  expect((await f.stop(ticket.id)).status).toBe(404)
  const current = f.connect(replacement, Number(dev.port))
  await f.wait(replacement.id)
  expect(await (await f.fetch(replacement)).text()).toBe("ok")
  await f.stop(replacement.id)
  expect(await current).toBe(Close.Stopped)
})

test("SSE reaches the browser before completion and cancellation closes the upstream", async () => {
  await using f = await fixture()
  const closed = Promise.withResolvers<void>()
  await using dev = NodeHttp.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write("data: live\n\n")
    res.once("close", closed.resolve)
  })
  dev.listen(0, host)
  await NodeEvents.once(dev, "listening")
  const address = dev.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const ticket = await f.start()
  const session = f.connect(ticket, address.port)
  await f.wait(ticket.id)
  const response = await f.fetch(ticket)
  const reader = response.body?.getReader()
  const first = await reader?.read()
  expect(new TextDecoder().decode(first?.value)).toBe("data: live\n\n")
  await reader?.cancel()
  await closed.promise
  await f.stop(ticket.id)
  expect(await session).toBe(Close.Stopped)
})

test("a stopped dev server returns 502, then recovers on the same URL without a new lease", async () => {
  await using f = await fixture()
  using dev = Bun.serve({ hostname: host, port: 0, fetch: () => new Response("first") })
  const port = Number(dev.port)
  const ticket = await f.start()
  const session = f.connect(ticket, port)
  await f.wait(ticket.id)
  expect(await (await f.fetch(ticket)).text()).toBe("first")
  await dev.stop(true)
  for (let i = 0; i < 100 && (await f.list())[0]?.connections; i++) await Bun.sleep(10)
  expect((await f.list())[0]?.connections).toBe(0)
  expect((await f.fetch(ticket)).status).toBe(502)
  using _next = Bun.serve({ hostname: host, port, fetch: () => new Response("second") })
  expect(await (await f.fetch(ticket)).text()).toBe("second")
  await f.stop(ticket.id)
  expect(await session).toBe(Close.Stopped)
})

test("the gateway ends an expired lease even when the CLI still expects time remaining", async () => {
  await using f = await fixture()
  using dev = Bun.serve({ hostname: host, port: 0, fetch: () => new Response("ok") })
  const ticket = await f.start()
  await f.expireSoon(ticket.id)
  const session = f.connect(ticket, Number(dev.port))
  await f.wait(ticket.id)
  expect(await session).toBe(Close.Expired)
  expect(await f.list()).toEqual([])
  expect(await f.connect(ticket, Number(dev.port))).toBe(Close.Ticket)
})
