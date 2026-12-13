import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

export const field = "panel game-field w-full min-w-0 bg-white px-2.5 py-1.5 text-sm font-bold placeholder:text-ink/40"
export const errorText = "text-sm font-bold text-red-800"
export const sectionHeader = "flex flex-wrap items-end justify-between gap-2"
export const sectionTitle = "game-title text-2xl"

export function icon<M>(h: Html.H<M>, name: string, style = "size-3.5") {
  return h.img
    .attr("src", "/icons/" + name + ".svg")
    .attr("alt", "")
    .class("shrink-0 " + style)
}

export function button<M>(
  h: Html.H<M>,
  tone: "cream" | "green" | "blue" | "gold" | "red" = "cream",
  size: "sm" | "md" | "icon" = "sm",
  extra = ""
) {
  const sizes = { sm: "game-btn-sm", md: "game-btn-md", icon: "game-btn-icon [&>.pressable-face]:size-8" }
  return h.button.class("pressable game-btn tone-" + tone + " " + sizes[size] + " " + extra)
}

export function face<M>(h: Html.H<M>, label: string, image?: string) {
  return h.span.class("pressable-face").children(image ? icon(h, image) : undefined, label)
}

export function loading<M>(h: Html.H<M>, failed: boolean) {
  return failed
    ? h.div
        .class("panel animate-pop-in mx-auto flex max-w-xl flex-col items-center gap-3 px-6 py-8 text-center")
        .attr("role", "alert")
        .children(
          h.img.class("h-32 w-auto").attr("alt", "").attr("src", "/floppa/hiss.webp"),
          h.p.class("font-game text-2xl").children("couldn’t load this page"),
          h.a.attr("href", "").class("pressable game-btn tone-blue").children(face(h, "try again"))
        )
    : h.div
        .class("flex flex-col items-center gap-3 py-16")
        .attr("role", "status")
        .children(
          h.img.class("animate-flop-loop h-24 w-auto").attr("alt", "").attr("src", "/floppa/stare.webp"),
          h.p.class("game-title text-xl").children("loading…")
        )
}

export function confirm<M>(
  h: Html.H<M>,
  title: string,
  description: string,
  action: string,
  busy: boolean,
  error: string,
  submit: M,
  cancel: M
) {
  return h.dialog
    .modal(true)
    .class("panel animate-pop-in m-auto w-[min(26rem,92vw)] space-y-3 p-4 text-ink")
    .attr("aria-label", title)
    .on("cancel", () => (busy ? undefined : cancel))
    .children(
      h.h2.class("font-game text-xl wrap-anywhere").children(title),
      h.p.class("text-sm font-semibold text-ink/70").children(description),
      error ? h.p.class(errorText).attr("role", "alert").children(error) : undefined,
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        button(h).disabled(busy).on("click", cancel).children(face(h, "cancel")),
        button(h, "red")
          .disabled(busy)
          .on("click", submit)
          .children(face(h, busy ? "working…" : action))
      )
    )
}

const Msg = UiSchema.TaggedEnum({ Copy: {}, Copied: {}, Failed: {} })
const Copy = Command.make("CopySettingsCommand", { args: { text: Schema.String } }, ({ text }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
    Effect.match({
      onSuccess: () => Msg.Copied(),
      onFailure: () => Msg.Failed()
    })
  )
)
export const CommandBox = Html.component({
  name: "CommandBox",
  props: Schema.Struct({ text: Schema.String }),
  message: Msg,
  model: Schema.Literals(["copy", "copied!", "manual"])
}).make({
  init: () => "copy",
  update: {
    Copy: ($) => $.run(Copy.make({ text: $.props.text })),
    Copied: () => "copied!" as const,
    Failed: () => "manual" as const
  },
  view: (h, state) =>
    h.div
      .class(
        "flex max-w-full flex-wrap items-center gap-2 rounded-lg border-2 border-dashed border-ink/40 bg-cream/70 p-1.5 pl-2.5"
      )
      .children(
        h.code.class("min-w-0 flex-1 font-mono text-xs wrap-anywhere select-all").children(h.props.text),
        button(h, "blue")
          .on("click", Msg.Copy())
          .children(face(h, state === "manual" ? "copy" : state)),
        state === "manual"
          ? h.span
              .class("basis-full text-xs font-bold")
              .attr("role", "status")
              .children("select and copy the command by hand.")
          : undefined
      )
})

export const stamp = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
