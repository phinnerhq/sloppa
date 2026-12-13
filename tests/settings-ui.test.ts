import { expect } from "bun:test"

import { HttpApiClientError } from "effect/http-api"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"

import {
  Configure,
  Import,
  Sources,
  Remove,
  Revoke,
  SaveMachine,
  SaveShared,
  Setup,
  Stop,
  Update
} from "../src/settings/client.ts"
import { Devices, Previews } from "../src/settings/devices.ts"
import { Instructions } from "../src/settings/instructions.ts"
import { SkillFiles } from "../src/settings/skill-files.ts"
import { ImportSkills, Skills } from "../src/settings/skills.ts"
import { testScene } from "./scene.ts"

const now = "2027-01-01T04:05:06.000Z"
const sha = "a".repeat(64)
const skill = {
  name: "foo",
  description: "foo skill",
  source: "owner/repo",
  sourceRef: sha,
  sourcePath: "foo",
  hash: sha,
  files: 1,
  size: 42,
  updatedAt: now,
  enabled: true,
  disabledOn: []
}
const machine = { name: "Laptop", machineId: "laptop", instructions: "private", fingerprint: sha }
const info = { instructions: "shared", machines: [machine], skills: [skill] }
const offline = new HttpApiClientError.HttpApiClientError({ kind: "StatusCodeError", status: 503 })

testScene("closing the setup panel removes the single-use command, revoking needs confirmation", function* () {
  const m = yield* Scene.make(Devices, {})
  const link = { url: "https://sloppa.test/setup#demo", expiresAt: now }
  const command = Locator.text("sloppa setup '" + link.url + "'")
  m.loaded("list", { machines: [] })
    .expect(Locator.text("none yet. they show up here as they’re set up."))
    .toExist()
    .click(Locator.attr("aria-label", "Add machine"))
    .resolve(Setup, link)
    .expect(command)
    .toExist()
    .click("close")
    .expect(command)
    .toBeAbsent()
    .loaded("list", { machines: [{ id: "test", name: "Laptop", createdAt: now }] })
    .click(Locator.attr("aria-label", "Revoke Laptop"))
    .click("cancel")
    .click(Locator.attr("aria-label", "Revoke Laptop"))
    .click("revoke access")
  expect(m.pending[0]?.command.args).toEqual({ params: { id: "test" } })
  m.resolve(Revoke, undefined)
    .loaded("list", { machines: [] })
    .expect(Locator.text("none yet. they show up here as they’re set up."))
    .toExist()
})

testScene("a failed stop leaves the selected preview open for a retry", function* () {
  const p = yield* Scene.make(Previews, {})
  p.loaded("live", {
    previews: [
      {
        id: "abc",
        label: "Demo",
        url: "https://example.test",
        expiresAt: now,
        connectedAt: now,
        port: 5173,
        protected: true,
        requests: 12,
        connections: 2
      }
    ]
  })
    .click(Locator.attr("aria-label", "Stop Demo"))
    .click("cancel")
    .click(Locator.attr("aria-label", "Stop Demo"))
    .click("stop preview")
    .fail(Stop, offline)
    .expect(Locator.attr("role", "alert"))
    .toExist()
    .click("stop preview")

  expect(p.pending[0]?.command.args).toEqual({ params: { id: "abc" } })
  p.resolve(Stop, undefined)
    .loaded("live", { previews: [] })
    .expect(Locator.text("nothing running. an agent shares a dev server with the command below, until it stops."))
    .toExist()
})

testScene("machine drafts and typing during a shared save survive a refresh and a failed save", function* () {
  const e = yield* Scene.make(Instructions, info)
  const textarea = Locator.tag("textarea")
  e.fire(textarea, "input", { value: "draft" })
    .click("Laptop")
    .fire(textarea, "input", { value: "personal" })
    .click("shared *")
    .click(Locator.attr("aria-label", "Save instructions"))
    .keepPending(SaveShared)
    .fire(textarea, "input", { value: "continued" })

  expect(e.pending[0]?.command.args).toEqual({ payload: { content: "draft" } })
  e.resolve(SaveShared, undefined).props({ ...info, instructions: "draft" })
  expect(HtmlLocator.value(e.get(textarea))).toBe("continued")
  e.click("Laptop *")
    .fire(textarea, "keydown", { ctrl: true, key: "s" })
    .fail(SaveMachine, offline)
    .expect(Locator.attr("role", "alert"))
    .toExist()
  expect(HtmlLocator.value(e.get(textarea))).toBe("personal")
  e.click(Locator.attr("aria-label", "Save instructions"))
  expect(e.pending[0]?.command.args).toEqual({ params: { id: "laptop" }, payload: { content: "personal" } })
  e.resolve(SaveMachine, undefined)
    .props({ ...info, instructions: "draft", machines: [{ ...machine, instructions: "personal" }] })
    .expect(Locator.text("Laptop"))
    .toExist()
    .click("shared *")
  expect(HtmlLocator.value(e.get(textarea))).toBe("continued")
})

testScene("a machine toggle changes just one machine, global switches and removal apply everywhere", function* () {
  const s = yield* Scene.make(Skills, info)
  s.click("Laptop")

  expect(s.pending[0]?.command.args).toEqual({ params: { id: "foo" }, payload: { disable: ["laptop"] } })
  s.resolve(Configure, skill).fire(Locator.attr("role", "switch"), "change")
  expect(s.pending[0]?.command.args).toEqual({ params: { id: "foo" }, payload: { enabled: false } })
  s.resolve(Configure, skill).click(Locator.attr("aria-label", "Update foo"))
  expect(s.pending[0]?.command.args).toEqual({ payload: { names: ["foo"] } })
  s.resolve(Update, { updated: ["foo"], unchanged: [], failed: [] })
    .click(Locator.attr("aria-label", "Delete foo"))
    .click("cancel")
    .click(Locator.attr("aria-label", "Delete foo"))
    .click("delete skill")
  expect(s.pending[0]?.command.args).toEqual({ params: { id: "foo" } })
  s.resolve(Remove, undefined)
})

testScene("the import picker sends only selected skills and clears stale choices on a source change", function* () {
  const repo = Locator.attr("aria-label", "GitHub repository")
  const importer = yield* Scene.make(ImportSkills, {})
  const listing = {
    source: "owner/repo",
    ref: sha,
    skills: [{ name: "foo", description: "desc", path: "test", imported: false }]
  }
  importer
    .fire(repo, "input", { value: "owner/repo" })
    .fire(Locator.tag("form"), "submit")
    .resolve(Sources, listing)
    .fire(Locator.attr("type", "checkbox"), "change")
    .fire(repo, "input", { value: "org/alternative" })
    .expect(Locator.attr("type", "checkbox"))
    .toBeAbsent()
    .fire(Locator.tag("form"), "submit")
    .resolve(Sources, { ...listing, source: "org/alternative" })
    .fire(Locator.attr("type", "checkbox"), "change")
    .click("import 1")
  expect(importer.pending[0]?.command.args).toEqual({ payload: { source: "org/alternative", names: ["foo"] } })
  importer.resolve(Import, [skill]).emitted({ _tag: "Close" })
})

testScene("skill files show literal text and skip binary content", function* () {
  const files = yield* Scene.make(SkillFiles, { name: "foo" })
  files
    .loaded("contents", {
      name: "foo",
      hash: sha,
      files: [
        { path: "image.png", content: btoa("\0\0") },
        { path: "SKILL.md", content: btoa("<b>test</b>") }
      ]
    })
    .expect(Locator.tag("pre"))
    .toHaveText("<b>test</b>")
    .click("image.png")
    .expect(Locator.tag("pre"))
    .toHaveText("Binary file")
})
