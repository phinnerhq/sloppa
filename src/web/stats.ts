import type { Query } from "effect/ui"
import type { Html } from "effect/ui/html"

import type { Stats } from "./client.ts"

export type Statistics = Query.Success<typeof Stats>

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" })
const steps = [
  ["year", "y", 31536000],
  ["month", "mo", 2592000],
  ["day", "d", 86400],
  ["hour", "h", 3600],
  ["minute", "m", 60]
] as const

export function ago(timestamp: string, short = true) {
  const seconds = Math.round((Date.now() - Date.parse(timestamp)) / 1000)
  for (const [unit, abbr, size] of steps) {
    if (seconds >= size)
      return short ? Math.floor(seconds / size) + abbr + " ago" : relative.format(-Math.round(seconds / size), unit)
  }
  return "just now"
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + " B"
  const units = ["KB", "MB", "GB"]
  let value = bytes / 1024,
    unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return value.toFixed(value < 10 ? 1 : 0) + " " + units[unit]
}

export function floppa<M>(h: Html.H<M>, mood: "loaf" | "hiss", classes: string) {
  return h.img
    .attr("src", "/floppa/" + mood + ".webp")
    .attr("alt", "")
    .attr("draggable", "false")
    .class("select-none", classes)
}

export function statsRow<M>(h: Html.H<M>, stats: Statistics | null) {
  function card(label: string, color: string, delay: number, value: string | undefined) {
    // Each wave spans two periods, moving by one period per loop.
    const wave = (back: boolean) =>
      h.svg
        .attrs({ viewBox: "0 0 400 40", preserveAspectRatio: "none" })
        .class("wave", back ? "opacity-35" : "opacity-60")
        .style(
          back
            ? { animationDuration: "9s", animationDirection: "reverse", animationDelay: delay * 2 + "s" }
            : { animationDelay: delay + "s" }
        )
        .children(h.path.attr("d", "M0 12 Q50 0 100 12 T200 12 T300 12 T400 12 V40 H0Z").attr("fill", "currentColor"))
    return h.div
      .class("panel relative overflow-hidden px-4 py-2.5")
      .children(
        h.div
          .attr("aria-hidden", "true")
          .class("absolute inset-x-0 bottom-0 h-1/2")
          .style({ color })
          .children(wave(true), wave(false)),
        h.div
          .class("relative")
          .children(
            h.p.class("text-xs font-extrabold tracking-wide text-ink/55 uppercase").children(label),
            h.p
              .class("truncate font-game text-2xl leading-tight")
              .children(value ?? h.span.class("skeleton inline-block h-6 w-16 align-middle"))
          )
      )
  }
  return h.div
    .class("flex items-end gap-3")
    .children(
      floppa(h, "loaf", "hidden h-20 w-auto shrink-0 sm:block"),
      h.div
        .class("home-grid flex-1 grid-cols-2 gap-3 lg:grid-cols-4")
        .children(
          card("Artifacts", "#5ab8ff", 0, stats?.total.toLocaleString("en")),
          card("Storage", "#4cd964", -1.7, stats ? formatSize(stats.totalBytes) : undefined),
          card("Uploaded today", "#ffb340", -3.1, stats?.last24h.toLocaleString("en")),
          card(
            "Last upload",
            "#f78fb6",
            -4.4,
            stats ? (stats.lastUploadAt ? ago(stats.lastUploadAt, false) : "never") : undefined
          )
        )
    )
}
