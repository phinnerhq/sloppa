import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { AsyncResult } from "effect/reactivity"
import * as Schema from "effect/Schema"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"

import { Agents, services } from "./client.ts"
import { CommandBox, icon, loading, sectionHeader, sectionTitle, stamp, errorText } from "./controls.ts"
import { Devices, Previews } from "./devices.ts"
import { Instructions } from "./instructions.ts"
import { Skills } from "./skills.ts"

const AgentPage = Html.component({
  name: "Agents",
  message: UiSchema.TaggedEnum({}),
  model: Schema.Null,
  queries: { overview: { query: Agents, args: () => ({}) } }
}).make({
  init: () => null,
  update: () => null,
  view: (h) => {
    const data = h.queries.overview
    const info = Option.getOrUndefined(AsyncResult.value(data))
    if (!info) return loading(h, AsyncResult.isFailure(data))
    const { machines } = info
    return h.div.class("space-y-10").children(
      h.div
        .class("space-y-1")
        .children(
          h.h1.class("game-title text-4xl").children("agents"),
          h.p
            .class("max-w-2xl text-sm font-semibold text-ink")
            .children(
              "instructions and skills for every machine’s agents. edit them here, then run ",
              h.code.class("rounded bg-cream/80 px-1 font-mono").children("sloppa agents sync"),
              " on a machine to bring them over."
            )
        ),
      AsyncResult.isFailure(data)
        ? h.p
            .class("panel px-4 py-3 " + errorText)
            .attr("role", "alert")
            .children("couldn’t refresh. save your drafts before reloading.")
        : undefined,
      h.section.class("space-y-3").children(
        h.div
          .class(sectionHeader)
          .children(
            h.h2.class(sectionTitle).children("machines"),
            CommandBox(h, { props: { text: "sloppa agents sync" } })
          ),
        machines.length
          ? h.ul.class("grid gap-3 sm:grid-cols-2 lg:grid-cols-3").children(
              machines.map((machine) => {
                const sync = machine.lastSync
                const behind = sync && sync.fingerprint !== machine.fingerprint
                const problems = sync?.problems.length
                const label = !sync
                  ? "never synced"
                  : behind
                    ? "needs a sync"
                    : problems
                      ? "synced, with problems"
                      : "in sync"
                const tone = !sync ? "bg-ink/25" : behind ? "bg-gold" : problems ? "bg-danger" : "bg-cash"
                return h.li
                  .key(machine.machineId)
                  .class("panel min-w-0 space-y-1 px-4 py-3")
                  .children(
                    h.div.class("flex items-center gap-2").children(
                      h.span
                        .class("size-3 shrink-0 rounded-full border-2 border-ink " + tone)
                        .attr("aria-hidden", "true")
                        .children(),
                      h.p
                        .class("min-w-0 flex-1 truncate font-game text-lg")
                        .attr("title", machine.name)
                        .children(machine.name)
                    ),
                    h.p
                      .class("text-xs font-bold text-ink/65")
                      .children(
                        label,
                        sync ? " · last " + stamp(sync.at) + (sync.cliVersion ? " · CLI " + sync.cliVersion : "") : ""
                      ),
                    sync?.problems.map((problem) =>
                      h.p
                        .class("flex gap-1 pt-1 text-xs font-semibold text-red-800 wrap-anywhere")
                        .children(icon(h, "WarningIcon", "size-3"), problem)
                    )
                  )
              })
            )
          : h.p
              .class("panel px-4 py-3 text-sm font-semibold text-ink/70")
              .children(
                "no machines yet. ",
                h.a.attr("href", "/machines").class("underline").children("set one up"),
                ", then run ",
                h.code.class("font-mono").children("sloppa agents sync"),
                " on it."
              )
      ),
      Instructions(h, { key: "instructions", props: info }),
      Skills(h, { key: "skills", props: info })
    )
  }
})

export function mountSettings(root: HTMLElement, section: "agents" | "previews" | "machines") {
  const app: Layer.Layer<never, never, Layer.Success<typeof services>> = section === "agents"
    ? BrowserHost.mount(AgentPage, {}, root)
    : section === "previews"
      ? BrowserHost.mount(Previews, {}, root)
      : BrowserHost.mount(Devices, {}, root)
  const fiber = Effect.runFork(Layer.launch(app.pipe(Layer.provide(services))))
  const warn = (event: BeforeUnloadEvent) => {
    if (root.querySelector('[data-unsaved="true"]')) event.preventDefault()
  }
  if (section === "agents") window.addEventListener("beforeunload", warn)
  return () => {
    window.removeEventListener("beforeunload", warn)
    Effect.runFork(Fiber.interrupt(fiber))
  }
}
