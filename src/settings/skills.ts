import * as Schema from "effect/Schema"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

import { Overview, Settings, SkillUpdates, SourceListing } from "../agents/model.ts"
import * as Format from "../web/format.ts"
import { Configure, Sources, Import, Update, Remove } from "./client.ts"
import { button, face, icon, field, sectionTitle, sectionHeader, errorText, confirm } from "./controls.ts"
import { SkillFiles } from "./skill-files.ts"

const names = Schema.Array(Schema.String)
const ImportMsg = UiSchema.TaggedEnum({
  Source: { value: Schema.String },
  Find: {},
  Filter: { q: Schema.String },
  Found: { result: SourceListing },
  Select: { name: Schema.String },
  Import: {},
  Done: {},
  Failed: { message: Schema.String },
  Close: {}
})
const Close = UiSchema.TaggedEnum({ Close: {} })
export const ImportSkills = Html.component({
  name: "Import skills",
  message: ImportMsg,
  events: Close,
  model: Schema.Struct({
    source: Schema.String,
    filter: Schema.String,
    listing: Schema.NullOr(SourceListing),
    selected: names,
    error: Schema.String
  })
}).make({
  init: () => ({ source: "", filter: "", listing: null, selected: [], error: "" }),
  update: {
    Source: (_, { value }) => ({ source: value, filter: "", listing: null, selected: [], error: "" }),
    Filter: ($, { q }) => ({ ...$.model, filter: q }),
    Find: ($) =>
      $.evolve({ error: "" }).run(
        Command.match(Sources.make({ payload: { source: $.model.source.trim() } }), {
          onSuccess: (result) => ImportMsg.Found({ result }),
          onFailure: () => ImportMsg.Failed({ message: "Couldn’t read this repository. Check the name and access." })
        })
      ),
    Found: ($, { result }) => ({ ...$.model, listing: result, selected: [] }),
    Select: ($, { name }) => {
      const { selected } = $.model
      return {
        ...$.model,
        selected: selected.includes(name) ? selected.filter((n) => n !== name) : [...selected, name]
      }
    },
    Import: ($) =>
      $.model.listing
        ? $.evolve({ error: "" }).run(
            Command.match(Import.make({ payload: { source: $.model.listing.source, names: $.model.selected } }), {
              onSuccess: () => ImportMsg.Done(),
              onFailure: () =>
                ImportMsg.Failed({ message: "Couldn’t import the selection. Check the repository and try again." })
            })
          )
        : $.model,
    Done: ($) => $.emit(Close.Close()),
    Failed: ($, { message }) => ({ ...$.model, error: message }),
    Close: ($) => $.emit(Close.Close())
  },
  view: (h, m) => {
    const busy = h.isRunning(Import) || h.isRunning(Sources)
    const listing = m.listing
    const shown = listing?.skills.filter((s) =>
      (s.name + " " + s.description).toLowerCase().includes(m.filter.trim().toLowerCase())
    )
    return h.div.class("panel animate-pop-in space-y-3 p-4").children(
      h.form
        .class("flex gap-2")
        .on("submit", () => (m.source.trim() && !busy ? ImportMsg.Find() : undefined))
        .children(
          h.input
            .class(field)
            .attr("aria-label", "GitHub repository")
            .attr("placeholder", "owner/repo, or its GitHub URL")
            .value(m.source)
            .disabled(busy)
            .on("input", ({ value }) => ImportMsg.Source({ value })),
          button(h, "blue", "md")
            .attr("type", "submit")
            .disabled(!m.source.trim() || busy)
            .children(face(h, h.isRunning(Sources) ? "reading…" : "list skills"))
        ),
      m.error ? h.p.class(errorText).attr("role", "alert").children(m.error) : undefined,
      listing
        ? h.div.class("space-y-2").children(
            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
              h.p
                .class("text-sm font-bold wrap-anywhere")
                .children(
                  listing.skills.length + " skills in " + listing.source,
                  listing.ref
                    ? h.span.class("font-mono text-xs text-ink/55").children(" @ " + listing.ref.slice(0, 7))
                    : undefined
                ),
              listing.skills.length > 6
                ? h.input
                    .class(field + " max-w-56")
                    .attr("aria-label", "Filter skills")
                    .attr("placeholder", "filter…")
                    .value(m.filter)
                    .on("input", ({ value }) => ImportMsg.Filter({ q: value }))
                : undefined
            ),
            h.ul.class("max-h-80 space-y-1 overflow-y-auto pr-1").children(
              shown?.map((s) =>
                h.li.key(s.path).children(
                  h.label.class("flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-ink/5").children(
                    h.input
                      .class("mt-1 size-4 shrink-0 accent-ink")
                      .attr("type", "checkbox")
                      .checked(m.selected.includes(s.name))
                      .disabled(busy)
                      .on("change", ImportMsg.Select({ name: s.name })),
                    h.span
                      .class("min-w-0 wrap-anywhere")
                      .children(
                        h.strong
                          .class("text-sm font-extrabold")
                          .children(s.name + (s.imported ? " · replaces existing skill" : "")),
                        h.small.class("block text-xs font-semibold text-ink/65").children(s.description || s.path)
                      )
                  )
                )
              )
            )
          )
        : undefined,
      h.div.class("flex items-center justify-end gap-2").children(
        button(h).disabled(h.isRunning(Import)).on("click", ImportMsg.Close()).children(face(h, "cancel")),
        listing
          ? button(h, "green")
              .disabled(busy || !m.selected.length)
              .on("click", ImportMsg.Import())
              .children(face(h, h.isRunning(Import) ? "importing…" : "import " + m.selected.length))
          : undefined
      )
    )
  }
})

const SkillMsg = UiSchema.TaggedEnum({
  Search: { q: Schema.String },
  Show: { name: Schema.String },
  Import: {},
  Close: {},
  Configure: { name: Schema.String, settings: Settings },
  Updated: { result: SkillUpdates },
  Update: { names },
  Remove: { name: Schema.String },
  Confirm: {},
  Done: {},
  Failed: { message: Schema.String }
})
export const Skills = Html.component({
  name: "Skills",
  message: SkillMsg,
  props: Overview,
  model: Schema.Struct({
    q: Schema.String,
    open: Schema.String,
    importing: Schema.Boolean,
    removing: Schema.String,
    error: Schema.String,
    report: Schema.NullOr(SkillUpdates)
  })
}).make({
  init: () => ({ q: "", open: "", importing: false, removing: "", error: "", report: null }),
  update: {
    Search: ($, { q }) => ({ ...$.model, q }),
    Show: ($, { name }) => ({ ...$.model, open: $.model.open === name ? "" : name }),
    Import: ($) => ({ ...$.model, importing: true, error: "", report: null }),
    Close: ($) => ({ ...$.model, importing: false, removing: "", error: "" }),
    Configure: ($, { name, settings }) =>
      $.evolve({ error: "" }).run(
        Command.match(Configure.make({ params: { id: name }, payload: settings }), {
          onSuccess: () => SkillMsg.Done(),
          onFailure: () => SkillMsg.Failed({ message: "Couldn’t change " + name + ". Try again." })
        })
      ),
    Update: ($, { names }) =>
      $.evolve({ error: "", report: null }).run(
        Command.match(Update.make({ payload: { names } }), {
          onSuccess: (result) => SkillMsg.Updated({ result }),
          onFailure: () => SkillMsg.Failed({ message: "Couldn’t update skills. Try again." })
        })
      ),
    Updated: ($, { result }) => ({ ...$.model, report: result }),
    Remove: ($, { name }) => ({ ...$.model, removing: name, error: "" }),
    Confirm: ($) =>
      $.run(
        Command.match(Remove.make({ params: { id: $.model.removing } }), {
          onSuccess: () => SkillMsg.Done(),
          onFailure: () => SkillMsg.Failed({ message: "Couldn’t remove the skill. Try again." })
        })
      ),
    Done: ($) => ({ ...$.model, removing: "", error: "" }),
    Failed: ($, { message }) => ({ ...$.model, error: message })
  },
  view: (h, m) => {
    const { skills, machines } = h.props
    const needle = m.q.trim().toLowerCase()
    const matches = skills.filter((s) => (s.name + " " + s.description + " " + s.source).toLowerCase().includes(needle))
    const busy = h.isRunning(Configure) || h.isRunning(Remove) || h.isRunning(Update)
    return h.section.class("space-y-3").children(
      h.div.class(sectionHeader).children(
        h.h2.class(sectionTitle).children("skills"),
        h.div.class("flex flex-wrap items-center gap-2").children(
          button(h, "blue")
            .disabled(busy || m.importing)
            .on("click", SkillMsg.Import())
            .children(face(h, "import from github", "GithubLogoIcon")),
          skills.some((s) => s.source)
            ? button(h)
                .disabled(busy)
                .on("click", SkillMsg.Update({ names: [] }))
                .children(face(h, h.isRunning(Update) ? "updating…" : "update all", "ArrowsClockwiseIcon"))
            : undefined
        )
      ),
      m.importing ? ImportSkills(h, { onEmit: { Close: () => SkillMsg.Close() } }) : undefined,
      h.div.class("panel px-4 py-1").children(
        m.report
          ? h.div
              .class("py-2 text-sm font-bold")
              .attr("role", "status")
              .children(
                h.p(
                  m.report.updated.length +
                    " updated · " +
                    m.report.unchanged.length +
                    " unchanged · " +
                    m.report.failed.length +
                    " failed"
                ),
                m.report.failed.map((f) => h.p.class(errorText).children(f.name + " — " + f.message))
              )
          : undefined,
        m.error && !m.removing ? h.p.class(errorText).attr("role", "alert").children(m.error) : undefined,
        skills.length
          ? h.input
              .class(field + " my-2")
              .attr("type", "search")
              .attr("aria-label", "Search skills")
              .attr("placeholder", "search " + skills.length + " skills…")
              .value(m.q)
              .on("input", ({ value }) => SkillMsg.Search({ q: value }))
          : undefined,
        !matches.length
          ? h.p
              .class("py-3 text-sm font-semibold text-ink/70")
              .children(
                skills.length
                  ? "no matching skills."
                  : "no skills yet. import some from a GitHub repository, or push a local folder."
              )
          : h.ul.class("divide-y-2 divide-dashed divide-ink/15").children(
              matches.map((skill) => {
                const { name, enabled, disabledOn } = skill
                const expanded = name === m.open
                const sourcePath = skill.sourcePath
                  ? "/tree/" +
                    encodeURIComponent(skill.sourceRef || "HEAD") +
                    "/" +
                    skill.sourcePath.split("/").map(encodeURIComponent).join("/")
                  : ""
                return h.li
                  .key(name)
                  .class(enabled ? "py-3" : "py-3 opacity-70")
                  .children(
                    h.div.class("flex flex-wrap items-start gap-3").children(
                      h.button
                        .class(
                          "mt-0.5 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md hover:bg-ink/10"
                        )
                        .attr("aria-expanded", expanded ? "true" : "false")
                        .attr("aria-label", (expanded ? "Hide " : "Show ") + name + "’s files")
                        .on("click", SkillMsg.Show({ name }))
                        .children(
                          icon(h, "CaretDownIcon", "size-3.5 transition-transform " + (expanded ? "" : "-rotate-90"))
                        ),
                      h.div.class("min-w-0 flex-1 basis-52 space-y-1 wrap-anywhere sm:basis-64").children(
                        h.div.class("flex flex-wrap items-baseline gap-x-2").children(
                          h.span.class("font-game text-lg leading-tight").children(name),
                          skill.source
                            ? h.a
                                .class("flex items-center gap-1 text-xs font-bold text-ink/65 hover:text-sky-deep")
                                .attr("href", "https://github.com/" + skill.source + sourcePath)
                                .attr("target", "_blank")
                                .attr("rel", "noreferrer")
                                .children(icon(h, "GithubLogoIcon", "size-3"), skill.source)
                            : h.span.class("text-xs font-bold text-ink/55").children("uploaded"),
                          h.span
                            .class("font-mono text-[11px] text-ink/55")
                            .attr("title", "version " + skill.hash + " · updated " + Format.date(skill.updatedAt))
                            .children(
                              skill.hash.slice(0, 8) +
                                " · " +
                                Format.count(skill.files) +
                                " · " +
                                Format.size(skill.size)
                            )
                        ),
                        skill.description
                          ? h.p
                              .class("line-clamp-2 text-sm font-semibold text-ink/70")
                              .attr("title", skill.description)
                              .children(skill.description)
                          : undefined,
                        machines.length
                          ? h.div.class("flex flex-wrap gap-1.5 pt-1").children(
                              machines.map(({ machineId, name: label }) => {
                                const excluded = disabledOn.includes(machineId)
                                const on = enabled && !excluded
                                return h.button
                                  .key(machineId)
                                  .class(
                                    "flex max-w-full cursor-pointer items-center gap-1 rounded-full border-2 border-ink px-2 py-0.5 text-[11px] font-extrabold transition-colors disabled:cursor-not-allowed " +
                                      (on ? "bg-cash text-white" : "bg-cream text-ink/55 line-through") +
                                      (enabled ? "" : " opacity-40")
                                  )
                                  .attr("aria-pressed", on ? "true" : "false")
                                  .attr(
                                    "title",
                                    !enabled
                                      ? "off everywhere"
                                      : on
                                        ? "on " + label + " · click to turn off"
                                        : "off on " + label
                                  )
                                  .disabled(!enabled || busy)
                                  .on(
                                    "click",
                                    SkillMsg.Configure({
                                      name,
                                      settings: excluded ? { enable: [machineId] } : { disable: [machineId] }
                                    })
                                  )
                                  .children(
                                    on ? icon(h, "CheckIcon", "size-2.5 invert") : undefined,
                                    h.span.class("truncate").children(label)
                                  )
                              })
                            )
                          : undefined
                      ),
                      h.div.class("ml-auto flex shrink-0 items-center gap-2").children(
                        h.label.class("flex cursor-pointer items-center gap-1.5 text-xs font-extrabold").children(
                          h.input
                            .attr("type", "checkbox")
                            .attr("role", "switch")
                            .class("size-4 accent-cash")
                            .attr("aria-label", "Enable " + name)
                            .checked(enabled)
                            .disabled(busy)
                            .on("change", SkillMsg.Configure({ name, settings: { enabled: !enabled } })),
                          enabled ? "on" : "off"
                        ),
                        skill.source
                          ? button(h, "cream", "icon")
                              .attr("aria-label", "Update " + name)
                              .attr("title", "Update from " + skill.source)
                              .disabled(busy)
                              .on("click", SkillMsg.Update({ names: [name] }))
                              .children(face(h, "", "ArrowsClockwiseIcon"))
                          : undefined,
                        button(h, "red", "icon")
                          .attr("aria-label", "Delete " + name)
                          .attr("title", "Delete on the next sync")
                          .disabled(busy)
                          .on("click", SkillMsg.Remove({ name }))
                          .children(face(h, "", "TrashIcon"))
                      )
                    ),
                    expanded
                      ? h.div.class("mt-3 sm:pl-9").children(SkillFiles(h, { key: skill.hash, props: { name } }))
                      : undefined
                  )
              })
            ),
        h.p
          .class("py-2 text-xs font-bold text-ink/60")
          .children(
            "for local folders, run ",
            h.code.class("font-mono wrap-anywhere select-all").children("sloppa agents skill push ./my-skill"),
            "."
          )
      ),
      m.removing
        ? confirm(
            h,
            "delete " + m.removing + "?",
            "machines remove it on their next sync.",
            "delete skill",
            h.isRunning(Remove),
            m.error,
            SkillMsg.Confirm(),
            SkillMsg.Close()
          )
        : undefined
    )
  }
})
