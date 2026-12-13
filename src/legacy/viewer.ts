function preview(media: string, path: string) {
  if (media.startsWith("image/")) return `<img src="${path}" alt="Shared image">`
  if (media.startsWith("video/")) return `<video controls playsinline src="${path}"></video>`
  if (media.startsWith("audio/")) return `<audio controls src="${path}"></audio>`
  if (media.startsWith("text/") || media === "application/json" || media === "application/pdf") {
    return `<iframe title="Shared file" sandbox="allow-scripts allow-popups allow-forms allow-downloads" src="${path}"></iframe>`
  }
  return `<p>Preview unavailable. <a href="${path}?download">Download the file</a> to open it.</p>`
}

// This old, public link must work without the dashboard, client JS or an account.
export function viewer(name: string, media: string, path: string, head: boolean) {
  const title = Bun.escapeHTML(name)
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Sloppa</title>
<style>
*{box-sizing:border-box}
body{margin:0;display:grid;grid-template-rows:auto minmax(0,1fr);height:100dvh;color:#1d2433;background:#fffaf2;font:500 1rem system-ui,sans-serif}
header{display:flex;align-items:center;gap:1rem;padding:.85rem 1.25rem;border-bottom:2px solid;background:white}
strong{font-size:1.35rem;letter-spacing:-.05em}
h1{font-size:1rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin:0 auto 0 0}
a{color:inherit;font-weight:650;white-space:nowrap}
header a:last-child{padding:.35rem .7rem;border:2px solid;border-radius:.5rem;box-shadow:2px 2px;background:#ffe58a;text-decoration:none}
main{display:grid;place-items:center;grid-template:100% / 100%}
img,video,audio{max-width:100%;max-height:100%}
iframe{width:100%;height:100%;border:0;background:white}
p{padding:1rem}
@media(max-width:36rem){header{flex-wrap:wrap;font-size:.875rem;gap:.6rem;padding:.65rem .85rem}strong{margin-right:auto}h1{order:1;width:100%}}
</style>
<header><strong>Sloppa</strong><h1 title="${title}">${title}</h1><a href="${path}">Open file</a><a href="${path}?download">Download</a></header>
<main>${preview(media, path)}</main></html>`
  return new Response(head ? null : html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; frame-src 'self'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff"
    }
  })
}
