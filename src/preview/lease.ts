import * as NodeCrypto from "node:crypto"
import * as NodeHttp from "node:http"
import * as NodeStream from "node:stream"

import * as Schema from "effect/Schema"
import type { WebSocket } from "ws"

import type { Preview } from "./api.ts"
import { ClientMessage, Close, type ServerMessage } from "./protocol.ts"
import { TunnelStream } from "./tunnel.ts"

/**
 * A connection to the dev server as node:http's client sees it: the tunnel, plus the few socket
 * methods `http.Agent` calls. The idle timeout is real, so pooled connections don't linger.
 */
class TunnelSocket extends TunnelStream {
  override allowHalfOpen = false
  timeout = 0
  #timer: NodeJS.Timeout | undefined

  protected override activity() {
    clearTimeout(this.#timer)
    if (this.timeout > 0) this.#timer = setTimeout(() => this.emit("timeout"), this.timeout).unref()
  }

  setTimeout(ms: number, callback?: () => void) {
    this.timeout = ms
    // node:http calls setTimeout(0, fn) to remove the previous request's listener.
    if (callback !== undefined) {
      if (ms === 0) this.removeListener("timeout", callback)
      else this.once("timeout", callback)
    }
    this.activity()
    return this
  }

  setKeepAlive() {
    return this
  }

  setNoDelay() {
    return this
  }

  ref() {
    return this
  }

  unref() {
    return this
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    clearTimeout(this.#timer)
    super._destroy(error, callback)
  }
}

/** Every connection it opens is a tunnel to one lease's dev server, so pooling them works as for any upstream. */
class TunnelAgent extends NodeHttp.Agent {
  readonly #dial: () => Promise<TunnelSocket>

  constructor(dial: () => Promise<TunnelSocket>) {
    super({ keepAlive: true, maxFreeSockets: 32, timeout: 30_000 })
    this.#dial = dial
  }

  override createConnection(
    _options: unknown,
    callback?: (error: Error | null, stream: NodeStream.Duplex) => void
  ): NodeStream.Duplex | null | undefined {
    this.#dial().then(
      (socket) => callback?.(null, socket),
      // Node types require a stream even when the dial failed and Agent ignores it.
      (error: Error) => callback?.(error, new NodeStream.Duplex().destroy())
    )
    return undefined
  }
}

interface Dial {
  readonly resolve: (socket: TunnelSocket) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

const readMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ClientMessage))

/** One authenticated control socket. All data sockets and upgrades end with it. */
export class Lease {
  readonly agent = new TunnelAgent(() => this.#dial())
  readonly #control: WebSocket
  readonly #pending: Map<string, Lease>
  readonly #dials = new Map<string, Dial>()
  readonly #open = new Set<NodeStream.Duplex>()
  readonly #heartbeat: NodeJS.Timeout
  readonly #expiry: NodeJS.Timeout
  readonly #release: () => void
  readonly info: Omit<Preview, "connections" | "requests">
  readonly machine: string | null
  readonly passwordHash: string | null
  verifiedPassword: string | undefined
  requests = 0
  #lastSeen = Date.now()
  #closed = false

  constructor(options: {
    info: Lease["info"]
    machine: string | null
    passwordHash: string | null
    control: WebSocket
    pending: Map<string, Lease>
    release: () => void
  }) {
    this.info = options.info
    this.machine = options.machine
    this.passwordHash = options.passwordHash
    this.#control = options.control
    this.#pending = options.pending
    this.#release = options.release
    this.#control.on("message", (raw, binary) => {
      if (this.#closed) return
      const result = readMessage(Buffer.isBuffer(raw) ? raw.toString() : raw)
      if (binary || result._tag === "None") return this.end(Close.Protocol, "invalid control message")
      this.#lastSeen = Date.now()
      const message = result.value
      if (message.type === "ping") this.#send({ type: "pong" })
      if (message.type === "refuse") this.#forget(message.conn)?.reject(new Error("dev server refused connection"))
    })
    this.#control.once("close", () => this.end(1000, "disconnected"))
    this.#heartbeat = setInterval(() => {
      if (Date.now() - this.#lastSeen > 60_000) this.end(1001, "no pong")
      else this.#send({ type: "ping" })
    }, 20_000)
    this.#expiry = setTimeout(() => this.end(Close.Expired, "expired"), Date.parse(this.info.expiresAt) - Date.now())
    const { id, label, url, expiresAt } = this.info
    this.#send({ type: "ready", id, label, url, expiresAt })
  }

  get summary(): Preview {
    return { ...this.info, requests: this.requests, connections: this.#open.size }
  }

  #send(message: ServerMessage) {
    if (this.#control.readyState === this.#control.OPEN) this.#control.send(JSON.stringify(message))
  }

  #dial() {
    return new Promise<TunnelSocket>((resolve, reject) => {
      if (this.#closed || this.#dials.size + this.#open.size >= 256) return reject(new Error("preview unavailable"))
      const conn = NodeCrypto.randomBytes(16).toString("base64url")
      const timer = setTimeout(() => {
        this.#forget(conn)
        reject(new Error("preview connection timed out"))
      }, 10_000)
      this.#dials.set(conn, { resolve, reject, timer })
      this.#pending.set(conn, this)
      this.#send({ type: "open", conn })
    })
  }

  #forget(conn: string) {
    const dial = this.#dials.get(conn)
    if (dial !== undefined) {
      clearTimeout(dial.timer)
      this.#dials.delete(conn)
      this.#pending.delete(conn)
    }
    return dial
  }

  accept(conn: string, ws: WebSocket) {
    const dial = this.#forget(conn)
    if (!dial) return ws.terminate()
    const socket = new TunnelSocket(ws)
    this.track(socket)
    dial.resolve(socket)
  }

  track(socket: NodeStream.Duplex) {
    this.#open.add(socket)
    socket.once("close", () => this.#open.delete(socket))
  }

  end(code: number, reason: string) {
    if (this.#closed) return
    this.#closed = true
    this.#release()
    clearTimeout(this.#expiry)
    clearInterval(this.#heartbeat)
    for (const conn of this.#dials.keys()) this.#forget(conn)?.reject(new Error("preview disconnected"))
    for (const socket of this.#open) socket.destroy()
    this.agent.destroy()
    if (this.#control.readyState === this.#control.OPEN) this.#control.close(code, reason)
  }
}
