import type * as NodeHttp from "node:http"
import * as NodeNet from "node:net"

import type { Lease } from "./lease.ts"

/** `::ffff:1.2.3.4`, as dual-stack sockets report IPv4 peers, is just 1.2.3.4. */
const unmap = (address: string) => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  return mapped?.[1] ?? address.toLowerCase()
}

/**
 * Who sent a request, as the app's own routes tell it: behind a reverse proxy (`TRUST_PROXY`), the
 * last `X-Forwarded-For` entry, the one the proxy added; the socket's peer otherwise. Undefined
 * when there's no telling.
 */
const clientAddr = (request: NodeHttp.IncomingMessage, trustProxy: boolean): string | undefined => {
  const header = request.headers["x-forwarded-for"]
  const forwarded = trustProxy
    ? (Array.isArray(header) ? header.join(",") : header)?.split(",").at(-1)?.trim()
    : undefined
  const address =
    forwarded !== undefined && NodeNet.isIP(unmap(forwarded)) !== 0 ? forwarded : request.socket.remoteAddress
  return address === undefined ? undefined : unmap(address)
}

/** The first four groups of an IPv6 address, written out in full. */
const prefix64 = (address: string) => {
  const [head = "", tail] = address.split("::")
  const left = head === "" ? [] : head.split(":")
  const right = tail === undefined || tail === "" ? [] : tail.split(":")
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
  return `${groups
    .slice(0, 4)
    .map((group) => group.padStart(4, "0"))
    .join(":")}::/64`
}

/** IPv6 clients go by /64, since anyone with one has the whole block to rotate through. */
const missKey = (address: string) => (NodeNet.isIP(address) === 6 ? prefix64(address) : address)

/** Unknown names and wrong passwords spend a token. Successful requests never spend one. */
function rateLimit() {
  const buckets = new Map<string, { tokens: number; at: number }>()
  let swept = 0
  const burst = 24
  const refill = 5000
  return (address: string | undefined) => {
    const now = Date.now()
    if (now - swept >= 60_000) {
      for (const [key, bucket] of buckets) if (now - bucket.at >= refill * burst) buckets.delete(key)
      swept = now
    }
    const key = missKey(address ?? "")
    const bucket = buckets.get(key) ?? { tokens: burst, at: now }
    bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.at) / refill)
    bucket.at = now
    buckets.set(key, bucket)
    return bucket
  }
}

/** The Host header without its port, which plays no part in routing. */
export const hostOf = (host: string | undefined) =>
  (host ?? "")
    .replace(/:\d+$/, "")
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase()

/** One successful password fingerprint per lease keeps page assets from repeating the Argon2 work. */
export function guard(trustProxy: boolean, live: Map<string, Lease>) {
  const bucketFor = rateLimit()
  let checking = 0

  return async (request: NodeHttp.IncomingMessage, label: string) => {
    const client = clientAddr(request, trustProxy)
    const lease = live.get(label)
    const hash = lease?.passwordHash
    if (lease && !hash) return { lease, client }
    const bucket = bucketFor(client)
    if (!lease || !hash) {
      if (bucket.tokens < 1) return { status: 429 }
      bucket.tokens--
      return { status: 404 }
    }
    const header = request.headers.authorization ?? ""
    const encoded = /^basic\s+(\S+)$/i.exec(header)?.[1]
    const pair = encoded ? Buffer.from(encoded, "base64").toString() : ""
    const password = pair.includes(":") ? pair.slice(pair.indexOf(":") + 1) : ""
    const fingerprint = new Bun.CryptoHasher("sha256").update(password).digest("hex")
    if (lease.verifiedPassword === fingerprint) return { lease, client }
    if (bucket.tokens < 1) return { status: 429 }
    if (password) {
      if (checking >= 3) return { status: 503 }
      checking++
      try {
        if (await Bun.password.verify(password, hash)) {
          if (live.get(label) !== lease) return { status: 404 }
          lease.verifiedPassword = fingerprint
          return { lease, client }
        }
      } finally {
        checking--
      }
    }
    bucket.tokens--
    return { status: 401 }
  }
}
