import { expect, test } from "bun:test"

import { HtmlMount } from "effect/ui/html"
import { Locator, Scene } from "effect/ui/testing"

import type { Summary } from "../src/schema.ts"
import { App, Navigate, path, readRoute } from "../src/web/app.ts"
import { pullRequestUrl, runsByCollection } from "../src/web/inventory.ts"
import { collage } from "../src/web/mosaic.ts"
import { testScene } from "./scene.ts"

const item: Summary = {
  name: "p-a",
  collection: "owner/repo #42",
  entrypoint: "screen 1.png",
  revision: 12,
  size: 1024,
  count: 1,
  updated: "2026-01-30T00:00:00Z"
}
const group = { collection: item.collection, count: 1, lastUploadAt: item.updated, preview: [item] }
const stats = {
  total: 1,
  totalBytes: 1024,
  last24h: 0,
  lastUploadAt: item.updated,
  collections: [{ collection: item.collection, count: 1 }]
}
const origin = "https://sites.test"

testScene("the dashboard renders the original stats and a PR chest with a pinned thumbnail", function* () {
  const page = yield* Scene.make(App, { origin, route: readRoute("") })
  page
    .loaded("stats", stats)
    .loaded("mosaic", { query: { cursor: 0 } }, { at: 12, total: 1, rows: [group] })
    .expect(Locator.text("Uploaded today"))
    .toExist()
    .expect(Locator.text("1.0 KB"))
    .toExist()
    .expect(Locator.text("#42"))
    .toExist()
    .expect(Locator.tag("a"))
    .toHaveAttribute("href", "/?collection=owner%2Frepo+%2342")
    .expect(Locator.attr("loading", "lazy"))
    .toHaveAttribute("src", "https://r12--p-a.sites.test/screen%201.png")
})

testScene(
  "loading another inventory page uses the first page’s snapshot and preserves the collection chip",
  function* () {
    const route = { collection: item.collection, q: "screen", item: "" }
    const page = yield* Scene.make(App, { origin, route })
    const filter = { q: route.q, collection: route.collection }
    page
      .loaded("stats", stats)
      .loaded("pages", { query: { ...filter, cursor: 0 } }, { at: 12, total: 2, rows: [item] })
      .expect(Locator.text(item.entrypoint))
      .toExist()
      .mounted(HtmlMount.OnScreen, true)
      .loaded(
        "pages",
        { query: { ...filter, cursor: 1, at: 12 } },
        { at: 12, total: 2, rows: [{ ...item, name: "p-b", entrypoint: "screen 2.png" }] }
      )
      .expect(Locator.text("screen 2.png"))
      .toExist()
      .expect(Locator.text(item.entrypoint))
      .toExist()
      .expect(Locator.tag("input"))
      .toHaveAttribute("placeholder", "search this collection…")
  }
)

test("query strings preserve PR numbers, searches, deep links, and the empty collection", () => {
  for (const collection of [null, "", item.collection]) {
    const route = { collection, q: "ü + .png", item: item.name }
    expect(readRoute(new URL(path(route), origin).search)).toEqual(route)
  }
  expect(pullRequestUrl(item.collection)).toBe("https://github.com/owner/repo/pull/42")
})

test("chests reserve the fourth slot for overflow, and only contiguous uploads share a heading", () => {
  const preview = Array.from({ length: 4 }, (_, i) => ({ ...item, name: "p-" + i }))
  expect(collage({ ...group, preview, count: 4 }).shown).toHaveLength(4)
  expect(collage({ ...group, preview, count: 9 })).toMatchObject({ cells: 4, rest: 6 })
  expect(
    runsByCollection([item, item, { ...item, collection: "design" }, item]).map((run) => run.items.length)
  ).toEqual([2, 1, 1])
})

testScene(
  "leaving a collection keeps the search and moves back to matching slots across all collections",
  function* () {
    const route = { collection: item.collection, q: "screen", item: "" }
    const page = yield* Scene.make(App, { origin, route })
    const data = { at: 12, total: 1, rows: [item] }
    page
      .loaded("stats", stats)
      .loaded("pages", { query: { collection: item.collection, q: route.q, cursor: 0 } }, data)
      .click(Locator.attr("aria-label", "Leave " + item.collection))
      .expectExact(Navigate.make({ route: { collection: null, q: route.q, item: "" }, action: "search" }))
      .resolve(Navigate, { _tag: "Idle" })
      .loaded("pages", { query: { q: route.q, cursor: 0 } }, data)
      .expect(Locator.text(item.entrypoint))
      .toExist()
      .expect(Locator.attr("aria-label", "Leave " + item.collection))
      .toBeAbsent()
  }
)
