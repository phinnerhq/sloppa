import * as Effect from "effect/Effect"
import { AsyncResult } from "effect/reactivity"
import * as Schema from "effect/Schema"
import { Command, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { VirtualList } from "effect/ui/kit"

import { fileUrl } from "../links.ts"
import { Summary } from "../schema.ts"
import { History, Manifest, Rollback } from "./client.ts"
import { count } from "./format.ts"
import { collectionName, icon, pullRequestUrl } from "./inventory.ts"
import { notice, preview } from "./preview.ts"
import { ago, formatSize } from "./stats.ts"

const Props = Schema.Struct({ origin: Schema.String, item: Summary })
const Link = UiSchema.TaggedEnum({
  Copy: { url: Schema.String },
  Copied: { url: Schema.String },
  Failed: { url: Schema.String }
})

const Copy = Command.make("Copy", { args: { url: Schema.String } }, ({ url }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(url)).pipe(
    Effect.match({
      onSuccess: () => Link.Copied({ url }),
      onFailure: () => Link.Failed({ url })
    })
  )
)

function face<M>(h: Html.H<M>, label: string, glyph?: string) {
  return h.span.class("pressable-face").children(glyph ? icon(h, glyph, 18) : undefined, label)
}

const small = "pressable game-btn game-btn-sm tone-cream"
export const Actions = Html.component({
  name: "Actions",
  props: Schema.Struct({ current: Schema.String, pinned: Schema.String, latest: Schema.Boolean, revision: Schema.Int }),
  model: Schema.Struct({ copied: Schema.String, manual: Schema.String }),
  message: Link
}).make({
  init: () => ({ copied: "", manual: "" }),
  update: {
    Copy: ($, { url }) => $.run(Copy.make({ url })),
    Copied: (_, { url }) => ({ copied: url, manual: "" }),
    Failed: (_, { url }) => ({ copied: "", manual: url })
  },
  view: (h, m) => {
    const { current, pinned, latest, revision } = h.props
    const copy = (url: string, label: string, hint: string, glyph: string, tone: string) =>
      h.button
        .class("pressable game-btn " + tone)
        .attr("title", hint)
        .on("click", Link.Copy({ url }))
        .children(face(h, m.copied === url ? "copied!" : label, m.copied === url ? "Check" : glyph))
    return h.div.class("grid gap-2.5").children(
      latest ? copy(current, "copy file URL", "Always opens the latest revision", "Link", "tone-green") : undefined,
      copy(pinned, "copy v" + revision + " URL", "Always opens this revision", "Browser", "tone-blue"),
      m.manual
        ? h.input
            .class("game-field w-full rounded-md border-2 border-ink p-2 font-mono text-xs")
            .attr("aria-label", "Copy this URL manually")
            .attr("readonly", "")
            .value(m.manual)
        : undefined,
      h.div.class("file-actions grid grid-cols-2 gap-2.5").children(
        h.a
          .class("pressable game-btn tone-cream")
          .attr("href", latest ? current : pinned)
          .attr("target", "_blank")
          .attr("rel", "noreferrer")
          .children(face(h, "open file", "ArrowSquareOut")),
        h.a
          .class("pressable game-btn tone-gold")
          .attr("href", pinned + "?download")
          .attr("download", "")
          .attr("rel", "noreferrer")
          .children(face(h, "download", "DownloadSimple"))
      )
    )
  }
})

function stat<M>(h: Html.H<M>, label: string, value: View.Input<M>) {
  return h.div
    .class("flex items-baseline justify-between gap-4 border-b-2 border-dashed border-ink/15 py-1.5 last:border-0")
    .children(
      h.dt.class("font-game text-sm text-ink/60").children(label),
      h.dd.class("min-w-0 truncate text-right text-sm font-extrabold").children(value)
    )
}

const Browse = UiSchema.TaggedEnum({ Select: { path: Schema.String }, Filter: { q: Schema.String } })
export const Files = Html.component({
  name: "Files",
  props: Schema.Struct({ ...Props.fields, latest: Schema.Boolean }),
  model: Schema.Struct({ path: Schema.String, q: Schema.String }),
  message: Browse,
  queries: {
    manifest: {
      query: Manifest,
      args: ({ props: { item } }) => ({ params: { name: item.name, revision: item.revision } }),
      dropPrevious: true
    }
  }
}).make({
  init: ({ props }) => ({ path: props.item.entrypoint, q: "" }),
  update: {
    Select: ($, { path }) => ({ ...$.model, path }),
    Filter: ($, { q }) => ({ ...$.model, q })
  },
  view: (h, m) => {
    const data = h.queries.manifest
    if (!AsyncResult.isSuccess(data)) {
      return h.div
        .class("panel animate-pop-in")
        .children(
          AsyncResult.isFailure(data)
            ? notice(h, "couldn’t load files. reopen this revision to retry.", "hiss")
            : notice(h, "loading files…", "stare")
        )
    }
    const { origin, item, latest } = h.props
    const file = data.value.find((f) => f.path === m.path) ?? data.value[0]
    if (!file) return h.div.class("panel").children(notice(h, "this revision has no files", "loaf"))
    const pr = pullRequestUrl(item.collection)
    const needle = m.q.trim().toLowerCase()
    const files = needle ? data.value.filter((f) => f.path.toLowerCase().includes(needle)) : data.value
    const current = fileUrl(origin, item.name, null, file.path)
    const pinned = fileUrl(origin, item.name, item.revision, file.path)
    return h.div.class("grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_300px]").children(
      h.div
        .class("panel animate-rise-in overflow-hidden")
        .key(pinned)
        .children(preview(h, file, pinned)),
      h.aside.class("min-w-0 space-y-5").children(
        h.div
          .class("panel animate-rise-in space-y-4 p-4")
          .children(
            h.h1.class("font-game text-2xl leading-tight break-all").children(file.path),
            h.dl.children(
              stat(
                h,
                "Collection",
                pr
                  ? h.a
                      .class("flex justify-end text-sky-deep hover:underline")
                      .attr("href", pr)
                      .attr("target", "_blank")
                      .attr("rel", "noreferrer")
                      .children(collectionName(h, item.collection))
                  : collectionName(h, item.collection)
              ),
              stat(h, "Type", h.code.class("font-mono text-xs").attr("title", file.type).children(file.type)),
              stat(h, "Size", formatSize(file.size)),
              stat(
                h,
                "Uploaded",
                h.time
                  .attr("datetime", item.updated)
                  .attr("title", new Date(item.updated).toLocaleString())
                  .children(ago(item.updated, false))
              )
            ),
            Actions(h, { key: pinned, props: { current, pinned, revision: item.revision, latest } }),
            file.type.startsWith("text/html")
              ? h.p
                  .class("text-center text-xs font-bold text-ink/70")
                  .children(
                    new URL(origin).pathname === "/"
                      ? "Preview is sandboxed. Open the site to use browser storage."
                      : "This site is sandboxed. Browser storage is disabled."
                  )
              : undefined
          ),
        data.value.length > 1
          ? h.section.class("panel animate-rise-in space-y-3 p-3").children(
              h.div
                .class("game-field flex items-center gap-2 rounded-lg border-2 border-ink bg-white px-2.5 py-1.5")
                .children(
                  icon(h, "MagnifyingGlass", 16),
                  h.input
                    .class("w-full min-w-0 text-sm font-bold outline-none")
                    .attr("type", "search")
                    .attr("aria-label", "Filter files")
                    .attr("placeholder", "filter files…")
                    .value(m.q)
                    .on("input", ({ value }) => Browse.Filter({ q: value }))
                ),
              files.length === 0
                ? h.p.class("py-2 text-center font-game text-ink/60").children("no matching files")
                : VirtualList(h, {
                    key: m.q,
                    props: { count: files.length, itemSize: 40, initialCount: 12, overscan: 3 },
                    view: (v) =>
                      v
                        .viewport(
                          h.div.class("max-h-[200px] overflow-y-auto overscroll-contain").attr("aria-label", "Files")
                        )
                        .children(
                          v.list(h.ul.class("paths")).children(
                            v.items.map((index) => {
                              const f = files[index]
                              if (!f) return undefined
                              return v.item({ element: h.li.key(f.path), index }).children(
                                h.button
                                  .class(
                                    "h-full w-full cursor-pointer truncate rounded-lg border-2 border-transparent px-2.5 text-left font-mono text-xs font-bold hover:bg-ink/8 aria-pressed:border-ink aria-pressed:bg-gold"
                                  )
                                  .attr("title", f.path)
                                  .attr("aria-pressed", f.path === file.path ? "true" : "false")
                                  .on("click", Browse.Select({ path: f.path }))
                                  .children(f.path)
                              )
                            })
                          )
                        )
                  })
            )
          : undefined
      )
    )
  }
})

const Close = UiSchema.TaggedEnum({ Close: {} })
const Msg = UiSchema.TaggedEnum({
  Close: {},
  Browse: { item: Schema.NullOr(Summary) },
  History: {},
  Confirm: { revision: Schema.Int, base: Schema.Int },
  Cancel: {},
  Rollback: {},
  Restored: {},
  Failed: { conflict: Schema.Boolean }
})
const initial = { history: false, selected: null, confirm: null, message: "" }

function revisionSummary(h: Html.H<typeof Msg.Type>, selected: Summary, active: boolean) {
  return h.div.class("mt-2 text-sm font-extrabold").children(
    h.span(
      "v" +
        selected.revision +
        (active ? " · Current" : " · Previous") +
        " · " +
        count(selected.count) +
        " · " +
        formatSize(selected.size)
    ),
    active
      ? undefined
      : h.button
          .class("ml-2 cursor-pointer underline")
          .on("click", Msg.Browse({ item: null }))
          .children("View current")
  )
}

function revisionRow(h: Html.H<typeof Msg.Type>, item: Summary, latest: Summary, pending: boolean) {
  return h.div
    .class(
      "flex items-center justify-between gap-3 border-b-2 border-dashed border-ink/15 pb-3 last:border-0 last:pb-0"
    )
    .key(String(item.revision))
    .children(
      h.button
        .class("min-w-0 cursor-pointer text-left hover:text-sky-deep")
        .disabled(pending)
        .on("click", Msg.Browse({ item: item === latest ? null : item }))
        .children(
          h.strong
            .class("block font-game text-lg font-normal")
            .children("v" + item.revision + (item === latest ? " · Current" : "")),
          h.small
            .class("block text-xs font-bold text-ink/70")
            .children(
              new Date(item.updated).toLocaleString() + " · " + count(item.count) + " · " + formatSize(item.size)
            )
        ),
      item !== latest
        ? h.button
            .class(small)
            .disabled(pending)
            .on("click", Msg.Confirm({ base: latest.revision, revision: item.revision }))
            .children(face(h, "Restore v" + item.revision))
        : undefined
    )
}

export function restore(name: string, payload: { base: number; revision: number }) {
  const request = Rollback.make({ params: { name }, payload })
  return Command.match(request, {
    onSuccess: () => Msg.Restored(),
    onFailure: (error) => Msg.Failed({ conflict: error.status === 409 })
  }).pipe(Command.afterRefetch("5 seconds"))
}

export const Details = Html.component({
  name: "Details",
  props: Props,
  model: Schema.Struct({
    history: Schema.Boolean,
    selected: Schema.NullOr(Summary),
    confirm: Schema.NullOr(Schema.Struct({ revision: Schema.Int, base: Schema.Int })),
    message: Schema.String
  }),
  events: Close,
  message: Msg,
  queries: { history: { query: History, args: ({ props }) => ({ params: { name: props.item.name } }) } }
}).make({
  init: () => initial,
  update: {
    Close: ($) => $.emit(Close.Close()),
    History: () => ({ ...initial, history: true }),
    Browse: (_, { item }) => ({ ...initial, selected: item }),
    Confirm: ($, { base, revision }) => ({ ...$.model, confirm: { base, revision }, message: "" }),
    Cancel: ($) => ({ ...$.model, confirm: null }),
    Rollback: ($) => {
      if (!$.model.confirm) return $.model
      return $.run(restore($.props.item.name, $.model.confirm))
    },
    Restored: () => ({ ...initial, message: "Restored as a new revision." }),
    Failed: (_, { conflict }) => ({
      ...initial,
      history: true,
      message: conflict
        ? "A newer revision was published. Review it before restoring."
        : "Couldn’t restore. Check the latest revision and try again."
    })
  },
  view: (h, m) => {
    const history = h.queries.history
    const revisions = AsyncResult.isSuccess(history) ? history.value : []
    const latest = revisions[0] ?? h.props.item
    const selected = m.selected ?? latest
    const active = selected.revision === latest.revision
    const pending = h.isRunning(Rollback)
    return h.dialog
      .class("publication-details")
      .modal(true)
      .attr("aria-label", latest.name)
      .on("cancel", Msg.Close())
      .children(
        h.div.class("mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-6").children(
          h.div.class("flex flex-wrap items-center justify-between gap-x-3 gap-y-4").children(
            h.button
              .class(small)
              .attr("aria-label", "Back to publications")
              .on("click", Msg.Close())
              .children(face(h, "all artifacts", "ArrowLeft")),
            h.div
              .class("order-last w-full min-w-0 text-center sm:order-none sm:w-auto sm:flex-1")
              .children(
                h.h2.class("game-title truncate text-3xl").attr("title", latest.name).children(latest.name),
                m.history ? undefined : revisionSummary(h, selected, active)
              ),
            h.button
              .class("pressable game-btn game-btn-sm tone-gold")
              .disabled(pending)
              .on("click", m.history ? Msg.Browse({ item: null }) : Msg.History())
              .children(face(h, m.history ? "Files" : "History", m.history ? "Browser" : "ArrowsClockwise"))
          ),
          m.message
            ? h.p
                .class("panel animate-pop-in bg-gold px-4 py-2 text-center font-game")
                .attr("role", "status")
                .children(m.message)
            : undefined,
          m.history
            ? h.div.class("panel animate-rise-in mx-auto max-w-2xl space-y-3 p-4 sm:p-6").children(
                h.h3.class("font-game text-2xl").children("Revision history"),
                m.confirm
                  ? h.div
                      .class(
                        "sticky top-2 z-10 flex flex-wrap items-center justify-end gap-2 rounded-lg border-2 border-ink bg-gold p-3"
                      )
                      .children(
                        h.p
                          .class("w-full text-sm font-extrabold")
                          .children(
                            "Restore v" +
                              m.confirm.revision +
                              " as a new revision? This replaces v" +
                              m.confirm.base +
                              " at the current link."
                          ),
                        h.button.class(small).disabled(pending).on("click", Msg.Cancel()).children(face(h, "Cancel")),
                        h.button
                          .class("pressable game-btn game-btn-sm tone-green")
                          .disabled(pending)
                          .on("click", Msg.Rollback())
                          .children(face(h, pending ? "Restoring…" : "Confirm restore"))
                      )
                  : undefined,
                !revisions.length
                  ? AsyncResult.isFailure(history)
                    ? notice(h, "couldn’t load history. try reopening the publication.", "hiss")
                    : notice(h, "loading history…", "stare")
                  : undefined,
                revisions.map((item) => revisionRow(h, item, latest, pending))
              )
            : Files(h, {
                key: String(selected.revision),
                props: { origin: h.props.origin, item: selected, latest: active }
              })
        )
      )
  }
})
