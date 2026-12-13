import * as Effect from "effect/Effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import * as Schema from "effect/Schema"
import { Query, UiSchema } from "effect/ui"
import { Html, Markdown, MarkdownParser } from "effect/ui/html"

import type { Entry } from "../schema.ts"
import { icon } from "./inventory.ts"

// Only fetch small text previews. The URL is immutable, including on the latest revision.
export class TextContent extends Query.Service<TextContent>()("Dashboard/Text", {
  args: { url: Schema.String },
  success: Schema.String,
  error: Schema.String,
  staleTime: "Infinity",
  idleTimeToLive: "1 minute"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      return ({ url }) =>
        client.get(url).pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.flatMap((response) => response.text),
          Effect.mapError(() => "Couldn’t load the preview. Open the file directly to try again.")
        )
    })
  )
}

function markdown<M>(h: Html.H<M>, text: string, url: string) {
  const { document } = MarkdownParser.parseMarkdownLenient(text)
  return Markdown.view(h, document, {
    views: {
      Link: (html, link, children) => {
        const dest = URL.parse(link.url, url)
        return dest && ["http:", "https:", "mailto:", "tel:"].includes(dest.protocol)
          ? html.a.attr("href", dest.href).attr("target", "_blank").attr("rel", "noreferrer").children(children)
          : html.span.children(children)
      },
      Image: (html, image) => {
        const src = URL.parse(image.url, url)
        return src && src.origin === new URL(url).origin
          ? html.img.attr("alt", image.alt).attr("src", src.href).attr("referrerpolicy", "no-referrer")
          : html.span(image.alt)
      }
    }
  }).class("prose")
}

const Toggle = UiSchema.TaggedEnum({ Toggle: {} })
export const TextPreview = Html.component({
  name: "TextPreview",
  props: Schema.Struct({ url: Schema.String, markdown: Schema.Boolean }),
  model: Schema.Boolean,
  message: Toggle,
  queries: { text: { query: TextContent, args: ({ props }) => ({ url: props.url }), dropPrevious: true } }
}).make({
  init: () => false,
  update: ($) => !$.model,
  view: (h, raw) => {
    const text = h.queries.text
    if (!AsyncResult.isSuccess(text)) {
      return AsyncResult.isFailure(text)
        ? notice(h, "couldn’t load this file", "hiss")
        : notice(h, "loading file…", "stare")
    }
    return h.div.children(
      h.props.markdown
        ? h.div.class("flex justify-end border-b-2 border-ink/15 bg-belly px-3 py-2").children(
            h.button
              .class("pressable game-btn game-btn-sm tone-cream")
              .on("click", Toggle.Toggle())
              .children(
                h.span
                  .class("pressable-face")
                  .children(icon(h, raw ? "Browser" : "Code", 16), raw ? "Rendered" : "Source")
              )
          )
        : undefined,
      h.props.markdown && !raw
        ? markdown(h, text.value, h.props.url)
        : h.pre
            .class(
              "max-h-[70vh] overflow-auto bg-[#1d2433] p-5 font-mono text-[13px] leading-relaxed whitespace-pre-wrap text-[#e8edf6] wrap-anywhere"
            )
            .children(text.value)
    )
  }
})

export function notice<M>(h: Html.H<M>, title: string, mood: "loaf" | "stare" | "hiss") {
  return h.div
    .class("mx-auto flex max-w-xl flex-col items-center gap-3 px-6 py-8 text-center")
    .attr("role", "status")
    .children(
      h.img
        .class(mood === "stare" ? "h-24 w-auto animate-flop-loop" : "h-28 w-auto")
        .attr("src", "/floppa/" + mood + ".webp")
        .attr("alt", ""),
      h.p.class("font-game text-2xl").children(title)
    )
}

const Zoom = UiSchema.TaggedEnum({ Open: {}, Close: {}, Toggle: {} })
export const ImagePreview = Html.component({
  name: "ImagePreview",
  props: Schema.Struct({ url: Schema.String, path: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean, zoom: Schema.Boolean }),
  message: Zoom
}).make({
  init: () => ({ open: false, zoom: false }),
  update: {
    Open: () => ({ open: true, zoom: false }),
    Close: () => ({ open: false, zoom: false }),
    Toggle: ($) => ({ open: true, zoom: !$.model.zoom })
  },
  view: (h, model) => {
    const { path, url } = h.props
    return h.div.children(
      h.button
        .class(
          "checkerboard relative flex aspect-4/3 max-h-[70vh] w-full cursor-zoom-in items-center justify-center p-4"
        )
        .attr("aria-label", "Enlarge " + path)
        .on("click", Zoom.Open())
        .children(h.img.class("max-h-full max-w-full object-contain").attr("src", url).attr("alt", path)),
      model.open
        ? h.dialog
            .class("image-lightbox")
            .modal(true)
            .attr("aria-label", path)
            .on("cancel", Zoom.Close())
            .children(
              h.div.class("flex min-h-full w-max min-w-full p-6").children(
                h.button
                  .class(model.zoom ? "checkerboard m-auto cursor-zoom-out" : "checkerboard m-auto cursor-zoom-in")
                  .attr("aria-label", model.zoom ? "Fit image" : "Actual size")
                  .on("click", Zoom.Toggle())
                  .children(
                    h.img
                      .class(model.zoom ? "max-w-none" : "max-h-[calc(100dvh-3rem)] max-w-[calc(100vw-3rem)]")
                      .attr("src", url)
                      .attr("alt", path)
                  ),
                h.button
                  .class("pressable game-btn game-btn-icon tone-cream fixed top-4 right-4")
                  .attr("aria-label", "Close image")
                  .on("click", Zoom.Close())
                  .children(h.span.class("pressable-face").children(icon(h, "X", 18)))
              )
            )
        : undefined
    )
  }
})

export function preview<M>(h: Html.H<M>, file: Entry, url: string) {
  const type = file.type.split(";")[0]?.trim().toLowerCase() ?? ""
  if (type === "text/html" || type === "application/pdf") {
    const frame = h.iframe
      .key(url)
      .class("block h-[50vh] w-full bg-white sm:h-[70vh]")
      .attr("title", file.path)
      .attr("referrerpolicy", "no-referrer")
    return (type === "text/html" ? frame.attr("sandbox", "allow-scripts") : frame).attr("src", url)
  }
  if (type.startsWith("image/")) return ImagePreview(h, { key: url, props: { url, path: file.path } })
  if (type.startsWith("video/"))
    return h.video
      .key(url)
      .class("aspect-video max-h-[70vh] w-full bg-black")
      .attr("controls", "")
      .attr("preload", "metadata")
      .attr("src", url)
  if (type.startsWith("audio/"))
    return h.div
      .class("p-8")
      .children(h.audio.key(url).class("w-full").attr("controls", "").attr("preload", "metadata").attr("src", url))
  const md = type === "text/markdown" || /\.(md|markdown)$/iu.test(file.path)
  if (md || type.startsWith("text/") || /^application\/(?:[\w.+-]+\+)?(?:json|javascript|xml)$/u.test(type)) {
    if (file.size > 512 * 1024) return notice(h, "too large to preview (512 KiB limit)", "loaf")
    return TextPreview(h, { key: url, props: { url, markdown: md } })
  }
  return notice(h, "no preview for this file type", "loaf")
}
