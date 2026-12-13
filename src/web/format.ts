export function size(bytes: number) {
  let n = bytes
  let unit = 0
  while (n >= 1024 && unit < 4) {
    n /= 1024
    unit++
  }
  return n.toLocaleString("en", { maximumFractionDigits: 1 }) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][unit]
}

export function count(n: number) {
  return n.toLocaleString("en") + (n === 1 ? " file" : " files")
}

const shortDate = new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" })
export function date(iso: string) {
  return shortDate.format(new Date(iso))
}
