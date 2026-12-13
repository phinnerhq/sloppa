import * as Schema from "effect/Schema"
import { Mount, UiSchema } from "effect/ui"
import { Html, HtmlMount } from "effect/ui/html"

import { fileUrl } from "../links.ts"
import type { Summary } from "../schema.ts"
import { ago, formatSize } from "./stats.ts"

export function icon<M>(h: Html.H<M>, name: string, size: number, classes = "") {
  return h.img
    .attr("src", "/icons/" + name + "Icon.svg")
    .attr("alt", "")
    .attr("width", String(size))
    .attr("height", String(size))
    .class("shrink-0", classes)
}

export function click<M>(message: M) {
  return ({ button, ctrl, shift, alt, meta }: Html.PointerPayload) =>
    button === 0 && !ctrl && !shift && !alt && !meta ? message : undefined
}

export function count<M>(h: Html.H<M>, n: number) {
  return h.span
    .class("rounded-md border-2 border-ink bg-gold px-2 font-game text-xs")
    .children(n.toLocaleString("en") + " item" + (n === 1 ? "" : "s"))
}

export function displayName(collection: string) {
  return collection || "uncategorized"
}

export function collectionName<M>(h: Html.H<M>, collection: string, classes = "") {
  const match = /^(.+?) ?(#\d+)$/.exec(collection)
  if (!match) return h.span.class("truncate", classes).children(displayName(collection))
  return h.span
    .class("flex min-w-0 items-baseline", classes)
    .children(
      h.span
        .attr("dir", "rtl")
        .class("min-w-0 truncate text-left")
        .children(h.bdi.attr("dir", "ltr").children(match[1])),
      h.span.class("shrink-0 ml-1").children(match[2])
    )
}

export function pullRequestUrl(collection: string) {
  const match = /^([\w.-]+\/[\w.-]+) ?#(\d+)$/.exec(collection)
  if (match) return "https://github.com/" + match[1] + "/pull/" + match[2]
  return /^https?:\/\//.test(collection) ? collection : undefined
}

export function collectionTitle<M>(h: Html.H<M>, collection: string) {
  const pr = pullRequestUrl(collection)
  return pr
    ? h.a
        .attr("href", pr)
        .attr("target", "_blank")
        .attr("rel", "noreferrer")
        .class("game-title text-xl transition-colors hover:text-sky")
        .children(collection)
    : h.span.class("game-title text-xl break-all").children(displayName(collection))
}

function extensionOf(path: string) {
  const file = path.split("/").at(-1) ?? ""
  const dot = file.lastIndexOf(".")
  return dot > 0 && dot < file.length - 1
    ? file
        .slice(dot + 1)
        .toUpperCase()
        .slice(0, 5)
    : "FILE"
}

function colorFor(extension: string) {
  let hash = 0x811c9dc5
  for (const char of extension) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193)
  return "hsl(" + ((hash >>> 0) % 360) + " 85% 78%)"
}

const Near = UiSchema.TaggedEnum({ Near: { yes: Schema.Boolean } })
// Even preload=metadata fetches part of a video. Wait until it comes within a screen.
const Video = Html.component({
  name: "VideoThumbnail",
  props: Schema.Struct({ url: Schema.String }),
  model: Schema.Boolean,
  message: Near
}).make({
  init: () => false,
  update: ($, { yes }) => $.model || yes,
  view: (h, near) =>
    near
      ? h.video
          .attr("src", h.props.url + "#t=0.1")
          .attr("preload", "metadata")
          .attr("muted", "")
          .class("size-full object-contain")
      : h.div
          .class("flex size-full items-center justify-center")
          .onMount(HtmlMount.OnScreen({ rootMargin: "100% 0px" }).pipe(Mount.map((yes) => Near.Near({ yes }))))
          .children(icon(h, "PlayFill", 32, "opacity-60"))
})

export function preview<M>(h: Html.H<M>, origin: string, item: Summary, classes: string) {
  const url = fileUrl(origin, item.name, item.revision, item.entrypoint)
  const ext = extensionOf(item.entrypoint)
  const image = /\.(?:png|apng|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(item.entrypoint)
  const video = /\.(?:mov|m4v|mp4|webm|ogv)$/i.test(item.entrypoint)
  return h.div
    .class(
      "flex items-center justify-center overflow-hidden rounded-lg border-[3px] border-ink",
      classes,
      image || video ? "checkerboard" : ""
    )
    .style({ backgroundColor: !image && !video && colorFor(ext) })
    .children(
      image
        ? h.img
            .attr("src", url)
            .attr("alt", "")
            .attr("loading", "lazy")
            .attr("decoding", "async")
            .class("size-full object-contain")
        : video
          ? Video(h, { key: url, props: { url } })
          : h.span.class("font-game text-xl text-ink/80").children(ext)
    )
}

const grid = "home-grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6"

export function slotsSkeleton<M>(h: Html.H<M>) {
  return h.div
    .class(grid)
    .children(
      Array.from({ length: 6 }, (_, i) =>
        h.div
          .key(String(i))
          .class("panel mt-1 p-2")
          .children(
            h.div.class("skeleton aspect-square rounded-lg"),
            h.div.class("skeleton mt-2.5 h-3.5 w-3/4"),
            h.div.class("skeleton mt-2 mb-0.5 h-2.5 w-1/2")
          )
      )
    )
}

// Only coalesce adjacent uploads. The next page must not reorder earlier cards.
export function runsByCollection(items: readonly Summary[]) {
  const runs: { key: string; collection: string; items: Summary[] }[] = []
  for (const item of items) {
    const last = runs.at(-1)
    if (last && last.collection === item.collection) last.items.push(item)
    else runs.push({ key: item.name, collection: item.collection, items: [item] })
  }
  return runs
}

export function inventory<M>(
  h: Html.H<M>,
  origin: string,
  rows: readonly Summary[],
  headings: boolean,
  open: (item: Summary) => M,
  path: (item: Summary) => string
) {
  function slot(item: Summary) {
    const label = item.name.startsWith("p-") ? item.entrypoint : item.name
    return h.div
      .key(item.name)
      .class("offscreen-skip home-card")
      .attr("data-skip", "")
      .children(
        h.a
          .attr("href", path(item))
          .on("click", click(open(item)), { preventDefault: true })
          .class("pressable pressable-card block")
          .children(
            h.div
              .class("pressable-face p-2")
              .children(
                preview(h, origin, item, "aspect-square"),
                h.p.class("mt-1.5 truncate px-0.5 text-sm font-extrabold").attr("title", label).children(label),
                h.p
                  .class("truncate px-0.5 text-[11px] font-bold text-ink/55")
                  .children(formatSize(item.size) + " · " + ago(item.updated))
              )
          )
      )
  }
  return h.div.class("relative flex flex-col gap-8").children(
    runsByCollection(rows).map((run) =>
      h.section
        .key(run.key)
        .class("space-y-3")
        .children(
          headings
            ? h.h2
                .class("flex flex-wrap items-center gap-2")
                .children(collectionTitle(h, run.collection), count(h, run.items.length))
            : undefined,
          h.div.class(grid, "relative").children(run.items.map(slot))
        )
    )
  )
}
