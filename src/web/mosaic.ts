import type { Html } from "effect/ui/html"

import type { Group } from "../schema.ts"
import { click, collectionName, count, displayName, preview } from "./inventory.ts"
import { ago } from "./stats.ts"

const grid = "home-grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4"

export function chestsSkeleton<M>(h: Html.H<M>, n: number) {
  return h.div.class(grid).children(
    Array.from({ length: n }, (_, i) =>
      h.div
        .key(String(i))
        .class("panel mt-1 p-2.5")
        .children(
          h.div
            .class("home-grid aspect-square grid-cols-2 gap-1.5")
            .children(Array.from({ length: 4 }, (_, j) => h.div.key(String(j)).class("skeleton rounded-lg"))),
          h.div.class("skeleton mt-3 h-4.5 w-3/4"),
          h.div.class("skeleton mt-2 mb-0.5 h-4 w-1/2")
        )
    )
  )
}

export function collage(group: typeof Group.Type) {
  const shown = group.count > group.preview.length ? group.preview.slice(0, 3) : group.preview
  const rest = group.count - shown.length
  return { shown, rest, cells: shown.length + (rest > 0 ? 1 : 0) }
}

export function mosaic<M>(
  h: Html.H<M>,
  origin: string,
  groups: readonly (typeof Group.Type)[],
  choose: (collection: string) => M
) {
  return h.div.class(grid, "relative").children(
    groups.map((group) => {
      const { collection } = group
      const { shown, rest, cells } = collage(group)
      const layout = cells === 1 ? "grid-cols-1" : cells === 2 ? "grid-cols-2" : "grid-cols-2 grid-rows-2"
      return h.div
        .key("chest:" + collection)
        .class("offscreen-skip [--estimate:22rem] home-card")
        .attr("data-skip", "")
        .children(
          h.a
            .attr("href", "/?" + new URLSearchParams({ collection }))
            .on("click", click(choose(collection)), { preventDefault: true })
            .class("pressable pressable-card block")
            .children(
              h.div.class("pressable-face p-2.5").children(
                h.div.class("home-grid aspect-square gap-1.5", layout).children(
                  shown.map((item, i) =>
                    preview(h, origin, item, cells === 3 && i === 0 ? "min-h-0 row-span-2" : "min-h-0").key(item.name)
                  ),
                  rest > 0
                    ? h.span
                        .class(
                          "flex items-center justify-center rounded-lg border-[3px] border-dashed border-ink/40 font-game text-2xl text-ink/60"
                        )
                        .children("+" + rest)
                    : undefined
                ),
                h.p
                  .class("mt-2 flex px-0.5")
                  .attr("title", displayName(collection))
                  .children(
                    collectionName(
                      h,
                      collection,
                      /#\d+$/.test(collection) ? "text-sm font-extrabold" : "font-game text-lg leading-tight"
                    )
                  ),
                h.div
                  .class("mt-1 flex items-center gap-2 px-0.5")
                  .children(
                    count(h, group.count),
                    h.span.class("truncate text-[11px] font-bold text-ink/55").children(ago(group.lastUploadAt))
                  )
              )
            )
        )
    })
  )
}
