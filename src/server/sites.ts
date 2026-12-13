import * as Effect from "effect/Effect"

import { validName, validPath } from "../schema.ts"
import type { SiteReader } from "../storage/index.ts"

function rangeOf(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start <= end) return { start, end }
  return undefined
}

function locate(name: string, path: string, sandbox: boolean) {
  const pin = sandbox ? /^~([1-9]\d*)\//.exec(path) : /^r([1-9]\d*)--/.exec(name)
  const revision = pin ? Number(pin[1]) : null
  if (pin) {
    if (sandbox) path = path.slice(pin[0].length)
    else name = name.slice(pin[0].length)
  }
  if (!validName(name)) return undefined
  if (!path || path.endsWith("/")) path += "index.html"
  try {
    path = decodeURIComponent(path)
  } catch {
    return undefined
  }
  if (!validPath(path) || (revision !== null && !Number.isSafeInteger(revision))) return undefined
  return { name, path, revision }
}

export const site = Effect.fn("Sites.serve")(function* (
  store: SiteReader,
  request: Request,
  name: string,
  path: string,
  sandbox: boolean
) {
  const missing = () => new Response("Not found", { status: 404 })
  const head = request.method === "HEAD"
  if (!head && request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } })
  const target = locate(name, path, sandbox)
  if (!target) return missing()
  const entry = yield* store.resolve(target.name, target.revision, target.path)
  if (!entry) return missing()
  const tag = '"' + entry.hash + '"'
  const headers = new Headers({
    "cache-control": "no-cache",
    "content-type": entry.type,
    etag: tag,
    "accept-ranges": "bytes",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "ETag, X-Sloppa-Revision",
    "x-sloppa-revision": String(entry.revision),
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex"
  })
  if (new URL(request.url).searchParams.has("download"))
    headers.set(
      "content-disposition",
      "attachment; filename*=UTF-8''" +
        encodeURIComponent(target.path.split("/").at(-1) ?? "download").replaceAll("'", "%27")
    )
  if (sandbox) headers.set("content-security-policy", "sandbox allow-scripts allow-downloads")
  if (request.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers })
  const range = request.headers.get("range")
  const ifRange = request.headers.get("if-range")
  const file = store.blob(entry.hash)
  if (range && (!ifRange || ifRange === tag)) {
    const bounds = rangeOf(range, entry.size)
    if (!bounds) {
      headers.set("content-range", "bytes */" + entry.size)
      return new Response(null, { status: 416, headers })
    }
    const { start, end } = bounds
    headers.set("content-range", "bytes " + start + "-" + end + "/" + entry.size)
    headers.set("content-length", String(end - start + 1))
    return new Response(head ? null : file.slice(start, end + 1).stream(), { status: 206, headers })
  }
  headers.set("content-length", String(entry.size))
  return new Response(head || !entry.size ? null : file.stream(), { headers })
})
