import * as NodePath from "node:path"

const root = NodePath.join(import.meta.dir, Bun.isStandaloneExecutable ? "web" : "../../dist/web")
const files = new Set(["app.js", "style.css", "title.woff2", "body.woff2", "mono.woff2", "favicon.png", "doodles.svg"])
const pages = new Set(["/", "/previews", "/agents", "/machines", "/credits"])
export function dashboard(request: Request, path: string) {
  const name = pages.has(path)
    ? "index.html"
    : files.has(path.slice(1)) || /^\/(?:icons\/[A-Za-z]+Icon\.svg|floppa\/(?:hiss|loaf|stare)\.webp)$/.test(path)
      ? path.slice(1)
      : null
  if (!name || !["GET", "HEAD"].includes(request.method)) return new Response("Not found", { status: 404 })
  const headers = new Headers({
    "cache-control": "no-cache",
    "content-security-policy":
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src http: https:; img-src http: https:; media-src http: https:; connect-src http: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  })
  const file = Bun.file(NodePath.join(root, name))
  headers.set("content-type", file.type)
  return new Response(request.method === "HEAD" ? null : file, { headers })
}
