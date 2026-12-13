import * as Schema from "effect/Schema"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

import { Overview } from "../agents/model.ts"
import { SaveShared, SaveMachine } from "./client.ts"
import { button, icon, field, sectionTitle, errorText } from "./controls.ts"

const EditorMsg = UiSchema.TaggedEnum({
  Choose: { id: Schema.String },
  Edit: { content: Schema.String },
  Save: {},
  Saved: {},
  Failed: { id: Schema.String },
  Refresh: {}
})
const EditorModel = Schema.Struct({
  active: Schema.String,
  drafts: Schema.Record(Schema.String, Schema.String),
  error: Schema.String
})
const shared = "shared"
function stored(info: Overview, key: string) {
  return key === shared ? info.instructions : info.machines.find((m) => m.machineId === key)?.instructions
}

export const Instructions = Html.component({
  name: "Instructions",
  props: Overview,
  model: EditorModel,
  message: EditorMsg
}).make({
  init: () => ({ active: shared, drafts: {}, error: "" }),
  onPropsChange: () => EditorMsg.Refresh(),
  update: {
    Choose: ($, { id }) => ({ ...$.model, active: id, error: "" }),
    Edit: ($, { content }) => ({ ...$.model, drafts: { ...$.model.drafts, [$.model.active]: content }, error: "" }),
    Save: ($) => {
      const { active, drafts } = $.model
      const content = drafts[active]
      if (content === undefined || content === stored($.props, active)) return $.model
      const response = { onSuccess: () => EditorMsg.Saved(), onFailure: () => EditorMsg.Failed({ id: active }) }
      return $.evolve({ error: "" }).run(
        active === shared
          ? Command.match(SaveShared.make({ payload: { content } }), response)
          : Command.match(SaveMachine.make({ params: { id: active }, payload: { content } }), response)
      )
    },
    Saved: ($) => ({ ...$.model, error: "" }),
    Failed: ($, { id }) => ({ ...$.model, error: id }),
    // A refetch can land after more typing. Keep every draft that still differs from the server.
    Refresh: ($) => ({
      ...$.model,
      drafts: Object.fromEntries(Object.entries($.model.drafts).filter(([key, text]) => text !== stored($.props, key)))
    })
  },
  view: (h, m) => {
    const machine = h.props.machines.find((row) => row.machineId === m.active)
    const saved = stored(h.props, m.active)
    const text = m.drafts[m.active] ?? saved ?? ""
    const dirty = (key: string) => m.drafts[key] !== undefined && m.drafts[key] !== stored(h.props, key)
    const saving = h.isRunning(SaveShared) || h.isRunning(SaveMachine)
    const canSave = dirty(m.active) && !saving && saved !== undefined
    const tabs = [
      { key: shared, label: "shared" },
      ...h.props.machines.map((row) => ({ key: row.machineId, label: row.name })),
      ...Object.keys(m.drafts)
        .filter((key) => stored(h.props, key) === undefined)
        .map((key) => ({ key, label: "Revoked " + key.slice(0, 8) }))
    ]
    return h.section
      .class("space-y-3")
      .attr("data-unsaved", String(saving || Object.keys(m.drafts).some(dirty)))
      .children(
        h.h2.class(sectionTitle).children("instructions"),
        h.div.class("panel space-y-3 p-4").children(
          h.div.class("flex flex-wrap gap-2").children(
            tabs.map(({ key, label }) =>
              button(h, m.active === key ? "gold" : "cream", "sm", "max-w-full")
                .key(key)
                .attr("title", label)
                .attr("aria-pressed", m.active === key ? "true" : "false")
                .on("click", EditorMsg.Choose({ id: key }))
                .children(
                  h.span
                    .class("pressable-face")
                    .children(
                      h.span.class("truncate").children(label + (dirty(key) ? " *" : "")),
                      !dirty(key) && key !== shared && stored(h.props, key)?.trim()
                        ? h.span
                            .class("size-1.5 shrink-0 rounded-full bg-ink")
                            .attr("aria-label", "has its own")
                            .children()
                        : undefined
                    )
                )
            )
          ),
          h.div.class("space-y-2").children(
            saved === undefined
              ? h.p.class(errorText).children("this machine has been revoked. copy your draft before leaving.")
              : h.p
                  .class("text-sm font-semibold text-ink/70 wrap-anywhere")
                  .children(
                    machine
                      ? "only " + machine.name + " gets these, after the shared ones."
                      : "every machine gets these in ~/.agents/AGENTS.md."
                  ),
            h.textarea
              .key(m.active)
              .class(field + " min-h-72 resize-y font-mono text-[13px] leading-relaxed font-medium")
              .attr("aria-label", machine ? "Instructions for " + machine.name : "Shared instructions")
              .attr("placeholder", machine ? "nothing extra for this machine" : "## Agent instructions\n\n- …")
              .attr("spellcheck", "false")
              .value(text)
              .on("input", ({ value }) => EditorMsg.Edit({ content: value }))
              .on(
                "keydown",
                ({ key, ctrl, meta }) =>
                  (ctrl || meta) && canSave && key.toLowerCase() === "s" ? EditorMsg.Save() : undefined,
                { preventDefault: true }
              ),
            h.div.class("flex flex-wrap items-center justify-end gap-3").children(
              m.error === m.active
                ? h.p
                    .class(errorText)
                    .attr("role", "alert")
                    .children("couldn’t save. check the 256 KiB limit and try again.")
                : h.span
                    .class("text-xs font-bold text-ink/60")
                    .attr("role", "status")
                    .children(saving ? "saving…" : dirty(m.active) ? "unsaved changes · ctrl+s saves" : "saved"),
              button(h, "green", "md")
                .attr("aria-label", "Save instructions")
                .disabled(!canSave)
                .on("click", EditorMsg.Save())
                .children(h.span.class("pressable-face").children(icon(h, "FloppyDiskIcon", "size-4"), "save"))
            )
          )
        )
      )
  }
})
