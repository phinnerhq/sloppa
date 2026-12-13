import * as NodeHttp from "node:http"
import type * as NodeStream from "node:stream"

import type { Lease } from "./lease.ts"
import { splice } from "./tunnel.ts"

/** Headers that describe one hop rather than the request, never forwarded as they are. */
const HOP_BY_HOP = new Set([
  "connection",
  "proxy-connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
])

/** Replaced with the proxy's own, so the dev server can trust what it reads in them. */
const REPLACED = new Set(["host", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "expect"])

type Headers = Array<[string, string]>

/** `rawHeaders` as pairs, minus the hop-by-hop ones and whatever `Connection` lists. */
const endToEnd = (raw: ReadonlyArray<string>): Headers => {
  const pairs: Headers = []
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]
    const value = raw[i + 1]
    if (name !== undefined && value !== undefined) pairs.push([name, value])
  }
  const listed = new Set(
    pairs
      .filter(([name]) => name.toLowerCase() === "connection")
      .flatMap(([, value]) => value.split(",").map((token) => token.trim().toLowerCase()))
  )
  return pairs.filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase()) && !listed.has(name.toLowerCase()))
}

/** What the dev server thinks it's called: a loopback address passes Vite's `allowedHosts` and the like. */
const localHost = (lease: Lease) => `127.0.0.1:${lease.info.port}`

const requestHeaders = (request: NodeHttp.IncomingMessage, lease: Lease, client: string | undefined) => {
  const publicUrl = new URL(lease.info.url)
  const headers = endToEnd(request.rawHeaders).filter(([name]) => {
    const lower = name.toLowerCase()
    // The preview's password is the proxy's business, not the dev server's.
    if (lower === "authorization" && lease.info.protected) return false
    return !REPLACED.has(lower)
  })
  headers.push(["host", localHost(lease)])
  if (client !== undefined) headers.push(["x-forwarded-for", client])
  headers.push(["x-forwarded-host", publicUrl.host], ["x-forwarded-proto", publicUrl.protocol.slice(0, -1)])
  if (request.headers.upgrade !== undefined) {
    headers.push(["connection", "Upgrade"], ["upgrade", request.headers.upgrade])
  }
  return headers
}

/** Redirects to the dev server's own address point back at the preview. */
const rewriteLocation = (location: string, port: number, publicUrl: URL) => {
  let url: URL
  try {
    url = new URL(location)
  } catch {
    return location
  }
  if (url.port !== String(port) || !["127.0.0.1", "localhost", "[::1]", "0.0.0.0"].includes(url.hostname)) {
    return location
  }
  // Built afresh rather than by setting `host`, which keeps the old port when the new host has none.
  return `${publicUrl.origin}${url.pathname}${url.search}${url.hash}`
}

/**
 * Drops `Domain` from a cookie unless it's this preview's own host: a cookie set for a parent
 * domain would reach every other preview, and anything else under it.
 */
const scopeCookie = (cookie: string, host: string) => {
  const [value = "", ...attributes] = cookie.split(";")
  const kept = attributes.filter((attribute) => {
    const [name = "", domain = ""] = attribute.trim().split("=")
    return (
      name.trim().toLowerCase() !== "domain" || domain.trim().replace(/^\./, "").toLowerCase() === host.toLowerCase()
    )
  })
  return [value, ...kept].join(";")
}

const responseHeaders = (upstream: NodeHttp.IncomingMessage, lease: Lease) => {
  const publicUrl = new URL(lease.info.url)
  const headers: Headers = endToEnd(upstream.rawHeaders)
    .filter(
      ([name]) =>
        name.toLowerCase() !== "x-robots-tag" && (!lease.info.protected || name.toLowerCase() !== "cache-control")
    )
    .map(([name, value]) => {
      switch (name.toLowerCase()) {
        case "location":
          return [name, rewriteLocation(value, lease.info.port, publicUrl)]
        case "set-cookie":
          return [name, scopeCookie(value, publicUrl.hostname)]
        default:
          return [name, value]
      }
    })
  headers.push(["x-robots-tag", "noindex, nofollow"])
  if (lease.info.protected) headers.push(["cache-control", "no-store"])
  if (upstream.statusCode === 101 && upstream.headers.upgrade !== undefined) {
    headers.push(["connection", "Upgrade"], ["upgrade", upstream.headers.upgrade])
  }
  return headers
}

const statusLine = (upstream: NodeHttp.IncomingMessage) =>
  `HTTP/1.1 ${upstream.statusCode} ${upstream.statusMessage || NodeHttp.STATUS_CODES[upstream.statusCode ?? 502] || ""}`

const head = (upstream: NodeHttp.IncomingMessage, headers: Headers) =>
  `${statusLine(upstream)}\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`

const outgoing = (lease: Lease, request: NodeHttp.IncomingMessage, client: string | undefined) =>
  NodeHttp.request({
    agent: lease.agent,
    // Only for the agent's pool: every connection is a tunnel to this lease's dev server.
    host: "127.0.0.1",
    port: lease.info.port,
    method: request.method,
    path: request.url,
    headers: requestHeaders(request, lease, client).flat(),
    setHost: false
  })

export const refuse = (target: NodeHttp.ServerResponse | NodeStream.Duplex, status: number, label?: string) => {
  const message = NodeHttp.STATUS_CODES[status] ?? "Unavailable"
  const headers: Headers = [
    ["content-type", "text/plain; charset=utf-8"],
    ["x-robots-tag", "noindex, nofollow"],
    ["cache-control", "no-store"],
    ["connection", "close"]
  ]
  if (status === 401) headers.push(["www-authenticate", `Basic realm="${label}", charset="UTF-8"`])
  if (status === 429) headers.push(["retry-after", "5"])
  if ("writeHead" in target) {
    target.writeHead(status, headers.flat())
    target.end(message)
  } else {
    target.end(`HTTP/1.1 ${status} ${message}\r\n${headers.map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${message}`)
  }
}

export const forward = (
  lease: Lease,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  client?: string
) => {
  lease.requests += 1
  const out = outgoing(lease, request, client)
  out.on("response", (upstream) => {
    response.writeHead(upstream.statusCode ?? 502, responseHeaders(upstream, lease).flat())
    response.flushHeaders()
    upstream.on("error", () => response.destroy())
    upstream.pipe(response)
  })
  out.on("error", () => {
    if (response.headersSent) return void response.destroy()
    if (!response.destroyed) refuse(response, 502)
  })
  request.on("error", () => out.destroy())
  response.on("close", () => {
    if (!response.writableFinished) out.destroy()
  })
  // Bun can stall uploads if a body starts flowing while the agent is still dialing.
  if (out.socket) request.pipe(out)
  else out.once("socket", () => request.pipe(out))
}

export const forwardUpgrade = (
  lease: Lease,
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  early: Buffer,
  client?: string
) => {
  lease.requests += 1
  lease.track(socket)
  const out = outgoing(lease, request, client)
  out.on("upgrade", (upstream, upstreamSocket, upstreamEarly) => {
    upstreamSocket.setTimeout(0)
    socket.write(head(upstream, responseHeaders(upstream, lease)))
    if (upstreamEarly.length > 0) socket.write(upstreamEarly)
    if (early.length > 0) upstreamSocket.write(early)
    void splice(socket, upstreamSocket)
  })
  out.on("response", (upstream) => {
    socket.write(head(upstream, [...responseHeaders(upstream, lease), ["connection", "close"]]))
    upstream.on("error", () => socket.destroy())
    upstream.pipe(socket)
  })
  out.on("error", () => {
    if (!socket.destroyed) refuse(socket, 502)
  })
  socket.once("close", () => out.destroy())
  out.end()
}
