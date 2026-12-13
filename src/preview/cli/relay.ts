import * as NodeNet from "node:net"

import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { WebSocket } from "ws"

import type { StartedPreview } from "../api.ts"
import { Close, ServerMessage, SUBPROTOCOL, type ClientMessage, type Hello } from "../protocol.ts"
import { splice, TunnelStream } from "../tunnel.ts"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ServerMessage))

function dial(url: URL, ticket?: string) {
  const headers: Record<string, string> = {}
  if (ticket) headers.Authorization = `Bearer ${ticket}`
  if (url.hostname.endsWith(".localhost")) {
    headers.Host = url.host
    url.hostname = "127.0.0.1"
  }
  return new WebSocket(url.href, SUBPROTOCOL, { headers, perMessageDeflate: false, handshakeTimeout: 10_000 })
}

const local = Effect.fn("Preview.local")(function* (port: number) {
  for (const host of ["127.0.0.1", "::1"]) {
    const socket = yield* Effect.acquireRelease(
      Effect.callback<NodeNet.Socket | null>((resume, signal) => {
        const client = NodeNet.connect({ port, host, allowHalfOpen: true, signal })
        client.setTimeout(3000, () => client.destroy())
        client.once("connect", () => resume(Effect.succeed(client.setTimeout(0))))
        client.once("error", () => client.destroy())
        client.once("close", () => resume(Effect.succeed(null)))
      }),
      (client) => Effect.sync(() => client?.destroy()),
      { interruptible: true }
    )
    if (socket) return socket
  }
  return undefined
})

function send(control: WebSocket, message: Hello | ClientMessage) {
  if (control.readyState === WebSocket.OPEN) control.send(JSON.stringify(message))
}

const relay = Effect.fn("Preview.relay")(function* (
  preview: StartedPreview,
  port: number,
  control: WebSocket,
  conn: string
) {
  const upstream = yield* local(port)
  if (!upstream) return send(control, { type: "refuse", conn, reason: `connection refused on 127.0.0.1:${port}` })
  const stream = yield* Effect.acquireRelease(
    Effect.sync(() => new TunnelStream(dial(new URL(`/_data/${encodeURIComponent(conn)}`, preview.connectUrl)))),
    (data) => Effect.sync(() => data.destroy())
  )
  yield* Effect.promise(() => splice(upstream, stream))
}, Effect.scoped)

function connect(preview: StartedPreview, port: number, messages: Queue.Enqueue<ServerMessage | number>) {
  const control = dial(new URL(preview.connectUrl), preview.ticket)
  control.on("error", () => Queue.offerUnsafe(messages, 1006))
  control.once("close", (code) => Queue.offerUnsafe(messages, code))
  control.once("open", () => send(control, { type: "hello", port }))
  control.on("message", (frame) => {
    const message = decode(Buffer.isBuffer(frame) ? frame.toString() : frame)
    Queue.offerUnsafe(messages, Option.isSome(message) ? message.value : Close.Protocol)
  })
  return control
}

const session = Effect.fn("Preview.session")(function* (
  preview: StartedPreview,
  port: number,
  ready: Effect.Effect<void>,
  announce: Effect.Effect<void>
) {
  const messages = yield* Queue.unbounded<ServerMessage | number>()
  const control = yield* Effect.acquireRelease(
    Effect.sync(() => connect(preview, port, messages)),
    (socket) => Effect.sync(() => socket.terminate())
  )
  let timeout = 10_000
  let connected = false
  while (true) {
    const message = yield* Queue.take(messages).pipe(
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(1006) })
    )
    if (typeof message === "number") return message
    // The gateway pings every 20 seconds. Give it two chances.
    timeout = 45_000
    switch (message.type) {
      case "ready":
        if (!connected) {
          connected = true
          yield* ready
          yield* Effect.forkScoped(announce)
        }
        break
      case "open":
        yield* Effect.forkScoped(relay(preview, port, control, message.conn))
        break
      case "ping":
        send(control, { type: "pong" })
        break
      case "pong":
        // Any frame, including a pong, has already reset the heartbeat timer.
        break
    }
  }
}, Effect.scoped)

export const tunnel = Effect.fn("Preview.tunnel")(function* (
  preview: StartedPreview,
  port: number,
  onConnected: (reconnect: boolean) => Effect.Effect<void>,
  onReady?: (preview: StartedPreview) => void
) {
  const remaining = preview.expiresAt === null ? null : Date.parse(preview.expiresAt) - (yield* Clock.currentTimeMillis)
  if (remaining !== null && (!Number.isFinite(remaining) || remaining <= 0)) return Close.Ticket
  let connected = false
  let delay = 500
  let announced = false
  const ready = Effect.gen(function* () {
    delay = 500
    yield* onConnected(connected)
    connected = true
  })
  const announce = Effect.gen(function* () {
    if (announced) return
    yield* Effect.scoped(local(port)).pipe(Effect.repeat({ schedule: Schedule.spaced(300), until: Boolean }))
    if (onReady) onReady(preview)
    else yield* Console.error(`preview_ready: ${preview.url}`)
    announced = true
  })
  // Only a successful handshake resets the reconnect delay.
  const reconnect = Effect.gen(function* () {
    while (true) {
      const code = yield* session(preview, port, ready, announce)
      if (code >= 4000 && code < 4100) return code
      yield* Console.error(`sloppa: tunnel lost (${code}), reconnecting`)
      yield* Effect.sleep(delay)
      delay = Math.min(delay * 2, 10_000)
    }
  })
  if (remaining === null) return yield* reconnect
  return yield* reconnect.pipe(
    Effect.timeoutOrElse({
      duration: remaining + 5000,
      orElse: () => Effect.succeed(connected ? Close.Expired : Close.Ticket)
    })
  )
})
