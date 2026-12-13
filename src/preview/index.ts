import * as NodeEvents from "node:events"
import * as NodeHttp from "node:http"
import type * as NodeStream from "node:stream"

import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as Schema from "effect/Schema"
import type { SqlClient } from "effect/sql"
import { WebSocketServer, type WebSocket } from "ws"

import { guard, hostOf } from "./guard.ts"
import { Lease } from "./lease.ts"
import { Close, Hello, SUBPROTOCOL } from "./protocol.ts"
import { forward, forwardUpgrade, refuse } from "./proxy.ts"
import { tickets, type Ticket } from "./tickets.ts"
import { MAX_FRAME } from "./tunnel.ts"

interface Options {
  db: SqlClient.SqlClient
  host?: string
  port: number
  origin: string
  trustProxy?: boolean
}

const readHello = Schema.decodeUnknownOption(Schema.fromJsonString(Hello))

/** The dashboard authenticates management calls. Only wildcard previews and CLI tunnels use this listener. */
export const createPreviews = Effect.fn("Previews.create")(function* (options: Options) {
  const origin = new URL(options.origin)
  const live = new Map<string, Lease>()
  const pending = new Map<string, Lease>()
  const registry = yield* tickets(options.db, origin, live)
  const run = yield* FiberSet.makeRuntime<never, void, never>()
  const admit = guard(options.trustProxy ?? false, live)
  const ws = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME })
  let closed = false

  function register(socket: WebSocket, port: number, ticket: Ticket | undefined) {
    if (closed || socket.readyState !== socket.OPEN) return
    if (!ticket) return socket.close(Close.Ticket, "ticket expired or revoked")
    const { id, label, password, expires } = ticket
    live.get(label)?.end(Close.Replaced, "reconnected")
    let expiry: Fiber.Fiber<void> | undefined
    const lease = new Lease({
      control: socket,
      pending,
      passwordHash: password,
      machine: ticket.machine,
      info: {
        id,
        label,
        url: registry.url(label),
        expiresAt: expires === null ? null : new Date(expires).toISOString(),
        protected: password !== null,
        connectedAt: new Date().toISOString(),
        port
      },
      release: () => {
        expiry?.interruptUnsafe()
        live.delete(label)
      }
    })
    live.set(label, lease)
    // Effect splits sleeps longer than the platform's 32-bit timer limit.
    if (expires !== null)
      expiry = run(
        Effect.delay(
          Effect.sync(() => lease.end(Close.Expired, "expired")),
          Math.max(0, expires - Date.now())
        )
      )
  }

  function control(socket: WebSocket, token: string) {
    const timer = setTimeout(() => socket.close(Close.Protocol, "expected hello"), 10_000)
    socket.once("close", () => clearTimeout(timer))
    socket.once("message", (raw, binary) => {
      clearTimeout(timer)
      const hello = readHello(Buffer.isBuffer(raw) ? raw.toString() : raw)
      if (binary || hello._tag === "None") return socket.close(Close.Protocol, "expected hello")
      if (closed) return socket.close(1001, "restarting")
      run(
        registry
          .verify(token, (ticket) => register(socket, hello.value.port, ticket))
          .pipe(Effect.onError(() => Effect.sync(() => socket.terminate())))
      )
    })
  }

  function connect(request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex, early: Buffer) {
    const path = request.url
    const conn = /^\/_data\/([a-zA-Z0-9_-]{22})$/.exec(path ?? "")?.[1]
    const lease = conn && pending.get(conn)
    if (path !== "/_connect" && !lease) return refuse(socket, 404)
    if (request.headers["sec-websocket-protocol"] !== SUBPROTOCOL) return refuse(socket, 400)
    ws.handleUpgrade(request, socket, early, (client) => {
      client.on("error", () => client.terminate())
      if (conn && lease) lease.accept(conn, client)
      else control(client, /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "")
    })
  }

  async function route(
    request: NodeHttp.IncomingMessage,
    target: NodeHttp.ServerResponse | NodeStream.Duplex,
    early?: Buffer
  ) {
    if (closed) return void target.destroy()
    const host = hostOf(request.headers.host)
    if (host === origin.hostname && !("writeHead" in target) && early) return connect(request, target, early)
    const suffix = "." + origin.hostname
    if (!host.endsWith(suffix)) return refuse(target, 404)
    const label = host.slice(0, -suffix.length)
    const result = await admit(request, label)
    if (target.destroyed) return
    if (closed) return void target.destroy()
    if (!result.lease) return refuse(target, result.status, label)
    if (live.get(label) !== result.lease) return refuse(target, 404, label)
    if ("writeHead" in target) forward(result.lease, request, target, result.client)
    else if (early) forwardUpgrade(result.lease, request, target, early, result.client)
  }

  const server = NodeHttp.createServer((request, response) => {
    request.on("error", () => response.destroy())
    void route(request, response).catch(() => response.destroy())
  })
  server.on("upgrade", (request, socket, early) => {
    socket.on("error", () => socket.destroy())
    void route(request, socket, early).catch(() => socket.destroy())
  })
  yield* Effect.acquireRelease(
    Effect.promise(async () => {
      server.listen(options.port, options.host ?? "127.0.0.1")
      await NodeEvents.once(server, "listening")
    }),
    () =>
      Effect.promise(async () => {
        closed = true
        for (const lease of live.values()) lease.end(1001, "restarting")
        for (const client of ws.clients) client.terminate()
        ws.close()
        const done = NodeEvents.once(server, "close")
        server.close()
        server.closeAllConnections()
        await done
      })
  )
  const address = server.address()
  if (!address || typeof address === "string") return yield* Effect.die(new Error("Missing preview listener address"))
  if (origin.port === "0") origin.port = String(address.port)

  return {
    port: address.port,
    list: registry.list,
    start: registry.start,
    stop: registry.stop,
    revoke: registry.revoke
  }
})

export type Gateway = Effect.Success<ReturnType<typeof createPreviews>>
