import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { FetchHttpClient } from "effect/http"
import * as Layer from "effect/Layer"
import { AsyncResult } from "effect/reactivity"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { Command, Mount, Subscription, UiSchema, type View as UiView } from "effect/ui"
import { BrowserHost, Html, HtmlCommand, HtmlMount } from "effect/ui/html"

import { Summary } from "../schema.ts"
import { History, Mosaic, Page, Stats, publicationApi } from "./client.ts"
import { Details } from "./details.ts"
import {
  click,
  collectionName,
  collectionTitle,
  count,
  displayName,
  icon,
  inventory,
  slotsSkeleton
} from "./inventory.ts"
import { chestsSkeleton, mosaic } from "./mosaic.ts"
import { TextContent } from "./preview.ts"
import { floppa, statsRow, type Statistics } from "./stats.ts"

const Route = Schema.Struct({ collection: Schema.NullOr(Schema.String), q: Schema.String, item: Schema.String })
type Route = typeof Route.Type

// The empty collection is a real group. A missing parameter means all collections.
export function readRoute(search: string): Route {
  const params = new URLSearchParams(search)
  return { collection: params.get("collection"), q: params.get("q") ?? "", item: params.get("item") ?? "" }
}
export function path({ collection, q, item }: Route) {
  const params = new URLSearchParams()
  if (collection !== null) params.set("collection", collection)
  if (q) params.set("q", q)
  if (item) params.set("item", item)
  return params.size ? "/?" + params : "/"
}
const Cursor = Schema.Struct({ cursor: Schema.Int, at: Schema.Int })
const Model = Schema.Struct({
  route: Route,
  more: Schema.Array(Cursor),
  popup: Schema.Boolean,
  active: Schema.Int,
  selected: Schema.NullOr(Summary)
})
function initial(route: Route): typeof Model.Type {
  return { route, more: [], popup: false, active: -1, selected: null }
}
const Msg = UiSchema.TaggedEnum({
  Search: { q: Schema.String },
  Choose: { collection: Schema.NullOr(Schema.String) },
  Unpin: {},
  Suggestions: { active: Schema.Int },
  Hide: {},
  Open: { item: Summary },
  Close: {},
  Back: { route: Route },
  Next: Cursor.fields,
  Idle: {}
})
export const Navigate = Command.make(
  "Navigate",
  {
    args: { route: Route, action: Schema.Literals(["collection", "search", "open", "close"]) }
  },
  ({ route, action }) =>
    Effect.sync(() => {
      const href = path(route)
      if (action === "collection") {
        history.pushState(null, "", href)
        window.scrollTo({ top: 0, behavior: "instant" })
      } else if (action === "open") {
        history.pushState("artifact", "", href)
      } else if (action === "close" && history.state === "artifact") {
        history.back()
      } else {
        history.replaceState(null, "", href)
      }
      return Msg.Idle()
    })
)
const back = Subscription.make(
  "popstate",
  Stream.suspend(() => Stream.fromEventListener(window, "popstate")).pipe(
    Stream.map(() => Msg.Back({ route: readRoute(location.search) }))
  )
)

type Message = typeof Msg.Type
type View = Html.H<Message>
const showMosaic = (route: Route) => route.collection === null && !route.q.trim()
function choose(collection: string | null) {
  return Msg.Choose({ collection })
}
function suggestions(active = -1) {
  return Msg.Suggestions({ active })
}

const highlighted = Html.ref("highlighted", "button")

function searchBar(h: View, m: typeof Model.Type, collections: Statistics["collections"]) {
  const { collection, q } = m.route
  const filter = q.toLowerCase().trim()
  const matches: Statistics["collections"][number][] = []
  for (const candidate of collections) {
    if (displayName(candidate.collection).toLowerCase().includes(filter)) matches.push(candidate)
    if (matches.length === 8) break
  }
  const open = m.popup && matches.length > 0
  const pick = (name: string) => (name === collection ? Msg.Unpin() : choose(name))
  function keydown({ key, composing }: Html.KeyPayload) {
    if (composing) return undefined
    if (key === "Escape" && open) return Msg.Hide()
    if (key === "Backspace" && !q && collection !== null) return Msg.Unpin()
    if (matches.length && key === "ArrowDown") return suggestions((m.active + 1) % matches.length)
    if (matches.length && key === "ArrowUp") return suggestions(m.active <= 0 ? matches.length - 1 : m.active - 1)
    const focused = matches[m.active]
    if (key === "Enter" && open) return focused ? pick(focused.collection) : Msg.Hide()
    return undefined
  }
  return h.div
    .class("relative z-40")
    .on("focusout", ({ within }) => (within ? undefined : Msg.Hide()))
    .children(
      h.div.class("panel game-field flex w-full cursor-text items-center gap-2 px-4 py-2").children(
        h.label.attr("for", "search").children(icon(h, "MagnifyingGlass", 18, "opacity-50")),
        collection !== null
          ? h.span
              .class(
                "flex max-w-[60%] min-w-0 shrink-0 items-center gap-1 rounded-lg border-2 border-ink bg-gold py-0.5 pr-1 pl-2 text-sm font-extrabold outline-none"
              )
              .children(
                collectionName(h, collection),
                h.button
                  .attr("aria-label", "Leave " + displayName(collection))
                  .class("shrink-0 cursor-pointer rounded p-0.5 transition-colors hover:bg-ink/10")
                  .on("click", Msg.Unpin())
                  .children(icon(h, "X", 12))
              )
          : undefined,
        h.input
          .attrs({
            id: "search",
            role: "combobox",
            "aria-label": "Search artifacts and collections",
            "aria-expanded": open ? "true" : "false",
            "aria-controls": open ? "collections" : undefined,
            "aria-autocomplete": "list",
            "aria-activedescendant": open && m.active >= 0 ? "suggestion-" + m.active : undefined,
            autocomplete: "off",
            maxlength: "1024",
            placeholder: collection === null ? "search files, or find a collection…" : "search this collection…"
          })
          .class("min-w-24 flex-1 bg-transparent py-0.5 font-semibold outline-none placeholder:text-ink/40")
          .value(q)
          .on("input", ({ value }) => Msg.Search({ q: value }))
          .on("click", suggestions())
          .on("focus", suggestions())
          .on("keydown", keydown, { preventDefault: true })
      ),
      open
        ? h.div.class("home-picker game-picker p-1.5").children(
            h.p
              .class("px-2.5 pt-1 pb-1.5 text-xs font-extrabold tracking-wide text-ink/50 uppercase")
              .children("collections"),
            h.div
              .attrs({ role: "listbox", id: "collections", "aria-label": "collections" })
              .class("max-h-[min(20rem,45dvh)] overflow-y-auto")
              .children(
                matches.map(({ collection: name, count: n }, i) => {
                  const picked = name === collection
                  return (m.active === i ? h.button.ref(highlighted) : h.button)
                    .key("choice:" + name)
                    .class("game-option group w-full text-left")
                    .attrs({
                      id: "suggestion-" + i,
                      role: "option",
                      "aria-selected": picked ? "true" : "false",
                      tabindex: "-1",
                      "data-highlighted": m.active === i ? "" : undefined,
                      "data-selected": picked ? "" : undefined
                    })
                    .on("mousedown", Msg.Idle(), { preventDefault: true })
                    .on("click", pick(name))
                    .children(
                      picked ? icon(h, "Check", 14, "col-start-1") : undefined,
                      collectionName(h, name, "col-start-2"),
                      h.span
                        .class(
                          "col-start-3 rounded-md border-2 border-ink bg-gold px-1.5 font-game text-xs group-data-selected:bg-cream"
                        )
                        .children(String(n))
                    )
                })
              )
          )
        : undefined
    )
}

function notice(h: View, kind: "none" | "error" | "empty") {
  const title =
    kind === "error"
      ? "couldn't load artifacts"
      : kind === "none"
        ? "no artifacts yet"
        : "nothing matches these filters"
  return h.div
    .class("panel animate-pop-in mx-auto flex max-w-xl flex-col items-center gap-3 px-6 py-8 text-center")
    .attr("role", "status")
    .children(
      kind === "error" ? floppa(h, "hiss", "h-32 w-auto") : floppa(h, "loaf", "h-28 w-auto"),
      h.p.class("font-game text-2xl").children(title),
      kind === "error"
        ? h.div.class("text-sm font-semibold text-ink/70").children("is the server and its bucket up?")
        : kind === "none"
          ? h.div
              .class("text-sm font-semibold text-ink/70")
              .children(
                h.p("set a machine up with the sloppa CLI, then ask its agent to attach screenshots to its PRs:"),
                h.a
                  .attr("href", "/machines")
                  .class("pressable game-btn tone-green game-btn-md mt-4")
                  .children(h.span.class("pressable-face").children("set up a machine"))
              )
          : undefined
    )
}

function heading(h: View, collection: string, collections: Statistics["collections"]) {
  const group = collections.find((c) => c.collection === collection)
  return h.div.class("flex flex-wrap items-center gap-x-4 gap-y-2").children(
    h.a
      .attr("href", "/")
      .class("pressable game-btn tone-cream game-btn-sm")
      .on("click", click(choose(null)), { preventDefault: true })
      .children(h.span.class("pressable-face").children(icon(h, "ArrowLeft", 16), "all collections")),
    h.h2
      .class("flex min-w-0 flex-wrap items-center gap-2")
      .children(collectionTitle(h, collection), group ? count(h, group.count) : undefined)
  )
}

interface Batch<T> {
  readonly result: AsyncResult.AsyncResult<{ at: number; total: number; rows: readonly T[] }, unknown>
}

function pages<T>(
  h: View,
  batches: readonly Batch<T>[],
  chests: boolean,
  render: (rows: readonly T[]) => UiView.Content<Message>
) {
  const first = batches[0]?.result
  if (!first || AsyncResult.isInitial(first))
    return chests
      ? chestsSkeleton(h, 8)
      : h.section
          .attrs({ "aria-busy": "true", "aria-label": "Loading artifacts" })
          .class("space-y-3")
          .children(h.div.class("skeleton h-7 w-56 rounded-lg"), slotsSkeleton(h))
  if (AsyncResult.isFailure(first)) return notice(h, "error")
  const { at, total } = first.value
  if (!total) return notice(h, chests ? "none" : "empty")
  const rows: T[] = []
  let loading = false,
    failed = false
  for (const { result } of batches) {
    if (AsyncResult.isFailure(result)) {
      failed = true
      break
    }
    if (!AsyncResult.isSuccess(result)) {
      loading = true
      break
    }
    if (result.value.at !== at) break
    rows.push(...result.value.rows)
  }
  const cursor = rows.length
  const more = chests ? chestsSkeleton(h, 4) : slotsSkeleton(h)
  return h.div.class("space-y-8 transition-opacity duration-200").children(
    render(rows),
    failed
      ? notice(h, "error")
      : loading
        ? more
        : cursor < total
          ? h.div
              .key(at + ":" + cursor)
              .attrs({ "aria-busy": "true", "aria-label": "Loading more" })
              .onMount(
                HtmlMount.OnScreen({ rootMargin: "0px 0px 100% 0px" }).pipe(
                  Mount.map((visible) => (visible ? Msg.Next({ cursor, at }) : Msg.Idle()))
                )
              )
              .children(more)
          : undefined
  )
}

function cursors(model: typeof Model.Type) {
  return [{ cursor: 0 }, ...model.more]
}

export const App = Html.component({
  name: "Artifacts",
  props: Schema.Struct({ origin: Schema.String, route: Route }),
  model: Model,
  message: Msg,
  queries: {
    stats: { query: Stats, args: () => ({}) },
    mosaic: {
      queryMany: Mosaic,
      args: ({ model }) => (showMosaic(model.route) ? cursors(model).map((query) => ({ query })) : [])
    },
    pages: {
      queryMany: Page,
      debounce: "250 millis",
      args: ({ model }) => {
        const { collection, q } = model.route
        return showMosaic(model.route)
          ? []
          : cursors(model).map((cursor) => ({
              query: { ...cursor, q: q.trim(), ...(collection === null ? {} : { collection }) }
            }))
      }
    },
    selected: {
      query: History,
      args: ({ model }) => (model.route.item && !model.selected ? { params: { name: model.route.item } } : undefined),
      dropPrevious: true
    }
  }
}).make({
  init: ({ props }) => initial(props.route),
  subscriptions: () => [back],
  update: {
    Search: ($, { q }) => {
      const route = { ...$.model.route, q }
      return $.set({ ...initial(route), popup: true }).run(Navigate.make({ route, action: "search" }))
    },
    Choose: ($, { collection }) => {
      const route = { collection, q: "", item: "" }
      return $.set(initial(route)).run(Navigate.make({ route, action: "collection" }))
    },
    Unpin: ($) => {
      const route = { ...$.model.route, collection: null }
      return $.set(initial(route)).run(Navigate.make({ route, action: "search" }))
    },
    Suggestions: ($, { active }) => {
      const next = $.set({ ...$.model, popup: true, active })
      return active < 0
        ? next
        : next.run(HtmlCommand.scrollIntoView(highlighted, () => Msg.Idle(), { block: "nearest" }))
    },
    Hide: ($) => ({ ...$.model, popup: false, active: -1 }),
    Open: ($, { item }) => {
      const route = { ...$.model.route, item: item.name }
      return $.set({ ...$.model, selected: item, route, popup: false }).run(Navigate.make({ route, action: "open" }))
    },
    Close: ($) => {
      const route = { ...$.model.route, item: "" }
      return $.set({ ...$.model, selected: null, route }).run(Navigate.make({ route, action: "close" }))
    },
    Back: ($, { route }) =>
      route.collection === $.model.route.collection && route.q === $.model.route.q
        ? { ...$.model, route, popup: false, selected: null }
        : initial(route),
    Next: ($, { cursor, at }) => {
      const more = $.model.more.filter((c) => c.at === at && c.cursor < cursor)
      return { ...$.model, more: [...more, { cursor, at }] }
    },
    Idle: ($) => $.model
  },
  view: (h, m) => {
    const { route } = m
    const { origin } = h.props
    const { stats, selected } = h.queries
    const result = AsyncResult.isSuccess(stats) ? stats.value : null
    const groups = result?.collections ?? []
    const item = m.selected ?? (AsyncResult.isSuccess(selected) ? selected.value[0] : undefined)
    return h.div.class("space-y-8").children(
      AsyncResult.isFailure(stats) ? undefined : statsRow(h, result),
      searchBar(h, m, groups),
      showMosaic(route)
        ? h.div
            .key("mosaic")
            .class("animate-rise-in")
            .children(pages(h, h.queries.mosaic, true, (rows) => mosaic(h, origin, rows, choose)))
        : h.div
            .key("list")
            .class("animate-rise-in space-y-5")
            .children(
              route.collection !== null ? heading(h, route.collection, groups) : undefined,
              pages(h, h.queries.pages, false, (rows) =>
                inventory(
                  h,
                  origin,
                  rows,
                  route.collection === null,
                  (item) => Msg.Open({ item }),
                  (item) => path({ ...route, item: item.name })
                )
              )
            ),
      item
        ? Details(h, { key: item.name, props: { origin, item }, onEmit: { Close: () => Msg.Close() } })
        : route.item && AsyncResult.isFailure(selected)
          ? notice(h, "error")
          : undefined
    )
  }
})

export function mountPublications(root: HTMLElement, origin: string) {
  const services = Layer.merge(publicationApi, TextContent.layer).pipe(Layer.provide(FetchHttpClient.layer))
  const ui = BrowserHost.mount(App, { origin, route: readRoute(location.search) }, root).pipe(Layer.provide(services))
  const fiber = Effect.runFork(Layer.launch(ui))
  return () => {
    Effect.runFork(Fiber.interrupt(fiber))
  }
}
