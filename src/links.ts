export function fileUrl(origin: string, name: string, revision: number | null, path: string): string {
  const base = new URL(origin)
  const wildcard = base.pathname === "/"
  if (wildcard) base.hostname = (revision === null ? "" : "r" + revision + "--") + name + "." + base.hostname
  else base.pathname += "/" + name
  const pin = wildcard || revision === null ? "" : "~" + revision + "/"
  return base.href.replace(/\/$/, "") + "/" + pin + path.split("/").map(encodeURIComponent).join("/")
}
