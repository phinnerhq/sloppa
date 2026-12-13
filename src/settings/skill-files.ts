import { AsyncResult } from "effect/reactivity"
import * as Schema from "effect/Schema"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

import { Contents } from "./client.ts"

function readFile(content: string) {
  if (content.length > 700_000) return "This file is too large to preview."
  try {
    const bytes = Uint8Array.from(atob(content), (ch) => ch.charCodeAt(0))
    if (!bytes.includes(0)) return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    // Skill bundles can contain binary assets.
  }
  return "Binary file"
}

const Msg = UiSchema.TaggedEnum({ Choose: { path: Schema.String } })
export const SkillFiles = Html.component({
  name: "Skill files",
  props: Schema.Struct({ name: Schema.String }),
  message: Msg,
  model: Schema.String,
  queries: { contents: { query: Contents, args: ({ props }) => ({ params: { id: props.name } }), dropPrevious: true } }
}).make({
  init: () => "SKILL.md",
  update: { Choose: (_, { path }) => path },
  view: (h, path) => {
    const data = h.queries.contents
    const files = AsyncResult.isSuccess(data) ? data.value.files : []
    const file = files.find((f) => f.path === path)
    if (!file)
      return h.p
        .class("text-xs font-bold text-ink/55")
        .attr("role", "status")
        .children(AsyncResult.isInitial(data) ? "loading files…" : "couldn’t load its files. reopen to try again.")
    return h.div.class("grid min-w-0 gap-3 md:grid-cols-[14rem_minmax(0,1fr)]").children(
      h.ul.class("max-h-48 min-w-0 space-y-0.5 overflow-auto text-xs md:max-h-96").children(
        files.map((f) =>
          h.li.key(f.path).children(
            h.button
              .class(
                "w-full cursor-pointer truncate rounded px-2 py-1 text-left font-mono " +
                  (f.path === path ? "bg-gold font-bold" : "hover:bg-ink/5")
              )
              .attr("title", f.path)
              .attr("aria-pressed", f.path === path ? "true" : "false")
              .on("click", Msg.Choose({ path: f.path }))
              .children(f.path + (f.executable ? " *" : ""))
          )
        )
      ),
      h.pre
        .key(path)
        .attr("tabindex", "0")
        .class(
          "max-h-96 min-w-0 overflow-auto rounded-lg border-2 border-ink/20 bg-white p-3 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap"
        )
        .children(readFile(file.content))
    )
  }
})
