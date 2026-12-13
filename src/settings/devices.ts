import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { AsyncResult } from "effect/reactivity"
import * as Schema from "effect/Schema"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

import { SetupLink } from "../contract/auth.ts"
import { Live, Stop, Machines, Setup, Revoke } from "./client.ts"
import { CommandBox, button, face, icon, confirm, loading, stamp, errorText } from "./controls.ts"

const Target = Schema.Struct({ id: Schema.String, name: Schema.String })
const Actions = {
  Ask: Target.fields,
  Cancel: {},
  Confirm: {},
  Done: {},
  Failed: { message: Schema.String }
}
const initial = { target: null, error: "" }
const Decision = { target: Schema.NullOr(Target), error: Schema.String }
const PreviewMsg = UiSchema.TaggedEnum(Actions)
export const Previews = Html.component({
  name: "Previews",
  model: Schema.Struct(Decision),
  message: PreviewMsg,
  queries: { live: { query: Live, args: () => ({}) } }
}).make({
  init: () => initial,
  update: {
    Ask: (_, { id, name }) => ({ target: { id, name }, error: "" }),
    Cancel: () => initial,
    Confirm: ($) =>
      $.model.target
        ? $.run(
            Command.match(Stop.make({ params: { id: $.model.target.id } }), {
              onSuccess: () => PreviewMsg.Done(),
              onFailure: () => PreviewMsg.Failed({ message: "Couldn’t stop the preview. It may have already ended." })
            })
          )
        : $.model,
    Done: () => initial,
    Failed: ($, { message }) => ({ ...$.model, error: message })
  },
  view: (h, m) => {
    const data = h.queries.live
    const list = Option.getOrUndefined(AsyncResult.value(data))?.previews
    if (!list) return loading(h, AsyncResult.isFailure(data))
    return h.section.class("game-picker animate-pop-in mx-auto w-full max-w-lg space-y-3 p-4").children(
      h.div.children(
        h.h1.class("font-game text-xl").children("live previews"),
        h.p
          .class("text-sm font-semibold text-ink/70")
          .children("dev servers your agents are sharing. each lives as long as its command or until it expires.")
      ),
      AsyncResult.isFailure(data)
        ? h.p.class(errorText).attr("role", "alert").children("couldn’t refresh. these previews may have changed.")
        : undefined,
      list.length
        ? h.ul.class("divide-y-2 divide-dashed divide-ink/15").children(
            list.map((item) =>
              h.li
                .key(item.id)
                .class("flex items-start gap-3 py-2")
                .children(
                  h.span
                    .class("relative mt-1.5 flex size-2.5 shrink-0")
                    .attr("aria-hidden", "true")
                    .children(
                      h.span
                        .class(
                          "absolute inline-flex size-full motion-safe:animate-ping rounded-full bg-cash opacity-50"
                        )
                        .children(),
                      h.span.class("relative inline-flex size-2.5 rounded-full border border-ink bg-cash").children()
                    ),
                  h.div.class("min-w-0 flex-1 space-y-0.5").children(
                    h.a
                      .attr("href", item.url)
                      .attr("target", "_blank")
                      .attr("rel", "noreferrer")
                      .attr("title", item.url)
                      .class("flex min-w-0 items-center gap-1 text-sm font-extrabold hover:text-sky-deep")
                      .children(
                        item.protected
                          ? icon(h, "LockSimpleIcon", "size-[13px]").attr("alt", "password protected")
                          : undefined,
                        h.span.class("truncate").children(new URL(item.url).host),
                        icon(h, "ArrowSquareOutIcon", "size-[13px] opacity-60")
                      ),
                    h.p
                      .class("truncate font-mono text-[11px] text-ink/75")
                      .children(item.label + " · port " + item.port),
                    h.p
                      .class("text-[11px] font-bold text-ink/55")
                      .children(
                        (item.expiresAt === null ? "never expires" : "expires " + stamp(item.expiresAt)) +
                          " · " +
                          item.requests.toLocaleString() +
                          " requests · " +
                          item.connections.toLocaleString() +
                          " open"
                      )
                  ),
                  button(h, "cream", "icon")
                    .attr("aria-label", "Stop " + item.label)
                    .attr("title", "Stop it, and its dev server")
                    .on("click", PreviewMsg.Ask({ id: item.id, name: item.label }))
                    .children(face(h, "", "StopFillIcon"))
                )
            )
          )
        : h.p
            .class("text-xs font-bold text-ink/55")
            .children("nothing running. an agent shares a dev server with the command below, until it stops."),
      CommandBox(h, { props: { text: "sloppa preview run -- bun run dev" } }),
      m.target
        ? confirm(
            h,
            "stop " + m.target.name + "?",
            "this disconnects everyone using the preview.",
            "stop preview",
            h.isRunning(Stop),
            m.error,
            PreviewMsg.Confirm(),
            PreviewMsg.Cancel()
          )
        : undefined
    )
  }
})

const MachineMsg = UiSchema.TaggedEnum({
  ...Actions,
  Setup: {},
  Link: SetupLink.fields,
  Copy: {},
  Copied: {}
})
const CopySetup = Command.make("CopySetup", { args: { command: Schema.String } }, ({ command }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(command)).pipe(
    Effect.match({
      onSuccess: () => MachineMsg.Copied(),
      onFailure: () => MachineMsg.Failed({ message: "Select the command above and copy it manually." })
    })
  )
)
const setupCommand = (url: string) => "sloppa setup '" + url.replaceAll("'", "'\\''") + "'"
export const Devices = Html.component({
  name: "Machines",
  message: MachineMsg,
  model: Schema.Struct({ ...Decision, link: Schema.NullOr(SetupLink), copied: Schema.Boolean }),
  queries: { list: { query: Machines, args: () => ({}) } }
}).make({
  init: () => ({ ...initial, link: null, copied: false }),
  update: {
    Ask: ($, { id, name }) => ({ ...$.model, target: { id, name }, error: "" }),
    Cancel: () => ({ ...initial, link: null, copied: false }),
    Confirm: ($) =>
      $.model.target
        ? $.run(
            Command.match(Revoke.make({ params: { id: $.model.target.id } }), {
              onSuccess: () => MachineMsg.Done(),
              onFailure: () => MachineMsg.Failed({ message: "Couldn’t revoke access. Try again." })
            })
          )
        : $.model,
    Done: () => ({ ...initial, link: null, copied: false }),
    Failed: ($, { message }) => ({ ...$.model, error: message }),
    Setup: ($) =>
      $.evolve({ error: "" }).run(
        Command.match(Setup.make({}), {
          onSuccess: ({ url, expiresAt }) => MachineMsg.Link({ url, expiresAt }),
          onFailure: () => MachineMsg.Failed({ message: "Couldn’t create a setup link. Try again." })
        })
      ),
    Link: ($, { url, expiresAt }) => ({ ...$.model, link: { url, expiresAt }, copied: false }),
    Copy: ($) => ($.model.link ? $.run(CopySetup.make({ command: setupCommand($.model.link.url) })) : $.model),
    Copied: ($) => ({ ...$.model, copied: true })
  },
  view: (h, m) => {
    const data = h.queries.list
    const list = Option.getOrUndefined(AsyncResult.value(data))?.machines
    if (!list) return loading(h, AsyncResult.isFailure(data))
    const error = m.error ? h.p.class(errorText).attr("role", "alert").children(m.error) : undefined
    const command = m.link ? setupCommand(m.link.url) : ""
    const secret = command.lastIndexOf("#")
    return h.section.class("game-picker animate-pop-in mx-auto w-full max-w-lg space-y-4 p-4 text-left").children(
      h.div.children(
        h.h1.class("font-game text-xl").children("connect a machine"),
        h.p
          .class("text-sm font-semibold text-ink/70")
          .children("run the setup command on the machine you want to connect, or paste it into an agent with a shell.")
      ),
      !m.link
        ? button(h, "green", "md", "w-full")
            .attr("aria-label", "Add machine")
            .disabled(h.isRunning(Setup))
            .on("click", MachineMsg.Setup())
            .children(face(h, h.isRunning(Setup) ? "making one…" : "make a setup command"))
        : h.div.class("space-y-2").children(
            h.div.class("flex items-center justify-between gap-3").children(
              h.h2.class("font-game text-lg").children("setup command"),
              button(h, "blue")
                .attr("aria-label", "Copy command")
                .on("click", MachineMsg.Copy())
                .children(face(h, m.copied ? "copied!" : "copy"))
            ),
            h.pre
              .class(
                "rounded-lg border-2 border-ink bg-white px-2.5 py-1.5 font-mono text-xs wrap-anywhere whitespace-pre-wrap select-all"
              )
              .children(
                command.slice(0, secret + 1),
                h.span
                  .class("blur-[4px] transition-[filter] duration-200 hover:blur-none focus:blur-none")
                  .attr("tabindex", "0")
                  .children(command.slice(secret + 1, -1)),
                "'"
              ),
            h.div
              .class("flex items-center justify-between gap-3 text-xs font-bold text-ink/60")
              .children(
                h.p("works once, until " + stamp(m.link.expiresAt) + ". keep it private."),
                button(h).on("click", MachineMsg.Cancel()).children(face(h, "close"))
              )
          ),
      !m.target ? error : undefined,
      h.div.class("space-y-1.5").children(
        h.h2.class("font-game text-lg").children("machines"),
        AsyncResult.isFailure(data)
          ? h.p.class(errorText).attr("role", "alert").children("couldn’t refresh the machine list.")
          : undefined,
        list.length
          ? h.ul.class("divide-y-2 divide-dashed divide-ink/15").children(
              list.map((machine) =>
                h.li
                  .key(machine.id)
                  .class("flex items-center gap-3 py-1.5")
                  .children(
                    icon(h, "RobotIcon", "size-[18px] opacity-50"),
                    h.div
                      .class("min-w-0 flex-1")
                      .children(
                        h.p
                          .class("truncate text-sm leading-5 font-extrabold")
                          .attr("title", machine.name)
                          .children(machine.name),
                        h.p
                          .class("text-[11px] font-bold text-ink/55")
                          .children("added " + stamp(machine.createdAt) + " · " + machine.id.slice(0, 8))
                      ),
                    button(h, "cream", "icon")
                      .attr("aria-label", "Revoke " + machine.name)
                      .attr("title", "Revoke its token")
                      .on("click", MachineMsg.Ask({ id: machine.id, name: machine.name }))
                      .children(face(h, "", "XIcon"))
                  )
              )
            )
          : h.p.class("text-xs font-bold text-ink/55").children("none yet. they show up here as they’re set up.")
      ),
      m.target
        ? confirm(
            h,
            "revoke " + m.target.name + "?",
            "this removes CLI access and the machine’s own instructions. to reconnect it, create a new setup command.",
            "revoke access",
            h.isRunning(Revoke),
            m.error,
            MachineMsg.Confirm(),
            MachineMsg.Cancel()
          )
        : undefined
    )
  }
})
