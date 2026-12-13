import { HttpApiClientError } from "effect/http-api"
import { Locator, Scene } from "effect/ui/testing"

import type { Summary } from "../src/schema.ts"
import { Rollback } from "../src/web/client.ts"
import { Actions, Details, Files, restore } from "../src/web/details.ts"
import { ImagePreview, TextPreview } from "../src/web/preview.ts"
import { testScene } from "./scene.ts"

const item: Summary = {
  name: "demo",
  collection: "",
  updated: "2026-01-30T00:00:00Z",
  revision: 2,
  size: 123,
  count: 1,
  entrypoint: "index.html"
}
const first = { ...item, revision: 1 }
const props = { item, origin: "https://site.test" }

testScene("cancel leaves history alone, restore waits for the server’s new current revision", function* () {
  const page = yield* Scene.make(Details, props)
  page
    .loaded("history", [item, first])
    .click("History")
    .click("Restore v1")
    .click("Cancel")
    .expect(Locator.text("Confirm restore"))
    .toBeAbsent()
    .click("Restore v1")
    .click("Confirm restore")
    .expect(Locator.text("Restoring…"))
    .toExist()
    .expectExact(restore("demo", { base: 2, revision: 1 }))
    .resolve(Rollback, undefined)
    .expect(Locator.text("Restoring…"))
    .toExist()
    .loaded("history", [{ ...first, revision: 3 }, item, first])
    .expect(Locator.text("v3 · Current · 1 file · 123 B"))
    .toExist()
})

testScene("a concurrent publish cannot silently change which revision the user agreed to replace", function* () {
  const page = yield* Scene.make(Details, props)
  const concurrent = { ...item, revision: 3 }
  page
    .loaded("history", [item, first])
    .click("History")
    .click("Restore v1")
    .loaded("history", [concurrent, item, first])
    .click("Confirm restore")
    .expectExact(restore("demo", { base: 2, revision: 1 }))
    .fail(Rollback, new HttpApiClientError.HttpApiClientError({ kind: "StatusCodeError", status: 409 }))
    .expect(Locator.text("A newer revision was published. Review it before restoring."))
    .toExist()
    .expect(Locator.text("v3 · Current"))
    .toExist()
})

testScene("Markdown resolves relative links against the pinned file and leaves external images unloaded", function* () {
  const page = yield* Scene.make(TextPreview, { url: "https://r2--demo.site.test/docs/index.md", markdown: true })
  const markdown = "[data](../data.json) ![local](pic.jpg) ![external](https://other.test/pic.jpg)"
  page
    .loaded("text", markdown)
    .expect(Locator.tag("a"))
    .toHaveAttribute("href", "https://r2--demo.site.test/data.json")
    .expect(Locator.attr("alt", "local"))
    .toHaveAttribute("src", "https://r2--demo.site.test/docs/pic.jpg")
    .expect(Locator.attr("src", "https://other.test/pic.jpg"))
    .toBeAbsent()
    .click("Source")
    .expect(Locator.tag("pre"))
    .toHaveText(markdown)
    .click("Rendered")
    .expect(Locator.tag("a"))
    .toExist()
})

testScene("HTML preview stays sandboxed and pinned even for the current site", function* () {
  const page = yield* Scene.make(Files, { ...props, latest: true })
  page
    .loaded("manifest", [{ path: "index.html", type: "text/html; charset=utf-8", size: 123, hash: "00" }])
    .expect(Locator.tag("iframe"))
    .toHaveAttribute("src", "https://r2--demo.site.test/index.html")
    .expect(Locator.tag("iframe"))
    .toHaveAttribute("sandbox", "allow-scripts")
})

testScene("downloads stay pinned while open file follows the current URL only on the latest revision", function* () {
  const current = "https://demo.site.test/report.pdf"
  const pinned = "https://r2--demo.site.test/report.pdf"
  for (const latest of [true, false]) {
    const actions = yield* Scene.make(Actions, { current, pinned, latest, revision: 2 })
    actions
      .expect(Locator.attr("download"))
      .toHaveAttribute("href", pinned + "?download")
      .expect(Locator.attr("target", "_blank"))
      .toHaveAttribute("href", latest ? current : pinned)
      .expect(Locator.text("copy file URL"))
      .toHaveCount(latest ? 1 : 0)
      .expect(Locator.text("copy v2 URL"))
      .toExist()
  }
})

testScene("closing the image lightbox resets zoom without closing the inspector", function* () {
  const page = yield* Scene.make(ImagePreview, { url: "https://r2--demo.site.test/cat.png", path: "cat.png" })
  const enlarge = Locator.attr("aria-label", "Enlarge cat.png")
  const actual = Locator.attr("aria-label", "Actual size")
  page
    .click(enlarge)
    .click(actual)
    .expect(Locator.attr("aria-label", "Fit image"))
    .toExist()
    .fire(Locator.tag("dialog"), "cancel")
    .expect(Locator.tag("dialog"))
    .toBeAbsent()
    .click(enlarge)
    .expect(actual)
    .toExist()
    .click(Locator.attr("aria-label", "Close image"))
    .expect(Locator.tag("dialog"))
    .toBeAbsent()
})
