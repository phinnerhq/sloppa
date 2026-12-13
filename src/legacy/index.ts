import * as NodePath from "node:path"

import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"

import { LegacyError, content, localFile, metadata, type ByteRange, type Options, type Metadata } from "./storage.ts"
import { viewer } from "./viewer.ts"

const route = /^\/(a|f|t|api\/artifacts)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/[^/]+)?$/i
const immutable = {
  "Cache-Control": "public, max-age=31536000, immutable",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff"
}

// v1 returned the full file for invalid, multiple and unsatisfiable ranges.
function byteRange(header: string | null, size: number): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "")
  if (!match || (!match[1] && !match[2])) return undefined
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start <= end ? { start, end } : undefined
}

function disposition(name: string, download: boolean) {
  const ascii = name.replace(/[^ -~]|"/g, "_")
  return `${download ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

const serveFile = Effect.fn("Legacy.serveFile")(function* (
  options: Options,
  id: string,
  request: Request,
  url: URL,
  file: Metadata
) {
  const { size, name, contentType } = file
  const range = byteRange(request.headers.get("Range"), size)
  const body = yield* content(options, id, request, size, range)
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      ...immutable,
      "Content-Type": contentType,
      "Content-Length": String(range ? range.end - range.start + 1 : size),
      "Content-Disposition": disposition(name, url.searchParams.has("download")),
      "Content-Security-Policy":
        "sandbox allow-scripts allow-popups allow-forms allow-downloads; frame-ancestors 'self'",
      "Accept-Ranges": "bytes",
      ...(range && { "Content-Range": `bytes ${range.start}-${range.end}/${size}` })
    }
  })
})

const thumbnail = Effect.fn("Legacy.thumbnail")(function* (options: Options, id: string, head: boolean) {
  const thumb = yield* localFile(NodePath.join(options.dataDir, "thumbs", id + ".webp"))
  if (!thumb) return new Response(null, { status: 302, headers: { Location: "/f/" + id } })
  return new Response(head ? null : thumb.stream(), {
    headers: { ...immutable, "Content-Type": "image/webp", "Content-Length": String(thumb.size) }
  })
})

function filePath(id: string, name: string) {
  return !name || name === "." || name === ".." ? `/f/${id}` : `/f/${id}/${encodeURIComponent(name)}`
}

export function legacy(options: Options) {
  return Effect.fn("Legacy.serve")(function* (request: Request) {
    const head = request.method === "HEAD"
    if (!head && request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } })
    const url = new URL(request.url)
    const [, kind, id, filename] = route.exec(url.pathname) ?? []
    const missing = () => new Response(head ? null : "Not found", { status: 404 })
    if (!kind || !id || (filename && kind !== "f")) return missing()
    const json = (value: unknown, status = 200) =>
      head
        ? new Response(null, { status, headers: { "Content-Type": "application/json" } })
        : Response.json(value, { status })
    return yield* Effect.gen(function* () {
      const file = yield* metadata(options, id, request.signal)
      if (!file) {
        if (kind === "api/artifacts") {
          return json({ code: "artifact_not_found", message: `No artifact ${id}`, id }, 404)
        }
        return missing()
      }
      const { name, contentType, size, createdMs, collection } = file
      if (!Number.isSafeInteger(size) || size < 0)
        return yield* new LegacyError({ message: "Invalid legacy file size" })
      const rawPath = filePath(id, name)
      const media = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
      switch (kind) {
        case "api/artifacts":
          return json({
            id,
            name,
            contentType,
            size,
            createdAt: DateTime.formatIso(DateTime.makeUnsafe(createdMs)),
            collection,
            url: options.publicUrl + "/a/" + id,
            rawUrl: options.publicUrl + rawPath,
            thumbUrl: /^image\/(jpeg|png|webp|gif)$/.test(media) ? options.publicUrl + "/t/" + id : undefined
          })
        case "a":
          return viewer(name, media, rawPath, head)
        case "t":
          return yield* thumbnail(options, id, head)
        case "f": {
          return yield* serveFile(options, id, request, url, file)
        }
        default:
          return missing()
      }
    }).pipe(
      Effect.catchCause(() => {
        const message = "Couldn't read the file from storage"
        if (kind === "api/artifacts") return Effect.succeed(json({ code: "storage_error", message }, 502))
        return Effect.succeed(new Response(head ? null : message, { status: 502 }))
      })
    )
  })
}
